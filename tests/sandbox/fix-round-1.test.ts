import { PrismaClient, type Clinic, type Member } from "@prisma/client";
import express, { type Express } from "express";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { prismaScopeLookup } from "../../src/common/middleware/sandbox-scope";
import { errorHandler } from "../../src/common/middleware/error-handler";
import { config } from "../../src/config/env";
import type { CardIssuer } from "../../src/modules/wallet/card-issuer";
import { adminClinicsRouter } from "../../src/routes/v1/admin-clinics.route";
import { createMemberPassRouter } from "../../src/routes/v1/member-pass.route";
import { cleanScopeClinics, seedScopeClinics, type ScopeClinics } from "./scope-fixtures";

/**
 * Review fix round 1: the staff card download checks the member's clinic against the caller's,
 * and a twin can never be activated or hard-deleted through the admin routes.
 */
const db = new PrismaClient();
const PREFIX = "sbx-fix1";
const KEY = "fix-round-1-staff-key-0123456789abcdef";
let c: ScopeClinics;
let realMember: Member;
let twinMember: Member;

type Headers = Record<string, string>;

const request = async (
  app: Express,
  method: string,
  path: string,
  headers: Headers = {},
  body?: unknown
) => {
  const server = app.listen(0);

  try {
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const response = await fetch(`http://127.0.0.1:${port}/api/v1${path}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...headers
      },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const text = await response.text();
    let parsed: Record<string, unknown> | null = null;

    try {
      parsed = text ? (JSON.parse(text) as Record<string, unknown>) : null;
    } catch {
      parsed = null;
    }

    return { status: response.status, body: parsed };
  } finally {
    server.close();
  }
};

beforeAll(async () => {
  await cleanScopeClinics(db, PREFIX);
  c = await seedScopeClinics(db, PREFIX);
  const member = (clinicId: string, name: string) =>
    db.member.create({
      data: { clinicId, name, consentMarketing: false, consentSource: "staff_entry" }
    });

  realMember = await member(c.real.id, "Real Persona");
  twinMember = await member(c.twin.id, "Prueba Persona");
});

afterAll(async () => {
  await cleanScopeClinics(db, PREFIX);
  await db.$disconnect();
});

describe("GET /members/:memberId/pass/apple", () => {
  const STAFF: Headers = { "x-voone-staff-key": KEY };
  const session = (clinicId: string, sandbox = false): Headers => ({
    ...STAFF,
    "x-voone-clinic-id": clinicId,
    ...(sandbox ? { "x-voone-sandbox": "1" } : {})
  });

  const build = () => {
    const artifactFor = vi.fn(async () => ({
      kind: "file" as const,
      buffer: Buffer.from("signed"),
      fileName: "card.pkpass",
      contentType: "application/vnd.apple.pkpass"
    }));
    const recordAppleDownload = vi.fn(async () => undefined);
    const app = express();

    app.use(
      "/api/v1",
      createMemberPassRouter({
        issuer: { artifactFor } as unknown as CardIssuer,
        memberForClaim: async () => null,
        clinicOfMember: prismaScopeLookup(db).clinicOfMember,
        recordAppleDownload,
        staffKey: KEY,
        failClosed: false
      })
    );
    app.use(errorHandler);

    return { app, artifactFor, recordAppleDownload };
  };

  it.each([
    ["a real member from a sandbox session", () => realMember, () => session(c.twin.id, true)],
    ["a twin member from the real session", () => twinMember, () => session(c.real.id)],
    ["a twin member without the sandbox header", () => twinMember, () => session(c.twin.id)],
    ["a twin member with no scope headers", () => twinMember, () => STAFF],
    ["a real member from another clinic's session", () => realMember, () => session(c.real2.id)]
  ])("refuses %s, issuing and writing nothing", async (_label, member, headers) => {
    const { app, artifactFor, recordAppleDownload } = build();
    const res = await request(app, "GET", `/members/${member().id}/pass/apple`, headers());

    expect(res.status).toBe(403);
    expect(res.body?.code).toBe("CLINIC_SCOPE_MISMATCH");
    expect(artifactFor).not.toHaveBeenCalled();
    expect(recordAppleDownload).not.toHaveBeenCalled();
  });

  it.each([
    ["the twin member to its sandbox session", () => twinMember, () => session(c.twin.id, true)],
    ["the real member to its real session", () => realMember, () => session(c.real.id)],
    ["the real member with no scope headers", () => realMember, () => STAFF]
  ])("serves %s", async (_label, member, headers) => {
    const { app, recordAppleDownload } = build();
    const res = await request(app, "GET", `/members/${member().id}/pass/apple`, headers());

    expect(res.status).toBe(200);
    expect(recordAppleDownload).toHaveBeenCalledWith(member().id);
  });

  it("still answers 404 for an unknown member", async () => {
    const { app } = build();

    expect(
      (await request(app, "GET", "/members/00000000-0000-4000-8000-000000000000/pass/apple", STAFF))
        .status
    ).toBe(404);
  });
});

describe("admin actions a twin refuses", () => {
  const app = express();

  app.use(express.json());
  app.use("/api/v1", adminClinicsRouter);
  app.use(errorHandler);

  const ADMIN: Headers = {
    ...(config.STAFF_API_KEY ? { "x-voone-staff-key": config.STAFF_API_KEY } : {}),
    "x-actor-role": "voone_admin"
  };
  const refusedUnchanged = async (
    twin: () => Clinic,
    method: string,
    path: string,
    body?: unknown
  ) => {
    const before = await db.clinic.findUniqueOrThrow({ where: { id: twin().id } });
    const res = await request(app, method, path, ADMIN, body);

    expect(res.status).toBe(403);
    expect(res.body).toEqual({
      code: "SANDBOX_ACTION_BLOCKED",
      message: "No disponible en modo prueba."
    });
    expect(await db.clinic.findUniqueOrThrow({ where: { id: twin().id } })).toEqual(before);
  };

  it("refuses to activate a twin", () =>
    refusedUnchanged(() => c.twin, "POST", `/admin/clinics/${c.twin.id}/activate`));

  it("refuses to activate an already active twin too (the action, not the state)", () =>
    refusedUnchanged(() => c.activeTwin, "POST", `/admin/clinics/${c.activeTwin.id}/activate`));

  it("refuses PATCH isActive:true on a twin, with other fields, and saves none of them", async () => {
    await refusedUnchanged(() => c.twin, "PATCH", `/admin/clinics/${c.twin.id}`, {
      isActive: true,
      name: "Renombrado"
    });
  });

  it("refuses to hard-delete a twin", async () => {
    await refusedUnchanged(() => c.twin, "DELETE", `/admin/clinics/${c.twin.id}`);
    expect(await db.clinicTemplate.count({ where: { clinicId: c.twin.id } })).toBe(1);
  });

  it("still lets the admin PATCH a twin's other fields", async () => {
    const res = await request(app, "PATCH", `/admin/clinics/${c.twin.id}`, ADMIN, {
      name: c.twin.name
    });

    expect(res.status).toBe(200);
  });

  it("still hard-deletes a real clinic", async () => {
    const doomed = await db.clinic.create({
      data: {
        slug: `${PREFIX}-doomed`,
        name: "Centro a borrar",
        addressLine: "Calle 1",
        pincode: "08001"
      }
    });
    const res = await request(app, "DELETE", `/admin/clinics/${doomed.id}`, ADMIN);

    expect(res.status).toBe(204);
    expect(await db.clinic.count({ where: { id: doomed.id } })).toBe(0);
  });
});
