import {
  MemberRewardKind,
  NotificationDeliveryStatus,
  NotificationStatus,
  NotificationType,
  OnboardingProgramStatus,
  PointsTransactionKind,
  Prisma,
  PrismaClient,
  VisitKind,
  WalletProviderType,
  WalletSyncStatus
} from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { DashboardService } from "../../src/modules/dashboard/dashboard.service";
import { PlatformMetricsService } from "../../src/modules/dashboard/platform-metrics.service";
import { ADMIN_ACTOR, call } from "../admin/admin-clinics.harness";

/**
 * A test member lives in a real clinic and behaves like any member, but no platform or admin
 * figure may count them. Each figure is recorded with real members only, then again after a
 * test member has done everything a member can do: the two must be identical.
 *
 * The platform figures span every real clinic in the database, so the comparison is a delta
 * between two readings taken either side of the test member's activity, plus exact numbers for
 * this test's own clinic.
 */
const db = new PrismaClient();
const SLUG = `test-members-platform-${process.pid}`;
const TIER = `TM-Tier-${process.pid}`;

type Client = Prisma.TransactionClient;

let clinicId: string;
let programId: string;
let realId: string;
let realTwoId: string;
let realThreeId: string;
let testId: string;
let mixedBroadcastId: string;
let seq = 0;

const wipe = async (): Promise<void> => {
  const clinic = await db.clinic.findUnique({ where: { slug: SLUG } });

  if (!clinic) return;

  await db.notification.deleteMany({ where: { clinicId: clinic.id } });
  await db.reviewFeedback.deleteMany({ where: { clinicId: clinic.id } });
  await db.referral.deleteMany({ where: { clinicId: clinic.id } });
  await db.memberReward.deleteMany({ where: { clinicId: clinic.id } });
  await db.paidVisit.deleteMany({ where: { clinicId: clinic.id } });
  await db.pointsTransaction.deleteMany({ where: { clinicId: clinic.id } });
  await db.walletObject.deleteMany({ where: { member: { clinicId: clinic.id } } });
  await db.member.deleteMany({ where: { clinicId: clinic.id } });
  await db.onboardingProgram.deleteMany({ where: { clinicId: clinic.id } });
  await db.clinic.deleteMany({ where: { id: clinic.id } });
};

const makeMember = (c: Client, name: string, isTest: boolean) => {
  seq += 1;

  return c.member.create({
    data: {
      clinicId,
      name,
      phone: `+3469700${String(seq).padStart(4, "0")}`,
      consentMarketing: false,
      consentSource: "staff_entry",
      tier: TIER,
      isTest
    }
  });
};

/** Everything a member can do that a platform figure might count, for one member. */
const activity = async (c: Client, memberId: string, tag: string, amountCents: number) => {
  const visit = await c.paidVisit.create({
    data: {
      clinicId,
      memberId,
      kind: VisitKind.PAYMENT,
      amountCents,
      paidCents: amountCents,
      idempotencyKey: `platform-${tag}`,
      occurredAt: new Date()
    }
  });

  await c.pointsTransaction.create({
    data: {
      clinicId,
      memberId,
      points: -5,
      kind: PointsTransactionKind.REDEEM,
      idempotencyKey: `platform-redeem-${tag}`
    }
  });
  await c.memberReward.create({
    data: {
      clinicId,
      memberId,
      programId,
      kind: MemberRewardKind.VENTAJA,
      sourceKey: `platform-reward-${tag}`,
      title: "Perk",
      // A double-points perk: the platform figures take it out of rewards redeemed, and the filter
      // on that query is only exercised by a perk (any other detail is discarded either way).
      detail: { perk: "doble" },
      expiresAt: new Date("2030-01-01T00:00:00Z"),
      redeemedAt: new Date()
    }
  });
  await c.walletObject.create({
    data: {
      memberId,
      provider: WalletProviderType.GOOGLE,
      externalObjectId: `platform-object-${tag}`,
      status: WalletSyncStatus.SYNCED,
      lastSyncedAt: new Date()
    }
  });
  await c.reviewFeedback.create({
    data: {
      clinicId,
      memberId,
      visitId: visit.id,
      visitNumber: 1,
      token: `platform-token-${tag}`,
      sentAt: new Date(),
      rating: 5,
      ratedAt: new Date(),
      googleClickedAt: new Date(),
      comment: `comment ${tag}`
    }
  });
};

const notification = (c: Client, key: string, type: NotificationType) =>
  c.notification.create({
    data: {
      clinicId,
      type,
      header: "Hola",
      body: "Mensaje",
      notify: true,
      status: NotificationStatus.SENT,
      idempotencyKey: key
    }
  });

const delivered = (c: Client, notificationId: string, memberId: string) =>
  c.notificationDelivery.create({
    data: {
      notificationId,
      memberId,
      provider: WalletProviderType.GOOGLE,
      status: NotificationDeliveryStatus.SENT,
      sentAt: new Date()
    }
  });

/** Thrown to end the snapshot transaction: nothing it wrote is kept. */
class Rollback extends Error {}

const platformReadings = async (c: Client) => {
  const prisma = c as unknown as PrismaClient;
  const metrics = await new PlatformMetricsService(prisma).metrics();
  const dashboard = new DashboardService(
    prisma,
    () => ({ expiresAt: null, enabled: false }),
    () => "demo"
  );
  const overview = await dashboard.platformOverview();

  // The clock reading and the wallet health (a global FAILED count) are not what is compared.
  metrics.generatedAt = "";
  overview.wallet = { ...overview.wallet, recentErrors: [] };

  return { metrics, overview };
};

/** What a test member does: every kind of activity, in their clinic, that a figure could count. */
const addTestActivity = async (c: Client): Promise<string> => {
  const first = await makeMember(c, "Active Test", true);
  const other = await makeMember(c, "Other Test", true);

  await activity(c, first.id, "test", 90_000);
  await c.referral.create({
    data: { clinicId, referrerId: first.id, referredId: other.id, countedAt: new Date() }
  });
  // A referral that reaches across the line, in each direction.
  await c.referral.create({
    data: { clinicId, referrerId: realId, referredId: (await makeMember(c, "Cross", true)).id }
  });
  await c.referral.create({
    data: { clinicId, referrerId: first.id, referredId: realThreeId }
  });
  // The same broadcast also reached the test member: still one broadcast, one real delivery.
  await delivered(c, mixedBroadcastId, first.id);
  // A broadcast, and a per-member message, that reached only test members.
  const testOnly = await notification(c, "platform-test-only", NotificationType.BROADCAST);

  await delivered(c, testOnly.id, first.id);
  const testMessage = await notification(c, "platform-test-message", NotificationType.POINTS);

  await delivered(c, testMessage.id, first.id);

  return first.id;
};

let baseline: Awaited<ReturnType<typeof platformReadings>>;
let after: Awaited<ReturnType<typeof platformReadings>>;

beforeAll(async () => {
  await wipe();
  clinicId = (
    await db.clinic.create({
      data: { slug: SLUG, name: SLUG, addressLine: "Calle Uno 1", pincode: "28001" }
    })
  ).id;

  programId = (
    await db.onboardingProgram.create({
      data: {
        clinicId,
        version: 1,
        status: OnboardingProgramStatus.ACTIVO,
        engineVersion: "test",
        configVersion: "test",
        answers: {},
        output: {},
        catalogSnapshot: []
      }
    })
  ).id;
  realId = (await makeMember(db, "Real Member", false)).id;
  realTwoId = (await makeMember(db, "Real Two", false)).id;
  realThreeId = (await makeMember(db, "Real Three", false)).id;

  await activity(db, realId, "real", 10_000);
  await db.referral.create({
    data: { clinicId, referrerId: realId, referredId: realTwoId, countedAt: new Date() }
  });
  const mixed = await notification(db, "platform-mixed", NotificationType.BROADCAST);

  mixedBroadcastId = mixed.id;
  await delivered(db, mixed.id, realId);

  // The platform figures span every real clinic, and other test files write to the same
  // database while this one runs. A repeatable-read transaction freezes everyone else's rows,
  // so the two readings differ only by what the test member does inside it. It is rolled back.
  await db
    .$transaction(
      async (tx) => {
        baseline = await platformReadings(tx);
        await addTestActivity(tx);
        after = await platformReadings(tx);

        throw new Rollback();
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 60_000 }
    )
    .catch((error: unknown) => {
      if (!(error instanceof Rollback)) throw error;
    });

  // Committed this time, for the admin routes, which read through their own connection.
  testId = await addTestActivity(db);
});

afterAll(async () => {
  await wipe();
  await db.$disconnect();
});

describe("platform figures with a test member present", () => {
  it("leaves every platform metric as it was, tier and delivery tables included", () => {
    expect(after.metrics).toEqual(baseline.metrics);
    // Sanity: the baseline holds this clinic's real activity, so the equality is not trivial.
    expect(baseline.metrics.rewards.redeemed).toBeGreaterThanOrEqual(1);
    expect(baseline.metrics.tiers.find((row) => row.tier === TIER)).toMatchObject({
      members: 3,
      spentCents: 10_000,
      averageSpentCents: 3_333
    });
    expect(baseline.metrics.referrals.counted).toBeGreaterThanOrEqual(1);
    expect(baseline.metrics.reviews.rated).toBeGreaterThanOrEqual(1);
  });

  it("reports this clinic's row, and the average spend per member, from real members only", () => {
    const row = after.metrics.clinicsBreakdown.find((clinic) => clinic.id === clinicId);

    expect(row).toEqual({
      id: clinicId,
      name: SLUG,
      isActive: true,
      members: 3,
      spentCents: 10_000,
      referrals: 1,
      communicationsSent: 1,
      fiveStarGoogleClicks: 1,
      lastPaymentAt: null,
      collectedTotalCents: 0
    });
    expect(after.metrics.money.averagePerMemberCents).toBe(
      Math.round(after.metrics.money.spentTotalCents / after.metrics.members.total)
    );
    expect(after.metrics.money.averagePerMemberCents).toBe(
      baseline.metrics.money.averagePerMemberCents
    );
  });

  it("leaves the platform overview's member count as it was", () => {
    expect(after.overview).toEqual(baseline.overview);
  });

  it("leaves the admin clinic detail and list member counts as they were", async () => {
    // The test members are committed by now: three real members, three test ones.
    expect(await db.member.count({ where: { clinicId } })).toBe(6);

    const detail = await call("GET", `/admin/clinics/${clinicId}`, undefined, ADMIN_ACTOR);
    const listed = await call("GET", `/admin/clinics?q=${SLUG}`);

    expect(detail.body.members).toBe(3);
    expect(
      (listed.body as Array<{ id: string; members: number }>).find((row) => row.id === clinicId)
        ?.members
    ).toBe(3);
  });

  it("still reports a failed card of a test member in the wallet infrastructure health", async () => {
    // A global count: read it in a snapshot that is rolled back, so no other file's FAILED
    // cards can move it between the two readings.
    let counts: { before: number; during: number } | undefined;

    await db
      .$transaction(
        async (tx) => {
          const dashboard = new DashboardService(
            tx as unknown as PrismaClient,
            () => ({ expiresAt: null, enabled: false }),
            () => "demo"
          );
          const failedOf = async () =>
            (await dashboard.walletInfrastructure()).recentErrors.find(
              (row) => row.provider === "apple"
            )?.count ?? 0;
          const before = await failedOf();

          await tx.walletObject.create({
            data: {
              memberId: testId,
              provider: WalletProviderType.APPLE,
              externalObjectId: "platform-failed",
              status: WalletSyncStatus.FAILED
            }
          });
          counts = { before, during: await failedOf() };

          throw new Rollback();
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 60_000 }
      )
      .catch((error: unknown) => {
        if (!(error instanceof Rollback)) throw error;
      });

    expect(counts).toBeDefined();
    expect(counts!.during).toBe(counts!.before + 1);
  });
});

describe("GET /admin/members with a test member present", () => {
  const idsOf = async (query = "") => {
    const reply = await call("GET", `/admin/members${query}`);

    expect(reply.status).toBe(200);

    return reply.body as Array<{ id: string; isTest: boolean }>;
  };

  it("returns the test member, tagged, next to the real ones", async () => {
    const rows = await idsOf();

    expect(rows.find((row) => row.id === testId)?.isTest).toBe(true);
    expect(rows.find((row) => row.id === realId)?.isTest).toBe(false);
  });

  it("narrows to real or test members with kind, and rejects nothing it does not know", async () => {
    const real = await idsOf("?kind=real");
    const test = await idsOf("?kind=test");

    expect(real.some((row) => row.id === realId)).toBe(true);
    expect(real.some((row) => row.id === testId)).toBe(false);
    expect(real.every((row) => !row.isTest)).toBe(true);
    expect(test.some((row) => row.id === testId)).toBe(true);
    expect(test.every((row) => row.isTest)).toBe(true);
    expect((await idsOf("?kind=everything")).some((row) => row.id === testId)).toBe(true);
  });
});
