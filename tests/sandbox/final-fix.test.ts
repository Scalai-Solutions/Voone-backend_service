import { PrismaClient, type Clinic, type User } from "@prisma/client";
import express, { type Express } from "express";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { cleanScopeClinics, seedScopeClinics, type ScopeClinics } from "./scope-fixtures";

import { FakeGateway } from "../billing/fake-gateway";
import { closeServer, listenLoopback } from "../helpers/loopback";

/**
 * The final whole-branch review's four Important findings, each through the code a request
 * really reaches:
 *
 * 1. Billing never blocks or warns about a twin: nothing in a twin is billable, and a banner
 *    there would be a false statement about the real business.
 * 2. `/auth/password` (and the token password setup) refuse any request carrying the sandbox
 *    header: they change a REAL user, which a twin never has.
 * 3. The `/admin` scope refuses, for every caller, a request naming a clinic it cannot decode.
 * 4. The `/clinics/:slug` scope checks the headers for an inactive real clinic too.
 */
const KEY = vi.hoisted(() => "sandbox-final-fix-staff-key-0123456789");

vi.mock("../../src/config/env", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/config/env")>();

  return {
    ...original,
    config: {
      ...original.config,
      STAFF_API_KEY: KEY,
      EDGE_SHARED_SECRET: undefined,
      WALLET_SYNC_MODE: "inline",
      STRIPE_SECRET_KEY: undefined,
      STRIPE_WEBHOOK_SECRET: undefined
    }
  };
});

const { buildApp } = await import("../../src/app");
const { errorHandler } = await import("../../src/common/middleware/error-handler");
const { findClinicForStaff } = await import("../../src/modules/clinics/clinic.service");
const { hashPassword, verifyPassword, createPasswordSetupLink } =
  await import("../../src/modules/clinics/onboarding-credentials.service");
const { BillingService } = await import("../../src/modules/billing/billing.service");
const { PrismaBillingGuard } = await import("../../src/modules/billing/billing.guard");
const { BillingRequiredError } = await import("../../src/modules/billing/billing.errors");
const { assertNotSandbox } = await import("../../src/modules/sandbox/sandbox.guard");
const { createBillingRouter } = await import("../../src/routes/v1/billing.route");

const db = new PrismaClient();
const PREFIX = "sbx-final";
const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-12-10T12:00:00.000Z");
const PASSWORD = "Actual-Clave-2026";
const NEW_PASSWORD = "Nueva-Clave-2027";
const SCOPE_REFUSAL = "CLINIC_SCOPE_MISMATCH";
const SANDBOX_REFUSAL = "SANDBOX_ACTION_BLOCKED";

let c: ScopeClinics;
/** A real clinic whose subscription was canceled, and its twin. */
let canceled: Clinic;
let canceledTwin: Clinic;
/** A real clinic past due beyond its grace, and its twin. */
let pastDue: Clinic;
let pastDueTwin: Clinic;
let user: User;
let app: Express;

type Headers = Record<string, string>;

const request = async (
  target: Express,
  method: string,
  path: string,
  headers: Headers = {},
  body?: unknown
) => {
  const { server, origin } = await listenLoopback(target);

  try {
    const response = await fetch(`${origin}/api/v1${path}`, {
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
    await closeServer(server);
  }
};

const call = (method: string, path: string, headers: Headers = {}, body?: unknown) =>
  request(app, method, path, headers, body);

const STAFF: Headers = {
  "x-voone-staff-key": KEY,
  "x-actor-role": "owner",
  "x-voone-role": "OWNER"
};
const ADMIN: Headers = { "x-voone-staff-key": KEY, "x-actor-role": "voone_admin" };
const session = (clinicId: string, sandbox = false): Headers => ({
  ...STAFF,
  "x-voone-clinic-id": clinicId,
  ...(sandbox ? { "x-voone-sandbox": "1" } : {})
});

const makeClinic = (suffix: string, extra: { isActive?: boolean; sandboxOfId?: string } = {}) =>
  db.clinic.create({
    data: {
      slug: `${PREFIX}-${suffix}`,
      name: `Centro ${PREFIX} ${suffix}`,
      addressLine: "Calle Prueba 1",
      pincode: "08001",
      isActive: extra.isActive ?? true,
      isSandbox: extra.sandboxOfId !== undefined,
      sandboxOfId: extra.sandboxOfId ?? null
    }
  });

const cleanUsers = async () => {
  const users = await db.user.findMany({
    where: { email: { startsWith: `${PREFIX}-` } },
    select: { id: true }
  });
  const ids = users.map((u) => u.id);

  await db.passwordSetupToken.deleteMany({ where: { userId: { in: ids } } });
  await db.user.deleteMany({ where: { id: { in: ids } } });
};

beforeAll(async () => {
  await cleanUsers();
  await cleanScopeClinics(db, PREFIX);
  c = await seedScopeClinics(db, PREFIX);

  canceled = await makeClinic("canc");
  canceledTwin = await makeClinic("canc-twin", { isActive: false, sandboxOfId: canceled.id });
  pastDue = await makeClinic("pd");
  pastDueTwin = await makeClinic("pd-twin", { isActive: false, sandboxOfId: pastDue.id });

  await db.clinicBilling.create({ data: { clinicId: canceled.id, status: "CANCELED" } });
  await db.clinicBilling.create({
    data: {
      clinicId: pastDue.id,
      status: "PAST_DUE",
      pastDueSince: new Date(NOW.getTime() - 30 * DAY)
    }
  });
  // A twin never gets a billing row of its own; if one ever appeared, it must still not count.
  await db.clinicBilling.create({
    data: {
      clinicId: pastDueTwin.id,
      status: "PAST_DUE",
      pastDueSince: new Date(NOW.getTime() - 2 * DAY)
    }
  });

  user = await db.user.create({
    data: {
      clinicId: c.real.id,
      email: `${PREFIX}-owner@example.test`,
      role: "OWNER",
      passwordHash: hashPassword(PASSWORD)
    }
  });

  app = buildApp();
});

afterAll(async () => {
  await cleanUsers();
  // ClinicBilling rows cascade with their clinic.
  await cleanScopeClinics(db, PREFIX);
  await db.$disconnect();
});

describe("finding 1: billing never blocks or warns about a twin", () => {
  const guard = () => new PrismaBillingGuard(db, () => NOW);
  const NEUTRAL = {
    allowed: true,
    banner: { kind: "none" },
    status: "NONE",
    interval: null,
    currentPeriodEnd: null,
    billingStartsAt: null
  };

  it.each([
    ["an active clinic with no programme (template model)", () => c.twin],
    ["a CANCELED clinic", () => canceledTwin],
    ["a past-due clinic, the twin carrying a past-due row of its own", () => pastDueTwin]
  ])("lets the twin of %s operate and publish, with a neutral status", async (_label, twin) => {
    const g = guard();

    await expect(g.assertCanOperate(twin().id)).resolves.toBeUndefined();
    await expect(g.assertCanPublishFirstProgramme(twin().id)).resolves.toBeUndefined();
    expect(await g.statusFor(twin().id)).toEqual(NEUTRAL);
  });

  it("leaves the real clinics exactly as they were", async () => {
    const g = guard();

    await expect(g.assertCanOperate(c.real.id)).resolves.toBeUndefined();
    await expect(g.assertCanOperate(canceled.id)).rejects.toBeInstanceOf(BillingRequiredError);
    await expect(g.assertCanOperate(pastDue.id)).rejects.toBeInstanceOf(BillingRequiredError);
    expect((await g.statusFor(pastDue.id)).banner.kind).toBe("payment_required");
    // A draft real clinic still needs payment before its first programme.
    await expect(g.assertCanPublishFirstProgramme(c.draft.id)).rejects.toBeInstanceOf(
      BillingRequiredError
    );
  });

  it("answers the twin's billing status read with the neutral view, billing on", async () => {
    const g = guard();
    const billingApp = express();

    billingApp.use(express.json());
    billingApp.use(
      "/api/v1",
      createBillingRouter({
        service: new BillingService(db, new FakeGateway(), g, {
          frontendUrl: "https://app.voone.test"
        }),
        guard: g,
        // What routes/v1/index.ts wires: the staff resolver, which finds a twin.
        findClinic: (slug) => findClinicForStaff(db, slug),
        clinicExists: async (id) => (await db.clinic.count({ where: { id } })) > 0,
        assertNotSandbox: (id) => assertNotSandbox(db, id),
        failClosed: false
      })
    );
    billingApp.use(errorHandler);

    for (const twin of [c.twin, canceledTwin, pastDueTwin]) {
      const res = await request(billingApp, "GET", `/clinics/${twin.slug}/billing`, STAFF);

      expect(res.status, twin.slug).toBe(200);
      expect(res.body, twin.slug).toEqual({ enabled: true, ...NEUTRAL });
    }

    const real = await request(billingApp, "GET", `/clinics/${canceled.slug}/billing`, STAFF);

    expect(real.body?.status).toBe("CANCELED");
    expect(real.body?.allowed).toBe(false);
  });
});

describe("finding 2: routes that change a real user refuse the sandbox header", () => {
  const hash = async () =>
    (await db.user.findUniqueOrThrow({ where: { id: user.id } })).passwordHash;
  const change = (headers: Headers) =>
    call(
      "POST",
      "/auth/password",
      { ...headers, "x-voone-user-id": user.id },
      {
        currentPassword: PASSWORD,
        newPassword: NEW_PASSWORD,
        confirmPassword: NEW_PASSWORD
      }
    );

  it.each([
    ["1", "1"],
    ["0", "0"],
    ["empty", ""]
  ])("refuses POST /auth/password with x-voone-sandbox = %s, changing nothing", async (_l, v) => {
    const before = await hash();
    const res = await change({ ...session(c.real.id), "x-voone-sandbox": v });

    expect(res.status).toBe(403);
    expect(res.body?.code).toBe(SANDBOX_REFUSAL);
    expect(await hash()).toBe(before);
  });

  it("refuses POST /auth/password-setup/:token with the sandbox header, changing nothing", async () => {
    const link = await createPasswordSetupLink(db, user.id);
    const before = await hash();
    const res = await call(
      "POST",
      `/auth/password-setup/${link.token}`,
      { "x-voone-sandbox": "1" },
      { password: NEW_PASSWORD, confirmPassword: NEW_PASSWORD }
    );

    expect(res.status).toBe(403);
    expect(res.body?.code).toBe(SANDBOX_REFUSAL);
    expect(await hash()).toBe(before);
    expect(
      (await db.passwordSetupToken.findUniqueOrThrow({ where: { id: link.token } })).usedAt
    ).toBeNull();
    await db.passwordSetupToken.deleteMany({ where: { userId: user.id } });
  });

  it("still changes the password without the header", async () => {
    const res = await change(session(c.real.id));

    expect(res.status).toBe(200);
    expect(verifyPassword(NEW_PASSWORD, await hash())).toBe(true);
  });
});

describe("finding 3: the /admin scope refuses a clinic it cannot decode, for every caller", () => {
  const callers: Array<[string, () => Headers]> = [
    ["the admin portal", () => ADMIN],
    ["a clinic session", () => session(c.real.id)],
    ["staff with no scope headers", () => STAFF],
    ["the sandbox session", () => session(c.twin.id, true)],
    [
      "the sandbox session claiming the admin role",
      () => ({
        ...session(c.twin.id, true),
        "x-actor-role": "voone_admin"
      })
    ]
  ];
  const paths = () => [
    "/admin/clinics/%zz/onboarding/perk-values",
    "/admin/clinics/%E0%A4%A/onboarding/perk-values",
    "/admin/notifications/clinics/%E0%A4%A",
    "/admin/notifications/clinics/%zz",
    "/admin/change-requests?clinicId=%zz",
    `/admin/change-requests?clinicId=${c.real.id}&clinicId=%E0%A4%A`,
    `/admin/clinics/${c.real.id}/onboarding/perk-values?clinicId=%zz`,
    `/admin/clinics/${c.twin.id}/onboarding/perk-values?clinicId=%zz`,
    `/admin/clinics/%zz/onboarding/perk-values?clinicId=${c.real.id}`,
    `/admin/notifications/clinics/${c.real.id}/clinics/%zz`
  ];

  it.each(callers)("refuses every malformed name to %s", async (_label, headers) => {
    for (const path of paths()) {
      const res = await call("GET", path, headers());

      expect(res.status, `${path} ${JSON.stringify(res.body)}`).toBe(403);
      expect(res.body?.code, path).toBe(SCOPE_REFUSAL);
    }
  });

  it.each(callers)("changes nothing on a malformed write from %s", async (_label, headers) => {
    const before = await db.clinic.findUniqueOrThrow({ where: { id: c.real.id } });

    for (const path of [
      `/admin/clinics/${c.real.id}?clinicId=%zz`,
      `/admin/clinics/${c.real.id}?clinicId%5B%5D=%zz`
    ]) {
      const res = await call("PATCH", path, headers(), { name: "Cambiado" });

      expect(res.status, `${path} ${JSON.stringify(res.body)}`).toBe(403);
      expect(res.body?.code).toBe(SCOPE_REFUSAL);
    }

    expect(await db.clinic.findUniqueOrThrow({ where: { id: c.real.id } })).toEqual(before);
  });

  it("answers well-formed requests exactly as before", async () => {
    expect(
      (await call("GET", `/admin/clinics/${c.real.id}/onboarding/perk-values`, ADMIN)).status
    ).toBe(200);
    expect(
      (await call("GET", `/admin/clinics/${c.real.id}/onboarding/perk-values`, session(c.real.id)))
        .status
    ).toBe(200);
    expect(
      (
        await call(
          "GET",
          `/admin/clinics/${c.twin.id}/onboarding/perk-values`,
          session(c.twin.id, true)
        )
      ).status
    ).toBe(200);
    expect((await call("GET", `/admin/change-requests?clinicId=${c.real.id}`, ADMIN)).status).toBe(
      200
    );
    // An encoded but well-formed id still decodes to the clinic it names.
    expect(
      (
        await call(
          "GET",
          `/admin/notifications/clinics/${encodeURIComponent(c.real.id)}`,
          session(c.real.id)
        )
      ).status
    ).toBe(200);
  });
});

describe("finding 4: the /clinics/:slug scope checks an inactive real clinic too", () => {
  it("refuses a sandbox session addressing an inactive real clinic, by slug and by id", async () => {
    for (const key of [c.draft.slug, c.draft.id]) {
      const res = await call("GET", `/clinics/${key}/treatments`, session(c.twin.id, true));

      expect(res.status, key).toBe(403);
      expect(res.body?.code).toBe(SCOPE_REFUSAL);
    }
  });

  it("refuses another clinic's session addressing an inactive real clinic", async () => {
    const res = await call("GET", `/clinics/${c.draft.slug}/treatments`, session(c.real.id));

    expect(res.status).toBe(403);
    expect(res.body?.code).toBe(SCOPE_REFUSAL);
  });

  it("answers the inactive clinic's own session, or no headers, as the route always did", async () => {
    for (const key of [c.draft.slug, c.draft.id]) {
      for (const headers of [session(c.draft.id), STAFF]) {
        const res = await call("GET", `/clinics/${key}/treatments`, headers);

        expect(res.status, key).toBe(404);
        expect(res.body?.code).toBe("CLINIC_NOT_FOUND");
      }
    }
  });
});
