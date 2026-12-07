import { PrismaClient } from "@prisma/client";
import express from "express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ClinicNotFoundError } from "../../src/common/errors/membership.errors";
import { errorHandler } from "../../src/common/middleware/error-handler";
import { config } from "../../src/config/env";
import { findClinicBySlug, findClinicForStaff } from "../../src/modules/clinics/clinic.service";
import { clinicsRouter } from "../../src/routes/v1/clinics.route";
import { membersRouter } from "../../src/routes/v1/members.route";
import { cleanScopeClinics, seedScopeClinics, type ScopeClinics } from "./scope-fixtures";

/**
 * The resolver split (design guard 3). The public resolver must refuse a sandbox on its own,
 * whatever the request carries and whether or not the twin is active: these tests mount the
 * public routes WITHOUT the scope middleware, so nothing else can be what refuses it.
 */
const db = new PrismaClient();
const PREFIX = "sbx-resolver";
let c: ScopeClinics;

const app = express();

app.use(express.json());
app.use("/api/v1", clinicsRouter, membersRouter);
app.use(errorHandler);

const call = async (method: string, path: string, headers: Record<string, string> = {}) => {
  const server = app.listen(0);

  try {
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const response = await fetch(`http://127.0.0.1:${port}/api/v1${path}`, {
      method,
      headers: { "content-type": "application/json", ...headers },
      body:
        method === "POST"
          ? JSON.stringify({
              name: "Ana Prueba",
              email: "ana@example.test",
              phone: "+34612345678",
              privacyAccepted: true
            })
          : undefined
    });
    const text = await response.text();

    return { status: response.status, body: text ? JSON.parse(text) : null };
  } finally {
    server.close();
  }
};

const staffSandboxHeaders = (clinicId: string): Record<string, string> => ({
  ...(config.STAFF_API_KEY ? { "x-voone-staff-key": config.STAFF_API_KEY } : {}),
  "x-voone-clinic-id": clinicId,
  "x-voone-sandbox": "1"
});

beforeAll(async () => {
  await cleanScopeClinics(db, PREFIX);
  c = await seedScopeClinics(db, PREFIX);
});

afterAll(async () => {
  await cleanScopeClinics(db, PREFIX);
  await db.$disconnect();
});

describe("findClinicBySlug (public)", () => {
  it("resolves a real active clinic by slug and by id", async () => {
    expect((await findClinicBySlug(db, c.real.slug)).id).toBe(c.real.id);
    expect((await findClinicBySlug(db, c.real.id)).id).toBe(c.real.id);
  });

  it.each([
    ["the inactive twin by slug", () => c.twin.slug],
    ["the inactive twin by id", () => c.twin.id],
    ["an ACTIVE twin by slug", () => c.activeTwin.slug],
    ["an ACTIVE twin by id", () => c.activeTwin.id],
    ["an inactive real clinic", () => c.draft.slug]
  ])("refuses %s as an unknown clinic", async (_label, key) => {
    await expect(findClinicBySlug(db, key())).rejects.toBeInstanceOf(ClinicNotFoundError);
  });
});

describe("findClinicForStaff", () => {
  it.each([
    ["a real clinic by slug", () => c.real.slug, () => c.real.id],
    ["a real clinic by id", () => c.real.id, () => c.real.id],
    ["the inactive twin by slug", () => c.twin.slug, () => c.twin.id],
    ["the inactive twin by id", () => c.twin.id, () => c.twin.id],
    ["an active twin", () => c.activeTwin.slug, () => c.activeTwin.id]
  ])("resolves %s, with its template", async (_label, key, id) => {
    const clinic = await findClinicForStaff(db, key());

    expect(clinic.id).toBe(id());
    expect(clinic.template).not.toBeNull();
  });

  it.each([
    ["an inactive real clinic", () => c.draft.slug],
    ["an unknown slug", () => `${PREFIX}-nope`],
    ["an unknown uuid", () => "00000000-0000-4000-8000-000000000000"],
    ["a malformed key", () => "NOT A SLUG!"]
  ])("still refuses %s", async (_label, key) => {
    await expect(findClinicForStaff(db, key())).rejects.toBeInstanceOf(ClinicNotFoundError);
  });
});

describe("public routes never answer for a twin", () => {
  const unknown = () => `${PREFIX}-unknown`;

  it.each([
    ["GET", (key: string) => `/clinics/${key}`],
    ["GET", (key: string) => `/clinics/${key}/club`],
    ["POST", (key: string) => `/clinics/${key}/members`]
  ])("%s %s is a 404 indistinguishable from an unknown clinic", async (method, path) => {
    const reference = await call(method, path(unknown()));

    expect(reference.status).toBe(404);

    for (const twin of [c.twin, c.activeTwin]) {
      for (const key of [twin.slug, twin.id]) {
        const bare = await call(method, path(key));

        expect(bare.status, `${method} ${path(key)}`).toBe(404);
        expect(bare.body.code).toBe(reference.body.code);

        // A staff request with a matching sandbox session gets no further: public stays public.
        const staff = await call(method, path(key), staffSandboxHeaders(twin.id));

        expect(staff.status, `${method} ${path(key)} as staff`).toBe(404);
        expect(staff.body.code).toBe(reference.body.code);
      }
    }
  });

  it("still serves the real clinic's public page by slug and by id", async () => {
    expect((await call("GET", `/clinics/${c.real.slug}`)).status).toBe(200);
    expect((await call("GET", `/clinics/${c.real.id}`)).status).toBe(200);
  });

  it("creates no member at a twin through the public sign-up", async () => {
    expect(
      await db.member.count({ where: { clinicId: { in: [c.twin.id, c.activeTwin.id] } } })
    ).toBe(0);
  });
});
