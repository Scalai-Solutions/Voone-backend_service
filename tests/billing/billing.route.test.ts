import { createHash } from "node:crypto";

import { PrismaClient } from "@prisma/client";
import express from "express";
import type { Server } from "node:http";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { errorHandler } from "../../src/common/middleware/error-handler";
import { findClinicBySlug } from "../../src/modules/clinics/clinic.service";
import { IntervalMismatchError } from "../../src/modules/billing/billing.errors";
import { BillingService } from "../../src/modules/billing/billing.service";
import { PrismaBillingGuard } from "../../src/modules/billing/billing.guard";
import { assertNotSandbox } from "../../src/modules/sandbox/sandbox.guard";
import { createBillingRouter } from "../../src/routes/v1/billing.route";
import { FakeGateway } from "./fake-gateway";

import { listenLoopback } from "../helpers/loopback";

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
  options: {
    billingOn?: boolean;
    staffKey?: string;
    inviteLimit?: number;
    priceLimit?: number;
  } = {}
): Promise<string> => {
  const { billingOn = true, staffKey, inviteLimit, priceLimit } = options;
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
      inviteRateLimit: inviteLimit,
      priceRateLimit: priceLimit
    })
  );
  app.use(errorHandler);

  // ::1, not 127.0.0.1: see tests/helpers/loopback.ts.
  const started = await listenLoopback(app);

  server = started.server;

  return `${started.origin}/api/v1`;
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

describe("PATCH /admin/clinics/:clinicId/billing/prices", () => {
  const path = () => `/admin/clinics/${clinicId}/billing/prices`;

  it("rejects non-admins", async () => {
    const base = await start();

    for (const headers of [OWNER, { "x-actor-role": "manager" }, {} as Record<string, string>]) {
      expect((await call(base, "PATCH", path(), headers, { monthlyCents: 3000 })).status).toBe(403);
    }
    expect(await db.clinicBilling.count({ where: { clinicId } })).toBe(0);
  });

  it("validates bounds and an empty body", async () => {
    const base = await start();

    for (const bad of [
      {},
      { monthlyCents: 99 },
      { monthlyCents: 1_000_001 },
      { yearlyCents: 12.5 },
      { yearlyCents: "3000" },
      { monthlyCents: 0 }
    ]) {
      const { status, body } = await call(base, "PATCH", path(), ADMIN, bad);

      expect(status).toBe(422);
      expect(body.code).toBe("INVALID_BODY");
    }
    expect(await db.clinicBilling.count({ where: { clinicId } })).toBe(0);
  });

  it("stores and clears amounts", async () => {
    const base = await start();
    const set = await call(base, "PATCH", path(), ADMIN, {
      monthlyCents: 3000,
      yearlyCents: 30000
    });

    expect(set.status).toBe(200);
    expect(set.body).toEqual({
      MONTH: { globalCents: 4900, customCents: 3000, effectiveCents: 3000 },
      YEAR: { globalCents: 49000, customCents: 30000, effectiveCents: 30000 }
    });

    // One field left alone, the other cleared back to the standard price.
    const cleared = await call(base, "PATCH", path(), ADMIN, { yearlyCents: null });

    expect(cleared.status).toBe(200);
    expect(cleared.body).toEqual({
      MONTH: { globalCents: 4900, customCents: 3000, effectiveCents: 3000 },
      YEAR: { globalCents: 49000, customCents: null, effectiveCents: 49000 }
    });
    expect(await db.clinicBilling.findUniqueOrThrow({ where: { clinicId } })).toMatchObject({
      customMonthlyCents: 3000,
      customYearlyCents: null
    });
  });

  it("answers 404 for a clinic that does not exist", async () => {
    const base = await start();
    const { status, body } = await call(
      base,
      "PATCH",
      "/admin/clinics/nope/billing/prices",
      ADMIN,
      { monthlyCents: 3000 }
    );

    expect(status).toBe(404);
    expect(body.code).toBe("CLINIC_NOT_FOUND");
  });

  it("on a sandbox clinic is blocked", async () => {
    await db.clinic.update({ where: { id: clinicId }, data: { isSandbox: true } });
    const base = await start();
    const { status, body } = await call(base, "PATCH", path(), ADMIN, { monthlyCents: 3000 });

    expect(status).toBe(403);
    expect(body.code).toBe("SANDBOX_ACTION_BLOCKED");
    expect(await db.clinicBilling.count({ where: { clinicId } })).toBe(0);
  });
});

describe("POST /admin/clinics/:clinicId/billing/prices/apply", () => {
  const path = () => `/admin/clinics/${clinicId}/billing/prices/apply`;

  it("calls the gateway once and returns ok", async () => {
    await db.clinicBilling.create({
      data: {
        clinicId,
        status: "ACTIVE",
        interval: "MONTH",
        stripeSubscriptionId: "sub_9",
        customMonthlyCents: 3000
      }
    });
    const base = await start();

    expect(await call(base, "POST", path(), ADMIN)).toMatchObject({
      status: 200,
      body: { ok: true }
    });
    expect(gateway.subscriptionPriceUpdates).toEqual([
      { subscriptionId: "sub_9", interval: "MONTH", amountCents: 3000 }
    ]);
  });

  it("refuses non-admins, unknown clinics and sandbox clinics without touching Stripe", async () => {
    const base = await start();

    expect((await call(base, "POST", path(), OWNER)).status).toBe(403);
    expect(
      (await call(base, "POST", "/admin/clinics/nope/billing/prices/apply", ADMIN)).status
    ).toBe(404);
    await db.clinic.update({ where: { id: clinicId }, data: { isSandbox: true } });
    expect((await call(base, "POST", path(), ADMIN)).status).toBe(403);
    expect(gateway.subscriptionPriceUpdates).toHaveLength(0);
  });

  it("answers 409 BILLING_INTERVAL_MISMATCH with the Spanish message when the live interval differs", async () => {
    await db.clinicBilling.create({
      data: { clinicId, status: "ACTIVE", interval: "MONTH", stripeSubscriptionId: "sub_9" }
    });
    gateway.updateSubscriptionPrice = async () => {
      throw new IntervalMismatchError();
    };
    const base = await start();
    const { status, body } = await call(base, "POST", path(), ADMIN);

    expect(status).toBe(409);
    expect(body.code).toBe("BILLING_INTERVAL_MISMATCH");
    expect(body.message).toMatch(/periodicidad/);
  });

  it("answers 409 when the clinic has no subscription", async () => {
    const base = await start();

    expect((await call(base, "POST", path(), ADMIN)).status).toBe(409);
    expect(gateway.subscriptionPriceUpdates).toHaveLength(0);
  });
});

describe("GET /admin/clinics/:clinicId/billing with prices and payments", () => {
  it("includes prices and payments", async () => {
    await db.clinicBilling.create({
      data: { clinicId, status: "ACTIVE", interval: "MONTH", customMonthlyCents: 3000 }
    });
    await db.clinicPayment.create({
      data: {
        clinicId,
        stripeInvoiceId: "in_route_1",
        invoiceNumber: "VOONE-0001",
        amountPaidCents: 3630,
        taxCents: 630,
        paidAt: new Date("2027-01-05T10:00:00.000Z"),
        hostedInvoiceUrl: "https://invoice.fake/1"
      }
    });
    const base = await start();
    const { status, body } = await call(base, "GET", `/admin/clinics/${clinicId}/billing`, ADMIN);

    expect(status).toBe(200);
    expect(body).toMatchObject({ enabled: true, status: "ACTIVE", interval: "MONTH" });
    expect(body.prices).toEqual({
      MONTH: { globalCents: 4900, customCents: 3000, effectiveCents: 3000 },
      YEAR: { globalCents: 49000, customCents: null, effectiveCents: 49000 }
    });
    expect(body.payments).toEqual([
      {
        invoiceNumber: "VOONE-0001",
        amountPaidCents: 3630,
        taxCents: 630,
        currency: "eur",
        paidAt: "2027-01-05T10:00:00.000Z",
        hostedInvoiceUrl: "https://invoice.fake/1"
      }
    ]);
  });

  it("leaves prices and payments out when billing is off", async () => {
    const base = await start({ billingOn: false });
    const { body } = await call(base, "GET", `/admin/clinics/${clinicId}/billing`, ADMIN);

    expect(body.enabled).toBe(false);
    expect(body).not.toHaveProperty("prices");
    expect(body).not.toHaveProperty("payments");
  });
});

describe("GET /billing/invites/:token/prices", () => {
  const link = async (base: string) =>
    String(
      (await call(base, "POST", `/admin/clinics/${clinicId}/billing/invites`, ADMIN, {})).body.url
    ).replace(`${FRONTEND}/pago/`, "");

  it("returns effective amounts and 404s for a bad token", async () => {
    await db.clinicBilling.create({ data: { clinicId, customMonthlyCents: 3000 } });
    const base = await start({ staffKey: "secret" });
    const created = await call(
      base,
      "POST",
      `/admin/clinics/${clinicId}/billing/invites`,
      { ...ADMIN, "x-voone-staff-key": "secret" },
      {}
    );
    const token = String(created.body.url).replace(`${FRONTEND}/pago/`, "");

    // No staff key, no role: the link itself is the credential, and it reveals only the amounts.
    const { status, body } = await call(base, "GET", `/billing/invites/${token}/prices`);

    expect(status).toBe(200);
    expect(body).toEqual({ MONTH: 3000, YEAR: 49000 });

    const missing = await call(base, "GET", "/billing/invites/not-a-real-token/prices");

    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe("BILLING_INVITE_NOT_FOUND");
    expect(JSON.stringify(missing.body)).not.toMatch(/clinic|Billing route/i);
  });

  it("answers 404 for a used or expired link", async () => {
    const base = await start();
    const token = await link(base);

    await db.billingInvite.updateMany({ where: { clinicId }, data: { usedAt: new Date() } });
    expect((await call(base, "GET", `/billing/invites/${token}/prices`)).status).toBe(404);

    await db.billingInvite.updateMany({
      where: { clinicId },
      data: { usedAt: null, expiresAt: new Date(Date.now() - DAY) }
    });
    expect((await call(base, "GET", `/billing/invites/${token}/prices`)).status).toBe(404);
  });

  it("is rate limited per link", async () => {
    const base = await start({ priceLimit: 2 });
    const statuses: number[] = [];

    for (let i = 0; i < 4; i += 1) {
      statuses.push((await call(base, "GET", "/billing/invites/guess-one/prices")).status);
    }

    expect(statuses).toEqual([404, 404, 429, 429]);
  });

  it("is not blocked when the checkout limit for the same link is used up", async () => {
    const base = await start({ inviteLimit: 1 });
    const checkout = () => call(base, "GET", "/billing/invites/guess-one?interval=month");

    expect((await checkout()).status).toBe(404);
    expect((await checkout()).status).toBe(429);

    expect((await call(base, "GET", "/billing/invites/guess-one/prices")).status).toBe(404);
  });

  it("allows far more than the ten checkout attempts by default", async () => {
    const base = await start();
    const statuses = new Set<number>();

    for (let i = 0; i < 15; i += 1) {
      statuses.add((await call(base, "GET", "/billing/invites/guess-one/prices")).status);
    }

    expect([...statuses]).toEqual([404]);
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

  it("answers 503 on the new admin routes", async () => {
    const base = await start({ billingOn: false });

    expect(
      (
        await call(base, "PATCH", `/admin/clinics/${clinicId}/billing/prices`, ADMIN, {
          monthlyCents: 3000
        })
      ).status
    ).toBe(503);
    expect(
      (await call(base, "POST", `/admin/clinics/${clinicId}/billing/prices/apply`, ADMIN)).status
    ).toBe(503);
    expect((await call(base, "GET", "/billing/invites/x/prices")).status).toBe(503);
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
