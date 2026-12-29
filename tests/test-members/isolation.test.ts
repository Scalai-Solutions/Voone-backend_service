import type { Server } from "node:http";

import { Prisma, PrismaClient, WalletProviderType, WalletSyncStatus } from "@prisma/client";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { closeServer, listenLoopback } from "../helpers/loopback";
import { providerCalls } from "./isolation-fakes";

/**
 * The acceptance test of test members (spec "Acceptance test", rules R1 to R5): test members do
 * everything a client does, in the clinic's own real programme, and no figure moves.
 *
 * The REAL app (buildApp) over HTTP, on the real database, with recording fakes at the leaves
 * only: the Apple and Google providers, the APNs channel, and `fetch` for anything leaving the
 * machine. Background work is tracked and drained before every snapshot, as in
 * tests/sandbox/isolation.test.ts, which this follows.
 *
 * Three phases, in order:
 *   1. seed two clinics that will hold test members (one on a programme, one on hand-typed
 *      points, because a programme refuses those) and a bystander, and take S0;
 *   2. only test members act. S1 must equal S0, and nobody real may have been touched;
 *   3. real activity WITH test members present (a broadcast, a card redesign, a real person using
 *      a test member's code): each figure moves by exactly the real part.
 *
 * Figures over the whole platform are compared inside one RepeatableRead transaction, with and
 * without the test members, because other test files write to the same database in parallel.
 *
 * Not covered:
 *   - the send history, GET /clinics/:id/notifications: it lists sends that reached only test
 *     members, with nothing to say so. A list, not a figure, so it is left out of the snapshot;
 *   - `usesDefaults` in the automation report (see where S0 is taken).
 */
const KEY = vi.hoisted(() => {
  // dotenv never overrides a variable that is already set, even to "": this keeps a developer's
  // own .env (which may hold real Google or Stripe keys) out of this file.
  for (const name of [
    "GOOGLE_WALLET_ISSUER_ID",
    "GOOGLE_WALLET_SERVICE_ACCOUNT_EMAIL",
    "GOOGLE_WALLET_SERVICE_ACCOUNT_KEY",
    "STRIPE_SECRET_KEY",
    "STRIPE_WEBHOOK_SECRET"
  ]) {
    process.env[name] = "";
  }

  return "test-members-isolation-staff-key-0123456789";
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
      BONO_REMINDER_CRON_ENABLED: true,
      // Never the day of this file's daily run (TICK_AT), whatever today is: the monthly referral
      // message would otherwise join the run one day a month.
      REFERRAL_PUSH_DAY_OF_MONTH:
        (new Date(Date.now() + 2 * 60 * 60 * 1_000).getUTCDate() % 28) + 1,
      APPLE_PASS_WEB_SERVICE_URL: "https://wallet.isolation.test/api",
      GOOGLE_WALLET_PUBLISHING_STATUS: "demo",
      GOOGLE_WALLET_CALLBACK_URL: undefined,
      SENDGRID_API_KEY: "SG.isolation-test-never-sent",
      SENDGRID_FROM_EMAIL: "noreply@isolation.test",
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

vi.mock("../../src/modules/wallet-refresh/clinic-card-refresh", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/modules/wallet-refresh/clinic-card-refresh")>();

  return {
    ...actual,
    refreshClinicCards: (...args: Parameters<typeof actual.refreshClinicCards>) =>
      track(actual.refreshClinicCards(...args))
  };
});

const { buildApp } = await import("../../src/app");
const { prisma: appPrisma } = await import("../../src/infrastructure/database/prisma-client");
const { WalletSyncService } = await import("../../src/wallet/engine/wallet-sync.service");
const { InlineWalletSyncQueue } = await import("../../src/wallet/engine/wallet-sync.queue");
const { InlineNotificationQueue, sharedNotificationService } =
  await import("../../src/modules/notifications/notification.composition");
const { NotificationDispatcher } =
  await import("../../src/modules/notifications/automations/dispatcher");
const { buildScheduledTriggers } =
  await import("../../src/modules/notifications/automations/registry");
const { AutomationReportService } =
  await import("../../src/modules/notifications/automation-report.service");
const { DashboardService } = await import("../../src/modules/dashboard/dashboard.service");
const { PlatformMetricsService } =
  await import("../../src/modules/dashboard/platform-metrics.service");
const { MemberDirectoryService } =
  await import("../../src/modules/members/member-directory.service");
const { PrismaCatalogRepository } = await import("../../src/modules/onboarding/catalog.repository");
const { OnboardingService } = await import("../../src/modules/onboarding/onboarding.service");
const { listPlans } = await import("../../src/modules/bonos/bono-plan.service");
const { getRefreshStatus } = await import("../../src/modules/wallet-refresh/refresh-status");
const { ReviewFeedbackService } =
  await import("../../src/modules/review-feedback/review-feedback.service");
const { newFeedbackToken } = await import("../../src/modules/review-feedback/review-feedback");
const catalogFixture = (await import("../onboarding/reference/sapphira.catalogo.json")).default;

type Json = Record<string, unknown>;
type Headers = Record<string, string>;
type ReviewJob = Parameters<
  ReturnType<typeof sharedNotificationService>["processReviewRequest"]
>[0];

// A visit that issues or spends a reward asks for a card sync 5 s later, and every test waits for
// its own background work.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const db = new PrismaClient();
const PREFIX = "tm-iso";
/** A word in every clinic name this file creates, so the admin search can find them. */
const NAME_TAG = "Testmembersiso";
/**
 * When the daily run happens: two hours ahead, so the visits of this run are past the hour the
 * catch-up leaves to the after-visit job. One instant for the whole file, so both runs are the
 * same day whatever time it is.
 */
const TICK_AT = new Date(Date.now() + 2 * 60 * 60 * 1_000);
/** Leap years only are passed in: the day may be 29 February. */
const birthDate = (year: number) => `${year}-${TICK_AT.toISOString().slice(5, 10)}`;

/* ------------------------------------------------------------------------------------------ */
/* Background work                                                                             */
/* ------------------------------------------------------------------------------------------ */

/** After-visit review requests, which the app runs an hour later: recorded, then run by hand. */
const reviewJobs: ReviewJob[] = [];
const retries: string[] = [];

{
  const sync = WalletSyncService.prototype.syncMemberChecked;

  WalletSyncService.prototype.syncMemberChecked = function (
    this: InstanceType<typeof WalletSyncService>,
    ...args: Parameters<typeof sync>
  ) {
    return track(sync.apply(this, args));
  };

  // A delayed sync (5 s after a visit issues or redeems a reward) starts on a timer: tracked until
  // the timer has fired, by which time the sync itself is tracked above.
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
    enqueueGoogleSaveCheck: () => Promise<void>;
    enqueueReviewRequest: (job: ReviewJob) => Promise<void>;
  };
  const run = proto.runWithRetry;

  proto.runWithRetry = function (this: unknown, ...args: unknown[]) {
    return track(run.apply(this, args));
  };
  // A delayed job that asks Google whether the pass was saved: never run in a test.
  proto.enqueueGoogleSaveCheck = async () => undefined;
  proto.enqueueReviewRequest = async (job) => {
    reviewJobs.push(job);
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
        expect(retries, "a background job failed and is retrying").toEqual([]);

        return;
      }
    }

    await Promise.allSettled([...pending]);
  }

  throw new Error("background work did not settle");
};

/** The review requests the visits so far queued, as they run an hour after each visit. */
const runReviewJobs = async (): Promise<ReviewJob[]> => {
  await drain();
  const jobs = reviewJobs.splice(0);

  for (const job of jobs) await sharedNotificationService(appPrisma).processReviewRequest(job);
  await drain();

  return jobs;
};

/** The real daily run with every registered trigger, on one clinic: other files share the database. */
const dailyRun = async (clinicId: string): Promise<void> => {
  const onlyThisClinic = appPrisma.$extends({
    query: {
      clinic: {
        findMany: ({ args, query }) => query({ ...args, where: { ...args.where, id: clinicId } })
      }
    }
  }) as unknown as PrismaClient;
  const sender = sharedNotificationService(appPrisma).automationSender;
  const summary = await new NotificationDispatcher(
    onlyThisClinic,
    sender,
    buildScheduledTriggers(appPrisma, sender),
    { timeZone: "UTC", hour: 9, minute: 0, lockKey: 910_000_000 + process.pid }
  ).runOnce(TICK_AT);

  expect(summary).toMatchObject({ clinicsChecked: 1, failures: 0 });
  await drain();
};

/* ------------------------------------------------------------------------------------------ */
/* HTTP                                                                                         */
/* ------------------------------------------------------------------------------------------ */

let server: Server;
let base = "";

/** Every request that tried to leave the machine. None may: nothing in this file sends mail. */
const outbound: string[] = [];
const realFetch = globalThis.fetch;
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const guardedFetch: typeof fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

  if (LOCAL_HOSTS.has(new URL(url).hostname)) return realFetch(input, init);

  outbound.push(url);

  return new Response("blocked by the isolation test", { status: 503 });
};

/** Installed for the whole file, seeding included: a retried job would outlive a comparison. */
const realWarn = console.warn;
const watchedWarn = (...args: unknown[]): void => {
  if (typeof args[0] === "string" && args[0].includes("inline job failed; retrying")) {
    retries.push(JSON.stringify(args));
  }

  realWarn.call(console, ...args);
};

interface Answer {
  status: number;
  body: Json;
  totals: { total: string | null; real: string | null; test: string | null };
}

const call = async (
  method: string,
  path: string,
  headers: Headers = {},
  body?: unknown
): Promise<Answer> => {
  const response = await fetch(`${base}/api/v1${path}`, {
    method,
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await response.text();
  let parsed: Json = {};

  try {
    if (text) parsed = JSON.parse(text) as Json;
  } catch {
    parsed = { raw: text.slice(0, 200) };
  }

  return {
    status: response.status,
    body: parsed,
    totals: {
      total: response.headers.get("x-total-count"),
      real: response.headers.get("x-real-count"),
      test: response.headers.get("x-test-count")
    }
  };
};

const session = (clinicId: string): Headers => ({
  "x-voone-staff-key": KEY,
  "x-actor-role": "owner",
  "x-actor": "owner@isolation.test",
  "x-voone-role": "OWNER",
  "x-voone-clinic-id": clinicId
});
const ADMIN: Headers = {
  "x-voone-staff-key": KEY,
  "x-actor-role": "voone_admin",
  "x-voone-role": "VOONE_ADMIN",
  "x-actor": "admin@isolation.test"
};

/** A call that must answer `status`: the message says what came back when it does not. */
const must = async (
  status: number,
  method: string,
  path: string,
  headers: Headers,
  body?: unknown
): Promise<Answer> => {
  const answer = await call(method, path, headers, body);

  expect(answer.status, `${method} ${path} ${JSON.stringify(answer.body).slice(0, 300)}`).toBe(
    status
  );

  return answer;
};

const read = async (path: string, headers: Headers): Promise<unknown> =>
  (await must(200, "GET", path, headers)).body;

/**
 * A read across every clinic in the database. Prisma loads a row and its clinic in two queries,
 * so one that another test file deletes in between makes the route answer 500: read again. A
 * route that is really broken answers 500 every time.
 */
const readAll = async (path: string): Promise<unknown> => {
  for (let attempt = 1; attempt < 10; attempt += 1) {
    const answer = await call("GET", path, ADMIN);

    if (answer.status === 200) return answer.body;
  }

  return read(path, ADMIN);
};

/* ------------------------------------------------------------------------------------------ */
/* Actions, all through the routes staff and clients use                                       */
/* ------------------------------------------------------------------------------------------ */

interface Clinic {
  id: string;
  slug: string;
  templateId: string;
}
interface Person {
  id: string;
  code: string;
}

let counter = 0;
const nextKey = (label: string) => `${PREFIX}-${label}-${++counter}-${Date.now()}`;

const staffAdd = async (
  clinic: Clinic,
  person: Json,
  status = 201
): Promise<Person & { body: Json }> => {
  const { body } = await must(
    status,
    "POST",
    `/clinics/${clinic.slug}/members/pass`,
    session(clinic.id),
    person
  );
  const id = String((body.member as Json).id);
  const row = await db.member.findUniqueOrThrow({ where: { id } });

  return { id, code: String(row.code), body };
};

const signUpBody = (name: string, phone: string, extra: Json = {}): Json => ({
  name,
  phone,
  birthDate: "1990-05-10",
  sex: "otro",
  consentMarketing: true,
  acceptedPrivacy: true,
  ...extra
});

const pay = async (clinic: Clinic, memberId: string, euros: number): Promise<string> => {
  const { body } = await must(
    200,
    "POST",
    `/clinics/${clinic.slug}/members/${memberId}/visits`,
    session(clinic.id),
    { kind: "PAYMENT", lines: [{ amountEuro: euros }], idempotencyKey: nextKey("visit") }
  );

  return String(body.visitId);
};

const bonoSession = (clinic: Clinic, memberId: string, planId: string) =>
  must(200, "POST", `/clinics/${clinic.slug}/members/${memberId}/visits`, session(clinic.id), {
    kind: "BONO_SESSION",
    planId,
    idempotencyKey: nextKey("bono")
  });

/** Ages a member's bono past the reminder's 30 days: time cannot pass inside a test. */
const ageBono = async (memberId: string): Promise<void> => {
  const then = new Date(Date.now() - 40 * 24 * 60 * 60 * 1_000);

  await db.memberBono.updateMany({ where: { memberId }, data: { startedAt: then } });
  await db.paidVisit.updateMany({
    where: { memberId, memberBonoId: { not: null } },
    data: { occurredAt: then }
  });
};

const redeemReward = async (clinic: Clinic, memberId: string, visitId: string): Promise<string> => {
  const path = `/clinics/${clinic.slug}/members/${memberId}/rewards`;
  const { rewards } = (await read(path, session(clinic.id))) as { rewards: Json[] };
  const available = rewards.find((reward) => reward.status === "disponible");

  expect(available, "a reward to redeem").toBeDefined();

  const id = String(available?.id);

  await must(200, "POST", `${path}/${id}/redeem`, session(clinic.id), { visitId });

  return id;
};

const movePoints = (
  clinic: Clinic,
  memberId: string,
  action: "credit" | "redeem" | "claw-back",
  points: number
) =>
  must(200, "POST", `/members/${memberId}/points/${action}`, session(clinic.id), {
    points,
    reason: `Isolation ${action}`,
    idempotencyKey: nextKey(action)
  });

const send = async (clinic: Clinic, path: string, body: Json = {}): Promise<string> => {
  const answer = await must(202, "POST", path, session(clinic.id), {
    header: "Hola",
    body: "Un mensaje de la clínica.",
    notify: false,
    ...body
  });

  await drain();

  return String(answer.body.notificationId);
};

const redesign = async (clinic: Clinic, programName: string, color: string): Promise<void> => {
  const { presetId } = await db.clinicTemplate.findUniqueOrThrow({
    where: { id: clinic.templateId }
  });

  await must(
    200,
    "PATCH",
    `/templates/${clinic.templateId}`,
    { ...session(clinic.id), "x-clinic-id": clinic.id },
    { presetId, programName, hexBackgroundColor: color }
  );
  await drain();
};

/** Stars on the public rating page, then the Google button (5) or a comment (fewer). */
const rate = async (token: string, stars: number): Promise<void> => {
  await must(200, "POST", `/review-feedback/${token}/rating`, {}, { rating: stars });

  if (stars === 5) await must(204, "POST", `/review-feedback/${token}/click/google`, {});
  else {
    await must(200, "POST", `/review-feedback/${token}/comment`, {}, { comment: "Muy amables." });
  }
};

/* ------------------------------------------------------------------------------------------ */
/* Seed                                                                                         */
/* ------------------------------------------------------------------------------------------ */

const makeClinic = async (suffix: string, quotaUsed: number): Promise<Clinic> => {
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
      notificationsUsedThisMonth: quotaUsed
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
      tierRewards: [
        { name: "Bronce", minLifetimePoints: 0 },
        { name: "Plata", minLifetimePoints: 1_000 },
        { name: "Oro", minLifetimePoints: 3_000 }
      ],
      status: "ACTIVE"
    }
  });

  return { id: clinic.id, slug: clinic.slug, templateId: template.id };
};

/** A live programme, published as the onboarding flow publishes it. */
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
  const draft = await onboarding.createDraft(clinicId, {
    ticket: null,
    freq: null,
    objective: "equilibrado",
    investment: "equilibrado",
    occupancy: "o2",
    members: "m3"
  });

  await onboarding.publish(clinicId, draft.id);
};

/** The programme clinic: visits, tiers, prizes, referrals, bonos, reviews, automations. */
let club: Clinic;
/** A clinic with no programme: points are typed in and spent by hand. */
let manual: Clinic;
let bystander: Clinic;
let bonoPlanId = "";
const real: Record<string, Person> = {};
const test: Record<string, Person & { body: Json }> = {};

const seedClub = async (): Promise<void> => {
  club = await makeClinic("club", 2);
  await publishProgramme(club.id);
  bonoPlanId = (
    await db.bonoPlan.create({
      data: {
        clinicId: club.id,
        name: "Bono real",
        pricePerSessionCents: 5000,
        totalSessions: 5,
        active: true
      }
    })
  ).id;

  const s = session(club.id);

  // The rating page on, a link after every visit: the setting most likely to reach a tester.
  await must(200, "PATCH", `/clinics/${club.id}/notification-settings`, s, {
    marketingEnabled: true,
    googleReviewUrl: "https://g.page/r/isolation-test/review",
    ratingPageEnabled: true,
    ratingEveryVisits: 1,
    automations: {
      REVIEW_REQUEST: { enabled: true, body: "Hola {first_name}, valóranos: {feedback_link}" }
    }
  });

  for (const [key, name, phone] of [
    ["ana", "Ana García", "611100001"],
    ["bea", "Bea López", "611100002"],
    ["carla", "Carla Ruiz", "611100003"],
    ["dani", "Dani Pérez", "611100004"]
  ]) {
    real[key] = await staffAdd(club, { name, phone, email: `${key}@real.test` });
  }

  await pay(club, real.ana.id, 3000);
  await pay(club, real.ana.id, 1500);
  await redeemReward(club, real.bea.id, await pay(club, real.bea.id, 300));
  await bonoSession(club, real.carla.id, bonoPlanId);
  await ageBono(real.carla.id);

  // A counted referral between two real people, by the public sign-up and a first payment.
  await must(
    200,
    "POST",
    `/clinics/${club.slug}/members`,
    {},
    signUpBody("Eva Martín", "611100005", { referredByCode: real.ana.code })
  );
  const eva = await db.member.findFirstOrThrow({
    where: { clinicId: club.id, phone: "+34611100005" }
  });

  real.eva = { id: eva.id, code: String(eva.code) };
  await pay(club, eva.id, 65);

  // Staff cannot consent for a client, so consent (and the birthday the daily run finds) is
  // written as the member's own sign-up would have.
  await db.member.updateMany({
    where: { id: { in: [real.ana.id, real.bea.id, real.carla.id] } },
    data: { consentMarketing: true }
  });
  await db.member.update({
    where: { id: real.bea.id },
    data: { birthDate: new Date(`${birthDate(1984)}T00:00:00Z`), birthYear: 1984, sex: "mujer" }
  });

  // The review requests of those visits: real members do get a link. Two of them rate.
  await runReviewJobs();
  const links = await db.reviewFeedback.findMany({
    where: { clinicId: club.id, sentAt: { not: null } },
    orderBy: { createdAt: "asc" }
  });
  const linkOf = (person: Person) => links.find((link) => link.memberId === person.id)?.token ?? "";

  await rate(linkOf(real.ana), 5);
  await rate(linkOf(real.bea), 4);

  await send(club, `/clinics/${club.id}/notifications/broadcast`);
  await send(club, `/clinics/${club.id}/notifications/segment`, { segment: {} });
  await send(club, `/members/${real.ana.id}/notifications`);
  // A broadcast from before per-member delivery: its figures are the clinic's whole membership.
  await db.notification.create({
    data: {
      clinicId: club.id,
      type: "BROADCAST",
      header: "Antiguo",
      body: "Un envío antiguo.",
      notify: false,
      status: "SENT",
      providerMessageId: "legacy-class-message",
      createdAt: new Date(Date.now() - 5 * 24 * 60 * 60 * 1_000)
    }
  });

  for (const [name, criteria] of [
    ["Todos", {}],
    ["Con bono", { activeBono: true }],
    ["Inactivas", { inactiveDays: 30 }],
    ["Mayores", { ageMin: 90 }],
    ["Prueba", { testOnly: true }]
  ] as const) {
    await must(201, "POST", `/clinics/${club.id}/audiences`, s, { name, criteria });
  }

  await redesign(club, "Club rediseñado", "#123456");
  await dailyRun(club.id);
  // One card whose last sync failed, so the failure figures have something to hold still.
  await db.walletObject.updateMany({
    where: { memberId: real.dani.id, provider: WalletProviderType.GOOGLE },
    data: { status: WalletSyncStatus.FAILED }
  });
};

const seedManual = async (): Promise<void> => {
  manual = await makeClinic("manual", 1);
  real.hugo = await staffAdd(manual, {
    name: "Hugo Manual",
    phone: "611100011",
    email: "hugo@real.test"
  });
  real.ines = await staffAdd(manual, {
    name: "Inés Manual",
    phone: "611100012",
    email: "ines@real.test"
  });
  await movePoints(manual, real.hugo.id, "credit", 1200);
  // A clinic's first credit creates its settings row: let it finish before the next one looks.
  await drain();
  await movePoints(manual, real.hugo.id, "redeem", 200);
  await movePoints(manual, real.ines.id, "credit", 40);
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
 * Lists the app returns in no fixed order (ties in a count, one member's two wallets, rewards
 * issued by one visit), compared as sets.
 */
const unordered = (value: unknown): unknown => {
  if (Array.isArray(value)) return sortRows(value.map(unordered));
  if (typeof value === "object" && value !== null && !(value instanceof Date)) {
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, unordered(inner)]));
  }

  return value;
};

const testMemberIds = async (clinicIds: string[]): Promise<string[]> =>
  (
    await db.member.findMany({
      where: { clinicId: { in: clinicIds }, isTest: true },
      select: { id: true }
    })
  ).map((member) => member.id);

/**
 * Notifications that exist only because of test members: every recipient is one. Worked out here
 * row by row, not with the app's own filter, which is what is being tested.
 */
const testOnlyNotificationIds = async (
  clinicIds: string[],
  client: Prisma.TransactionClient = db
): Promise<string[]> =>
  (
    await client.notification.findMany({
      where: { clinicId: { in: clinicIds } },
      select: { id: true, deliveries: { select: { member: { select: { isTest: true } } } } }
    })
  )
    .filter(
      ({ deliveries }) => deliveries.length > 0 && deliveries.every(({ member }) => member.isTest)
    )
    .map(({ id }) => id);

type Delegate = { findMany: (args: unknown) => Promise<Json[]> };
const lower = (name: string) => name.charAt(0).toLowerCase() + name.slice(1);

/**
 * Audit rows of the SECOND daily run of the day (see the test that makes them). Running one day
 * twice is this file's device: the app logs a re-run whenever it created a delivery, whoever for.
 * Left out of the comparison with S0, so that test checks exactly which rows they are and what
 * each one counts.
 */
const rerunAudits = new Set<string>();

/**
 * Every row that is not a test member's, of every table with a clinic or a member key. Read off
 * the schema, so a table added later is covered. A referral is a test one only when BOTH sides
 * are: a cross referral stays in, and would show.
 */
const realRows = async (clinicId: string): Promise<Record<string, unknown>> => {
  const testers = new Set(await testMemberIds([clinicId]));
  const testSends = new Set(await testOnlyNotificationIds([clinicId]));
  const members = await db.member.findMany({ where: { clinicId }, select: { id: true } });
  const memberIds = members.map(({ id }) => id);
  const rows: Record<string, unknown> = {
    clinic: await db.clinic.findUniqueOrThrow({ where: { id: clinicId } }),
    walletClass: sortRows(
      await db.walletClass.findMany({ where: { clinicTemplate: { clinicId } } })
    )
  };

  for (const model of Prisma.dmmf.datamodel.models) {
    const fields = new Set(model.fields.map((field) => field.name));
    const where = fields.has("clinicId")
      ? { clinicId }
      : fields.has("memberId")
        ? { memberId: { in: memberIds } }
        : null;

    if (!where) continue;

    const table = await (db as unknown as Record<string, Delegate>)[lower(model.name)].findMany({
      where
    });

    rows[lower(model.name)] = sortRows(
      table.filter((row) => {
        if (model.name === "Member" || model.name === "Notification") {
          return !testers.has(String(row.id)) && !testSends.has(String(row.id));
        }
        if (model.name === "NotificationAuditLog") {
          return !testSends.has(String(row.notificationId)) && !rerunAudits.has(String(row.id));
        }
        if (model.name === "Referral") {
          return !(testers.has(String(row.referrerId)) && testers.has(String(row.referredId)));
        }

        return !testers.has(String(row.memberId));
      })
    );
  }

  return rows;
};

/** Every figure and list one clinic or Voone reads about it, through the real routes. */
const figures = async (clinic: Clinic, sends: string[]): Promise<Record<string, unknown>> => {
  const s = session(clinic.id);
  const admin = `/admin/clinics/${clinic.id}`;
  const directory = async (path: string) => {
    const { body, totals } = await must(200, "GET", path, s);

    // X-Test-Count is the one header meant to move: asserted on its own.
    return { body, total: totals.total, real: totals.real };
  };
  const rowOf = (rows: Json[], key: string) => rows.filter((row) => row[key] === clinic.id);
  const metrics = (await readAll("/admin/metrics")) as { clinicsBreakdown: Json[] };
  const automation = (await readAll("/admin/notifications/overview")) as { clinics: Json[] };
  const adminMembers = (await readAll("/admin/members?kind=real")) as unknown as Json[];
  const out: Record<string, unknown> = {
    overview: await read(`/dashboard/overview?clinicId=${clinic.id}`, s),
    // What the metrics pages are built from: real members only, by the backend.
    directory: await directory(`/clinics/${clinic.slug}/members?kind=real&limit=200`),
    directoryById: await directory(`/members?clinicId=${clinic.id}&kind=real&limit=200`),
    tiers: await directory(`/clinics/${clinic.slug}/members/tiers`),
    audiences: await read(`/clinics/${clinic.id}/audiences`, s),
    notificationSettings: await read(`/clinics/${clinic.id}/notification-settings`, s),
    bonos: await read(`/clinics/${clinic.slug}/bonos`, s),
    refreshStatus: await read("/templates/refresh-status", { ...s, "x-clinic-id": clinic.id }),
    reviews: await read(`/clinics/${clinic.id}/review-feedback`, s),
    reviewStatus: await read(`/clinics/${clinic.id}/review-feedback/status`, s),
    recalibration: await read(`${admin}/onboarding/recalibration`, ADMIN),
    prizeStatus: await read(`${admin}/onboarding/prize-status`, ADMIN),
    adminClinic: await read(admin, ADMIN),
    adminClinicRow: rowOf(
      (await readAll(`/admin/clinics?limit=100&q=${NAME_TAG}`)) as unknown as Json[],
      "id"
    ),
    adminMembers: sortRows(adminMembers.filter((row) => row.templateId === clinic.templateId)),
    platformRow: rowOf(metrics.clinicsBreakdown, "id"),
    automationRow: rowOf(automation.clinics, "clinicId"),
    automationReport: unordered(await read(`/admin/notifications/clinics/${clinic.id}`, ADMIN))
  };

  for (const id of sends) out[`send:${id}`] = await read(`/notifications/${id}`, s);

  for (const { id } of await db.member.findMany({
    where: { clinicId: clinic.id, isTest: false },
    select: { id: true }
  })) {
    out[`member:${id}`] = await read(`/clinics/${clinic.slug}/members/${id}`, s);
    out[`quota:${id}`] = await read(`/members/${id}/notification-quota`, s);
    out[`bonos:${id}`] = await read(`/clinics/${clinic.slug}/members/${id}/bonos`, s);
    out[`rewards:${id}`] = unordered(
      await read(`/clinics/${clinic.slug}/members/${id}/rewards`, s)
    );
  }

  return out;
};

interface Snapshot {
  rows: Record<string, unknown>;
  figures: Record<string, unknown>;
}
const CLINICS = () => ({ club, manual, bystander });
/** The notifications that existed at S0, per clinic: their figures are read again at S1. */
const sendsAtS0: Record<string, string[]> = {};

const snapshot = async (): Promise<Record<string, Snapshot>> => {
  await drain();
  const out: Record<string, Snapshot> = {};

  for (const [name, clinic] of Object.entries(CLINICS())) {
    out[name] = {
      figures: await figures(clinic, sendsAtS0[name] ?? []),
      rows: await realRows(clinic.id)
    };
  }

  return out;
};

const expectSame = (now: Record<string, Snapshot>, then: Record<string, Snapshot>) => {
  for (const clinic of Object.keys(then)) {
    for (const part of ["figures", "rows"] as const) {
      for (const key of Object.keys(then[clinic][part])) {
        expect(now[clinic][part][key], `${clinic} ${part}: ${key}`).toEqual(
          then[clinic][part][key]
        );
      }
    }
  }
  // And the whole thing, so a key present only now is caught as well.
  expect(now).toEqual(then);
};

/** Fixed, so a reading taken a moment later is of the same month. */
const MEASURED_AT = new Date();

/** Figures read straight from the services, inside a transaction. */
const measure = async (tx: Prisma.TransactionClient) => {
  const client = tx as unknown as PrismaClient;
  const dashboard = new DashboardService(
    client,
    () => ({ expiresAt: null, enabled: true }),
    () => "demo",
    () => MEASURED_AT
  );
  const reports = new AutomationReportService(client);

  return {
    platformOverview: await dashboard.platformOverview(),
    platformMetrics: await new PlatformMetricsService(client, () => MEASURED_AT).metrics(),
    automationOverview: await reports.automationOverview(),
    automationReport: unordered(await reports.clinicAutomationReport(club.id)),
    clinicOverview: await dashboard.clinicOverview(club.id),
    recalibration: await new OnboardingService(
      client,
      new PrismaCatalogRepository(client)
    ).recalibrationFor(club.id),
    refreshStatus: await getRefreshStatus(club.id, tx),
    bonoPlans: await listPlans(client, club.id),
    reviews: await new ReviewFeedbackService(client).listRated(club.id),
    tiers: await new MemberDirectoryService(client, () => new Set()).tiers(club.id)
  };
};
type Figures = Awaited<ReturnType<typeof measure>>;

/**
 * Every figure as it is, and again after `change`, in one database snapshot that is rolled back.
 * Nothing another test file writes can fall between the two readings.
 */
const beforeAndAfter = async (change: (tx: Prisma.TransactionClient) => Promise<void>) => {
  const rollback = new Error("rollback");
  let result: { before: Figures; after: Figures } | undefined;

  await db
    .$transaction(
      async (tx) => {
        // member-wallet-message.migration.test.ts drops and remakes this table in a transaction,
        // locking it and then "Member". Taken in the same order here, or the two can deadlock.
        await tx.$executeRaw`LOCK TABLE "MemberWalletMessage" IN ROW EXCLUSIVE MODE`;

        const before = await measure(tx);

        await change(tx);
        result = { before, after: await measure(tx) };

        throw rollback;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 60_000 }
    )
    .catch((error: unknown) => {
      if (error !== rollback) throw error;
    });

  return result!;
};

/** Deletes every trace of the test members, as if nobody had ever made them. */
const removeTestMembers = async (tx: Prisma.TransactionClient): Promise<void> => {
  const clinicIds = [club.id, manual.id];
  const sends = await testOnlyNotificationIds(clinicIds, tx);
  const members = { clinicId: { in: clinicIds }, isTest: true };
  const mine = { where: { member: members } };

  await tx.notificationDelivery.deleteMany(mine);
  await tx.notificationAuditLog.deleteMany({ where: { notificationId: { in: sends } } });
  await tx.notification.deleteMany({ where: { id: { in: sends } } });
  await tx.memberWalletMessage.deleteMany(mine);
  await tx.passClaim.deleteMany(mine);
  await tx.memberSaving.deleteMany(mine);
  await tx.memberReward.deleteMany(mine);
  await tx.reviewFeedback.deleteMany(mine);
  await tx.paidVisit.deleteMany(mine);
  await tx.memberBono.deleteMany(mine);
  await tx.referral.deleteMany({ where: { OR: [{ referrer: members }, { referred: members }] } });
  await tx.pointsTransaction.deleteMany(mine);
  await tx.walletObject.deleteMany(mine);
  await tx.member.deleteMany({ where: members });
};

/* ------------------------------------------------------------------------------------------ */
/* Lifecycle                                                                                    */
/* ------------------------------------------------------------------------------------------ */

const clean = async (): Promise<void> => {
  const ids = (
    await db.clinic.findMany({
      where: { slug: { startsWith: `${PREFIX}-` } },
      select: { id: true }
    })
  ).map((clinic) => clinic.id);
  const where = { clinicId: { in: ids } };
  const byMember = { where: { member: where } };

  await db.notificationDelivery.deleteMany(byMember);
  await db.memberWalletMessage.deleteMany(byMember);
  await db.passClaim.deleteMany(byMember);
  await db.memberSaving.deleteMany({ where });
  await db.memberReward.deleteMany({ where });
  await db.reviewFeedback.deleteMany({ where });
  await db.paidVisit.deleteMany({ where });
  await db.memberBono.deleteMany({ where });
  await db.referral.deleteMany({ where });
  await db.pointsTransaction.deleteMany({ where });
  await db.walletObject.deleteMany(byMember);
  await db.member.deleteMany({ where });
  await db.notificationAuditLog.deleteMany({ where });
  await db.notification.deleteMany({ where });
  await db.templateChange.deleteMany({ where });
  await db.clinicAudience.deleteMany({ where });
  await db.clinicAutomation.deleteMany({ where });
  await db.clinicNotificationSettings.deleteMany({ where });
  await db.onboardingProgram.deleteMany({ where });
  await db.catalogItem.deleteMany({ where });
  await db.clinicTreatment.deleteMany({ where });
  await db.bonoPlan.deleteMany({ where });
  await db.walletClass.deleteMany({ where: { clinicTemplate: where } });
  await db.clinicTemplate.deleteMany({ where });
  await db.clinic.deleteMany({ where: { id: { in: ids } } });
};

let S0: Record<string, Snapshot>;
/** Where the providers' log stood when the test members began to act. */
let phaseStart = 0;
let deliveriesAtS0: Set<string>;

beforeAll(async () => {
  await clean();
  ({ server, origin: base } = await listenLoopback(buildApp()));
  globalThis.fetch = guardedFetch;
  console.warn = watchedWarn;

  await seedClub();
  await seedManual();
  bystander = await makeClinic("bystander", 1);
  real.berta = await staffAdd(bystander, {
    name: "Berta Vecina",
    phone: "611100021",
    email: "berta@real.test"
  });
  await movePoints(bystander, real.berta.id, "credit", 75);
  await drain();

  for (const [name, clinic] of Object.entries(CLINICS())) {
    sendsAtS0[name] = (
      await db.notification.findMany({ where: { clinicId: clinic.id }, select: { id: true } })
    ).map(({ id }) => id);
  }

  // Reading a clinic's notification settings creates the row the first time: read once before S0,
  // so S0 is a state the reads themselves no longer change.
  // KNOWN EXCLUSION: this hides the automation report's `usesDefaults`, an admin label that is
  // true while a clinic has no settings row. A test member's first points credit creates the row
  // too, and so can turn the label false. Nothing in this file would show it.
  await snapshot();
  S0 = await snapshot();
  phaseStart = providerCalls.length;
  deliveriesAtS0 = new Set(
    (
      await db.notificationDelivery.findMany({
        where: { notification: { clinicId: { in: [club.id, manual.id, bystander.id] } } },
        select: { id: true }
      })
    ).map(({ id }) => id)
  );
}, 180_000);

afterEach(async () => {
  await drain();
  expect(outbound, "requests that tried to leave the machine").toEqual([]);
});

afterAll(async () => {
  await drain().catch(() => undefined);
  globalThis.fetch = realFetch;
  console.warn = realWarn;
  if (server) await closeServer(server);
  await clean();
  await db.templatePreset.deleteMany({ where: { name: `${PREFIX}-preset` } });
  await db.$disconnect();
});

const memberRow = (id: string) => db.member.findUniqueOrThrow({ where: { id } });
const quotaUsed = async (clinic: Clinic) =>
  (await db.clinic.findUniqueOrThrow({ where: { id: clinic.id } })).notificationsUsedThisMonth;
const overviewOf = async (clinic: Clinic) =>
  (await read(`/dashboard/overview?clinicId=${clinic.id}`, session(clinic.id))) as Json;

/* ------------------------------------------------------------------------------------------ */
/* 1. The seed                                                                                  */
/* ------------------------------------------------------------------------------------------ */

describe("S0: the clinics before any test member", () => {
  it("holds something in every figure, or the comparison would prove little", () => {
    const { figures: f, rows } = S0.club;

    expect(f.overview).toMatchObject({
      activeMembers: 5,
      referralsCounted: 1,
      referralsTotal: 1,
      rewardsRedeemedThisMonth: 1,
      fiveStarGoogleClicks: 1
    });
    for (const key of [
      "revenueThisMonthCents",
      "revenueAllTimeCents",
      "pointsIssuedThisMonth",
      "walletAdds"
    ]) {
      expect((f.overview as Json)[key], key).toBeGreaterThan(0);
    }
    // 2 at the start, then a broadcast, a segment and a single message.
    expect((rows.clinic as Json).notificationsUsedThisMonth).toBe(5);
    expect(f.audiences).toHaveLength(5);
    expect((f.audiences as unknown as Json[]).find((a) => a.name === "Todos")?.memberCount).toBe(4);
    expect((f.reviews as { items: unknown[] }).items).toHaveLength(2);
    expect(f.refreshStatus).toMatchObject({
      eligible: 5,
      failedSince: 1,
      lastChange: { cardsAtSave: 5 }
    });
    expect((f.bonos as { plans: Json[] }).plans[0].issuedCount).toBe(1);
    expect((f.automationRow as Json[])[0]).toMatchObject({
      upcomingBirthdayCandidates: 1,
      bonoCandidates: 1,
      recentBirthdayNotifications: 1,
      recentBonoNotifications: 1,
      lastAutomationSentAt: expect.any(String)
    });
    expect((f.tiers as { body: unknown[] }).body.length, "more than one tier").toBeGreaterThan(1);
    expect(S0.manual.figures.overview).toMatchObject({
      activeMembers: 2,
      pointsIssuedThisMonth: 1240,
      rewardsRedeemedThisMonth: 1
    });
  });
});

/* ------------------------------------------------------------------------------------------ */
/* 2. Only test members act                                                                     */
/* ------------------------------------------------------------------------------------------ */

describe("test members do everything a client does", () => {
  it("are created by staff, consented and tagged, each with a pass", async () => {
    test.tina = await staffAdd(club, {
      name: "Tina Prueba",
      email: "tina@prueba.test",
      phone: "611100101",
      isTest: true,
      birthDate: birthDate(1932),
      sex: "otro"
    });

    expect(test.tina.body.member).toMatchObject({ isTest: true, name: "Tina Prueba" });
    expect(await memberRow(test.tina.id)).toMatchObject({
      isTest: true,
      consentMarketing: true,
      clinicId: club.id
    });

    await must(200, "POST", `/clinics/${club.slug}/members/${test.tina.id}/pass`, session(club.id));
    expect(
      await db.walletObject.findMany({
        where: { memberId: test.tina.id },
        select: { provider: true, externalObjectId: true, status: true },
        orderBy: { provider: "asc" }
      })
    ).toEqual(
      expect.arrayContaining([
        {
          provider: "APPLE",
          externalObjectId: `voone-member-${test.tina.id}`,
          status: "SYNCED"
        },
        {
          provider: "GOOGLE",
          externalObjectId: `issuer.member_${test.tina.id}`,
          status: "SYNCED"
        }
      ])
    );

    // The public pass page never says a card holder is a test member.
    const code = String((test.tina.body.wallet as Json).code);
    const pass = await read(`/wallet/passes/${code}`, {});

    expect((pass as { member: Json }).member.id).toBe(test.tina.id);
    expect(JSON.stringify(pass)).not.toContain("isTest");
  });

  it("never overwrite or stand in for a real client, nor the reverse", async () => {
    const add = (body: Json) =>
      call("POST", `/clinics/${club.slug}/members/pass`, session(club.id), body);
    const signUp = (body: Json) => call("POST", `/clinics/${club.slug}/members`, {}, body);
    const before = await db.member.findMany({
      where: { clinicId: club.id },
      orderBy: { id: "asc" }
    });

    for (const [what, body] of [
      ["a real client's email", { email: "bea@real.test" }],
      ["a real client's phone", { email: "otra@prueba.test", phone: "611100002" }]
    ] as const) {
      expect(await add({ name: "Intrusa Prueba", isTest: true, ...body }), what).toMatchObject({
        status: 409,
        body: { code: "MEMBER_KIND_MISMATCH" }
      });
    }
    expect(await add({ name: "Clienta Real", email: "tina@prueba.test" })).toMatchObject({
      status: 409,
      body: { code: "MEMBER_KIND_MISMATCH" }
    });

    // The public form can neither set the flag nor take a test member's phone.
    expect(await signUp(signUpBody("Pública Flag", "611100900", { isTest: true }))).toMatchObject({
      status: 400,
      body: { code: "TEST_FLAG_NOT_ALLOWED" }
    });
    expect(await signUp(signUpBody("Pública Real", "611100101"))).toMatchObject({
      status: 409,
      body: { code: "TEST_MEMBER_CONTACT" }
    });
    expect(
      await call("PATCH", `/clinics/${club.slug}/members/${real.bea.id}`, session(club.id), {
        isTest: true
      })
    ).toMatchObject({ status: 400, body: { code: "TEST_FLAG_NOT_ALLOWED" } });

    // Nobody new, and not one column of anybody changed.
    expect(
      await db.member.findMany({ where: { clinicId: club.id }, orderBy: { id: "asc" } })
    ).toEqual(before);
  });

  it("refer each other and are paid for it; a cross referral writes nothing", async () => {
    test.toni = await staffAdd(club, {
      name: "Toño Prueba",
      email: "tono@prueba.test",
      phone: "611100102",
      isTest: true,
      referralCode: test.tina.code
    });
    test.cruz = await staffAdd(club, {
      name: "Cruz Prueba",
      email: "cruz@prueba.test",
      phone: "611100103",
      isTest: true,
      referralCode: real.ana.code
    });

    expect(test.toni.body.referral).toEqual({ recorded: true });
    expect(test.cruz.body.referral).toEqual({ recorded: false, reason: "KIND_MISMATCH" });

    // The welcome credit: real for the test pair, none for the cross one.
    const welcome = (memberId: string) =>
      db.pointsTransaction.findMany({ where: { memberId, kind: "REFERRAL" } });

    expect((await welcome(test.toni.id))[0]?.points).toBeGreaterThan(0);
    expect((await memberRow(test.toni.id)).pointsBalance).toBeGreaterThan(0);
    expect(await welcome(test.cruz.id)).toEqual([]);
    expect((await memberRow(test.cruz.id)).pointsBalance).toBe(0);

    // The first payment is what counts a referral.
    await pay(club, test.toni.id, 65);
    await pay(club, test.cruz.id, 65);

    expect(
      await db.referral.findMany({
        where: { OR: [{ referredId: test.toni.id }, { referredId: test.cruz.id }] }
      })
    ).toEqual([
      expect.objectContaining({
        referrerId: test.tina.id,
        referredId: test.toni.id,
        countedAt: expect.any(Date)
      })
    ]);
    expect(
      await db.memberReward.count({ where: { memberId: test.tina.id, kind: "REFERIDO" } })
    ).toBe(1);
    // Ana has the one reward her real referral earned, and no second one.
    expect(
      await db.memberReward.count({ where: { memberId: real.ana.id, kind: "REFERIDO" } })
    ).toBe(1);
  });

  it("pay, earn points, go up a tier, redeem a prize and use a bono", async () => {
    const start = await memberRow(test.tina.id);

    await pay(club, test.tina.id, 3000);
    const visitId = await pay(club, test.tina.id, 1500);
    const paid = await memberRow(test.tina.id);

    expect(paid.pointsBalance).toBeGreaterThan(start.pointsBalance);
    expect(paid.tier).not.toBe(start.tier);
    // The same spending puts a client in the same place.
    expect(paid.tier).toBe((await memberRow(real.ana.id)).tier);

    const rewardId = await redeemReward(club, test.tina.id, visitId);

    expect(await db.memberReward.findUniqueOrThrow({ where: { id: rewardId } })).toMatchObject({
      memberId: test.tina.id,
      redeemedAt: expect.any(Date)
    });

    await bonoSession(club, test.tina.id, bonoPlanId);
    expect(await db.memberBono.findFirst({ where: { memberId: test.tina.id } })).toMatchObject({
      planId: bonoPlanId,
      sessionsUsed: 1,
      status: "ACTIVE"
    });
    await ageBono(test.tina.id);

    // Taking points back is the one by-hand movement a programme allows.
    const held = (await memberRow(test.tina.id)).pointsBalance;

    await movePoints(club, test.tina.id, "claw-back", 100);
    expect((await memberRow(test.tina.id)).pointsBalance).toBe(held - 10);
  });

  it("have points typed in and spent by hand at a clinic with no programme", async () => {
    test.mara = await staffAdd(manual, {
      name: "Mara Prueba",
      email: "mara@prueba.test",
      phone: "611100111",
      isTest: true
    });
    const start = await memberRow(test.mara.id);

    await movePoints(manual, test.mara.id, "credit", 20_000);
    await movePoints(manual, test.mara.id, "redeem", 5_000);

    const after = await memberRow(test.mara.id);

    expect(after.pointsBalance).toBe(15_000);
    expect(after.tier).not.toBe(start.tier);
    expect(
      (
        await db.pointsTransaction.findMany({
          where: { memberId: test.mara.id },
          orderBy: { createdAt: "asc" }
        })
      ).map(({ kind, points }) => [kind, points])
    ).toEqual([
      ["EARN", 20_000],
      ["REDEEM", -5_000]
    ]);
  });

  it("receive a single, a segment and a test-only message, and the daily run's", async () => {
    const recipients = async (notificationId: string) => {
      const rows = await db.notificationDelivery.findMany({ where: { notificationId } });

      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) expect(row.status, row.provider).toBe("SENT");

      return new Set(rows.map((row) => row.memberId));
    };
    const single = await send(club, `/members/${test.tina.id}/notifications`);
    // An ordinary segment that happens to match only a test member: no `testOnly` in it.
    const segment = await send(club, `/clinics/${club.id}/notifications/segment`, {
      segment: { ageMin: 90 }
    });
    const testOnly = await send(club, `/clinics/${club.id}/notifications/segment`, {
      segment: { testOnly: true }
    });

    expect(await recipients(single)).toEqual(new Set([test.tina.id]));
    expect(await recipients(segment)).toEqual(new Set([test.tina.id]));
    expect(await recipients(testOnly)).toEqual(new Set([test.tina.id, test.toni.id, test.cruz.id]));

    // The same day's run again: Tina has her birthday and an idle bono, like Bea and Carla.
    const audits = async () =>
      (
        await db.notificationAuditLog.findMany({
          where: { clinicId: club.id },
          select: { id: true, action: true, recipientCount: true },
          orderBy: { action: "asc" }
        })
      ).filter((row) => !logged.has(row.id));
    const logged = new Set<string>();

    for (const { id } of await audits()) logged.add(id);
    await dailyRun(club.id);

    const rerun = await audits();

    // Real recipients only, though Tina is in both. Bea's birthday is found again; Carla is not
    // reminded twice of one idle bono, so that run was for Tina alone.
    expect(rerun.map(({ action, recipientCount }) => [action, recipientCount])).toEqual([
      ["BIRTHDAY_CREATED", 1],
      ["BONO_INACTIVE_CREATED", 0]
    ]);
    for (const { id } of rerun) rerunAudits.add(id);
    for (const type of ["BIRTHDAY", "BONO_REMINDER"] as const) {
      expect(
        await db.notificationDelivery.count({
          // Shown on the card; Google shows it without a push once the day's pushes are spent.
          where: {
            memberId: test.tina.id,
            status: { in: ["SENT", "DOWNGRADED"] },
            notification: { type }
          }
        }),
        type
      ).toBeGreaterThan(0);
    }
  });

  it("are never asked for a review, though a rating they leave is saved", async () => {
    const jobs = await runReviewJobs();
    const testers = await testMemberIds([club.id]);

    // The after-visit job does run for their visits: it is the decision that says no.
    expect(new Set(jobs.map((job) => job.memberId))).toEqual(
      new Set([test.tina.id, test.toni.id, test.cruz.id])
    );
    expect(await db.reviewFeedback.count({ where: { memberId: { in: testers } } })).toBe(0);
    expect(
      await db.notificationDelivery.count({
        where: { memberId: { in: testers }, notification: { type: "REVIEW_REQUEST" } }
      })
    ).toBe(0);

    // The product gives them no link, so two are made by hand, then used on the public page.
    for (const [visitNumber, stars] of [
      [901, 5],
      [902, 3]
    ]) {
      const token = newFeedbackToken();

      await db.reviewFeedback.create({
        data: {
          clinicId: club.id,
          memberId: test.tina.id,
          visitNumber,
          token,
          sentAt: new Date()
        }
      });
      await rate(token, stars);
    }
    expect(
      await db.reviewFeedback.findMany({
        where: { memberId: test.tina.id },
        orderBy: { visitNumber: "asc" },
        select: { rating: true, comment: true, googleClickedAt: true }
      })
    ).toEqual([
      { rating: 5, comment: null, googleClickedAt: expect.any(Date) },
      { rating: 3, comment: "Muy amables.", googleClickedAt: null }
    ]);
  });
});

describe("S1: nothing of it counts", () => {
  it("leaves every figure, and every row of every real member, exactly as at S0", async () => {
    expectSame(await snapshot(), S0);
  });

  it("leaves the platform figures as they would be had the test members never existed", async () => {
    const { before, after } = await beforeAndAfter(removeTestMembers);

    for (const key of Object.keys(after) as Array<keyof typeof after>) {
      expect(before[key], key).toEqual(after[key]);
    }
  });

  it("would have moved them had the same people been real: the comparison can fail", async () => {
    const { before, after } = await beforeAndAfter(async (tx) => {
      await tx.member.updateMany({
        where: { clinicId: { in: [club.id, manual.id] }, isTest: true },
        data: { isTest: false }
      });
    });
    const changed = (left: object, right: object) =>
      Object.keys(left)
        .filter(
          (key) => JSON.stringify((left as Json)[key]) !== JSON.stringify((right as Json)[key])
        )
        .sort();

    // Every field of the clinic's own dashboard moves. Elsewhere only the top-level keys are
    // compared, so a part moves when any one figure in it does: `communications` through `sent`
    // and the refresh status through `eligible`, which proves nothing about `broadcasts` or
    // `failedSince`.
    expect(changed(before, after)).toEqual(Object.keys(before).sort());
    expect(changed(before.clinicOverview, after.clinicOverview)).toEqual(
      Object.keys(before.clinicOverview).sort()
    );
    expect(changed(before.platformMetrics, after.platformMetrics)).toEqual(
      Object.keys(before.platformMetrics)
        // Revenue is what clinics paid Voone: nothing a member does moves it.
        .filter((key) => !["clinics", "generatedAt", "revenue"].includes(key))
        .sort()
    );
  });

  it("answers /admin/overview with real members only", async () => {
    const count = () =>
      db.member.count({ where: { erasedAt: null, isTest: false, clinic: { isSandbox: false } } });
    let difference: unknown = new Error("the platform total never held still");

    // Other files add and remove members meanwhile: a reading between two equal counts is
    // compared, and a difference is measured again before it is believed.
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const before = await count();
      const { totalMembers } = (await readAll("/admin/overview")) as Json;

      if ((await count()) !== before) continue;
      if (totalMembers === before) return;
      difference = new Error(`/admin/overview says ${String(totalMembers)}, not ${before}`);
    }

    throw difference;
  });

  it("reached test members only: no real card, message or person was touched", async () => {
    const testers = new Set(await testMemberIds([club.id, manual.id]));
    const calls = providerCalls.slice(phaseStart);
    const named = new Set<string>();

    // Issuing a card names the clinic's template and class, and reaches nobody else. Any other
    // call on the class (a message, a location, a redesign) reaches every client's card at once,
    // and leaves no delivery row to find below.
    const mayNameClass = new Set(["provision", "issue"]);

    for (const { ids, provider, op } of calls) {
      for (const id of ids) {
        const member = id.match(/^(?:voone-member-|issuer\.member_)(.+)$/)?.[1] ?? id;

        if ([club.templateId, manual.templateId].some((own) => id.endsWith(own))) {
          expect(mayNameClass.has(op), `${provider} ${op} on the whole class ${id}`).toBe(true);
          continue;
        }
        expect(testers.has(member), `${provider} ${op} ${id}`).toBe(true);
        named.add(member);
      }
    }
    expect(named, "every test member's card was issued or updated").toEqual(testers);

    const deliveries = (
      await db.notificationDelivery.findMany({
        where: { notification: { clinicId: { in: [club.id, manual.id, bystander.id] } } }
      })
    ).filter(({ id }) => !deliveriesAtS0.has(id));

    expect(deliveries.length).toBeGreaterThan(0);
    for (const { id, memberId } of deliveries) expect(testers.has(memberId), id).toBe(true);
  });
});

describe("the members list", () => {
  it("shows test members tagged, with both counts, to the last page", async () => {
    const page = async (query: string) =>
      must(200, "GET", `/clinics/${club.slug}/members?${query}`, session(club.id));
    const first = await page("limit=3&offset=0");

    expect(first.totals).toEqual({ total: "8", real: "5", test: "3" });

    const seen = [
      ...(first.body as unknown as Json[]),
      ...((await page("limit=3&offset=3")).body as unknown as Json[]),
      ...((await page("limit=3&offset=6")).body as unknown as Json[])
    ];

    expect(seen).toHaveLength(8);
    expect(new Set(seen.map((row) => row.id)).size).toBe(8);
    expect(new Set(seen.filter((row) => row.isTest === true).map((row) => row.id))).toEqual(
      new Set([test.tina.id, test.toni.id, test.cruz.id])
    );
    expect(seen.filter((row) => row.isTest === false)).toHaveLength(5);

    const only = await page("kind=test&limit=200");

    expect(only.totals).toEqual({ total: "3", real: "5", test: "3" });
    // Their own spending is real on their own page.
    const tina = (await read(
      `/clinics/${club.slug}/members/${test.tina.id}`,
      session(club.id)
    )) as Json;

    expect(tina).toMatchObject({ isTest: true });
    expect(tina.points).toBeGreaterThan(0);
    expect(tina.moneySpent).toBeGreaterThan(0);

    // Voone's own member list shows them too, tagged.
    const admin = (await readAll("/admin/members")) as unknown as Json[];

    expect(admin.find((row) => row.id === test.tina.id)).toMatchObject({ isTest: true });
  });
});

/* ------------------------------------------------------------------------------------------ */
/* 3. Real activity with test members present                                                   */
/* ------------------------------------------------------------------------------------------ */

describe("real activity, with test members in the clinic, counts the real part only", () => {
  it("a broadcast reaches everyone, is counted once, and reports real recipients", async () => {
    const used = await quotaUsed(club);
    const id = await send(club, `/clinics/${club.id}/notifications/broadcast`);
    const deliveries = await db.notificationDelivery.findMany({
      where: { notificationId: id },
      include: { member: { select: { isTest: true, clinicId: true } } }
    });
    const ofReal = deliveries.filter(({ member }) => !member.isTest);

    expect(deliveries.every(({ member }) => member.clinicId === club.id)).toBe(true);
    expect(deliveries.some(({ memberId }) => memberId === test.tina.id)).toBe(true);
    expect(ofReal.length).toBeGreaterThan(0);
    expect(ofReal.length).toBeLessThan(deliveries.length);

    expect(await quotaUsed(club)).toBe(used + 1);
    expect(
      (await db.notificationAuditLog.findFirstOrThrow({ where: { notificationId: id } }))
        .recipientCount
    ).toBe(5);
    expect(await read(`/notifications/${id}`, session(club.id))).toMatchObject({
      counts: { total: ofReal.length, sent: ofReal.length, failed: 0 }
    });
  });

  it("a card redesign counts the real cards and refreshes the test ones too", async () => {
    await redesign(club, "Club otra vez", "#654321");

    const status = (await read("/templates/refresh-status", {
      ...session(club.id),
      "x-clinic-id": club.id
    })) as { eligible: number; syncedSince: number; failedSince: number; lastChange: Json };

    expect(status).toMatchObject({ eligible: 5, lastChange: { cardsAtSave: 5 } });
    // The screen polls until these reach cardsAtSave: they must add up, never past it.
    expect(status.syncedSince + status.failedSince).toBe(5);

    const mark = providerCalls.length;
    const refresh = await must(200, "POST", "/templates/refresh-cards", {
      ...session(club.id),
      "x-clinic-id": club.id
    });

    await drain();
    expect(refresh.body).toEqual({ queued: 5 });

    const synced = new Set(
      providerCalls
        .slice(mark)
        .filter(({ op }) => op === "sync")
        .flatMap(({ ids }) => ids)
    );

    for (const person of [test.tina, test.toni, test.cruz, real.ana]) {
      expect(synced.has(person.id)).toBe(true);
    }
  });

  it("a real person using a test member's code joins, and neither is rewarded", async () => {
    const before = await overviewOf(club);
    const rewards = await db.memberReward.count({ where: { memberId: test.tina.id } });

    await must(
      200,
      "POST",
      `/clinics/${club.slug}/members`,
      {},
      signUpBody("Félix Real", "611100006", { referredByCode: test.tina.code })
    );
    const felix = await db.member.findFirstOrThrow({
      where: { clinicId: club.id, phone: "+34611100006" }
    });

    expect(felix).toMatchObject({ isTest: false, pointsBalance: 0 });
    await pay(club, felix.id, 65);

    expect(await db.referral.count({ where: { referredId: felix.id } })).toBe(0);
    expect(await db.memberReward.count({ where: { memberId: test.tina.id } })).toBe(rewards);
    expect(await overviewOf(club)).toMatchObject({
      activeMembers: Number(before.activeMembers) + 1,
      moneySpentTotalCents: Number(before.moneySpentTotalCents) + 6500,
      referralsCounted: before.referralsCounted,
      referralsTotal: before.referralsTotal
    });
  });

  it("the plain review request (rating page off) skips test members as well", async () => {
    await must(200, "PATCH", `/clinics/${club.id}/notification-settings`, session(club.id), {
      ratingPageEnabled: false,
      automations: { REVIEW_REQUEST: { body: "Hola {first_name}: {google_maps_link}" } }
    });
    reviewJobs.length = 0;

    // The plain request goes out from the second visit, once: Dani is due it, and so would Tina be.
    await pay(club, test.tina.id, 50);
    await pay(club, real.dani.id, 50);
    await pay(club, real.dani.id, 50);
    await runReviewJobs();

    const asked = (memberId: string) =>
      db.notificationDelivery.count({
        where: { memberId, notification: { type: "REVIEW_REQUEST" } }
      });

    expect(await asked(real.dani.id)).toBeGreaterThan(0);
    expect(await asked(test.tina.id)).toBe(0);
  });

  it("every provider call of the whole file named this file's own clinics only", async () => {
    const own = [club, manual, bystander];
    const members = new Set(
      (
        await db.member.findMany({
          where: { clinicId: { in: own.map(({ id }) => id) } },
          select: { id: true }
        })
      ).map(({ id }) => id)
    );

    for (const { ids, provider, op } of providerCalls) {
      for (const id of ids) {
        const member = id.match(/^(?:voone-member-|issuer\.member_)(.+)$/)?.[1] ?? id;

        expect(
          members.has(member) || own.some(({ templateId }) => id.endsWith(templateId)),
          `${provider} ${op} ${id}`
        ).toBe(true);
      }
    }
    // The bystander is still exactly as it was, after everything.
    expect((await snapshot()).bystander).toEqual(S0.bystander);
  });
});
