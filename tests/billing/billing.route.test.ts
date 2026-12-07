import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";

import { PrismaClient } from "@prisma/client";
import express from "express";
import type { Server } from "node:http";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { errorHandler } from "../../src/common/middleware/error-handler";
import { findClinicBySlug } from "../../src/modules/clinics/clinic.service";
import { BillingService } from "../../src/modules/billing/billing.service";
import { PrismaBillingGuard } from "../../src/modules/billing/billing.guard";
import { assertNotSandbox } from "../../src/modules/sandbox/sandbox.guard";
import { createBillingRouter } from "../../src/routes/v1/billing.route";
import { FakeGateway } from "./fake-gateway";

const db = new PrismaClient();
const PREFIX = "billing-route";
const FRONTEND = "https://app.voone.test";
const DAY = 24 * 60 * 60 * 1000;

const ADMIN = { "x-actor-role": "voone_admin" };
const OWNER = { "x-voone-role": "owner" };
const MANAGER = { "x-voone-role": "manager" };

let clinicId: string;
let slug: string;
let gateway: FakeGateway;
let server: Server | undefined;

const clean = async () => {
  await db.clinic.deleteMany({ where: { slug: { startsWith: PREFIX } } });
};

const start = async (
  options: { billingOn?: boolean; staffKey?: string; inviteLimit?: number } = {}
): Promise<string> => {
  const { billingOn = true, staffKey, inviteLimit } = options;
  const guard = new PrismaBillingGuard(db);
  const service = billingOn
    ? new BillingService(db, gateway, guard, { frontendUrl: FRONTEND })
    : null;
  const app = express();

  app.use(express.json());
  app.use(
    "/api/v1",
    createBillingRouter({
      service,
      guard,
      findClinic: (s) => findClinicBySlug(db, s),
      clinicExists: async (id) => (await db.clinic.count({ where: { id } })) > 0,
      assertNotSandbox: (id) => assertNotSandbox(db, id),
      staffKey,
      failClosed: false,
      inviteRateLimit: inviteLimit
    })
  );
  app.use(errorHandler);

  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", resolve);
  });

  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}/api/v1`;
};

const call = async (
  base: string,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: unknown
) => {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body)
  });

  return {
    status: response.status,
    body: (await response.json().catch(() => null)) as Record<string, unknown>
  };
};

beforeAll(clean);
afterAll(async () => {
  await clean();
  await db.$disconnect();
});

beforeEach(async () => {
  await clean();
  slug = `${PREFIX}-a`;
  const clinic = await db.clinic.create({
    data: { name: "Billing route", slug, addressLine: "Calle 1", pincode: "28001" }
  });

  clinicId = clinic.id;
  gateway = new FakeGateway();
});

afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
});

describe("POST /admin/clinics/:clinicId/billing/invites", () => {
  it("lets a Voone admin create a payment link", async () => {
    const base = await start();
    const { status, body } = await call(
      base,
      "POST",
      `/admin/clinics/${clinicId}/billing/invites`,
      ADMIN,
      {
        includesOnboarding: true
      }
    );

    expect(status).toBe(201);
    expect(String(body.url)).toMatch(new RegExp(`^${FRONTEND}/pago/`));

    const token = String(body.url).replace(`${FRONTEND}/pago/`, "");
    const stored = await db.billingInvite.findFirstOrThrow({ where: { clinicId } });

    expect(stored.tokenHash).toBe(createHash("sha256").update(token).digest("hex"));
  });

  it.each([
    ["an owner", OWNER],
    ["a manager", { "x-actor-role": "manager" }],
    ["no role at all", {}]
  ])("refuses %s", async (_label, headers) => {
    const base = await start();
    const { status } = await call(
      base,
      "POST",
      `/admin/clinics/${clinicId}/billing/invites`,
      headers,
      {}
    );

    expect(status).toBe(403);
    expect(await db.billingInvite.count({ where: { clinicId } })).toBe(0);
  });

  it("answers 404 for a clinic that does not exist", async () => {
    const base = await start();

    expect(
      (await call(base, "POST", "/admin/clinics/nope/billing/invites", ADMIN, {})).status
    ).toBe(404);
  });

  it("answers 409 for a clinic that already pays", async () => {
    await db.clinicBilling.create({ data: { clinicId, status: "ACTIVE" } });
    const base = await start();

    expect(
      (await call(base, "POST", `/admin/clinics/${clinicId}/billing/invites`, ADMIN, {})).status
    ).toBe(409);
  });
});

describe("PATCH /admin/clinics/:clinicId/billing", () => {
  it("sets and clears the billing start date", async () => {
    const base = await start();
    const date = new Date(Date.now() + 30 * DAY).toISOString();

    expect(
      (
        await call(base, "PATCH", `/admin/clinics/${clinicId}/billing`, ADMIN, {
          billingStartsAt: date
        })
      ).status
    ).toBe(200);
    expect(
      (await db.clinicBilling.findUniqueOrThrow({ where: { clinicId } })).billingStartsAt
    ).toEqual(new Date(date));

    await call(base, "PATCH", `/admin/clinics/${clinicId}/billing`, ADMIN, {
      billingStartsAt: null
    });
    expect(
      (await db.clinicBilling.findUniqueOrThrow({ where: { clinicId } })).billingStartsAt
    ).toBeNull();
  });

  it("refuses a non-admin and a malformed date", async () => {
    const base = await start();

    expect(
      (
        await call(base, "PATCH", `/admin/clinics/${clinicId}/billing`, OWNER, {
          billingStartsAt: null
        })
      ).status
    ).toBe(403);
    expect(
      (
        await call(base, "PATCH", `/admin/clinics/${clinicId}/billing`, ADMIN, {
          billingStartsAt: "mañana"
        })
      ).status
    ).toBe(422);
  });
});

describe("GET /billing/invites/:token", () => {
  const link = async (base: string) => {
    const created = await call(
      base,
      "POST",
      `/admin/clinics/${clinicId}/billing/invites`,
      ADMIN,
      {}
    );

    return String(created.body.url).replace(`${FRONTEND}/pago/`, "");
  };

  it("needs no login and returns only a checkout URL", async () => {
    const base = await start({ staffKey: "secret" });
    const created = await call(
      base,
      "POST",
      `/admin/clinics/${clinicId}/billing/invites`,
      { ...ADMIN, "x-voone-staff-key": "secret" },
      {}
    );
    const token = String(created.body.url).replace(`${FRONTEND}/pago/`, "");

    // No staff key, no role: the link itself is the credential.
    const { status, body } = await call(base, "GET", `/billing/invites/${token}?interval=year`);

    expect(status).toBe(200);
    expect(body).toEqual({ url: `https://checkout.fake/${clinicId}/YEAR` });
  });

  it("defaults to monthly and refuses an unknown interval", async () => {
    const base = await start();
    const token = await link(base);

    expect((await call(base, "GET", `/billing/invites/${token}`)).body).toEqual({
      url: `https://checkout.fake/${clinicId}/MONTH`
    });
    expect((await call(base, "GET", `/billing/invites/${token}?interval=weekly`)).status).toBe(422);
  });

  it("answers 404 for an unknown link without saying why", async () => {
    const base = await start();
    const { status, body } = await call(base, "GET", "/billing/invites/not-a-real-token");

    expect(status).toBe(404);
    expect(JSON.stringify(body)).not.toMatch(/clinic|Billing route/i);
  });

  it("is rate limited per link, so one link cannot open endless Stripe sessions", async () => {
    const base = await start({ inviteLimit: 3 });
    const statuses: number[] = [];

    for (let i = 0; i < 5; i += 1) {
      statuses.push((await call(base, "GET", "/billing/invites/guess-one")).status);
    }

    expect(statuses).toEqual([404, 404, 404, 429, 429]);
    // Another link is unaffected: behind the frontend every visitor shares one address.
    expect((await call(base, "GET", "/billing/invites/guess-two")).status).toBe(404);
  });
});

describe("GET /admin/clinics/:clinicId/billing", () => {
  it("shows an admin a clinic's billing even before the clinic is active", async () => {
    await db.clinic.update({ where: { id: clinicId }, data: { isActive: false } });
    await db.clinicBilling.create({ data: { clinicId, status: "PAST_DUE", interval: "MONTH" } });
    const base = await start();
    const { status, body } = await call(base, "GET", `/admin/clinics/${clinicId}/billing`, ADMIN);

    expect(status).toBe(200);
    expect(body).toMatchObject({ enabled: true, status: "PAST_DUE", interval: "MONTH" });
  });

  it("refuses anyone who is not a Voone admin, and answers 404 for an unknown clinic", async () => {
    const base = await start();

    expect((await call(base, "GET", `/admin/clinics/${clinicId}/billing`, OWNER)).status).toBe(403);
    expect((await call(base, "GET", "/admin/clinics/nope/billing", ADMIN)).status).toBe(404);
  });

  it("says nothing is due when billing is off", async () => {
    const base = await start({ billingOn: false });

    expect(
      (await call(base, "GET", `/admin/clinics/${clinicId}/billing`, ADMIN)).body
    ).toMatchObject({
      enabled: false,
      allowed: true
    });
  });
});

describe("GET /clinics/:slug/billing", () => {
  it("reports status and banner for the dashboard", async () => {
    await db.clinicBilling.create({
      data: {
        clinicId,
        status: "ACTIVE",
        interval: "YEAR",
        currentPeriodEnd: new Date("2027-12-01T00:00:00.000Z")
      }
    });
    const base = await start();
    const { status, body } = await call(base, "GET", `/clinics/${slug}/billing`);

    expect(status).toBe(200);
    expect(body).toMatchObject({
      enabled: true,
      status: "ACTIVE",
      interval: "YEAR",
      currentPeriodEnd: "2027-12-01T00:00:00.000Z",
      allowed: true,
      banner: { kind: "none" }
    });
  });

  it("says nothing is needed when billing is off", async () => {
    const base = await start({ billingOn: false });

    expect((await call(base, "GET", `/clinics/${slug}/billing`)).body).toMatchObject({
      enabled: false,
      allowed: true,
      banner: { kind: "none" }
    });
  });
});

describe("POST /clinics/:slug/billing/portal", () => {
  it("opens the portal for the owner", async () => {
    await db.clinicBilling.create({
      data: { clinicId, status: "ACTIVE", stripeCustomerId: "cus_7" }
    });
    const base = await start();

    expect(await call(base, "POST", `/clinics/${slug}/billing/portal`, OWNER)).toMatchObject({
      status: 200,
      body: { url: "https://portal.fake/cus_7" }
    });
  });

  it.each([
    ["a manager", MANAGER],
    ["an admin", { "x-voone-role": "voone_admin" }],
    ["no role", {}]
  ])("refuses %s", async (_label, headers) => {
    await db.clinicBilling.create({
      data: { clinicId, status: "ACTIVE", stripeCustomerId: "cus_7" }
    });
    const base = await start();

    expect((await call(base, "POST", `/clinics/${slug}/billing/portal`, headers)).status).toBe(403);
    expect(gateway.portals).toHaveLength(0);
  });

  it("answers 409 when the clinic has no subscription yet", async () => {
    const base = await start();

    expect((await call(base, "POST", `/clinics/${slug}/billing/portal`, OWNER)).status).toBe(409);
  });
});

describe("billing off", () => {
  it("answers 503 on every route that needs Stripe", async () => {
    const base = await start({ billingOn: false });

    expect(
      (await call(base, "POST", `/admin/clinics/${clinicId}/billing/invites`, ADMIN, {})).status
    ).toBe(503);
    expect((await call(base, "GET", "/billing/invites/x")).status).toBe(503);
    expect((await call(base, "POST", `/clinics/${slug}/billing/portal`, OWNER)).status).toBe(503);
  });
});

describe("the staff key", () => {
  it("is required on every route except the public link", async () => {
    const base = await start({ staffKey: "secret" });

    expect((await call(base, "GET", `/clinics/${slug}/billing`)).status).toBe(403);
    expect((await call(base, "POST", `/clinics/${slug}/billing/portal`, OWNER)).status).toBe(403);
    expect(
      (await call(base, "POST", `/admin/clinics/${clinicId}/billing/invites`, ADMIN, {})).status
    ).toBe(403);
    expect((await call(base, "GET", "/billing/invites/x")).status).toBe(404);
    expect(
      (await call(base, "GET", `/clinics/${slug}/billing`, { "x-voone-staff-key": "secret" }))
        .status
    ).toBe(200);
  });
});
