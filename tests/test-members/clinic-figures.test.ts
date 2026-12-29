import {
  MemberRewardKind,
  OnboardingProgramStatus,
  PointsTransactionKind,
  PrismaClient,
  VisitKind,
  WalletProviderType,
  WalletSyncStatus
} from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { BonoPlanRow, listPlans, removePlan } from "../../src/modules/bonos/bono-plan.service";
import { DashboardService } from "../../src/modules/dashboard/dashboard.service";
import { PrismaCatalogRepository } from "../../src/modules/onboarding/catalog.repository";
import { OnboardingService } from "../../src/modules/onboarding/onboarding.service";
import { ReviewFeedbackService } from "../../src/modules/review-feedback/review-feedback.service";
import { refreshClinicCards } from "../../src/modules/wallet-refresh/clinic-card-refresh";
import { cardHolders, getRefreshStatus } from "../../src/modules/wallet-refresh/refresh-status";

/**
 * A test member lives in the real clinic and behaves like any member, but no clinic figure may
 * count them. Each figure is recorded for a clinic of real members only, then recorded again
 * after a test member has done everything a member can do: the two must be identical.
 */
const db = new PrismaClient();
const SLUG = "test-members-figures";
const NOW = "2026-10-15T10:00:00Z";
const PUBLISHED = new Date("2026-01-01T00:00:00Z");

let clinicId: string;
let programId: string;
let realId: string;
let testId: string;
let seq = 0;

const wipe = async (): Promise<void> => {
  const clinic = await db.clinic.findUnique({ where: { slug: SLUG } });

  if (!clinic) return;

  await db.reviewFeedback.deleteMany({ where: { clinicId: clinic.id } });
  await db.referral.deleteMany({ where: { clinicId: clinic.id } });
  await db.memberReward.deleteMany({ where: { clinicId: clinic.id } });
  await db.paidVisit.deleteMany({ where: { clinicId: clinic.id } });
  await db.pointsTransaction.deleteMany({ where: { clinicId: clinic.id } });
  await db.walletObject.deleteMany({ where: { member: { clinicId: clinic.id } } });
  await db.memberBono.deleteMany({ where: { clinicId: clinic.id } });
  await db.bonoPlan.deleteMany({ where: { clinicId: clinic.id } });
  await db.templateChange.deleteMany({ where: { clinicId: clinic.id } });
  await db.member.deleteMany({ where: { clinicId: clinic.id } });
  await db.onboardingProgram.deleteMany({ where: { clinicId: clinic.id } });
};

const makeMember = (name: string, isTest: boolean) => {
  seq += 1;

  return db.member.create({
    data: {
      clinicId,
      name,
      phone: `+3469800${String(seq).padStart(4, "0")}`,
      consentMarketing: false,
      consentSource: "staff_entry",
      pointsBalance: isTest ? 50 : 0,
      isTest
    }
  });
};

/** Everything a member can do that a figure might count, for one member. */
const activity = async (memberId: string, tag: string, amountCents: number) => {
  const visit = await db.paidVisit.create({
    data: {
      clinicId,
      memberId,
      kind: VisitKind.PAYMENT,
      amountCents,
      paidCents: amountCents,
      idempotencyKey: `figures-${tag}`,
      occurredAt: new Date("2026-10-10T10:00:00Z")
    }
  });

  await db.pointsTransaction.create({
    data: {
      clinicId,
      memberId,
      points: amountCents / 100,
      kind: PointsTransactionKind.EARN,
      idempotencyKey: `figures-earn-${tag}`,
      createdAt: new Date(tag === "test" ? "2026-10-12T10:00:00Z" : "2026-10-11T10:00:00Z")
    }
  });
  await db.pointsTransaction.create({
    data: {
      clinicId,
      memberId,
      points: -5,
      kind: PointsTransactionKind.REDEEM,
      idempotencyKey: `figures-redeem-${tag}`,
      createdAt: new Date("2026-10-12T11:00:00Z")
    }
  });
  await db.memberReward.create({
    data: {
      clinicId,
      memberId,
      programId,
      kind: MemberRewardKind.VENTAJA,
      sourceKey: `figures-reward-${tag}`,
      title: "Perk",
      detail: {},
      expiresAt: new Date("2030-01-01T00:00:00Z"),
      redeemedAt: new Date("2026-10-13T10:00:00Z")
    }
  });
  await db.walletObject.create({
    data: {
      memberId,
      provider: WalletProviderType.GOOGLE,
      externalObjectId: `figures-object-${tag}`,
      status: WalletSyncStatus.SYNCED,
      lastSyncedAt: new Date("2026-10-14T10:00:00Z")
    }
  });
  await db.reviewFeedback.create({
    data: {
      clinicId,
      memberId,
      visitId: visit.id,
      visitNumber: 1,
      token: `figures-token-${tag}`,
      rating: 5,
      ratedAt: new Date(tag === "test" ? "2026-10-14T12:00:00Z" : "2026-10-14T11:00:00Z"),
      googleClickedAt: new Date("2026-10-14T12:05:00Z"),
      comment: `comment ${tag}`
    }
  });
};

const bonoFor = (memberId: string, planId: string) =>
  db.memberBono.create({
    data: {
      clinicId,
      memberId,
      planId,
      name: "Bono",
      pricePerSessionCents: 5000,
      totalSessions: 5
    }
  });

const figures = async () => {
  const dashboard = new DashboardService(
    db,
    () => ({ expiresAt: null, enabled: false }),
    () => "demo",
    () => new Date(NOW)
  );
  const onboarding = new OnboardingService(db, new PrismaCatalogRepository(db));
  const feedback = new ReviewFeedbackService(db, () => new Date(NOW));

  return {
    overview: await dashboard.clinicOverview(clinicId),
    recalibration: await onboarding.recalibrationFor(clinicId),
    refreshStatus: await getRefreshStatus(clinicId, db),
    plans: await listPlans(db, clinicId),
    cardsAtSave: await db.member.count({ where: cardHolders(clinicId) }),
    rated: await feedback.listRated(clinicId)
  };
};

let baseline: Awaited<ReturnType<typeof figures>>;
let heldOnlyByTest: BonoPlanRow;

beforeAll(async () => {
  await wipe();
  const clinic = await db.clinic.upsert({
    where: { slug: SLUG },
    update: {},
    create: { slug: SLUG, name: SLUG, addressLine: "Calle Uno 1", pincode: "28001" }
  });

  clinicId = clinic.id;
  programId = (
    await db.onboardingProgram.create({
      data: {
        clinicId,
        version: 1,
        status: OnboardingProgramStatus.ACTIVO,
        engineVersion: "test",
        configVersion: "test",
        answers: {},
        output: { est: { ticket: 80, visits: 4 } },
        catalogSnapshot: [],
        publishedAt: PUBLISHED
      }
    })
  ).id;

  realId = (await makeMember("Real Member", false)).id;
  const otherReal = await makeMember("Other Real", false);
  const thirdReal = await makeMember("Third Real", false);
  const plan = await db.bonoPlan.create({
    data: { clinicId, name: "Plan real", pricePerSessionCents: 5000, totalSessions: 5 }
  });
  const emptyPlan = await db.bonoPlan.create({
    data: { clinicId, name: "Plan only test", pricePerSessionCents: 3000, totalSessions: 4 }
  });

  await activity(realId, "real", 10_000);
  await bonoFor(realId, plan.id);
  await db.referral.create({
    data: {
      clinicId,
      referrerId: realId,
      referredId: otherReal.id,
      countedAt: new Date("2026-10-11T10:00:00Z")
    }
  });
  await db.templateChange.create({
    data: {
      clinicId,
      templateId: "figures-template",
      changedFields: ["tierLabel"],
      cardsAtSave: 1,
      createdAt: new Date("2026-10-01T10:00:00Z")
    }
  });

  baseline = await figures();

  testId = (await makeMember("Test Member", true)).id;
  const otherTest = await makeMember("Other Test", true);

  await activity(testId, "test", 90_000);
  await bonoFor(testId, plan.id);
  await bonoFor(testId, emptyPlan.id);
  // A counted test-to-test referral, and one that reaches across the line in each direction.
  await db.referral.create({
    data: {
      clinicId,
      referrerId: testId,
      referredId: otherTest.id,
      countedAt: new Date("2026-10-11T10:00:00Z")
    }
  });
  await db.referral.create({
    data: { clinicId, referrerId: realId, referredId: (await makeMember("T3", true)).id }
  });
  await db.referral.create({
    data: { clinicId, referrerId: testId, referredId: thirdReal.id }
  });
  await db.walletObject.create({
    data: {
      memberId: otherTest.id,
      provider: WalletProviderType.APPLE,
      externalObjectId: "figures-failed",
      status: WalletSyncStatus.FAILED
    }
  });
  heldOnlyByTest = { ...baseline.plans.find((row) => row.id === emptyPlan.id)! };
});

afterAll(async () => {
  await wipe();
  await db.$disconnect();
});

describe("clinic figures with a test member present", () => {
  it("leaves the dashboard overview exactly as it was", async () => {
    const after = await figures();

    expect(after.overview).toEqual(baseline.overview);
    // Sanity: the baseline is not trivially empty.
    expect(baseline.overview.revenueAllTimeCents).toBe(10_000);
    expect(baseline.overview.referralsCounted).toBe(1);
    expect(baseline.overview.referralsTotal).toBe(1);
    expect(baseline.overview.walletAdds).toBe(1);
    expect(baseline.overview.fiveStarGoogleClicks).toBe(1);
    expect(baseline.overview.topClientsThisMonth).toHaveLength(1);
  });

  it("leaves the recalibration inputs, refresh status, bono counts and card count as they were", async () => {
    const after = await figures();

    expect(after.recalibration).toEqual(baseline.recalibration);
    expect(after.recalibration.measured).not.toBeNull();
    expect(after.refreshStatus).toEqual(baseline.refreshStatus);
    expect(after.refreshStatus).toMatchObject({ eligible: 1, syncedSince: 1, failedSince: 0 });
    expect(after.plans).toEqual(baseline.plans);
    expect(after.cardsAtSave).toBe(baseline.cardsAtSave);
    expect(after.cardsAtSave).toBe(1);
  });

  it("hides the test member's rating from the clinic's list", async () => {
    const after = await figures();

    expect(after.rated).toEqual(baseline.rated);
    expect(after.rated.items.map((row) => row.memberId)).toEqual([realId]);
  });

  it("still lets the test member see their own balance and rewards", async () => {
    const member = await db.member.findUniqueOrThrow({ where: { id: testId } });
    const rewards = await db.memberReward.findMany({ where: { memberId: testId } });
    const ledger = await db.pointsTransaction.findMany({ where: { memberId: testId } });

    expect(member.pointsBalance).toBe(50);
    expect(rewards).toHaveLength(1);
    expect(ledger).toHaveLength(2);
  });

  it("enqueues the test member's card but reports only the real count", async () => {
    const enqueued: string[] = [];
    const queue = {
      enqueueMemberSync: async (id: string) => void enqueued.push(id),
      close: async () => undefined
    };
    const reported = await refreshClinicCards(clinicId, queue, async () => undefined);

    expect(reported).toBe(1);
    expect(enqueued).toContain(realId);
    expect(enqueued).toContain(testId);
  });

  it("retires, rather than deletes, a plan held only by a test member", async () => {
    expect(heldOnlyByTest.issuedCount).toBe(0);

    expect(await removePlan(db, clinicId, heldOnlyByTest.id)).toEqual({ status: "retired" });
    expect(await db.bonoPlan.findUnique({ where: { id: heldOnlyByTest.id } })).toMatchObject({
      active: false
    });
  });
});
