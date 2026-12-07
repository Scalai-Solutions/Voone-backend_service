import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

import {
  AutomationEvent,
  PointsTransactionKind,
  PrismaClient,
  VisitKind,
  type Member
} from "@prisma/client";
import express, { type Express } from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { cleanScopeClinics, seedScopeClinics, type ScopeClinics } from "./scope-fixtures";
import { FakeGateway } from "../billing/fake-gateway";

/**
 * Task 5, design guard 5: a sandbox never reaches a real person and never creates something that
 * leaves the clinic. Most cases go through the REAL app (buildApp), so they prove the guard is
 * wired in routes/v1/index.ts and not only that a handler works when a test mounts it. Every
 * refusal has a real-clinic control beside it, so a 403 here cannot be an accident of the setup.
 *
 * Mail: SendGrid is reached with `fetch` (members.route, onboarding-credentials, the change-request
 * mailer). `fetch` is spied with passthrough for everything else (the test calls the app with it),
 * and a call to api.sendgrid.com is recorded and answered 202 instead of leaving the machine.
 */
const KEY = vi.hoisted(() => "sandbox-contain-test-staff-key-0123456789");
const SECRET = vi.hoisted(
  () => process.env.CARD_REDEMPTION_SECRET ?? "test-only-redemption-secret-0123456789"
);

vi.mock("../../src/config/env", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/config/env")>();

  return {
    ...original,
    config: {
      ...original.config,
      STAFF_API_KEY: KEY,
      EDGE_SHARED_SECRET: undefined,
      CARD_REDEMPTION_SECRET: SECRET,
      WALLET_SYNC_MODE: "inline",
      // Configured on purpose: the only thing between a handler and a real send must be the guard.
      SENDGRID_API_KEY: "SG.contain-test-never-sent",
      SENDGRID_FROM_EMAIL: "noreply@contain.test",
      VOONE_SUPPORT_EMAIL: "support@contain.test"
    }
  };
});

// Apple alone, with the throwaway signing chain and no push channel, as the evidence suite does:
// the real composition would also register Google and call its API.
vi.mock("../../src/wallet/wallet.composition", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/wallet/wallet.composition")>();
  const { WalletProviderRegistry } =
    await import("../../src/wallet/engine/wallet-provider.registry");
  const { FakeRefreshChannel } = await import("../../src/wallet/engine/fake-refresh-channel");
  const { PrismaPassDeviceRepository } =
    await import("../../src/wallet/prisma-pass-device.repository");
  const { PrismaWalletSyncRepository } =
    await import("../../src/wallet/prisma-wallet-sync.repository");
  const { createAppleWalletProvider } =
    await import("../../src/wallet/providers/apple/apple-wallet.provider");

  return {
    ...actual,
    buildWalletRegistry: (prisma: import("@prisma/client").PrismaClient) => {
      const registry = new WalletProviderRegistry();

      registry.register(
        createAppleWalletProvider(
          new PrismaWalletSyncRepository(prisma),
          new FakeRefreshChannel(),
          new PrismaPassDeviceRepository(prisma),
          "https://wallet.example.test/api"
        )
      );

      return registry;
    }
  };
});

const { buildApp } = await import("../../src/app");
const { errorHandler } = await import("../../src/common/middleware/error-handler");
const { createBillingRouter } = await import("../../src/routes/v1/billing.route");
const { BillingService } = await import("../../src/modules/billing/billing.service");
const { PrismaBillingGuard } = await import("../../src/modules/billing/billing.guard");
const { createPasswordSetupLink } =
  await import("../../src/modules/clinics/onboarding-credentials.service");
const { SandboxSilencedNotifier } =
  await import("../../src/modules/change-requests/sandbox-silenced.notifier");
const { findClinicForStaff } = await import("../../src/modules/clinics/clinic.service");
const { assertNotSandbox, isSandboxClinic } =
  await import("../../src/modules/sandbox/sandbox.guard");
const { SandboxBlockedError } = await import("../../src/modules/sandbox/sandbox.errors");
const { ReviewRequestNotifier } =
  await import("../../src/modules/notifications/automations/triggers/review-request.trigger");
const { NotificationDispatcher } =
  await import("../../src/modules/notifications/automations/dispatcher");
const { NotificationService } =
  await import("../../src/modules/notifications/notification.service");
const { PointsService } = await import("../../src/modules/points/points.service");
const { PrismaPointsLedgerRepository, PrismaMemberPointsCache } =
  await import("../../src/modules/points/prisma-points-ledger.repository");

const db = new PrismaClient();
const PREFIX = "sbx-contain";
const BLOCKED = "SANDBOX_ACTION_BLOCKED";
let c: ScopeClinics;
let realMember: Member;
let twinMember: Member;
let app: Express;
let counter = 0;

type Headers = Record<string, string>;

/** Every body the spy saw going to SendGrid. */
const sendgrid: string[] = [];
const realFetch = globalThis.fetch;

const send = async (
  base: string,
  method: string,
  path: string,
  headers: Headers = {},
  body?: unknown
) => {
  const response = await fetch(`${base}/api/v1${path}`, {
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
};

const urlOf = (server: Server): string =>
  `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

/** One request to the real app, on a server that lives for that request. */
const call = async (method: string, path: string, headers: Headers = {}, body?: unknown) => {
  const server = app.listen(0);

  try {
    return await send(urlOf(server), method, path, headers, body);
  } finally {
    server.close();
  }
};

const STAFF: Headers = {
  "x-voone-staff-key": KEY,
  "x-actor-role": "owner",
  "x-actor": "owner@contain.test",
  "x-voone-role": "OWNER"
};
const session = (clinicId: string, sandbox = false): Headers => ({
  ...STAFF,
  "x-voone-clinic-id": clinicId,
  ...(sandbox ? { "x-voone-sandbox": "1" } : {})
});
const ADMIN: Headers = { "x-voone-staff-key": KEY, "x-actor-role": "voone_admin" };

const clean = async () => {
  const clinics = await db.clinic.findMany({
    where: { slug: { startsWith: `${PREFIX}-` } },
    select: { id: true }
  });
  const ids = clinics.map((clinic) => clinic.id);

  if (ids.length > 0) {
    const where = { clinicId: { in: ids } };
    const members = await db.member.findMany({ where, select: { id: true } });
    const memberIds = members.map((member) => member.id);
    const serials = (
      await db.walletObject.findMany({
        where: { memberId: { in: memberIds } },
        select: { externalObjectId: true }
      })
    ).map((object) => object.externalObjectId);

    await db.passDeviceRegistration.deleteMany({ where: { serialNumber: { in: serials } } });
    await db.applePassCredential.deleteMany({ where: { serialNumber: { in: serials } } });
    await db.walletObject.deleteMany({ where: { memberId: { in: memberIds } } });
    await db.catalogItem.deleteMany({ where });
    await db.walletClass.deleteMany({ where: { clinicTemplate: { clinicId: { in: ids } } } });
    await db.notificationDelivery.deleteMany({ where: { memberId: { in: memberIds } } });
    await db.notificationAuditLog.deleteMany({ where });
    await db.notification.deleteMany({ where });
    await db.paidVisit.deleteMany({ where });
    await db.changeRequestMessage.deleteMany({ where: { request: { clinicId: { in: ids } } } });
    await db.changeRequest.deleteMany({ where });
    await db.billingInvite.deleteMany({ where });
    await db.clinicBilling.deleteMany({ where });
    await db.passwordSetupToken.deleteMany({ where: { user: { clinicId: { in: ids } } } });
    await db.user.deleteMany({ where });
  }

  await cleanScopeClinics(db, PREFIX);
};

beforeAll(async () => {
  await clean();
  c = await seedScopeClinics(db, PREFIX);
  const member = (clinicId: string, name: string) =>
    db.member.create({
      data: {
        clinicId,
        name,
        email: `${name.toLowerCase().replace(/\s/g, ".")}@contain.test`,
        consentMarketing: true,
        consentSource: "staff_entry"
      }
    });

  realMember = await member(c.real.id, "Real Persona");
  twinMember = await member(c.twin.id, "Prueba Persona");
  app = buildApp();
});

afterAll(async () => {
  await clean();
  await db.$disconnect();
});

// restoreMocks (vitest.config) undoes a spy after every test, so it is installed before each.
beforeEach(() => {
  sendgrid.length = 0;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

    if (url.includes("api.sendgrid.com")) {
      sendgrid.push(String(init?.body ?? ""));

      return new Response(null, { status: 202 });
    }

    return realFetch(input, init);
  });
});

describe("the guard", () => {
  it("throws for a sandbox, passes a real clinic, and leaves a missing clinic to its caller", async () => {
    await expect(assertNotSandbox(db, c.twin.id)).rejects.toBeInstanceOf(SandboxBlockedError);
    await expect(assertNotSandbox(db, c.activeTwin.id)).rejects.toBeInstanceOf(SandboxBlockedError);
    await expect(assertNotSandbox(db, c.real.id)).resolves.toBeUndefined();
    await expect(assertNotSandbox(db, c.draft.id)).resolves.toBeUndefined();
    await expect(assertNotSandbox(db, "00000000-0000-0000-0000-000000000000")).resolves.toBe(
      undefined
    );
    expect(await isSandboxClinic(db, c.twin.id)).toBe(true);
    expect(await isSandboxClinic(db, c.real.id)).toBe(false);
    expect(await isSandboxClinic(db, "00000000-0000-0000-0000-000000000000")).toBe(false);
  });
});

describe("refused in a sandbox: nothing written, no mail", () => {
  const ticket = () => ({
    type: "OTHER",
    title: `Una duda ${++counter}`,
    reason: "Necesito ayuda con esto."
  });

  it("creating a change request", async () => {
    const refused = await call(
      "POST",
      `/clinics/${c.twin.slug}/change-requests`,
      session(c.twin.id, true),
      ticket()
    );

    expect(refused.status).toBe(403);
    expect(refused.body?.code).toBe(BLOCKED);
    expect(await db.changeRequest.count({ where: { clinicId: c.twin.id } })).toBe(0);
    expect(sendgrid).toHaveLength(0);

    const control = await call(
      "POST",
      `/clinics/${c.real.slug}/change-requests`,
      session(c.real.id),
      ticket()
    );

    expect(control.status).toBe(201);
    expect(await db.changeRequest.count({ where: { clinicId: c.real.id } })).toBe(1);
    // The real ticket's mail is sent in the background: wait for it here, so it cannot land in the
    // next test's (freshly emptied) spy and read as a sandbox mail on a loaded machine.
    await vi.waitFor(() => expect(sendgrid.length).toBeGreaterThan(0));
  });

  it("creating a team user sends no setup mail and writes no user or token", async () => {
    const refused = await call("POST", `/clinics/${c.twin.id}/users`, session(c.twin.id, true), {
      email: "nuevo@contain.test",
      permissions: []
    });

    expect(refused.status).toBe(403);
    expect(refused.body?.code).toBe(BLOCKED);
    expect(await db.user.count({ where: { clinicId: c.twin.id } })).toBe(0);
    expect(sendgrid).toHaveLength(0);

    const control = await call("POST", `/clinics/${c.real.id}/users`, session(c.real.id), {
      email: "control-team@contain.test",
      permissions: []
    });

    expect(control.status).toBe(201);
    expect(control.body?.emailSent).toBe(true);
    expect(sendgrid).toHaveLength(1);
  });

  it("sharing onboarding credentials for a sandbox", async () => {
    // Even a twin that somehow had a user must not be mailed or get a setup token.
    const stray = await db.user.create({
      data: { clinicId: c.twin.id, email: "stray-owner@contain.test", role: "OWNER" }
    });
    const refused = await call("POST", `/admin/clinics/${c.twin.id}/credentials/share`, ADMIN);

    expect(refused.status).toBe(403);
    expect(refused.body?.code).toBe(BLOCKED);
    expect(await db.passwordSetupToken.count({ where: { userId: stray.id } })).toBe(0);
    expect(sendgrid).toHaveLength(0);

    // The same rule where the token is written, so a future caller cannot bypass the route.
    await expect(createPasswordSetupLink(db, stray.id)).rejects.toBeInstanceOf(SandboxBlockedError);
    expect(await db.passwordSetupToken.count({ where: { userId: stray.id } })).toBe(0);

    await db.user.delete({ where: { id: stray.id } });
  });

  it("a real clinic's user still gets a setup link from the service", async () => {
    const user = await db.user.create({
      data: { clinicId: c.real.id, email: "real-owner@contain.test", role: "OWNER" }
    });

    expect((await createPasswordSetupLink(db, user.id)).url).toContain("/set-password/");
    expect(await db.passwordSetupToken.count({ where: { userId: user.id } })).toBe(1);
  });

  it("a PATCH that sets a billing field, whole request refused", async () => {
    const refused = await call("PATCH", `/admin/clinics/${c.twin.id}`, ADMIN, {
      name: "Nombre nuevo",
      billingName: "Facturación SL"
    });

    expect(refused.status).toBe(403);
    expect(refused.body?.code).toBe(BLOCKED);

    const after = await db.clinic.findUniqueOrThrow({ where: { id: c.twin.id } });

    expect(after.billingName).toBeNull();
    expect(after.name).not.toBe("Nombre nuevo");

    // The control: a real clinic still saves its billing details.
    const control = await call("PATCH", `/admin/clinics/${c.real.id}`, session(c.real.id), {
      billingName: "Facturación Real SL"
    });

    expect(control.status).toBe(200);
    expect((await db.clinic.findUniqueOrThrow({ where: { id: c.real.id } })).billingName).toBe(
      "Facturación Real SL"
    );
  });
});

describe("allowed in a sandbox: the centre-info save without a billing field", () => {
  it("still saves the name and contact of a twin", async () => {
    const response = await call("PATCH", `/admin/clinics/${c.twin.id}`, session(c.twin.id, true), {
      contactPhone: "+34600000000"
    });

    expect(response.status).toBe(200);
    expect((await db.clinic.findUniqueOrThrow({ where: { id: c.twin.id } })).contactPhone).toBe(
      "+34600000000"
    );
  });
});

describe("billing fields on a twin's PATCH: only a real change is refused", () => {
  const patchTwin = (body: unknown) =>
    call("PATCH", `/admin/clinics/${c.twin.id}`, session(c.twin.id, true), body);
  const twinRow = () => db.clinic.findUniqueOrThrow({ where: { id: c.twin.id } });

  it("accepts empty strings and nulls for every billing field", async () => {
    const empty = await patchTwin({
      billingName: "",
      billingTaxId: "",
      billingEmail: "",
      billingAddressLine: "",
      billingPostalCode: ""
    });
    const nulls = await patchTwin({
      name: "Centro prueba",
      billingName: null,
      billingTaxId: null,
      billingEmail: null,
      billingAddressLine: null,
      billingPostalCode: null
    });

    expect(empty.status).toBe(200);
    expect(nulls.status).toBe(200);
    expect((await twinRow()).name).toBe("Centro prueba");
  });

  it("accepts a value equal to the one already stored", async () => {
    await db.clinic.update({ where: { id: c.twin.id }, data: { billingName: "Igual SL" } });

    expect((await patchTwin({ billingName: "Igual SL", billingEmail: "" })).status).toBe(200);
  });

  it("refuses a non-empty value that differs, and saves nothing sent with it", async () => {
    const before = await twinRow();
    const refused = await patchTwin({ billingEmail: "factura@contain.test", name: "Otro nombre" });

    expect(refused.status).toBe(403);
    expect(refused.body?.code).toBe(BLOCKED);

    const changed = await patchTwin({ billingName: "Distinto SL" });

    expect(changed.status).toBe(403);

    const after = await twinRow();

    expect(after.billingEmail).toBe(before.billingEmail);
    expect(after.billingName).toBe(before.billingName);
    expect(after.name).toBe(before.name);
  });

  it("leaves a real clinic exactly as before (null is still an invalid body there)", async () => {
    const response = await call("PATCH", `/admin/clinics/${c.real.id}`, session(c.real.id), {
      billingName: null
    });

    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.status).toBeLessThan(500);
  });
});

describe("change requests in a sandbox: an auto-approved edit works, a ticket to Voone does not", () => {
  const snapshot = async () => ({
    treatments: await db.clinicTreatment.count({ where: { clinicId: c.real.id } }),
    bonos: await db.bonoPlan.count({ where: { clinicId: c.real.id } }),
    tickets: await db.changeRequest.count({ where: { clinicId: c.real.id } })
  });
  /** The notifier is fire-and-forget: give a mail that would be sent time to be seen. */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 200));
  const file = (clinicId: string, slug: string, sandbox: boolean, body: unknown) =>
    call("POST", `/clinics/${slug}/change-requests`, session(clinicId, sandbox), body);

  it("applies a treatment edit to the twin's data, writes the twin's ticket, mails nobody", async () => {
    const before = await snapshot();
    const created = await file(c.twin.id, c.twin.slug, true, {
      type: "SERVICE_ADD",
      title: `Alta ${++counter}`,
      reason: "Probar el alta de un tratamiento.",
      proposed: { name: "Tratamiento prueba", priceEuro: 12 }
    });

    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ status: "RESOLVED", autoApproved: true });
    expect(
      await db.clinicTreatment.count({
        where: { clinicId: c.twin.id, name: "Tratamiento prueba" }
      })
    ).toBe(1);
    expect(
      await db.changeRequest.count({ where: { clinicId: c.twin.id, id: String(created.body?.id) } })
    ).toBe(1);
    await settle();
    expect(sendgrid).toHaveLength(0);
    expect(await snapshot()).toEqual(before);

    // Voone's inbox never lists it (Task 1 filters sandboxes out of the admin list).
    const inbox = await call("GET", "/admin/change-requests?limit=50", ADMIN);
    const ids = ((inbox.body?.items ?? []) as Array<{ id: string }>).map((item) => item.id);

    expect(inbox.status).toBe(200);
    expect(ids).not.toContain(String(created.body?.id));
  });

  it("applies a bono edit to the twin's plans", async () => {
    const before = await snapshot();
    const created = await file(c.twin.id, c.twin.slug, true, {
      type: "BONO",
      title: `Bono ${++counter}`,
      reason: "Probar el alta de un bono.",
      proposed: { action: "add", name: "Bono prueba", priceEuro: 100, totalSessions: 4 }
    });

    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ status: "RESOLVED", autoApproved: true });
    expect(await db.bonoPlan.count({ where: { clinicId: c.twin.id, name: "Bono prueba" } })).toBe(
      1
    );
    await settle();
    expect(sendgrid).toHaveLength(0);
    expect(await snapshot()).toEqual(before);
  });

  it("refuses a ticket that waits for Voone, writing nothing", async () => {
    const before = await db.changeRequest.count({ where: { clinicId: c.twin.id } });

    for (const body of [
      { type: "OTHER", title: "Duda", reason: "Necesito ayuda con esto." },
      { type: "LEVEL", title: "Nivel", reason: "Quiero cambiar un nivel del programa." }
    ]) {
      const refused = await file(c.twin.id, c.twin.slug, true, body);

      expect(refused.status).toBe(403);
      expect(refused.body?.code).toBe(BLOCKED);
    }

    expect(await db.changeRequest.count({ where: { clinicId: c.twin.id } })).toBe(before);
    await settle();
    expect(sendgrid).toHaveLength(0);
  });

  it("behaves as before for a real clinic: an edit applies, a ticket is filed and mailed", async () => {
    const edit = await file(c.real.id, c.real.slug, false, {
      type: "SERVICE_ADD",
      title: `Alta ${++counter}`,
      reason: "Alta de un tratamiento real.",
      proposed: { name: "Tratamiento real", priceEuro: 20 }
    });

    expect(edit.status).toBe(201);
    expect(edit.body).toMatchObject({ status: "RESOLVED", autoApproved: true });
    expect(sendgrid).toHaveLength(0);

    const ticket = await file(c.real.id, c.real.slug, false, {
      type: "OTHER",
      title: `Duda ${++counter}`,
      reason: "Necesito ayuda con esto."
    });

    expect(ticket.status).toBe(201);
    // The notifier runs in the background in the real wiring, so the mail lands a moment later.
    await vi.waitFor(() => expect(sendgrid.length).toBeGreaterThan(0));
  });

  it("the notifier is silent for a twin's ticket and passes a real clinic's through", async () => {
    const inner = {
      onCreated: vi.fn(async () => undefined),
      onOwnerReply: vi.fn(async () => undefined),
      onAdminReply: vi.fn(async () => undefined),
      onStatusChanged: vi.fn(async () => undefined)
    };
    const notifier = new SandboxSilencedNotifier(db, inner);
    const ticket = (clinicId: string) => ({ clinicId }) as never;
    const message = {} as never;

    for (const clinicId of [c.twin.id, c.activeTwin.id]) {
      await notifier.onCreated(ticket(clinicId));
      await notifier.onOwnerReply(ticket(clinicId), message, undefined);
      await notifier.onAdminReply(ticket(clinicId), message);
      await notifier.onStatusChanged(ticket(clinicId), "OPEN", "VOONE");
    }

    expect(inner.onCreated).not.toHaveBeenCalled();
    expect(inner.onOwnerReply).not.toHaveBeenCalled();
    expect(inner.onAdminReply).not.toHaveBeenCalled();
    expect(inner.onStatusChanged).not.toHaveBeenCalled();

    await notifier.onCreated(ticket(c.real.id));
    await notifier.onOwnerReply(ticket(c.real.id), message, undefined);
    await notifier.onAdminReply(ticket(c.real.id), message);
    await notifier.onStatusChanged(ticket(c.real.id), "OPEN", "VOONE");

    expect(inner.onCreated).toHaveBeenCalledTimes(1);
    expect(inner.onOwnerReply).toHaveBeenCalledTimes(1);
    expect(inner.onAdminReply).toHaveBeenCalledTimes(1);
    expect(inner.onStatusChanged).toHaveBeenCalledTimes(1);
  });
});

describe("billing: no Stripe call, nothing written, for a sandbox", () => {
  const gateway = new FakeGateway();
  let billingServer: Server;
  let base: string;

  beforeAll(async () => {
    const guard = new PrismaBillingGuard(db);
    const service = new BillingService(db, gateway, guard, { frontendUrl: "https://app.test" });
    const router = express();

    router.use(express.json());
    router.use(
      "/api/v1",
      createBillingRouter({
        service,
        guard,
        findClinic: (slug) => findClinicForStaff(db, slug),
        clinicExists: async (id) => (await db.clinic.count({ where: { id } })) > 0,
        assertNotSandbox: (id) => assertNotSandbox(db, id),
        staffKey: KEY,
        failClosed: false
      })
    );
    router.use(errorHandler);

    billingServer = await new Promise<Server>((resolve) => {
      const listening = router.listen(0, "127.0.0.1", () => resolve(listening));
    });
    base = urlOf(billingServer);
    // A twin that already holds a Stripe customer id: without the guard the portal would be opened.
    await db.clinicBilling.create({
      data: { clinicId: c.twin.id, stripeCustomerId: "cus_twin_contain" }
    });
    await db.clinicBilling.create({
      data: { clinicId: c.real.id, stripeCustomerId: "cus_real_contain" }
    });
  });

  afterAll(async () => {
    await new Promise((resolve) => billingServer.close(resolve));
  });

  const OWNER = { "x-voone-staff-key": KEY, "x-voone-role": "owner" };

  it("the portal", async () => {
    const refused = await send(base, "POST", `/clinics/${c.twin.slug}/billing/portal`, OWNER);

    expect(refused.status).toBe(403);
    expect(refused.body?.code).toBe(BLOCKED);
    expect(gateway.portals).toHaveLength(0);

    const control = await send(base, "POST", `/clinics/${c.real.slug}/billing/portal`, OWNER);

    expect(control.status).toBe(200);
    expect(gateway.portals).toHaveLength(1);
  });

  it("a payment-link invite", async () => {
    const refused = await send(
      base,
      "POST",
      `/admin/clinics/${c.twin.id}/billing/invites`,
      ADMIN,
      {}
    );

    expect(refused.status).toBe(403);
    expect(refused.body?.code).toBe(BLOCKED);
    expect(await db.billingInvite.count({ where: { clinicId: c.twin.id } })).toBe(0);

    const control = await send(
      base,
      "POST",
      `/admin/clinics/${c.real.id}/billing/invites`,
      ADMIN,
      {}
    );

    expect(control.status).toBe(201);
  });

  it("the billing start date", async () => {
    const refused = await send(base, "PATCH", `/admin/clinics/${c.twin.id}/billing`, ADMIN, {
      billingStartsAt: "2027-01-01T00:00:00.000Z"
    });

    expect(refused.status).toBe(403);
    expect(
      (await db.clinicBilling.findUniqueOrThrow({ where: { clinicId: c.twin.id } })).billingStartsAt
    ).toBeNull();

    const control = await send(base, "PATCH", `/admin/clinics/${c.real.id}/billing`, ADMIN, {
      billingStartsAt: "2027-01-01T00:00:00.000Z"
    });

    expect(control.status).toBe(200);
  });

  it("reading the status of a twin stays allowed", async () => {
    const response = await send(base, "GET", `/admin/clinics/${c.twin.id}/billing`, ADMIN);

    expect(response.status).toBe(200);
  });

  it("a missing clinic is still a 404, not a sandbox refusal", async () => {
    const response = await send(
      base,
      "POST",
      `/admin/clinics/00000000-0000-0000-0000-000000000000/billing/invites`,
      ADMIN,
      {}
    );

    expect(response.status).toBe(404);
  });
});

describe("contained in a sandbox: allowed but silent", () => {
  it("the pass-link email is skipped and the pass link comes back for the screen", async () => {
    const contained = await call(
      "POST",
      `/clinics/${c.twin.slug}/members/${twinMember.id}/pass/email`,
      session(c.twin.id, true)
    );

    expect(contained.status).toBe(200);
    expect(contained.body?.emailSent).toBe(false);
    expect(String(contained.body?.addToWalletUrl)).toContain("/wallet/add/");
    expect(sendgrid).toHaveLength(0);

    // Real clinics: the same response as before (no emailSent key) and a real send.
    const real = await call(
      "POST",
      `/clinics/${c.real.slug}/members/${realMember.id}/pass/email`,
      session(c.real.id)
    );

    expect(real.status).toBe(200);
    expect(real.body).toEqual({ status: "sent", email: realMember.email });
    expect(sendgrid).toHaveLength(1);
  });

  it("creating a member in a sandbox sends no mail and shows the pass link", async () => {
    const created = await call(
      "POST",
      `/clinics/${c.twin.slug}/members/pass`,
      session(c.twin.id, true),
      { name: "Alta Prueba", email: "alta.prueba@contain.test", consentMarketing: false }
    );

    expect(created.status).toBe(201);
    expect(
      String((created.body?.wallet as { addToWalletUrl?: string } | undefined)?.addToWalletUrl)
    ).toContain("/wallet/add/");
    expect(sendgrid).toHaveLength(0);
  });

  it("a visit does not enqueue a review request for a sandbox member", async () => {
    const dispatch = vi.fn(async () => ({ recipients: 1, deliveriesCreated: 1 }));
    const notifier = new ReviewRequestNotifier(db, { dispatch } as never);
    const visits = async (clinicId: string, memberId: string) => {
      for (let index = 0; index < 2; index += 1) {
        await db.paidVisit.create({
          data: {
            clinicId,
            memberId,
            kind: VisitKind.PAYMENT,
            amountCents: 5000,
            idempotencyKey: `${PREFIX}-review-${++counter}`,
            occurredAt: new Date()
          }
        });
      }
    };

    await visits(c.twin.id, twinMember.id);
    await visits(c.real.id, realMember.id);

    expect(await notifier.notifyIfDue({ memberId: twinMember.id, clinicId: c.twin.id })).toBeNull();
    expect(dispatch).not.toHaveBeenCalled();

    // The control: the same two visits at a real clinic do ask for the review.
    await notifier.notifyIfDue({ memberId: realMember.id, clinicId: c.real.id });

    expect(dispatch).toHaveBeenCalledTimes(1);
  });
});

describe("scheduled automations", () => {
  it("the dispatcher's clinic selection leaves out every sandbox, inactive or not", async () => {
    const seen: string[] = [];
    const spy = {
      event: AutomationEvent.BIRTHDAY,
      isDue: () => true,
      idempotencyKey: (clinicId: string) => `contain:${clinicId}`,
      findRecipients: vi.fn(async ({ clinicId }: { clinicId: string }) => {
        seen.push(clinicId);

        return [];
      })
    };
    const dispatcher = new NotificationDispatcher(
      db,
      { dispatch: vi.fn(async () => ({ recipients: 0, deliveriesCreated: 0 })) } as never,
      [spy],
      // Its own lock: another test file's tick must not make this one answer null.
      { timeZone: "Europe/Madrid", hour: 9, minute: 0, lockKey: 7_424_999 }
    );

    expect(await dispatcher.runOnce()).not.toBeNull();

    // The real clinic is scanned (so the spy proves the tick ran) and no twin is.
    expect(seen).toContain(c.real.id);
    expect(seen).not.toContain(c.twin.id);
    // An ACTIVE twin must not be picked up either: the exclusion is the flag, not isActive alone.
    expect(seen).not.toContain(c.activeTwin.id);
  });
});

describe("allowed and working in a sandbox", () => {
  it("an event-driven points credit updates the wallet of that member only", async () => {
    const synced: string[] = [];
    const notified: Array<{ memberId: string; tierChanged: boolean }> = [];
    const points = new PointsService(
      new PrismaPointsLedgerRepository(db),
      new PrismaMemberPointsCache(db),
      {
        enqueueMemberSync: async (memberId: string) => {
          synced.push(memberId);
        }
      } as never,
      {
        onPointsCredited: async (
          memberId: string,
          _balance: number,
          flags: { tierChanged: boolean }
        ) => {
          notified.push({ memberId, tierChanged: flags.tierChanged });
        }
      }
    );
    const outcome = await points.credit({
      memberId: twinMember.id,
      clinicId: c.twin.id,
      points: 5000,
      kind: PointsTransactionKind.EARN,
      reason: "Visita de prueba",
      idempotencyKey: `${PREFIX}-credit-${++counter}-abcdef`
    });

    expect(outcome.applied).toBe(true);
    expect(outcome.balance.spendable).toBe(5000);
    expect(synced).toEqual([twinMember.id]);
    expect(notified.map((entry) => entry.memberId)).toEqual([twinMember.id]);
    expect(
      (await db.member.findUniqueOrThrow({ where: { id: twinMember.id } })).pointsBalance
    ).toBe(5000);
    expect(
      (await db.member.findUniqueOrThrow({ where: { id: realMember.id } })).pointsBalance
    ).toBe(0);
  });

  it("a segment send inside the sandbox reaches the twin's own members only", async () => {
    const queued: string[] = [];
    const service = new NotificationService(
      db,
      {} as never,
      {} as never,
      {
        enqueueNotification: async () => undefined,
        enqueueDelivery: async (deliveryId: string) => {
          queued.push(deliveryId);
        },
        enqueuePointsCredit: async () => undefined
      } as never
    );
    const actor = {
      userId: "tester",
      role: "OWNER",
      clinicId: c.twin.id,
      permissions: []
    };
    const sent = await service.segment(
      c.twin.id,
      { header: "Hola", body: "Mensaje de prueba", notify: false, segment: {} },
      actor
    );
    const deliveries = await db.notificationDelivery.findMany({
      where: { notificationId: sent.id },
      select: { memberId: true }
    });

    expect(deliveries.length).toBeGreaterThan(0);
    expect(new Set(deliveries.map((delivery) => delivery.memberId))).toEqual(
      new Set(await twinMemberIds())
    );
    expect(deliveries.some((delivery) => delivery.memberId === realMember.id)).toBe(false);
    expect(queued.length).toBe(deliveries.length);
  });

  it("a manual broadcast inside the sandbox is created for the twin and queued", async () => {
    const enqueued: string[] = [];
    const service = new NotificationService(
      db,
      {} as never,
      {} as never,
      {
        enqueueNotification: async (id: string) => {
          enqueued.push(id);
        },
        enqueueDelivery: async () => undefined,
        enqueuePointsCredit: async () => undefined
      } as never
    );
    const sent = await service.broadcast(
      c.twin.id,
      { header: "Hola", body: "Aviso de prueba", notify: false },
      { userId: "tester", role: "OWNER", clinicId: c.twin.id, permissions: [] }
    );

    expect(sent.clinicId).toBe(c.twin.id);
    expect(enqueued).toEqual([sent.id]);
  });
});

const twinMemberIds = async (): Promise<string[]> =>
  (
    await db.member.findMany({
      where: { clinicId: c.twin.id, erasedAt: null, consentMarketing: true },
      select: { id: true }
    })
  ).map((member) => member.id);
