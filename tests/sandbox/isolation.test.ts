import type { Server } from "node:http";

import { Prisma, PrismaClient, WalletProviderType, WalletSyncStatus } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { providerCalls, type ProviderCall } from "./isolation-fakes";
import { closeServer, listenLoopback } from "../helpers/loopback";

/**
 * Task 8: the backend isolation acceptance test of "Modo prueba" (spec, "Acceptance test" and
 * "Settled after the builder check"). Adversarial by design: its job is to find a leak between a
 * real clinic and its sandbox twin.
 *
 * Everything goes through the REAL app (buildApp) over HTTP, on the real database, with recording
 * fakes at the leaves only: the Apple and Google providers and the APNs channel (every construction
 * path in the app gets one, see isolation-fakes.ts), and `fetch` for anything leaving the machine
 * (SendGrid, Google, Bunny). Background work (inline notification jobs, inline wallet syncs, the
 * change-request notifier, the card refresh after a template save) is tracked and drained before
 * every snapshot, so nothing is compared while still in flight and no negative assertion rests on a
 * sleep.
 *
 * The scenario: seed a real clinic with everything a live clinic has, a bystander clinic, take a
 * snapshot S0 of every row and every aggregate; enter test mode through the API; act as the
 * sandbox session (and as attackers from both sides); snapshot again while the twin is FULL (an
 * aggregate that wrongly counts the twin is only visible then) and compare with S0; reset through
 * the API; snapshot again and compare with S0; check the twin is empty and current, and that every
 * provider call, notification recipient and revocation named only sandbox ids.
 */
const KEY = vi.hoisted(() => {
  // dotenv never overrides a variable that is already set, even to "": these keep a developer's
  // own .env (which may hold a real Google service account) out of this file entirely, and leave
  // the sandbox flag at its parsed default, so "ships dark" below is the real default.
  for (const name of [
    "GOOGLE_WALLET_ISSUER_ID",
    "GOOGLE_WALLET_SERVICE_ACCOUNT_EMAIL",
    "GOOGLE_WALLET_SERVICE_ACCOUNT_KEY",
    "SANDBOX_ENABLED",
    "SANDBOX_CLINIC_IDS",
    "STRIPE_SECRET_KEY",
    "STRIPE_WEBHOOK_SECRET"
  ]) {
    process.env[name] = "";
  }

  return "sandbox-isolation-test-staff-key-0123456789";
});
const SECRET = vi.hoisted(
  () => process.env.CARD_REDEMPTION_SECRET || "test-only-redemption-secret-0123456789"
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
      APPLE_PASS_WEB_SERVICE_URL: "https://wallet.isolation.test/api",
      GOOGLE_WALLET_PUBLISHING_STATUS: "demo",
      GOOGLE_WALLET_CALLBACK_URL: undefined,
      // Configured on purpose: the only thing between a handler and a real send must be the guard.
      SENDGRID_API_KEY: "SG.isolation-test-never-sent",
      SENDGRID_FROM_EMAIL: "noreply@isolation.test",
      VOONE_SUPPORT_EMAIL: "support@isolation.test",
      BUNNY_STORAGE_ZONE: undefined,
      BUNNY_STORAGE_ACCESS_KEY: undefined,
      BUNNY_PUBLIC_BASE_URL: undefined
    }
  };
});

vi.mock("../../src/wallet/providers/apple/apple-wallet.provider", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/wallet/providers/apple/apple-wallet.provider")>();
  const { RecordingApple } = await import("./isolation-fakes");

  return {
    ...actual,
    createAppleWalletProvider: (repo: ConstructorParameters<typeof RecordingApple>[0]) =>
      new RecordingApple(repo)
  };
});

vi.mock("../../src/wallet/providers/google/google-wallet.provider", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../../src/wallet/providers/google/google-wallet.provider")
    >();
  const { RecordingGoogle } = await import("./isolation-fakes");

  return {
    ...actual,
    createGoogleWalletProvider: (repo: ConstructorParameters<typeof RecordingGoogle>[0]) =>
      new RecordingGoogle(repo)
  };
});

vi.mock("../../src/wallet/providers/apple/apple-refresh-channel.factory", async () => {
  const { RecordingRefreshChannel } = await import("./isolation-fakes");

  return { createAppleRefreshChannel: () => new RecordingRefreshChannel() };
});

/** Background work started by the app, tracked so a snapshot never races it. */
const pending = vi.hoisted(() => new Set<Promise<unknown>>());
const track = vi.hoisted(() => <T>(promise: Promise<T>): Promise<T> => {
  pending.add(promise);
  promise.then(
    () => pending.delete(promise),
    () => pending.delete(promise)
  );

  return promise;
});
/** Every clinic a card refresh (fired by a template save or a clinic edit) was asked for. */
const cardRefreshes = vi.hoisted(() => [] as string[]);

vi.mock("../../src/modules/wallet-refresh/clinic-card-refresh", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/modules/wallet-refresh/clinic-card-refresh")>();

  return {
    ...actual,
    refreshClinicCards: (...args: Parameters<typeof actual.refreshClinicCards>) => {
      cardRefreshes.push(args[0]);

      return track(actual.refreshClinicCards(...args));
    }
  };
});

const { buildApp } = await import("../../src/app");
const { config } = await import("../../src/config/env");
const { WalletSyncService } = await import("../../src/wallet/engine/wallet-sync.service");
const { InlineNotificationQueue } =
  await import("../../src/modules/notifications/notification.composition");
const { InlineWalletSyncQueue } = await import("../../src/wallet/engine/wallet-sync.queue");
const { ChangeRequestService } = await import("../../src/modules/change-requests/service");
const { DashboardService } = await import("../../src/modules/dashboard/dashboard.service");
const { PrismaCatalogRepository } = await import("../../src/modules/onboarding/catalog.repository");
const { OnboardingService } = await import("../../src/modules/onboarding/onboarding.service");
const { ReferralService } = await import("../../src/modules/onboarding/runtime/referral.service");
const { PointsService } = await import("../../src/modules/points/points.service");
const { PrismaPointsLedgerRepository, PrismaMemberPointsCache } =
  await import("../../src/modules/points/prisma-points-ledger.repository");
const { SandboxService } = await import("../../src/modules/sandbox/sandbox.service");
const catalogFixture = (await import("../onboarding/reference/sapphira.catalogo.json")).default;

type Json = Record<string, unknown>;
type Headers = Record<string, string>;

const db = new PrismaClient();
const PREFIX = "sbx-iso";
/** Words in every clinic name this file creates, so the admin search can find them. */
const NAME_TAG = "Isolationtest";

/* ------------------------------------------------------------------------------------------ */
/* Background work                                                                             */
/* ------------------------------------------------------------------------------------------ */

/**
 * Patched once, on prototypes, so every instance the app builds is covered: the inline wallet
 * syncs (points, tier changes, directory edits, card refreshes), the inline notification jobs,
 * and the change-request notifier. The Google "pass saved?" check is recorded and never run: it
 * is a delayed job that asks Google, which a test must not.
 */
const googleSaveChecks: string[] = [];
const retries: string[] = [];

{
  const sync = WalletSyncService.prototype.syncMemberChecked;

  WalletSyncService.prototype.syncMemberChecked = function (
    this: InstanceType<typeof WalletSyncService>,
    ...args: Parameters<typeof sync>
  ) {
    return track(sync.apply(this, args));
  };

  // A sync asked for with a delay (after a visit issues or redeems a reward, 5 s later) starts on a
  // timer. Tracked until that timer has fired, by which time the sync itself is tracked above:
  // without this, a delayed sync of the SEED's members would land in the middle of the sandbox
  // phase under a loaded machine and look like a leak.
  const enqueue = InlineWalletSyncQueue.prototype.enqueueMemberSync;

  InlineWalletSyncQueue.prototype.enqueueMemberSync = async function (
    this: InstanceType<typeof InlineWalletSyncQueue>,
    memberId: string,
    delayMs = 0
  ) {
    await enqueue.call(this, memberId, delayMs);

    if (delayMs > 0) {
      track(new Promise<void>((resolve) => setTimeout(resolve, delayMs + 1)));
    }
  };

  const proto = InlineNotificationQueue.prototype as unknown as {
    runWithRetry: (...args: unknown[]) => Promise<void>;
    enqueueGoogleSaveCheck: (job: { memberId: string }) => Promise<void>;
  };
  const run = proto.runWithRetry;

  proto.runWithRetry = function (this: unknown, ...args: unknown[]) {
    return track(run.apply(this, args));
  };
  proto.enqueueGoogleSaveCheck = async (job) => {
    googleSaveChecks.push(job.memberId);
  };

  const cr = ChangeRequestService.prototype as unknown as {
    attempt: (...args: unknown[]) => Promise<void>;
  };
  const attempt = cr.attempt;

  cr.attempt = function (this: unknown, ...args: unknown[]) {
    return track(attempt.apply(this, args));
  };
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Waits until no tracked background work is left, including work started by work. */
const drain = async (): Promise<void> => {
  for (let round = 0; round < 500; round += 1) {
    await tick();

    if (pending.size === 0) {
      await tick();
      await tick();

      if (pending.size === 0) {
        // A job that failed and is backing off (2s, 4s, 8s...) would outlive the comparison.
        expect(retries, "a background job failed and is retrying").toEqual([]);

        return;
      }
    }

    await Promise.allSettled([...pending]);
  }

  throw new Error("background work did not settle");
};

/* ------------------------------------------------------------------------------------------ */
/* HTTP                                                                                         */
/* ------------------------------------------------------------------------------------------ */

let server: Server;
let base = "";

/**
 * Every request that tried to leave the machine. None ever does: SendGrid is answered 202 here,
 * anything else 503. Outside the positive control's window (`allowOutbound`), a request is also
 * an UNEXPECTED one, which fails the test it happened in (afterEach) or the file (afterAll).
 */
const outbound: Array<{ url: string; body: string }> = [];
const unexpectedOutbound: string[] = [];
let allowOutbound = false;
const realFetch = globalThis.fetch;
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * Installed ONCE for the whole file (beforeAll to afterAll), not as a per-test spy: `restoreMocks`
 * undoes spies after each test, and background work that fired between two tests would then have
 * reached the real `fetch`, unseen.
 */
const guardedFetch: typeof fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

  if (LOCAL_HOSTS.has(new URL(url).hostname)) return realFetch(input, init);

  outbound.push({ url, body: String(init?.body ?? "") });
  if (!allowOutbound) unexpectedOutbound.push(url);

  return url.includes("api.sendgrid.com")
    ? new Response(null, { status: 202 })
    : new Response("blocked by the isolation test", { status: 503 });
};

beforeEach(() => {
  const warn = console.warn.bind(console);

  vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
    if (typeof args[0] === "string" && args[0].includes("inline job failed; retrying")) {
      retries.push(JSON.stringify(args));
    }

    warn(...args);
  });
});

const call = async (
  method: string,
  path: string,
  headers: Headers = {},
  body?: unknown
): Promise<{ status: number; body: Json | null }> => {
  const response = await fetch(`${base}/api/v1${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...headers
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await response.text();
  let parsed: Json | null = null;

  try {
    parsed = text ? (JSON.parse(text) as Json) : null;
  } catch {
    parsed = { raw: text.slice(0, 200) };
  }

  return { status: response.status, body: parsed };
};

const STAFF: Headers = {
  "x-voone-staff-key": KEY,
  "x-actor-role": "owner",
  "x-actor": "owner@isolation.test",
  "x-voone-role": "OWNER"
};
const session = (clinicId: string, sandbox = false): Headers => ({
  ...STAFF,
  "x-voone-clinic-id": clinicId,
  ...(sandbox ? { "x-voone-sandbox": "1" } : {})
});
const ADMIN: Headers = {
  "x-voone-staff-key": KEY,
  "x-actor-role": "voone_admin",
  "x-voone-role": "VOONE_ADMIN",
  "x-actor": "admin@isolation.test"
};

/** A GET that must succeed: the snapshot is only as good as the reads it is made of. */
const read = async (path: string, headers: Headers): Promise<unknown> => {
  const res = await call("GET", path, headers);

  expect(res.status, `GET ${path} ${JSON.stringify(res.body)}`).toBe(200);

  return res.body;
};

/* ------------------------------------------------------------------------------------------ */
/* Seed                                                                                         */
/* ------------------------------------------------------------------------------------------ */

const ANSWERS = {
  ticket: null,
  freq: null,
  objective: "equilibrado",
  investment: "equilibrado",
  occupancy: "o2",
  members: "m3"
} as const;

interface SeededClinic {
  id: string;
  slug: string;
  templateId: string;
}

let counter = 0;
const nextKey = (label: string) => `${PREFIX}-${label}-${++counter}-${Date.now()}`;

const makeClinic = async (
  suffix: string,
  extra: Partial<Prisma.ClinicUncheckedCreateInput> = {}
): Promise<SeededClinic> => {
  const preset = await db.templatePreset.upsert({
    where: { name: `${PREFIX}-preset` },
    update: {},
    create: { name: `${PREFIX}-preset`, hexBackgroundColor: "#112233" }
  });
  const clinic = await db.clinic.create({
    data: {
      slug: `${PREFIX}-${suffix}`,
      name: `Centro ${NAME_TAG} ${suffix}`,
      addressLine: "Calle Real 7",
      pincode: "28001",
      isActive: true,
      ...extra
    }
  });
  const template = await db.clinicTemplate.create({
    data: {
      clinicId: clinic.id,
      presetId: preset.id,
      programName: `Club ${suffix}`,
      hexBackgroundColor: "#abcdef",
      pointsLabel: "Puntos",
      tierLabel: "Nivel",
      benefitsText: "Beneficios",
      infoText: "Info",
      logoUrl: `https://cdn.isolation.test/${suffix}-logo.png`,
      heroImageUrl: `https://cdn.isolation.test/${suffix}-hero.png`,
      status: "ACTIVE"
    }
  });

  return { id: clinic.id, slug: clinic.slug, templateId: template.id };
};

/** A live programme, published as the onboarding flow publishes it (catalogue included). */
const publishProgramme = async (clinicId: string): Promise<void> => {
  const catalog = new PrismaCatalogRepository(db);

  await catalog.replaceForClinic(
    clinicId,
    (
      catalogFixture as Array<{
        id: string;
        name: string;
        price: number;
        product?: boolean;
        costPct?: number;
        estimated?: boolean;
      }>
    ).map((item) => ({
      externalId: item.id,
      name: item.name,
      priceEuro: item.price,
      isProduct: item.product ?? false,
      costPctOverride: item.costPct ?? null,
      estimated: item.estimated ?? false
    }))
  );

  const onboarding = new OnboardingService(db, catalog);
  const draft = await onboarding.createDraft(clinicId, { ...ANSWERS });

  await onboarding.publish(clinicId, draft.id);
};

interface StaffMember {
  id: string;
  code: string;
}

/** A member made through the staff route, as reception (or the tester) makes one. */
const staffCreate = async (
  clinic: { id: string; slug: string },
  sandbox: boolean,
  person: { name: string; email: string; phone?: string },
  expected = 201
): Promise<StaffMember & { wallet: Json }> => {
  const res = await call(
    "POST",
    `/clinics/${clinic.slug}/members/pass`,
    session(clinic.id, sandbox),
    { ...person, consentMarketing: false }
  );

  expect(res.status, JSON.stringify(res.body)).toBe(expected);

  const id = String((res.body?.member as Json).id);
  const row = await db.member.findUniqueOrThrow({ where: { id } });

  return { id, code: String(row.code), wallet: res.body?.wallet as Json };
};

const visit = async (
  clinic: { id: string; slug: string },
  sandbox: boolean,
  memberId: string,
  euros: number
): Promise<Json> => {
  const res = await call(
    "POST",
    `/clinics/${clinic.slug}/members/${memberId}/visits`,
    session(clinic.id, sandbox),
    { kind: "PAYMENT", lines: [{ amountEuro: euros }], idempotencyKey: nextKey("visit") }
  );

  expect(res.status, JSON.stringify(res.body)).toBe(200);

  return res.body as Json;
};

const redeemFirstReward = async (
  clinic: { id: string; slug: string },
  sandbox: boolean,
  memberId: string,
  visitId: string
): Promise<Json> => {
  const list = await call(
    "GET",
    `/clinics/${clinic.slug}/members/${memberId}/rewards`,
    session(clinic.id, sandbox)
  );

  expect(list.status, JSON.stringify(list.body)).toBe(200);

  const available = (list.body?.rewards as Json[]).find((r) => r.status === "disponible");

  expect(available, "a reward to redeem").toBeDefined();

  const res = await call(
    "POST",
    `/clinics/${clinic.slug}/members/${memberId}/rewards/${String(available!.id)}/redeem`,
    session(clinic.id, sandbox),
    { visitId }
  );

  expect(res.status, JSON.stringify(res.body)).toBe(200);

  return res.body as Json;
};

interface RealSeed extends SeededClinic {
  members: Record<"ana" | "bea" | "carla" | "dani" | "eva", StaffMember>;
  treatmentId: string;
  bonoPlanId: string;
  audienceId: string;
  notificationId: string;
  changeRequestId: string;
  visitId: string;
  rewardId: string;
}

let real: RealSeed;
let bystander: SeededClinic & { memberId: string };
let control: SeededClinic;

const seedReal = async (): Promise<RealSeed> => {
  const clinic = await makeClinic("real", {
    contactEmail: "real@isolation.test",
    contactPhone: "+34910000000",
    notificationsUsedThisMonth: 2,
    billingName: "Centro Real SL"
  });
  const s = session(clinic.id);

  await db.user.create({
    data: { clinicId: clinic.id, email: "owner-real@isolation.test", role: "OWNER" }
  });
  await publishProgramme(clinic.id);

  const treatment = await db.clinicTreatment.create({
    data: { clinicId: clinic.id, name: "Peeling real", priceEuro: 60, pointsAllotted: 600 }
  });
  const plan = await db.bonoPlan.create({
    data: {
      clinicId: clinic.id,
      name: "Bono real",
      pricePerSessionCents: 5000,
      totalSessions: 5,
      active: true
    }
  });

  await db.clinicNotificationSettings.upsert({
    where: { clinicId: clinic.id },
    create: { clinicId: clinic.id, marketingEnabled: true },
    update: { marketingEnabled: true }
  });
  await db.clinicLocation.create({
    data: { clinicId: clinic.id, name: "Sede real", latitude: 40.4, longitude: -3.7 }
  });
  await db.clinicBilling.create({
    data: {
      clinicId: clinic.id,
      status: "ACTIVE",
      stripeCustomerId: `cus_${PREFIX}_${Date.now()}`,
      interval: "MONTH",
      currentPeriodEnd: new Date("2027-01-01T00:00:00Z")
    }
  });

  // Real clients, made through the staff route as reception makes them: passes issued on both
  // wallets (the real clinic is not a sandbox, so Google is issued even in demo).
  const ana = await staffCreate(clinic, false, {
    name: "Ana García",
    email: "ana.real@isolation.test",
    phone: "611000001"
  });
  const bea = await staffCreate(clinic, false, {
    name: "Bea López",
    email: "bea.real@isolation.test",
    phone: "611000002"
  });
  const carla = await staffCreate(clinic, false, {
    name: "Carla Ruiz",
    email: "carla.real@isolation.test",
    phone: "611000003"
  });
  const dani = await staffCreate(clinic, false, {
    name: "Dani Pérez",
    email: "dani.real@isolation.test",
    phone: "611000004"
  });

  // Tiers that differ: a big spender, a regular, a first visit, and one who never came.
  await visit(clinic, false, ana.id, 3000);
  await visit(clinic, false, ana.id, 1500);
  const beaVisit = await visit(clinic, false, bea.id, 300);

  await visit(clinic, false, carla.id, 65);

  const redeemed = await redeemFirstReward(clinic, false, bea.id, String(beaVisit.visitId));

  // A referral between two real members, through the public sign-up a real person uses, then
  // counted by the referred person's first payment.
  const signUp = await call(
    "POST",
    `/clinics/${clinic.slug}/members`,
    {},
    {
      name: "Eva Martín",
      phone: "611000005",
      birthDate: "1990-05-10",
      sex: "otro",
      consentMarketing: true,
      acceptedPrivacy: true,
      referredByCode: ana.code
    }
  );

  expect(signUp.status, JSON.stringify(signUp.body)).toBe(200);

  const evaRow = await db.member.findFirstOrThrow({
    where: { clinicId: clinic.id, phone: "+34611000005" }
  });
  const eva = { id: evaRow.id, code: String(evaRow.code) };

  await visit(clinic, false, eva.id, 65);
  expect(
    await db.referral.count({ where: { clinicId: clinic.id, countedAt: { not: null } } })
  ).toBe(1);

  // Consent for two of them, then a real broadcast and a real segment message, through the route.
  await db.member.updateMany({
    where: { id: { in: [ana.id, bea.id] } },
    data: { consentMarketing: true }
  });

  const broadcast = await call("POST", `/clinics/${clinic.id}/notifications/broadcast`, s, {
    header: "Novedades",
    body: "Este mes, tratamientos nuevos.",
    notify: true
  });

  expect(broadcast.status, JSON.stringify(broadcast.body)).toBe(202);

  const segment = await call("POST", `/clinics/${clinic.id}/notifications/segment`, s, {
    header: "Solo para ti",
    body: "Una ventaja especial.",
    notify: false,
    segment: {}
  });

  expect(segment.status, JSON.stringify(segment.body)).toBe(202);

  const audience = await call("POST", `/clinics/${clinic.id}/audiences`, s, {
    name: "Clientas fieles",
    criteria: { inactiveDays: 30 }
  });

  expect(audience.status, JSON.stringify(audience.body)).toBeLessThan(300);

  // A ticket to Voone, written as the inbox sees it (filing one through the route mails Voone,
  // which the positive control does on its own clinic).
  const ticket = await db.changeRequest.create({
    data: {
      clinicId: clinic.id,
      type: "OTHER",
      title: "Duda real",
      reason: "Una pregunta de la clínica real.",
      createdByEmail: "owner-real@isolation.test",
      createdByRole: "OWNER"
    }
  });

  await db.changeRequestMessage.create({
    data: {
      requestId: ticket.id,
      authorKind: "CLINIC",
      authorEmail: "owner-real@isolation.test",
      body: "Gracias."
    }
  });

  // An Apple device that installed Ana's pass: rows keyed by serial, no foreign key.
  const serial = `voone-member-${ana.id}`;

  await db.applePassCredential.create({
    data: {
      passTypeIdentifier: "pass.test.isolation",
      serialNumber: serial,
      authenticationToken: "t"
    }
  });
  await db.passDeviceRegistration.create({
    data: {
      deviceLibraryIdentifier: `${PREFIX}-device-real`,
      passTypeIdentifier: "pass.test.isolation",
      serialNumber: serial,
      pushToken: "push"
    }
  });

  await drain();

  const notification = await db.notification.findFirstOrThrow({
    where: { clinicId: clinic.id },
    orderBy: { createdAt: "asc" }
  });

  return {
    ...clinic,
    members: { ana, bea, carla, dani, eva },
    treatmentId: treatment.id,
    bonoPlanId: plan.id,
    audienceId: String((audience.body as Json).id),
    notificationId: notification.id,
    changeRequestId: ticket.id,
    visitId: String(beaVisit.visitId),
    rewardId: String(redeemed.id)
  };
};

/* ------------------------------------------------------------------------------------------ */
/* Snapshots                                                                                    */
/* ------------------------------------------------------------------------------------------ */

const sortRows = <T>(rows: T[]): T[] =>
  [...rows].sort((a, b) => {
    const left = JSON.stringify(a);
    const right = JSON.stringify(b);

    return left < right ? -1 : left > right ? 1 : 0;
  });

/**
 * Every table that holds a clinic's or a member's data. Checked against the Prisma schema below,
 * so a table added later fails this test until it is snapshotted too.
 */
const CLINIC_TABLES = [
  "user",
  "clinicTreatment",
  "clinicTemplate",
  "templateChange",
  "member",
  "notification",
  "clinicNotificationSettings",
  "clinicAutomation",
  "clinicLocation",
  "notificationAuditLog",
  "pointsTransaction",
  "memberSaving",
  "catalogItem",
  "onboardingProgram",
  "paidVisit",
  "bonoPlan",
  "memberBono",
  "memberReward",
  "referral",
  "clinicAudience",
  "changeRequest",
  "clinicBilling",
  "reviewFeedback",
  "billingInvite",
  "clinicPayment"
] as const;
const MEMBER_TABLES = [
  "walletObject",
  "notificationDelivery",
  "memberWalletMessage",
  "passClaim"
] as const;
/** Reached through another row (template, request, user) or keyed by an Apple serial. */
const INDIRECT_TABLES = [
  "walletClass",
  "changeRequestMessage",
  "passwordSetupToken",
  "applePassCredential",
  "passDeviceRegistration"
] as const;
/** No clinic's data: platform-wide catalogues and logs. */
const NOT_CLINIC_DATA = ["health", "templatePreset", "vooneTemplate", "stripeEvent", "clinic"];

type Delegate = { findMany: (args: unknown) => Promise<unknown[]> };
const delegate = (name: string): Delegate => (db as unknown as Record<string, Delegate>)[name];

const clinicRows = async (clinicId: string): Promise<Record<string, unknown>> => {
  const rows: Record<string, unknown> = {
    clinic: await db.clinic.findUniqueOrThrow({ where: { id: clinicId } })
  };

  for (const table of CLINIC_TABLES) {
    rows[table] = sortRows(await delegate(table).findMany({ where: { clinicId } }));
  }

  const members = await db.member.findMany({ where: { clinicId }, select: { id: true } });
  const memberIds = members.map((m) => m.id);

  for (const table of MEMBER_TABLES) {
    rows[table] = sortRows(
      await delegate(table).findMany({ where: { memberId: { in: memberIds } } })
    );
  }

  const objects = await db.walletObject.findMany({
    where: { memberId: { in: memberIds } },
    select: { externalObjectId: true }
  });
  const serials = [
    ...memberIds.map((id) => `voone-member-${id}`),
    ...objects.map((o) => o.externalObjectId)
  ];

  rows.walletClass = sortRows(
    await db.walletClass.findMany({ where: { clinicTemplate: { clinicId } } })
  );
  rows.changeRequestMessage = sortRows(
    await db.changeRequestMessage.findMany({ where: { request: { clinicId } } })
  );
  rows.passwordSetupToken = sortRows(
    await db.passwordSetupToken.findMany({ where: { user: { clinicId } } })
  );
  rows.applePassCredential = sortRows(
    await db.applePassCredential.findMany({ where: { serialNumber: { in: serials } } })
  );
  rows.passDeviceRegistration = sortRows(
    await db.passDeviceRegistration.findMany({ where: { serialNumber: { in: serials } } })
  );

  return rows;
};

/**
 * The automation report counts notifications per type with a GROUP BY that has no order, so types
 * with equal counts come back in any order: those lists are compared sorted by type. A send's
 * deliveries, and their breakdown, tie in the same way when one member holds both wallets.
 */
const typeCountsSorted = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    const items = value.map(typeCountsSorted);
    const isTypeCounts = items.every(
      (item) => typeof item === "object" && item !== null && "type" in item && "count" in item
    );

    const isPerProvider = items.every(
      (item) => typeof item === "object" && item !== null && "provider" in item && "status" in item
    );

    if (isPerProvider) {
      return [...items].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    }

    return isTypeCounts && items.length > 0
      ? [...items].sort((a, b) => String((a as Json).type).localeCompare(String((b as Json).type)))
      : items;
  }

  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, inner]) => [key, typeCountsSorted(inner)])
    );
  }

  return value;
};

/** Every staff and admin read of one clinic, through the real routes, as its own session. */
const clinicReads = async (clinic: {
  id: string;
  slug: string;
}): Promise<Record<string, unknown>> => {
  const s = session(clinic.id);
  const members = await db.member.findMany({
    where: { clinicId: clinic.id },
    select: { id: true },
    orderBy: { id: "asc" }
  });
  const reads: Record<string, unknown> = {
    overview: await read(`/dashboard/overview?clinicId=${clinic.id}`, s),
    directory: await read(`/clinics/${clinic.slug}/members?limit=200`, s),
    directoryById: await read(`/members?clinicId=${clinic.id}&limit=200`, s),
    tiers: await read(`/clinics/${clinic.slug}/members/tiers`, s),
    audiences: await read(`/clinics/${clinic.id}/audiences`, s),
    notifications: await read(`/clinics/${clinic.id}/notifications`, s),
    notificationSettings: await read(`/clinics/${clinic.id}/notification-settings`, s),
    geo: await read(`/clinics/${clinic.id}/geo-locations`, s),
    treatments: await read(`/clinics/${clinic.slug}/treatments`, s),
    bonos: await read(`/clinics/${clinic.slug}/bonos`, s),
    catalog: await read(`/clinics/${clinic.slug}/catalog`, s),
    changeRequests: await read(`/clinics/${clinic.slug}/change-requests`, s),
    billing: await read(`/clinics/${clinic.slug}/billing`, s),
    template: await read(`/templates/current?clinicId=${clinic.id}`, {}),
    adminClinic: await read(`/admin/clinics/${clinic.id}`, ADMIN),
    adminChangeRequests: await read(`/admin/clinics/${clinic.id}/change-requests`, ADMIN),
    automationReport: typeCountsSorted(
      await read(`/admin/notifications/clinics/${clinic.id}`, ADMIN)
    ),
    scanTreatments: await read(`/points/treatments?clinicId=${clinic.id}`, s)
  };

  if (await db.onboardingProgram.count({ where: { clinicId: clinic.id, status: "ACTIVO" } })) {
    reads.program = await read(`/clinics/${clinic.slug}/program`, s);
  }

  for (const member of members) {
    reads[`member:${member.id}`] = await read(`/clinics/${clinic.slug}/members/${member.id}`, s);
    reads[`memberById:${member.id}`] = await read(`/members/${member.id}`, s);
    reads[`quota:${member.id}`] = await read(`/members/${member.id}/notification-quota`, s);
    const rewards = (await read(`/clinics/${clinic.slug}/members/${member.id}/rewards`, s)) as Json;

    // Rewards issued by one visit share their timestamp, so the route's order among them is not
    // fixed: compared as a set.
    reads[`rewards:${member.id}`] = { ...rewards, rewards: sortRows(rewards.rewards as Json[]) };
  }

  return reads;
};

/**
 * The platform lists, narrowed to this file's clinics (other files write to the same database in
 * parallel, so a whole list is not stable across seconds). Whole rows, compared byte for byte.
 */
const platformLists = async (ownIds: string[]) => {
  // A member row names its clinic by the clinic's template.
  const ownTemplates = (
    await db.clinicTemplate.findMany({ where: { clinicId: { in: ownIds } }, select: { id: true } })
  ).map((row) => row.id);
  const own = (rows: Json[], key = "id") =>
    sortRows(rows.filter((row) => ownIds.includes(String(row[key]))));
  const clinics = (await read(`/admin/clinics?limit=100&q=${NAME_TAG}`, ADMIN)) as Json[];
  const members = (await read("/admin/members", ADMIN)) as Json[];
  const inbox = (await read("/admin/change-requests?limit=50", ADMIN)) as Json;
  const automation = (await read("/admin/notifications/overview", ADMIN)) as Json;

  return {
    raw: { clinics, members, inbox, automation },
    clinics: own(clinics),
    members: sortRows(members.filter((m) => ownTemplates.includes(String(m.templateId)))),
    inbox: own((inbox.items as Json[]) ?? [], "clinicId"),
    automation: own((automation.clinics as Json[]) ?? [], "clinicId")
  };
};

/**
 * The platform totals. A route answer cannot be compared across seconds (other files add clinics
 * and members), so it is bracketed by direct counts that exclude sandboxes: if the two brackets
 * agree, nothing else moved in between and the route must equal them exactly. While the twin holds
 * members and a failed wallet object, a route that counted the twin would differ.
 *
 * Equal brackets are not proof that nothing moved: another file can delete one clinic and create
 * the next between them, and the route may answer in the gap. So a difference is measured again
 * before it is believed; a route that counts the twin differs on every attempt.
 */
const expectedTotals = async () => {
  const [totalClinics, totalMembers, failures] = await Promise.all([
    db.clinic.count({ where: { isActive: true, isSandbox: false } }),
    db.member.count({ where: { erasedAt: null, clinic: { isSandbox: false }, isTest: false } }),
    db.walletObject.groupBy({
      by: ["provider"],
      where: { status: WalletSyncStatus.FAILED, member: { clinic: { isSandbox: false } } },
      _count: { _all: true }
    })
  ]);

  return {
    totalClinics,
    totalMembers,
    failures: Object.fromEntries(
      failures.map((row) => [
        row.provider === WalletProviderType.APPLE ? "apple" : "google",
        row._count._all
      ])
    )
  };
};

const expectPlatformTotalsExcludeSandboxes = async (): Promise<void> => {
  let difference: unknown;

  for (let attempt = 0; attempt < 20; attempt += 1) {
    const before = await expectedTotals();
    const overview = (await read("/admin/overview", ADMIN)) as Json;
    const wallet = (await read("/admin/wallet", ADMIN)) as Json;
    const after = await expectedTotals();

    if (JSON.stringify(before) !== JSON.stringify(after)) continue;

    const errors = (w: Json) =>
      Object.fromEntries(
        ((w.recentErrors as Json[]) ?? []).map((e) => [String(e.provider), Number(e.count)])
      );

    try {
      expect(overview.totalClinics).toBe(before.totalClinics);
      expect(overview.totalMembers).toBe(before.totalMembers);
      expect(errors(overview.wallet as Json)).toEqual(before.failures);
      expect(errors(wallet)).toEqual(before.failures);

      return;
    } catch (error) {
      difference = error;
    }
  }

  if (difference) throw difference;

  throw new Error("the platform totals never held still long enough to compare");
};

/** The platform aggregates computed with and without every sandbox row, in one DB snapshot. */
const platformWithoutTwin = async (twinId: string) => {
  const { wipeTwinRows } = await import("../../src/modules/sandbox/sandbox.wipe");
  const { deleteClinicAndShell } = await import("../../src/modules/clinics/clinic-deletion");
  const { AutomationReportService } =
    await import("../../src/modules/notifications/automation-report.service");
  const certificate = () => ({ expiresAt: null, enabled: true });
  const status = () => "demo" as const;
  const marker = new Error("rollback");
  let result: { withTwin: unknown; withoutTwin: unknown } | undefined;

  await db
    .$transaction(
      async (tx) => {
        const measure = async () => {
          const dashboard = new DashboardService(
            tx as unknown as PrismaClient,
            certificate,
            status
          );
          const reports = new AutomationReportService(tx as unknown as PrismaClient);

          return {
            platform: await dashboard.platformOverview(),
            wallet: await dashboard.walletInfrastructure(),
            automation: await reports.automationOverview()
          };
        };
        const withTwin = await measure();

        await wipeTwinRows(tx, twinId);
        // Exactly what the real clinic's hard delete does to its twin.
        await deleteClinicAndShell(tx, twinId);

        result = { withTwin, withoutTwin: await measure() };

        throw marker;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 30_000 }
    )
    .catch((error: unknown) => {
      if (error !== marker) throw error;
    });

  return result!;
};

interface Snapshot {
  realRows: Record<string, unknown>;
  realReads: Record<string, unknown>;
  bystanderRows: Record<string, unknown>;
  bystanderReads: Record<string, unknown>;
  lists: Omit<Awaited<ReturnType<typeof platformLists>>, "raw">;
}

const snapshot = async (): Promise<Snapshot> => {
  await drain();

  const { raw, ...lists } = await platformLists([real.id, bystander.id]);

  void raw;

  return {
    realRows: await clinicRows(real.id),
    realReads: await clinicReads(real),
    bystanderRows: await clinicRows(bystander.id),
    bystanderReads: await clinicReads(bystander),
    lists
  };
};

const expectSameAs = (now: Snapshot, then: Snapshot) => {
  for (const key of Object.keys(then.realRows)) {
    expect(now.realRows[key], `real clinic rows: ${key}`).toEqual(then.realRows[key]);
  }
  for (const key of Object.keys(then.realReads)) {
    expect(now.realReads[key], `real clinic read: ${key}`).toEqual(then.realReads[key]);
  }
  for (const key of Object.keys(then.bystanderRows)) {
    expect(now.bystanderRows[key], `bystander rows: ${key}`).toEqual(then.bystanderRows[key]);
  }
  for (const key of Object.keys(then.bystanderReads)) {
    expect(now.bystanderReads[key], `bystander read: ${key}`).toEqual(then.bystanderReads[key]);
  }
  expect(now.lists, "platform lists").toEqual(then.lists);
  // And the whole thing, so a key present only now is caught as well.
  expect(now).toEqual(then);
};

/* ------------------------------------------------------------------------------------------ */
/* Cleanup                                                                                      */
/* ------------------------------------------------------------------------------------------ */

const cleanClinics = async (ids: string[]): Promise<void> => {
  if (ids.length === 0) return;

  const where = { clinicId: { in: ids } };
  const members = await db.member.findMany({ where, select: { id: true } });
  const memberIds = members.map((m) => m.id);
  const serials = [
    ...memberIds.map((id) => `voone-member-${id}`),
    ...(
      await db.walletObject.findMany({
        where: { memberId: { in: memberIds } },
        select: { externalObjectId: true }
      })
    ).map((o) => o.externalObjectId)
  ];

  await db.passDeviceRegistration.deleteMany({ where: { serialNumber: { in: serials } } });
  await db.applePassCredential.deleteMany({ where: { serialNumber: { in: serials } } });
  await db.notificationDelivery.deleteMany({ where: { memberId: { in: memberIds } } });
  await db.memberWalletMessage.deleteMany({ where: { memberId: { in: memberIds } } });
  await db.passClaim.deleteMany({ where: { memberId: { in: memberIds } } });
  await db.memberSaving.deleteMany({ where });
  await db.memberReward.deleteMany({ where });
  await db.paidVisit.deleteMany({ where });
  await db.memberBono.deleteMany({ where });
  await db.referral.deleteMany({ where });
  await db.pointsTransaction.deleteMany({ where });
  await db.walletObject.deleteMany({ where: { memberId: { in: memberIds } } });
  await db.member.deleteMany({ where });
  await db.notificationAuditLog.deleteMany({ where });
  await db.notification.deleteMany({ where });
  await db.changeRequestMessage.deleteMany({ where: { request: where } });
  await db.changeRequest.deleteMany({ where });
  await db.templateChange.deleteMany({ where });
  await db.clinicAudience.deleteMany({ where });
  await db.clinicLocation.deleteMany({ where });
  await db.clinicAutomation.deleteMany({ where });
  await db.clinicNotificationSettings.deleteMany({ where });
  await db.onboardingProgram.deleteMany({ where });
  await db.catalogItem.deleteMany({ where });
  await db.clinicTreatment.deleteMany({ where });
  await db.bonoPlan.deleteMany({ where });
  await db.billingInvite.deleteMany({ where });
  await db.clinicPayment.deleteMany({ where });
  await db.clinicBilling.deleteMany({ where });
  await db.passwordSetupToken.deleteMany({ where: { user: where } });
  await db.user.deleteMany({ where });
  await db.walletClass.deleteMany({ where: { clinicTemplate: where } });
  await db.clinicTemplate.deleteMany({ where });
  await db.clinic.deleteMany({ where: { id: { in: ids } } });
};

/** This file's clinics, twins first: `Clinic.sandboxOfId` is RESTRICT. */
const clean = async (): Promise<void> => {
  const reals = await db.clinic.findMany({
    where: { slug: { startsWith: `${PREFIX}-` } },
    select: { id: true }
  });
  const realIds = reals.map((c) => c.id);
  const twins = await db.clinic.findMany({
    where: { sandboxOfId: { in: realIds } },
    select: { id: true }
  });

  await cleanClinics(twins.map((t) => t.id));
  await cleanClinics(realIds);
};

/* ------------------------------------------------------------------------------------------ */
/* Lifecycle                                                                                    */
/* ------------------------------------------------------------------------------------------ */

beforeAll(async () => {
  await clean();

  const app = buildApp();

  // Bound to ::1 specifically (see loopback.ts): no other test process can answer its requests.
  ({ server, origin: base } = await listenLoopback(app));

  globalThis.fetch = guardedFetch;

  real = await seedReal();

  const by = await makeClinic("bys", { notificationsUsedThisMonth: 1 });
  const byMember = await staffCreate(by, false, {
    name: "Berta Vecina",
    email: "berta.bys@isolation.test",
    phone: "611000009"
  });

  bystander = { ...by, memberId: byMember.id };
  control = await makeClinic("ctl");

  // Reading the notification settings creates the row on first read: read everything once now, so
  // S0 is taken from a state the reads themselves no longer change.
  await clinicReads(real);
  await clinicReads(bystander);
  await drain();
  expect(unexpectedOutbound, "requests that tried to leave the machine while seeding").toEqual([]);
}, 120_000);

// Every test ends with the app's background work finished, and nothing having tried to leave.
afterEach(async () => {
  await drain();
  expect(unexpectedOutbound, "requests that tried to leave the machine").toEqual([]);
});

afterAll(async () => {
  await drain().catch(() => undefined);
  globalThis.fetch = realFetch;
  await closeServer(server);

  if (unexpectedOutbound.length > 0) {
    throw new Error(`requests tried to leave the machine: ${unexpectedOutbound.join(", ")}`);
  }
  await clean();
  await db.templatePreset.deleteMany({ where: { name: `${PREFIX}-preset` } });
  await db.$disconnect();
});

const setFlag = (enabled: boolean, ids?: string) => {
  const mutable = config as { SANDBOX_ENABLED: boolean; SANDBOX_CLINIC_IDS?: string };

  mutable.SANDBOX_ENABLED = enabled;
  mutable.SANDBOX_CLINIC_IDS = ids;
};

const setGoogleStatus = (status: "demo" | "live") => {
  (config as { GOOGLE_WALLET_PUBLISHING_STATUS: string }).GOOGLE_WALLET_PUBLISHING_STATUS = status;
};

/* ------------------------------------------------------------------------------------------ */
/* The completeness of the snapshot                                                             */
/* ------------------------------------------------------------------------------------------ */

describe("the snapshot covers every table that holds a clinic's data", () => {
  it("names every Prisma model with a clinic, member, template or serial key", () => {
    const lower = (name: string) => name.charAt(0).toLowerCase() + name.slice(1);
    const models = Prisma.dmmf.datamodel.models.map((model) => lower(model.name));
    const covered = new Set<string>([
      ...CLINIC_TABLES,
      ...MEMBER_TABLES,
      ...INDIRECT_TABLES,
      ...NOT_CLINIC_DATA
    ]);

    expect(models.filter((model) => !covered.has(model))).toEqual([]);

    for (const model of Prisma.dmmf.datamodel.models) {
      const fields = model.fields.map((field) => field.name);

      if ((CLINIC_TABLES as readonly string[]).includes(lower(model.name))) {
        expect(fields, model.name).toContain("clinicId");
      }
      if ((MEMBER_TABLES as readonly string[]).includes(lower(model.name))) {
        expect(fields, model.name).toContain("memberId");
      }
    }
  });
});

/* ------------------------------------------------------------------------------------------ */
/* Ships dark                                                                                   */
/* ------------------------------------------------------------------------------------------ */

describe("ships dark: the real app with the default settings", () => {
  const expectDark = async () => {
    const s = session(real.id);
    const status = await call("GET", `/clinics/${real.slug}/sandbox`, s);

    expect(status.status).toBe(200);
    expect(status.body).toEqual({ available: false, exists: false, stale: false });

    for (const path of ["enter", "reset"]) {
      const res = await call("POST", `/clinics/${real.slug}/sandbox/${path}`, s);

      expect(res.status, path).toBe(503);
      expect(res.body?.code).toBe("SANDBOX_DISABLED");
    }

    expect(await db.clinic.count({ where: { sandboxOfId: real.id } })).toBe(0);
  };

  it("parses the flag as off when nothing sets it", () => {
    expect(config.SANDBOX_ENABLED).toBe(false);
    expect(config.SANDBOX_CLINIC_IDS).toBeUndefined();
  });

  it("flag off: unavailable, enter and reset 503, no twin made", expectDark);

  it("flag on with an allowlist that excludes the clinic: the same", async () => {
    setFlag(true, `${bystander.id},another-clinic`);

    try {
      await expectDark();
    } finally {
      setFlag(false);
    }
  });
});

/* ------------------------------------------------------------------------------------------ */
/* The scenario                                                                                 */
/* ------------------------------------------------------------------------------------------ */

describe("isolation: a sandbox session never reaches the real clinic, and the reverse", () => {
  let S0: Snapshot;
  let twin: { id: string; slug: string };
  let twinTemplateId: string;
  let twinClassIdsAtEntry: string[];
  /** Index into providerCalls where the sandbox phase begins. */
  let phaseStart = 0;
  let deliveriesBefore: Set<string>;
  let auditsBefore: Set<string>;
  const t: Record<string, StaffMember> = {};
  let twinVisitId = "";
  let editedTreatment = { name: "", priceEuro: 0 };
  /** Provider-call and card-refresh ranges that belong to the control clinic's own traffic. */
  const controlWindows: Array<{ calls: [number, number]; refreshes: [number, number] }> = [];

  /** Every id of the real and bystander clinics a provider could be called with. */
  const realIds = async (): Promise<Set<string>> => {
    const ids = new Set<string>();

    for (const clinicId of [real.id, bystander.id]) {
      const template = await db.clinicTemplate.findUniqueOrThrow({ where: { clinicId } });

      ids.add(template.id);
      ids.add(clinicId);

      for (const cls of await db.walletClass.findMany({
        where: { clinicTemplateId: template.id }
      })) {
        // The Apple class id is the shared pass type, the same for every clinic: not an identity.
        if (cls.provider === WalletProviderType.GOOGLE) ids.add(cls.externalClassId);
      }

      for (const member of await db.member.findMany({
        where: { clinicId },
        include: { walletObjects: true }
      })) {
        ids.add(member.id);
        ids.add(`voone-member-${member.id}`);
        member.walletObjects.forEach((o) => ids.add(o.externalObjectId));
      }
    }

    return ids;
  };

  it("S0: snapshots the real clinic, the bystander and the platform", async () => {
    S0 = await snapshot();

    // The seed is what the spec asks for, or the comparison below proves less than it claims.
    const rows = S0.realRows as Record<string, unknown[]>;
    const tiers = new Set((rows.member as Array<{ tier: string | null }>).map((m) => m.tier));

    expect(rows.member.length).toBe(5);
    expect(tiers.size, "members in different tiers").toBeGreaterThan(1);
    expect(rows.paidVisit.length).toBeGreaterThan(3);
    expect(rows.pointsTransaction.length).toBeGreaterThan(3);
    expect(rows.memberReward.length).toBeGreaterThan(0);
    expect(
      (rows.memberReward as Array<{ redeemedAt: Date | null }>).some((r) => r.redeemedAt !== null)
    ).toBe(true);
    expect(rows.referral.length).toBe(1);
    expect(
      (rows.notification as Array<{ type: string }>)
        .map((n) => n.type)
        .filter((type) => ["BROADCAST", "SEGMENT"].includes(type))
    ).toHaveLength(2);
    expect(rows.notificationAuditLog.length).toBeGreaterThan(0);
    expect(rows.notificationDelivery.length).toBeGreaterThan(0);
    expect(rows.clinicAudience.length).toBe(1);
    expect(rows.clinicBilling.length).toBe(1);
    expect(rows.changeRequest.length).toBe(1);
    expect(rows.walletClass.length).toBeGreaterThan(0);
    expect(rows.walletObject.length).toBeGreaterThan(0);
    expect(rows.user.length).toBe(1);
    expect(rows.catalogItem.length).toBeGreaterThan(0);
    expect(rows.onboardingProgram.length).toBe(1);
    expect(
      (S0.realRows.clinic as { notificationsUsedThisMonth: number }).notificationsUsedThisMonth
    ).toBe(4);
    expect(S0.lists.clinics).toHaveLength(2);
    expect(S0.lists.members.length).toBe(6);
    expect(S0.lists.inbox).toHaveLength(1);
    expect(S0.lists.automation).toHaveLength(2);
    await expectPlatformTotalsExcludeSandboxes();
  });

  it("positive controls: the fakes and the mail spy do see real traffic", async () => {
    outbound.length = 0;
    // The one window where a (stubbed) send is expected: a real clinic's ticket mails Voone.
    allowOutbound = true;
    const mark = providerCalls.length;
    const member = await staffCreate(control, false, {
      name: "Control Persona",
      email: "control@isolation.test"
    });

    expect(providerCalls.slice(mark).some((c) => c.ids.includes(member.id))).toBe(true);

    const ticket = await call(
      "POST",
      `/clinics/${control.slug}/change-requests`,
      session(control.id),
      {
        type: "OTHER",
        title: "Duda de control",
        reason: "Necesito ayuda con esto."
      }
    );

    expect(ticket.status, JSON.stringify(ticket.body)).toBe(201);
    await drain();
    allowOutbound = false;
    expect(outbound.some((o) => o.url.includes("api.sendgrid.com"))).toBe(true);
  });

  it("enters test mode through the real API", async () => {
    await drain();
    outbound.length = 0;
    phaseStart = providerCalls.length;
    cardRefreshes.length = 0;
    googleSaveChecks.length = 0;
    deliveriesBefore = new Set(
      (await db.notificationDelivery.findMany({ select: { id: true } })).map((d) => d.id)
    );
    auditsBefore = new Set(
      (await db.notificationAuditLog.findMany({ select: { id: true } })).map((a) => a.id)
    );
    setFlag(true);

    const s = session(real.id);
    const status = await call("GET", `/clinics/${real.slug}/sandbox`, s);

    expect(status.body).toEqual({ available: true, exists: false, stale: false });

    const entered = await call("POST", `/clinics/${real.slug}/sandbox/enter`, s);

    expect(entered.status, JSON.stringify(entered.body)).toBe(200);
    expect(entered.body?.created).toBe(true);
    twin = entered.body?.twin as { id: string; slug: string };

    const row = await db.clinic.findUniqueOrThrow({ where: { id: twin.id } });

    expect(row).toMatchObject({ isSandbox: true, isActive: false, sandboxOfId: real.id });
    twinTemplateId = (await db.clinicTemplate.findUniqueOrThrow({ where: { clinicId: twin.id } }))
      .id;
    expect(twinTemplateId).not.toBe(real.templateId);
    twinClassIdsAtEntry = (
      await db.walletClass.findMany({ where: { clinicTemplateId: twinTemplateId } })
    ).map((c) => c.id);
    expect(twinClassIdsAtEntry).toEqual([]);

    expect((await call("GET", `/clinics/${real.slug}/sandbox`, s)).body).toEqual({
      available: true,
      exists: true,
      stale: false,
      twin
    });
  });

  it("the sandbox session works its own twin: members, passes, visits, tiers, rewards", async () => {
    const sb = session(twin.id, true);

    t.tina = await staffCreate(twin, true, { name: "Tina Prueba", email: "tina@prueba.test" });
    // A REAL client's email and a REAL client's phone: a new test member each time, never the
    // real client renamed (201, not the 200 of an update), and never messaged.
    t.sameEmail = await staffCreate(twin, true, {
      name: "Otra Persona",
      email: "ana.real@isolation.test"
    });
    t.samePhone = await staffCreate(twin, true, {
      name: "Tercera Persona",
      email: "tercera@prueba.test",
      phone: "611000002"
    });
    t.referred = await staffCreate(twin, true, {
      name: "Cuarta Persona",
      email: "cuarta@prueba.test"
    });

    for (const member of Object.values(t)) {
      const row = await db.member.findUniqueOrThrow({ where: { id: member.id } });

      expect(row.clinicId).toBe(twin.id);
    }

    // Apple for a test member, the twin's own serial; Google withheld in demo.
    expect(
      await db.walletObject.findUniqueOrThrow({
        where: { memberId_provider: { memberId: t.tina.id, provider: WalletProviderType.APPLE } }
      })
    ).toMatchObject({ externalObjectId: `voone-member-${t.tina.id}` });

    const tinaPass = await call("POST", `/clinics/${twin.slug}/members/${t.tina.id}/pass`, sb);

    expect(tinaPass.status, JSON.stringify(tinaPass.body)).toBe(200);
    expect(tinaPass.body?.googlePreview).toBe(true);

    // The pass-link email is never sent from a sandbox: the link is for the screen.
    const email = await call(
      "POST",
      `/clinics/${twin.slug}/members/${t.sameEmail.id}/pass/email`,
      sb
    );

    expect(email.status, JSON.stringify(email.body)).toBe(200);
    expect(email.body?.emailSent).toBe(false);
    expect(
      await db.walletObject.count({
        where: { memberId: t.tina.id, provider: WalletProviderType.GOOGLE }
      })
    ).toBe(0);

    // A tier reached, and a reward redeemed against the twin's own visit.
    await visit(twin, true, t.tina.id, 3000);
    await visit(twin, true, t.tina.id, 1500);

    const tinaRow = await db.member.findUniqueOrThrow({ where: { id: t.tina.id } });
    const baseTier = (await db.member.findUniqueOrThrow({ where: { id: t.referred.id } })).tier;

    expect(tinaRow.tier).not.toBe(baseTier);

    const v = await visit(twin, true, t.sameEmail.id, 300);

    twinVisitId = String(v.visitId);
    await redeemFirstReward(twin, true, t.sameEmail.id, twinVisitId);

    // The points routes by member id, the twin's own member: allowed (or refused by the programme
    // rule, never by the scope check).
    for (const action of ["credit", "redeem", "claw-back"]) {
      const res = await call("POST", `/members/${t.tina.id}/points/${action}`, sb, {
        points: 10,
        reason: "Prueba",
        idempotencyKey: nextKey(action)
      });

      expect(res.status, `${action} ${JSON.stringify(res.body)}`).not.toBe(403);
      expect(res.status, action).toBeLessThan(500);
    }

    // A directory edit of a test member.
    const patched = await call("PATCH", `/clinics/${twin.slug}/members/${t.samePhone.id}`, sb, {
      name: "Tercera Cambiada"
    });

    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
  });

  it("refers one test member from another, inside the twin only", async () => {
    // There is no staff route that records a referral: the only one is the public sign-up, which
    // refuses a twin by design (it is the strict resolver). Proven here, then the service is called
    // with the twin's id, as the sign-up would.
    const refused = await call("POST", `/clinics/${twin.slug}/members`, session(twin.id, true), {
      name: "Quinta Persona",
      phone: "611000077",
      consentMarketing: false,
      consentSource: "staff_entry",
      acceptedPrivacy: true,
      referredByCode: t.tina.code
    });

    expect(refused.status).toBe(404);
    expect(await db.member.count({ where: { phone: "+34611000077" } })).toBe(0);

    const points = new PointsService(
      new PrismaPointsLedgerRepository(db),
      new PrismaMemberPointsCache(db),
      { enqueueMemberSync: async () => {}, close: async () => {} } as never
    );
    const referrals = new ReferralService(db, points);

    // A REAL member's code, used inside the twin: nobody is found, nobody is rewarded.
    expect(
      await referrals.register({
        clinicId: twin.id,
        referredMemberId: t.samePhone.id,
        code: real.members.ana.code
      })
    ).toEqual({ registered: false, reason: "no_referrer" });

    // A real clinic's id with a twin member: the twin member is not found in the real clinic.
    expect(
      await referrals.register({
        clinicId: real.id,
        referredMemberId: t.referred.id,
        code: real.members.ana.code
      })
    ).toEqual({ registered: false, reason: "no_referrer" });

    // A twin member's code at another real clinic's public sign-up: no referral is recorded and the
    // twin member is not credited. (On the control clinic, so the real clinic's snapshot holds.)
    // The window holds the control clinic's traffic only: the twin's own work settles first.
    await drain();
    const window = { calls: providerCalls.length, refreshes: cardRefreshes.length };

    await publishProgramme(control.id);
    const signUp = await call(
      "POST",
      `/clinics/${control.slug}/members`,
      {},
      {
        name: "Visitante Control",
        phone: "611000088",
        birthDate: "1991-01-01",
        sex: "otro",
        consentMarketing: false,
        acceptedPrivacy: true,
        referredByCode: t.tina.code
      }
    );

    expect(signUp.status, JSON.stringify(signUp.body)).toBe(200);
    expect(await db.referral.count({ where: { clinicId: control.id } })).toBe(0);
    expect(await db.referral.count({ where: { referrerId: t.tina.id } })).toBe(0);
    await drain();
    controlWindows.push({
      calls: [window.calls, providerCalls.length],
      refreshes: [window.refreshes, cardRefreshes.length]
    });

    // The legitimate one: a test member refers another, and the first payment counts it.
    expect(
      await referrals.register({
        clinicId: twin.id,
        referredMemberId: t.referred.id,
        code: t.tina.code
      })
    ).toMatchObject({ registered: true, referrerId: t.tina.id });
    await visit(twin, true, t.referred.id, 65);
    expect(
      await db.referral.findUniqueOrThrow({ where: { referredId: t.referred.id } })
    ).toMatchObject({ clinicId: twin.id, referrerId: t.tina.id, countedAt: expect.any(Date) });
  });

  it("sends a broadcast and a segment message to test members only, on the twin's own quota", async () => {
    const sb = session(twin.id, true);

    await db.member.updateMany({
      where: { id: { in: [t.tina.id, t.sameEmail.id] } },
      data: { consentMarketing: true }
    });

    const broadcast = await call("POST", `/clinics/${twin.id}/notifications/broadcast`, sb, {
      header: "Prueba",
      body: "Un mensaje de prueba.",
      notify: true
    });

    expect(broadcast.status, JSON.stringify(broadcast.body)).toBe(202);

    const segment = await call("POST", `/clinics/${twin.id}/notifications/segment`, sb, {
      header: "Segmento",
      body: "Solo a unos pocos.",
      notify: false,
      segment: {}
    });

    expect(segment.status, JSON.stringify(segment.body)).toBe(202);

    const single = await call("POST", `/members/${t.tina.id}/notifications`, sb, {
      header: "Hola",
      body: "Un mensaje directo.",
      notify: false
    });

    expect(single.status, JSON.stringify(single.body)).toBe(202);
    await drain();

    const deliveries = await db.notificationDelivery.findMany({
      where: { notification: { clinicId: twin.id } }
    });

    expect(deliveries.length, "the twin's messages reached its test members").toBeGreaterThan(0);
    expect(
      (await db.clinic.findUniqueOrThrow({ where: { id: twin.id } })).notificationsUsedThisMonth
    ).toBeGreaterThan(0);

    const audience = await call("POST", `/clinics/${twin.id}/audiences`, sb, {
      name: "Prueba fieles",
      criteria: { inactiveDays: 30 }
    });

    expect(audience.status, JSON.stringify(audience.body)).toBeLessThan(300);
  });

  it("edits a treatment through an auto-approved change request, in the twin only", async () => {
    const sb = session(twin.id, true);
    const listed = (await read(`/clinics/${twin.slug}/treatments`, sb)) as Json;
    // A clinic on a programme lists its catalogue as its treatments.
    const twinTreatment = (
      listed.items as Array<{ id: string; name: string; priceEuro: number }>
    )[0];

    editedTreatment = { name: twinTreatment.name, priceEuro: twinTreatment.priceEuro };
    expect(twinTreatment.priceEuro).not.toBe(75);
    const edit = await call("POST", `/clinics/${twin.slug}/change-requests`, sb, {
      type: "SERVICE_EDIT",
      title: "Precio de prueba",
      reason: "Probar un cambio de precio.",
      targetRef: { treatmentId: twinTreatment.id },
      proposed: { priceEuro: 75 }
    });

    expect(edit.status, JSON.stringify(edit.body)).toBe(201);
    expect(edit.body).toMatchObject({ status: "RESOLVED", autoApproved: true });
    const after = (await read(`/clinics/${twin.slug}/treatments`, sb)) as Json;

    expect(
      (after.items as Array<{ name: string; priceEuro: number }>).find(
        (row) => row.name === editedTreatment.name
      )?.priceEuro
    ).toBe(75);
  });

  it("issues a Google pass in live status into the twin's OWN class", async () => {
    setGoogleStatus("live");

    try {
      const mark = providerCalls.length;

      t.live = await staffCreate(twin, true, { name: "Persona Live", email: "live@prueba.test" });

      const google = providerCalls.slice(mark).filter((c) => c.provider === "GOOGLE");

      expect(google.find((c) => c.op === "issue")?.ids).toContain(t.live.id);

      const cls = await db.walletClass.findFirstOrThrow({
        where: { clinicTemplateId: twinTemplateId, provider: WalletProviderType.GOOGLE }
      });

      expect(cls.externalClassId).toContain(twinTemplateId);
    } finally {
      setGoogleStatus("demo");
    }

    // A failed wallet object in the twin: walletInfrastructure must not count it.
    await db.walletObject.updateMany({
      where: { memberId: t.live.id },
      data: { status: WalletSyncStatus.FAILED }
    });
  });

  /* ---------------------------------------------------------------------------------------- */
  /* Attacks                                                                                    */
  /* ---------------------------------------------------------------------------------------- */

  /**
   * A 403, or a 404 the ROUTE gave (it names a code). The app's catch-all 404 ("Not found", no
   * code) means the path matched no route at all, which proves nothing, so it does not count.
   */
  const isRefusal = (res: { status: number; body: Json | null }): boolean =>
    res.status === 403 ||
    (res.status === 404 && !(res.body?.message === "Not found" && res.body.code === undefined));

  // A refusal is a 403 or a 404 (as each route designs it), never a success and never a crash.
  // Each table below collects every request that was NOT refused into one list, so one run shows
  // every leak at once rather than the first only.

  /**
   * Every admin route that names a clinic (in its path under any prefix, or in `?clinicId=`), sent
   * with the given session: each must be the scope check's own 403, not a 404 or a role refusal,
   * so the assertion proves the /admin scope middleware itself refused it.
   */
  const adminClinicRoutes = (clinicId: string): Array<[string, string, unknown?]> => [
    ["GET", `/admin/clinics/${clinicId}`],
    ["PATCH", `/admin/clinics/${clinicId}`, { name: "Hackeado" }],
    ["DELETE", `/admin/clinics/${clinicId}`],
    ["POST", `/admin/clinics/${clinicId}/activate`],
    ["GET", `/admin/clinics/${clinicId}/billing`],
    ["POST", `/admin/clinics/${clinicId}/billing/invites`, {}],
    ["GET", `/admin/clinics/${clinicId}/change-requests`],
    ["POST", `/admin/clinics/${clinicId}/credentials/share`],
    ["GET", `/admin/clinics/${clinicId}/onboarding/catalog`],
    ["GET", `/admin/clinics/${clinicId}/onboarding/bonos`],
    ["GET", `/admin/clinics/${clinicId}/onboarding/programs`],
    ["GET", `/admin/clinics/${clinicId}/onboarding/perk-values`],
    [
      "PUT",
      `/admin/clinics/${clinicId}/onboarding/perk-values`,
      { diag: 1, mejora: 1, sorpresa: 1 }
    ],
    ["GET", `/admin/clinics/${clinicId}/onboarding/prize-status`],
    ["GET", `/admin/clinics/${clinicId}/onboarding/recalibration`],
    ["GET", `/admin/notifications/clinics/${clinicId}`],
    ["GET", `/Admin/Notifications/Clinics/${clinicId}`],
    ["GET", `/ADMIN/CLINICS/${clinicId}/onboarding/perk-values`],
    ["GET", `/admin/change-requests?clinicId=${clinicId}`]
  ];

  const expectAdminScopeRefusals = async (clinicId: string, headers: Headers) => {
    const wrong: string[] = [];

    for (const [method, path, body] of adminClinicRoutes(clinicId)) {
      const res = await call(method, path, headers, body);

      if (res.status !== 403 || res.body?.code !== "CLINIC_SCOPE_MISMATCH") {
        wrong.push(`${method} ${path} -> ${res.status} ${JSON.stringify(res.body).slice(0, 120)}`);
      }
    }

    expect(wrong, "admin routes naming a clinic, not refused by the scope check").toEqual([]);
  };

  it("from the sandbox session: every write aimed at the real clinic is refused", async () => {
    const sb = session(twin.id, true);
    const ana = real.members.ana.id;
    const bea = real.members.bea.id;
    // A body the template route accepts, so a refusal is the scope's and not the validator's.
    const { presetId } = await db.clinicTemplate.findUniqueOrThrow({
      where: { id: real.templateId }
    });
    const templatePatch = { presetId, programName: "Hackeado", hexBackgroundColor: "#000000" };
    const attempts: Array<[string, string, unknown?, Headers?]> = [
      // The real slug, with the sandbox session.
      [
        "POST",
        `/clinics/${real.slug}/members/pass`,
        { name: "Intruso Prueba", email: "x@prueba.test" }
      ],
      [
        "POST",
        `/clinics/${real.slug}/members/${ana}/visits`,
        { kind: "PAYMENT", lines: [{ amountEuro: 10 }], idempotencyKey: nextKey("a") }
      ],
      [
        "POST",
        `/clinics/${real.slug}/members/${ana}/points`,
        { points: 5, label: "x", idempotencyKey: nextKey("a") }
      ],
      ["PATCH", `/clinics/${real.slug}/members/${ana}`, { name: "Hackeada Real" }],
      ["DELETE", `/clinics/${real.slug}/members/${ana}`],
      ["POST", `/clinics/${real.slug}/treatments`, { name: "Intruso", priceEuro: 1 }],
      ["PATCH", `/clinics/${real.slug}/treatments/${real.treatmentId}`, { priceEuro: 1 }],
      ["POST", `/clinics/${real.slug}/bonos`, { name: "Intruso", sessions: 2, priceEuro: 10 }],
      [
        "POST",
        `/clinics/${real.slug}/change-requests`,
        {
          type: "SERVICE_ADD",
          title: "x",
          reason: "Intruso intruso.",
          proposed: { name: "X", priceEuro: 1 }
        }
      ],
      [
        "POST",
        `/clinics/${real.id}/notifications/broadcast`,
        { header: "x", body: "x", notify: true }
      ],
      [
        "POST",
        `/clinics/${real.id}/notifications/segment`,
        { header: "x", body: "x", notify: true, segment: {} }
      ],
      ["POST", `/clinics/${real.id}/audiences`, { name: "x", criteria: {} }],
      ["DELETE", `/clinics/${real.id}/audiences/${real.audienceId}`],
      ["PATCH", `/clinics/${real.id}/notification-settings`, { marketingEnabled: false }],
      ["POST", `/clinics/${real.slug}/sandbox/reset`],
      ["POST", `/clinics/${real.slug}/sandbox/enter`],
      // Real ids on the routes that name a member, a notification or a template by id.
      [
        "POST",
        `/members/${ana}/points/credit`,
        { points: 5, reason: "x", idempotencyKey: nextKey("a") }
      ],
      [
        "POST",
        `/members/${ana}/points/redeem`,
        { points: 5, reason: "x", idempotencyKey: nextKey("a") }
      ],
      [
        "POST",
        `/members/${ana}/points/claw-back`,
        { points: 5, reason: "x", idempotencyKey: nextKey("a") }
      ],
      ["POST", `/members/${bea}/notifications`, { header: "x", body: "x", notify: true }],
      ["DELETE", `/notifications/${real.notificationId}`],
      ["GET", `/members/${ana}/pass/apple`],
      ["GET", `/dashboard/overview?clinicId=${real.id}`],
      ["GET", `/members?clinicId=${real.id}`],
      // Reads of the real clinic's data from the sandbox session: refused too, not only writes.
      ["GET", `/members/${ana}`],
      ["GET", `/members/${ana}/notification-quota`],
      ["GET", `/notifications/${real.notificationId}`],
      ["GET", `/clinics/${real.id}/notifications`],
      ["GET", `/clinics/${real.slug}/members`],
      ["GET", `/clinics/${real.slug}/members/${ana}`],
      ["GET", `/templates/current?clinicId=${real.id}`],
      ["GET", `/points/treatments?clinicId=${real.id}`],
      ["GET", `/admin/clinics/${real.id}`],
      ["GET", `/admin/clinics/${real.id}/change-requests`],
      ["GET", `/admin/notifications/clinics/${real.id}`],
      ["GET", "/admin/members"],
      ["PATCH", `/templates/${real.templateId}`, templatePatch, { "x-clinic-id": real.id }],
      ["PATCH", `/templates/${real.templateId}?clinicId=${real.id}`, templatePatch],
      ["PATCH", `/templates/${real.templateId}`, templatePatch, { "x-clinic-id": twin.id }],
      ["PATCH", `/templates/${real.templateId}?clinicId=${twin.id}`, templatePatch],
      // The admin by-id routes with the real clinic's id.
      ["PATCH", `/admin/clinics/${real.id}`, { name: "Hackeado" }],
      ["DELETE", `/admin/clinics/${real.id}`],
      // Express matches paths in any case; the scope check must too.
      ["DELETE", `/ADMIN/Clinics/${real.id}`],
      [
        "PUT",
        `/Admin/Clinics/${real.id}/onboarding/perk-values`,
        { diag: 1, mejora: 1, sorpresa: 1 }
      ],
      ["POST", `/admin/clinics/${real.id}/activate`],
      [
        "PUT",
        `/admin/clinics/${real.id}/onboarding/perk-values`,
        { diag: 1, mejora: 1, sorpresa: 1 }
      ],
      ["POST", `/admin/clinics/${real.id}/credentials/share`],
      [
        "POST",
        `/admin/change-requests/${real.changeRequestId}/messages`,
        { body: "Intruso desde prueba." }
      ],
      ["PATCH", `/admin/change-requests/${real.changeRequestId}/status`, { status: "RESOLVED" }],
      // The twin's slug, the matching session, and a REAL child id.
      [
        "POST",
        `/clinics/${twin.slug}/members/${ana}/visits`,
        { kind: "PAYMENT", lines: [{ amountEuro: 10 }], idempotencyKey: nextKey("a") }
      ],
      ["POST", `/clinics/${twin.slug}/visits/${real.visitId}/void`, {}],
      ["POST", `/clinics/${twin.slug}/members/${bea}/rewards/${real.rewardId}/redeem`, {}],
      ["POST", `/clinics/${twin.slug}/members/${ana}/pass`],
      ["POST", `/clinics/${twin.slug}/members/${ana}/pass/email`],
      [
        "POST",
        `/clinics/${twin.slug}/members/${ana}/points`,
        { points: 5, label: "x", idempotencyKey: nextKey("a") }
      ],
      ["GET", `/clinics/${twin.slug}/members/${ana}`],
      ["PATCH", `/clinics/${twin.slug}/members/${ana}`, { name: "Hackeada Real" }],
      ["DELETE", `/clinics/${twin.slug}/members/${ana}`],
      ["GET", `/clinics/${twin.slug}/members/${ana}/bonos`],
      ["PATCH", `/clinics/${twin.slug}/treatments/${real.treatmentId}`, { priceEuro: 1 }],
      ["DELETE", `/clinics/${twin.slug}/treatments/${real.treatmentId}`],
      ["PATCH", `/clinics/${twin.slug}/bonos/${real.bonoPlanId}`, { name: "Hackeado" }],
      ["DELETE", `/clinics/${twin.slug}/bonos/${real.bonoPlanId}`],
      ["DELETE", `/clinics/${twin.id}/audiences/${real.audienceId}`],
      ["GET", `/clinics/${twin.slug}/change-requests/${real.changeRequestId}`],
      [
        "POST",
        `/clinics/${twin.slug}/change-requests/${real.changeRequestId}/messages`,
        { body: "Intruso desde prueba." }
      ],
      [
        "POST",
        `/clinics/${twin.slug}/change-requests/${real.changeRequestId}/reopen`,
        { message: "Reabrir desde prueba." }
      ],
      [
        "POST",
        `/clinics/${twin.slug}/change-requests`,
        {
          type: "SERVICE_EDIT",
          title: "x",
          reason: "Editar lo real.",
          targetRef: { treatmentId: real.treatmentId },
          proposed: { priceEuro: 1 }
        }
      ],
      [
        "POST",
        `/clinics/${twin.slug}/members/${t.tina.id}/visits`,
        { kind: "BONO_SESSION", planId: real.bonoPlanId, idempotencyKey: nextKey("a") }
      ],
      [
        "POST",
        `/clinics/${twin.slug}/members/${t.sameEmail.id}/rewards/${real.rewardId}/redeem`,
        { visitId: real.visitId }
      ]
    ];

    const outcomes: string[] = [];

    for (const [method, path, body, extra] of attempts) {
      const res = await call(method, path, { ...sb, ...(extra ?? {}) }, body);

      if (!isRefusal(res)) {
        outcomes.push(
          `${method} ${path} -> ${res.status} ${JSON.stringify(res.body).slice(0, 160)}`
        );
      }
    }

    // A read of a real member's rewards through the twin's route finds nothing: the list is scoped
    // by the twin's id, so it answers 200 with an empty list rather than a 404, and discloses nothing.
    const rewards = await call("GET", `/clinics/${twin.slug}/members/${bea}/rewards`, sb);

    // NOT refused (200), but it reflects nothing of the real member: the answer is exactly the one a
    // member id that exists nowhere gets. Reported as such rather than counted as a refusal.
    const nobody = await call(
      "GET",
      `/clinics/${twin.slug}/members/00000000-0000-4000-8000-000000000000/rewards`,
      sb
    );

    expect(rewards.status).toBe(nobody.status);
    expect(rewards.body).toEqual(nobody.body);
    if (rewards.status === 200) expect(rewards.body?.rewards).toEqual([]);

    // One list, so every leak shows at once rather than the first only.
    expect(outcomes, "requests from the sandbox session that were NOT refused").toEqual([]);

    // Every admin route naming the REAL clinic, and (except the twin's own /admin/clinics/<id>
    // routes, which Settings uses) the twin itself under any other prefix.
    await expectAdminScopeRefusals(real.id, sb);
    for (const path of [
      `/admin/notifications/clinics/${twin.id}`,
      `/admin/change-requests?clinicId=${twin.id}`,
      "/admin/overview",
      "/admin/clinics"
    ]) {
      const res = await call("GET", path, sb);

      expect(res.status, path).toBe(403);
      expect(res.body?.code, path).toBe("CLINIC_SCOPE_MISMATCH");
    }

    // A BONO visit with a real plan id and a redeem with a real visit id: if the route answered at
    // all, nothing of the real clinic may have moved (the S0 comparison below checks the rows).
    await drain();
  });

  it("as an admin: the twin can be neither activated nor deleted on its own", async () => {
    // Activate: the admin by-id read does not find a twin (404), and the handler refuses one anyway.
    const activate = await call("POST", `/admin/clinics/${twin.id}/activate`, ADMIN);

    expect([403, 404], JSON.stringify(activate.body)).toContain(activate.status);

    const remove = await call("DELETE", `/admin/clinics/${twin.id}`, ADMIN);

    expect(remove.status).toBe(403);
    expect(remove.body?.code).toBe("SANDBOX_ACTION_BLOCKED");

    const patch = await call("PATCH", `/admin/clinics/${twin.id}`, ADMIN, { isActive: true });

    expect(patch.status).toBe(403);
    expect(await db.clinic.findUniqueOrThrow({ where: { id: twin.id } })).toMatchObject({
      isActive: false,
      isSandbox: true
    });
  });

  it("from the real session (and from no session): the twin cannot be touched", async () => {
    const before = await clinicRows(twin.id);
    const rs = session(real.id);
    const tina = t.tina.id;
    const attempts: Array<[string, string, Headers, unknown?]> = [
      ["GET", `/clinics/${twin.slug}/members`, rs],
      [
        "POST",
        `/clinics/${twin.slug}/members/pass`,
        rs,
        { name: "Intruso Real", email: "x@real.test" }
      ],
      [
        "POST",
        `/clinics/${twin.slug}/members/${tina}/visits`,
        rs,
        { kind: "PAYMENT", lines: [{ amountEuro: 10 }], idempotencyKey: nextKey("r") }
      ],
      [
        "POST",
        `/clinics/${real.slug}/members/${tina}/visits`,
        rs,
        { kind: "PAYMENT", lines: [{ amountEuro: 10 }], idempotencyKey: nextKey("r") }
      ],
      ["PATCH", `/clinics/${real.slug}/members/${tina}`, rs, { name: "Hackeada Prueba" }],
      ["DELETE", `/clinics/${real.slug}/members/${tina}`, rs],
      [
        "POST",
        `/members/${tina}/points/credit`,
        rs,
        { points: 5, reason: "x", idempotencyKey: nextKey("r") }
      ],
      ["POST", `/members/${tina}/notifications`, rs, { header: "x", body: "x", notify: true }],
      ["GET", `/members/${tina}/pass/apple`, rs],
      [
        "POST",
        `/clinics/${twin.id}/notifications/broadcast`,
        rs,
        { header: "x", body: "x", notify: true }
      ],
      ["GET", `/dashboard/overview?clinicId=${twin.id}`, rs],
      [
        "PATCH",
        `/templates/${twinTemplateId}`,
        { ...rs, "x-clinic-id": real.id },
        {
          presetId: (await db.clinicTemplate.findUniqueOrThrow({ where: { id: twinTemplateId } }))
            .presetId,
          programName: "Hackeado",
          hexBackgroundColor: "#000000"
        }
      ],
      ["PATCH", `/admin/clinics/${twin.id}`, rs, { name: "Hackeado" }],
      ["POST", `/clinics/${twin.slug}/sandbox/reset`, rs],
      [
        "PUT",
        `/admin/clinics/${twin.id}/onboarding/perk-values`,
        rs,
        { diag: 1, mejora: 1, sorpresa: 1 }
      ],
      [
        "PUT",
        `/Admin/Clinics/${twin.id}/onboarding/perk-values`,
        rs,
        { diag: 1, mejora: 1, sorpresa: 1 }
      ],
      // The staff key alone (a caller from before the frontend sent the scope headers).
      ["GET", `/clinics/${twin.slug}/members`, STAFF],
      [
        "POST",
        `/members/${tina}/points/credit`,
        STAFF,
        { points: 5, reason: "x", idempotencyKey: nextKey("r") }
      ],
      ["GET", `/dashboard/overview?clinicId=${twin.id}`, STAFF],
      // No staff key at all: the public never learns a twin exists.
      ["GET", `/clinics/${twin.slug}`, {}],
      ["GET", `/clinics/${twin.slug}/club`, {}],
      [
        "POST",
        `/clinics/${twin.slug}/members`,
        {},
        {
          name: "Público Prueba",
          phone: "611000066",
          birthDate: "1990-01-01",
          sex: "otro",
          consentMarketing: false,
          acceptedPrivacy: true
        }
      ],
      ["GET", `/templates/current?clinicId=${twin.id}`, {}]
    ];
    const outcomes: string[] = [];

    for (const [method, path, headers, body] of attempts) {
      const res = await call(method, path, headers, body);

      if (!isRefusal(res)) {
        outcomes.push(
          `${method} ${path} -> ${res.status} ${JSON.stringify(res.body).slice(0, 160)}`
        );
      }
    }

    expect(outcomes, "requests at the twin that were NOT refused").toEqual([]);
    // The real session, and the bare staff key, on every admin route naming the twin.
    await expectAdminScopeRefusals(twin.id, rs);
    await expectAdminScopeRefusals(twin.id, STAFF);
    await drain();
    expect(await clinicRows(twin.id)).toEqual(before);
  });

  /* ---------------------------------------------------------------------------------------- */
  /* Mid-flight, then reset                                                                     */
  /* ---------------------------------------------------------------------------------------- */

  it("while the twin is FULL: every real and platform figure is still S0", async () => {
    const twinMembers = await db.member.count({ where: { clinicId: twin.id } });

    expect(
      twinMembers,
      "the twin holds test data, so an aggregate that counted it would show"
    ).toBeGreaterThan(4);
    expect(
      await db.walletObject.count({
        where: { member: { clinicId: twin.id }, status: WalletSyncStatus.FAILED }
      })
    ).toBeGreaterThan(0);

    const mid = await snapshot();

    expectSameAs(mid, S0);
    await expectPlatformTotalsExcludeSandboxes();

    // In one database snapshot, the platform aggregates with and without every twin row: equal.
    const { withTwin, withoutTwin } = await platformWithoutTwin(twin.id);

    expect(withTwin).toEqual(withoutTwin);

    // No platform list names the twin or one of its members anywhere.
    const { raw } = await platformLists([real.id, bystander.id]);
    const text = JSON.stringify(raw);
    const twinMemberIds = (await db.member.findMany({ where: { clinicId: twin.id } })).map(
      (m) => m.id
    );

    expect(text).not.toContain(twin.id);
    expect(text).not.toContain(twin.slug);
    for (const id of twinMemberIds) expect(text).not.toContain(id);

    // Every notification recipient and audit row written since entering is the twin's.
    const deliveries = await db.notificationDelivery.findMany({
      where: {
        id: { notIn: [...deliveriesBefore] },
        member: { clinicId: { in: [twin.id, real.id, bystander.id] } }
      },
      include: {
        member: { select: { clinicId: true } },
        notification: { select: { clinicId: true } }
      }
    });

    expect(deliveries.length).toBeGreaterThan(0);
    for (const d of deliveries) {
      expect(d.member.clinicId, `delivery ${d.id}`).toBe(twin.id);
      expect(d.notification.clinicId).toBe(twin.id);
    }

    const audits = await db.notificationAuditLog.findMany({
      where: {
        id: { notIn: [...auditsBefore] },
        clinicId: { in: [twin.id, real.id, bystander.id] }
      }
    });

    expect(audits.length).toBeGreaterThan(0);
    for (const a of audits) expect(a.clinicId).toBe(twin.id);
  });

  it("resets through the API: the twin is empty and current, its template and class kept", async () => {
    await drain();

    const objectsBefore = await db.walletObject.findMany({
      where: { member: { clinicId: twin.id } }
    });
    const classesBefore = sortRows(
      await db.walletClass.findMany({ where: { clinicTemplateId: twinTemplateId } })
    );
    const resetMark = providerCalls.length;

    expect(objectsBefore.length).toBeGreaterThan(0);

    const res = await call("POST", `/clinics/${real.slug}/sandbox/reset`, session(real.id));

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ twin });
    await drain();

    // Revocations named the twin's objects, each once, and nothing else.
    const revokes = providerCalls.slice(resetMark).filter((c) => c.op === "revoke");

    expect(sortRows(revokes.map((c) => c.ids[0]))).toEqual(
      sortRows(objectsBefore.map((o) => o.externalObjectId))
    );
    expect(providerCalls.slice(resetMark).filter((c) => c.op !== "revoke")).toEqual([]);

    const empty = await clinicRows(twin.id);

    for (const table of [...CLINIC_TABLES, ...MEMBER_TABLES, ...INDIRECT_TABLES]) {
      if (
        [
          "clinicTemplate",
          "walletClass",
          "clinicTreatment",
          "catalogItem",
          "onboardingProgram",
          "bonoPlan",
          "clinicNotificationSettings",
          "clinicAutomation"
        ].includes(table)
      )
        continue;

      expect(empty[table], `twin ${table} after reset`).toEqual([]);
    }

    expect(
      (empty.clinic as { notificationsUsedThisMonth: number }).notificationsUsedThisMonth
    ).toBe(0);
    expect((empty.clinicTemplate as Array<{ id: string }>)[0].id).toBe(twinTemplateId);
    expect(empty.walletClass).toEqual(classesBefore);
    // The copy is current again: the edited treatment is back to the real price.
    const listed = (await read(`/clinics/${twin.slug}/treatments`, session(twin.id, true))) as Json;

    expect(
      (listed.items as Array<{ name: string; priceEuro: number }>).find(
        (row) => row.name === editedTreatment.name
      )?.priceEuro
    ).toBe(editedTreatment.priceEuro);
    expect(await new SandboxService(db).copyStatus(twin.id)).toEqual({ stale: false });
    expect((await call("GET", `/clinics/${real.slug}/sandbox`, session(real.id))).body).toEqual({
      available: true,
      exists: true,
      stale: false,
      twin
    });
  });

  it("after the reset: the real clinic, the bystander and the platform are byte-for-byte S0", async () => {
    const after = await snapshot();

    expectSameAs(after, S0);
    await expectPlatformTotalsExcludeSandboxes();
  });

  it("every provider call, refresh and mail of the whole sandbox phase named sandbox ids only", async () => {
    await drain();

    const forbidden = await realIds();
    const inWindow = (index: number, key: "calls" | "refreshes") =>
      controlWindows.some((w) => index >= w[key][0] && index < w[key][1]);
    const twinIds = new Set(Object.values(t).map((m) => m.id));

    // The control clinic's own traffic (a public sign-up there, inside this phase) names no test
    // member, and is then left out of the checks below.
    for (const [index, c] of providerCalls.entries()) {
      if (index >= phaseStart && inWindow(index, "calls")) {
        expect(c.ids.filter((id) => [...twinIds].some((m) => id.includes(m)))).toEqual([]);
      }
    }

    const calls: ProviderCall[] = providerCalls
      .map((c, index) => ({ c, index }))
      .filter(({ index }) => index >= phaseStart && !inWindow(index, "calls"))
      .map(({ c }) => c);
    const leaked = calls.filter((c) => c.ids.some((id) => forbidden.has(id)));

    expect(calls.length, "the sandbox phase did reach the (fake) providers").toBeGreaterThan(0);
    expect(leaked, "provider calls naming a real id").toEqual([]);

    // And positively: every member, object and serial named is a (former) test member's.
    const testMemberIds = new Set(Object.values(t).map((m) => m.id));

    for (const c of calls) {
      for (const id of c.ids) {
        const member =
          id.match(/(?:voone-member-|member_)([0-9a-f-]{36})$/)?.[1] ??
          (testMemberIds.has(id) ? id : null);

        if (member) expect(testMemberIds.has(member), `${c.provider} ${c.op} ${id}`).toBe(true);
      }
    }

    for (const [index, clinicId] of cardRefreshes.entries()) {
      if (!inWindow(index, "refreshes")) expect(clinicId, "card refresh asked for").toBe(twin.id);
    }
    // The control clinic's public sign-up in this phase asks too; nobody else but test members.
    const controlMembers = new Set(
      (await db.member.findMany({ where: { clinicId: control.id }, select: { id: true } })).map(
        (m) => m.id
      )
    );

    expect(
      googleSaveChecks.filter((id) => !testMemberIds.has(id) && !controlMembers.has(id))
    ).toEqual([]);
    expect(outbound, "requests that left the machine during the sandbox phase").toEqual([]);
  });
});

/* ------------------------------------------------------------------------------------------ */
/* The real clinic's delete takes its twin                                                      */
/* ------------------------------------------------------------------------------------------ */

describe("deleting the REAL clinic through the admin route", () => {
  it("removes the twin with it, revokes only the twin's passes, and leaves the bystander alone", async () => {
    setFlag(true);

    const doomed = await makeClinic("del");
    const s = session(doomed.id);

    await staffCreate(doomed, false, { name: "Real Borrable", email: "borrable@isolation.test" });

    const entered = await call("POST", `/clinics/${doomed.slug}/sandbox/enter`, s);

    expect(entered.status, JSON.stringify(entered.body)).toBe(200);

    const doomedTwin = entered.body?.twin as { id: string; slug: string };
    const twinTemplate = await db.clinicTemplate.findUniqueOrThrow({
      where: { clinicId: doomedTwin.id }
    });

    setGoogleStatus("live");
    try {
      await staffCreate(doomedTwin, true, { name: "Prueba Borrable", email: "pb@prueba.test" });
    } finally {
      setGoogleStatus("demo");
    }
    await drain();

    const twinObjects = await db.walletObject.findMany({
      where: { member: { clinicId: doomedTwin.id } }
    });

    expect(twinObjects.length).toBeGreaterThan(0);
    expect(
      await db.walletClass.count({ where: { clinicTemplateId: twinTemplate.id } })
    ).toBeGreaterThan(0);

    const bystanderBefore = await clinicRows(bystander.id);
    const bystanderReadsBefore = await clinicReads(bystander);
    const mark = providerCalls.length;
    const res = await call("DELETE", `/admin/clinics/${doomed.id}`, ADMIN);

    expect(res.status, JSON.stringify(res.body)).toBe(204);
    await drain();

    expect(await db.clinic.count({ where: { id: { in: [doomed.id, doomedTwin.id] } } })).toBe(0);
    expect(await db.clinicTemplate.count({ where: { id: twinTemplate.id } })).toBe(0);
    expect(await db.walletClass.count({ where: { clinicTemplateId: twinTemplate.id } })).toBe(0);
    expect(await db.member.count({ where: { clinicId: doomedTwin.id } })).toBe(0);

    const revokes = providerCalls.slice(mark).filter((c) => c.op === "revoke");

    expect(sortRows(revokes.map((c) => c.ids[0]))).toEqual(
      sortRows(twinObjects.map((o) => o.externalObjectId))
    );
    expect(await clinicRows(bystander.id)).toEqual(bystanderBefore);
    expect(await clinicReads(bystander)).toEqual(bystanderReadsBefore);
    setFlag(false);
  });
});
