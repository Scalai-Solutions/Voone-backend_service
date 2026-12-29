import { MemberRewardKind, PointsTransactionKind, PrismaClient, type Clinic } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Settings of the original programme, as the runtime suite pins them: this suite is not about
// the tuned ladder.
vi.mock("../../src/modules/onboarding/engine.config", async (importOriginal) => {
  const { referenceTuningMock } = await import("../onboarding/reference-tuning");

  return referenceTuningMock(importOriginal as never);
});

import { DashboardService } from "../../src/modules/dashboard/dashboard.service";
import { MemberDirectoryService } from "../../src/modules/members/member-directory.service";
import { PrismaCatalogRepository } from "../../src/modules/onboarding/catalog.repository";
import { OnboardingService } from "../../src/modules/onboarding/onboarding.service";
import type { Answers, CatalogItem, Program } from "../../src/modules/onboarding/engine.types";
import { PrismaProgramTierPort } from "../../src/modules/onboarding/runtime/program-tier.port";
import { programView } from "../../src/modules/onboarding/runtime/program-view";
import { ReferralService } from "../../src/modules/onboarding/runtime/referral.service";
import { VisitService } from "../../src/modules/onboarding/runtime/visit.service";
import { nextReferralReward } from "../../src/modules/notifications/automations/member-rewards";
import { ReferralPromoTrigger } from "../../src/modules/notifications/automations/triggers/referral-promo.trigger";
import {
  PrismaMemberPointsCache,
  PrismaPointsLedgerRepository
} from "../../src/modules/points/prisma-points-ledger.repository";
import { PointsService } from "../../src/modules/points/points.service";
import catalogFixture from "../onboarding/reference/sapphira.catalogo.json";

/**
 * Test members refer each other and are rewarded like any members. A test member and a real one
 * never reward each other, and nothing downstream counts a pair that crosses the line, even one
 * that is already counted (written straight into the database, as register() would refuse it).
 */
const db = new PrismaClient();
const SLUG = "test-members-referrals";
const NOW = new Date("2026-10-13T10:00:00Z");
const ANSWERS: Answers = {
  ticket: null,
  freq: null,
  objective: "equilibrado",
  investment: "equilibrado",
  occupancy: "o2",
  members: "m3"
};

const points = new PointsService(
  new PrismaPointsLedgerRepository(db),
  new PrismaMemberPointsCache(db),
  { enqueueMemberSync: async () => {}, close: async () => {} },
  { onPointsCredited: async () => {} },
  new PrismaProgramTierPort(db, () => NOW)
);
const visits = new VisitService(db, points, () => NOW);
const referrals = new ReferralService(db, points);
const directory = new MemberDirectoryService(db, () => new Set());

let clinic: Clinic;
let view: ReturnType<typeof programView>;
let program: Program;
let seq = 0;

const makeMember = (isTest: boolean, code?: string) => {
  seq += 1;
  const n = String(seq).padStart(3, "0");

  return db.member.create({
    data: {
      clinicId: clinic.id,
      name: `${isTest ? "Test" : "Real"} ${n}`,
      phone: `+34611000${n}`,
      code: code ?? `K${n}`.padEnd(5, "X"),
      consentMarketing: false,
      consentSource: "staff_entry",
      isTest
    }
  });
};

const pay = (memberId: string, key: string) =>
  visits.record({
    clinicId: clinic.id,
    memberId,
    kind: "PAYMENT",
    lines: [{ amountEuro: 65 }],
    idempotencyKey: key
  });

const register = (referredMemberId: string, code: string) =>
  referrals.register({ clinicId: clinic.id, referredMemberId, code });

const referredBy = (referredId: string) => db.referral.findUnique({ where: { referredId } });

const referidoKeys = async (memberId: string) =>
  (await db.memberReward.findMany({ where: { memberId, kind: MemberRewardKind.REFERIDO } }))
    .map((r) => r.sourceKey)
    .sort();

const welcomeRows = (memberId: string) =>
  db.pointsTransaction.findMany({ where: { memberId, kind: PointsTransactionKind.REFERRAL } });

/** A pair written straight into the database, as register() would refuse it. */
const crossRow = (referrerId: string, referredId: string, countedAt: Date | null) =>
  db.referral.create({ data: { clinicId: clinic.id, referrerId, referredId, countedAt } });

const wipe = async (clinicId: string): Promise<void> => {
  await db.memberSaving.deleteMany({ where: { clinicId } });
  await db.memberReward.deleteMany({ where: { clinicId } });
  await db.referral.deleteMany({ where: { clinicId } });
  await db.paidVisit.deleteMany({ where: { clinicId } });
  await db.pointsTransaction.deleteMany({ where: { clinicId } });
  await db.member.deleteMany({ where: { clinicId } });
};

beforeAll(async () => {
  clinic = await db.clinic.upsert({
    where: { slug: SLUG },
    update: {},
    create: { slug: SLUG, name: "Centro referidos", addressLine: "Calle Tres 3", pincode: "28003" }
  });

  await wipe(clinic.id);
  await db.onboardingProgram.deleteMany({ where: { clinicId: clinic.id } });
  await db.catalogItem.deleteMany({ where: { clinicId: clinic.id } });

  const catalog = new PrismaCatalogRepository(db);

  await catalog.replaceForClinic(
    clinic.id,
    (catalogFixture as CatalogItem[]).map((i) => ({
      externalId: i.id,
      name: i.name,
      priceEuro: i.price,
      isProduct: i.product ?? false,
      costPctOverride: i.costPct ?? null,
      estimated: i.estimated ?? false
    }))
  );

  const onboarding = new OnboardingService(db, catalog);
  const draft = await onboarding.createDraft(clinic.id, ANSWERS);
  const live = await onboarding.publish(clinic.id, draft.id);

  program = live.output as unknown as Program;
  view = programView(program);
});

beforeEach(async () => {
  await wipe(clinic.id);
  seq = 0;
});

afterAll(async () => {
  await wipe(clinic.id);
  await db.onboardingProgram.deleteMany({ where: { clinicId: clinic.id } });
  await db.catalogItem.deleteMany({ where: { clinicId: clinic.id } });
  await db.clinic.deleteMany({ where: { slug: SLUG } });
  await db.$disconnect();
});

describe("register", () => {
  it("keeps real to real as it was: row, welcome credit, count on the first treatment, reward", async () => {
    const referrer = await makeMember(false, "ABCDE");
    const newcomer = await makeMember(false);

    expect(await register(newcomer.id, "abcde")).toEqual({
      registered: true,
      referrerId: referrer.id
    });
    expect(await welcomeRows(newcomer.id)).toHaveLength(1);
    expect((await referredBy(newcomer.id))?.countedAt).toBeNull();

    await pay(newcomer.id, "rr-1");

    expect((await referredBy(newcomer.id))?.countedAt).not.toBeNull();
    expect(await referidoKeys(referrer.id)).toEqual(["ref:1"]);
  });

  it("pays test to test fully: welcome credit, count, reward", async () => {
    const referrer = await makeMember(true, "TESTA");
    const newcomer = await makeMember(true);

    expect(await register(newcomer.id, "TESTA")).toEqual({
      registered: true,
      referrerId: referrer.id
    });

    const welcome = await welcomeRows(newcomer.id);

    expect(welcome).toHaveLength(1);
    expect(welcome[0].points).toBe(view.welcome);

    await pay(newcomer.id, "tt-1");

    expect((await referredBy(newcomer.id))?.countedAt).not.toBeNull();
    expect(await referidoKeys(referrer.id)).toEqual(["ref:1"]);
  });

  it.each([
    ["a real referrer and a test newcomer", false, true],
    ["a test referrer and a real newcomer", true, false]
  ])("refuses %s: no row, no welcome credit", async (_label, referrerIsTest, referredIsTest) => {
    await makeMember(referrerIsTest, "ABCDE");
    const newcomer = await makeMember(referredIsTest);

    expect(await register(newcomer.id, "ABCDE")).toEqual({
      registered: false,
      reason: "KIND_MISMATCH"
    });
    expect(await referredBy(newcomer.id)).toBeNull();
    expect(await db.referral.count({ where: { clinicId: clinic.id } })).toBe(0);
    expect(await db.pointsTransaction.count({ where: { memberId: newcomer.id } })).toBe(0);
  });
});

describe("countReferral", () => {
  it.each([
    ["real referrer, test referred", false, true],
    ["test referrer, real referred", true, false]
  ])(
    "skips an uncounted mismatched pair (%s) entirely",
    async (_label, referrerIsTest, referredIsTest) => {
      const referrer = await makeMember(referrerIsTest);
      const newcomer = await makeMember(referredIsTest);

      await crossRow(referrer.id, newcomer.id, null);
      await pay(newcomer.id, "x-1");

      expect((await referredBy(newcomer.id))?.countedAt).toBeNull();
      expect(await referidoKeys(referrer.id)).toEqual([]);
    }
  );

  it("leaves a counted mismatched pair as it was and pays nothing for it", async () => {
    const referrer = await makeMember(false);
    const newcomer = await makeMember(true);
    const countedAt = new Date("2026-09-01T10:00:00Z");

    await crossRow(referrer.id, newcomer.id, countedAt);
    await pay(newcomer.id, "x-2");

    expect((await referredBy(newcomer.id))?.countedAt).toEqual(countedAt);
    expect(await referidoKeys(referrer.id)).toEqual([]);
  });

  it("ranks a test referrer among test referrals only", async () => {
    const tester = await makeMember(true, "TESTA");
    const realFriend = await makeMember(false);
    const testFriend = await makeMember(true);

    // An earlier counted pair that crosses the line must not take rank 1.
    await crossRow(tester.id, realFriend.id, new Date("2026-09-01T10:00:00Z"));
    await register(testFriend.id, "TESTA");
    await pay(testFriend.id, "rank-t");

    expect(await referidoKeys(tester.id)).toEqual(["ref:1"]);
  });

  it("ranks a real referrer among real referrals only", async () => {
    const owner = await makeMember(false, "ABCDE");
    const testFriend = await makeMember(true);
    const realFriend = await makeMember(false);

    await crossRow(owner.id, testFriend.id, new Date("2026-09-01T10:00:00Z"));
    await register(realFriend.id, "ABCDE");
    await pay(realFriend.id, "rank-r");

    expect(await referidoKeys(owner.id)).toEqual(["ref:1"]);
  });
});

describe("figures ignore a counted pair that crosses the line", () => {
  const counted = new Date("2026-10-01T10:00:00Z");

  it("clinicOverview counts real to real pairs only", async () => {
    const [realA, realB, realC, testA, testB] = [
      await makeMember(false),
      await makeMember(false),
      await makeMember(false),
      await makeMember(true),
      await makeMember(true)
    ];
    const dashboard = new DashboardService(
      db,
      () => ({ expiresAt: null, enabled: false }),
      () => "demo",
      () => NOW
    );

    await crossRow(realA.id, testA.id, counted);
    await crossRow(testB.id, realB.id, counted);

    const crossOnly = await dashboard.clinicOverview(clinic.id);

    expect(crossOnly.referralsCounted).toBe(0);
    expect(crossOnly.referralsTotal).toBe(0);

    await crossRow(realB.id, realC.id, counted);
    await crossRow(testA.id, testB.id, counted);

    const withReal = await dashboard.clinicOverview(clinic.id);

    expect(withReal.referralsCounted).toBe(1);
    expect(withReal.referralsTotal).toBe(1);
  });

  it("referralSummary counts the member's own kind only", async () => {
    const real = await makeMember(false);
    const realFriend = await makeMember(false);
    const test = await makeMember(true);
    const testFriend = await makeMember(true);

    await crossRow(real.id, testFriend.id, counted);
    await crossRow(test.id, realFriend.id, counted);

    expect((await directory.get(real.id, clinic.id)).referral).toMatchObject({
      referred: 0,
      counted: 0
    });
    expect((await directory.get(test.id, clinic.id)).referral).toMatchObject({
      referred: 0,
      counted: 0
    });

    const realPair = await makeMember(false);
    const testPair = await makeMember(true);

    await crossRow(real.id, realPair.id, counted);
    await crossRow(test.id, testPair.id, counted);

    expect((await directory.get(real.id, clinic.id)).referral).toMatchObject({
      referred: 1,
      counted: 1
    });
    expect((await directory.get(test.id, clinic.id)).referral).toMatchObject({
      referred: 1,
      counted: 1
    });
  });

  it("the monthly referral nudge counts the member's own kind only", async () => {
    const real = await makeMember(false);
    const realFriend = await makeMember(false);
    const test = await makeMember(true);
    const testFriend = await makeMember(true);

    // Both members were active, so both are recipients.
    for (const member of [real, test]) {
      await db.paidVisit.create({
        data: {
          clinicId: clinic.id,
          memberId: member.id,
          kind: "PAYMENT",
          amountCents: 6500,
          paidCents: 6500,
          idempotencyKey: `nudge-${member.id}`,
          occurredAt: new Date("2026-10-10T10:00:00Z")
        }
      });
    }

    await crossRow(real.id, testFriend.id, counted);
    await crossRow(test.id, realFriend.id, counted);

    const trigger = new ReferralPromoTrigger(db, 1);
    const run = async () => {
      const found = await trigger.findRecipients({
        clinicId: clinic.id,
        today: {} as never,
        now: NOW,
        setting: { enabled: true, header: "", body: "", notify: false, timing: {} }
      });

      return new Map(found.map((r) => [r.memberId, r.values?.referral_reward]));
    };

    const none = nextReferralReward(program, 0);
    const one = nextReferralReward(program, 1);

    expect(none).not.toBe(one);

    const before = await run();

    expect(before.get(real.id)).toBe(none);
    expect(before.get(test.id)).toBe(none);

    await crossRow(real.id, (await makeMember(false)).id, counted);
    await crossRow(test.id, (await makeMember(true)).id, counted);

    const after = await run();

    expect(after.get(real.id)).toBe(one);
    expect(after.get(test.id)).toBe(one);
  });
});
