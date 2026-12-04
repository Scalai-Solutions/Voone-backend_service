import { PrismaClient, type Clinic } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { GRACE_DAYS } from "../../src/modules/billing/billing-access";
import { BillingRequiredError } from "../../src/modules/billing/billing.errors";
import {
  OPERATE_REFUSAL,
  PUBLISH_REFUSAL,
  PrismaBillingGuard
} from "../../src/modules/billing/billing.guard";
import { membershipSignupSchema } from "../../src/modules/members/membership.schema";
import { signUpMember } from "../../src/modules/members/membership.service";
import { PrismaCatalogRepository } from "../../src/modules/onboarding/catalog.repository";
import type { Answers, CatalogItem } from "../../src/modules/onboarding/engine.types";
import { OnboardingService } from "../../src/modules/onboarding/onboarding.service";
import { VisitService } from "../../src/modules/onboarding/runtime/visit.service";
import { PointsService } from "../../src/modules/points/points.service";
import {
  PrismaMemberPointsCache,
  PrismaPointsLedgerRepository
} from "../../src/modules/points/prisma-points-ledger.repository";
import { PrismaProgramTierPort } from "../../src/modules/onboarding/runtime/program-tier.port";
import catalogFixture from "../onboarding/reference/sapphira.catalogo.json";

/**
 * Where billing is enforced, against a real database: publishing a first programme, signing up a
 * member, recording a visit. The rule itself is tested in billing-access.test.ts; this proves the
 * three places ask it, say the right thing, write nothing when refused, and leave alone what the
 * spec says to leave alone: clinics that were live before billing, existing members, replays.
 */
const db = new PrismaClient();
const repo = new PrismaCatalogRepository(db);
const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-12-10T12:00:00.000Z");
const PREFIX = "billing-enf";
const ANSWERS: Answers = {
  ticket: null,
  freq: null,
  objective: "equilibrado",
  investment: "equilibrado",
  occupancy: "o2",
  members: "m3"
};

const guard = new PrismaBillingGuard(db, () => NOW);
const guarded = new OnboardingService(db, repo, undefined, guard);
const unguarded = new OnboardingService(db, repo);
const points = new PointsService(
  new PrismaPointsLedgerRepository(db),
  new PrismaMemberPointsCache(db),
  { enqueueMemberSync: async () => {}, close: async () => {} },
  { onPointsCredited: async () => {} },
  new PrismaProgramTierPort(db, () => NOW)
);
const visits = new VisitService(db, points, () => NOW, undefined, guard);

let clinic: Clinic;

const wipe = async () => {
  const clinics = await db.clinic.findMany({
    where: { slug: { startsWith: PREFIX } },
    select: { id: true }
  });
  const ids = clinics.map((c) => c.id);

  await db.memberSaving.deleteMany({ where: { clinicId: { in: ids } } });
  await db.memberReward.deleteMany({ where: { clinicId: { in: ids } } });
  await db.paidVisit.deleteMany({ where: { clinicId: { in: ids } } });
  await db.pointsTransaction.deleteMany({ where: { clinicId: { in: ids } } });
  await db.member.deleteMany({ where: { clinicId: { in: ids } } });
  await db.onboardingProgram.deleteMany({ where: { clinicId: { in: ids } } });
  await db.catalogItem.deleteMany({ where: { clinicId: { in: ids } } });
  await db.clinic.deleteMany({ where: { id: { in: ids } } });
};

const seedCatalogue = () =>
  repo.replaceForClinic(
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

const draft = async () => {
  await seedCatalogue();

  return unguarded.createDraft(clinic.id, ANSWERS);
};

const statusOf = async (id: string) =>
  (await db.onboardingProgram.findUniqueOrThrow({ where: { id } })).status;

beforeAll(wipe);
afterAll(async () => {
  await wipe();
  await db.$disconnect();
});

beforeEach(async () => {
  await wipe();
  clinic = await db.clinic.create({
    data: {
      slug: `${PREFIX}-a`,
      name: "Enforcement",
      addressLine: "Calle 1",
      pincode: "28001",
      isActive: false // a centre being set up; active centres count as established
    }
  });
});

describe("publishing a first programme", () => {
  it("is refused with the payment message until the clinic has paid, and stays a draft", async () => {
    const d = await draft();

    await expect(guarded.publish(clinic.id, d.id)).rejects.toMatchObject({
      statusCode: 402,
      message: PUBLISH_REFUSAL
    });
    expect(await statusOf(d.id)).toBe("BORRADOR");
  });

  it("goes through once the clinic is paid", async () => {
    const d = await draft();

    await db.clinicBilling.create({ data: { clinicId: clinic.id, status: "ACTIVE" } });

    await guarded.publish(clinic.id, d.id);
    expect(await statusOf(d.id)).toBe("ACTIVO");
  });

  it("goes through for a clinic an admin gave a billing start date", async () => {
    const d = await draft();

    await db.clinicBilling.create({
      data: { clinicId: clinic.id, billingStartsAt: new Date(NOW.getTime() + 30 * DAY) }
    });

    await guarded.publish(clinic.id, d.id);
    expect(await statusOf(d.id)).toBe("ACTIVO");
  });

  it("does not stop a clinic that is already live from publishing a new version", async () => {
    const first = await draft();

    await unguarded.publish(clinic.id, first.id);

    const second = await unguarded.createDraft(clinic.id, ANSWERS);

    await guarded.publish(clinic.id, second.id);
    expect(await statusOf(second.id)).toBe("ACTIVO");
  });

  it("is not asked at all when billing is off", async () => {
    const d = await draft();

    await unguarded.publish(clinic.id, d.id);
    expect(await statusOf(d.id)).toBe("ACTIVO");
  });
});

describe("recording a visit", () => {
  const record = (memberId: string, key: string) =>
    visits.record({
      clinicId: clinic.id,
      memberId,
      kind: "PAYMENT",
      lines: [{ amountEuro: 50 }],
      idempotencyKey: key
    });

  let memberId: string;

  beforeEach(async () => {
    const d = await draft();

    await unguarded.publish(clinic.id, d.id);
    memberId = (
      await db.member.create({
        data: {
          clinicId: clinic.id,
          name: "Clienta",
          phone: "+34600000001",
          code: "BILL1",
          consentMarketing: false,
          consentSource: "staff_entry"
        }
      })
    ).id;
  });

  it("keeps working for a clinic that was live before billing and has no billing row", async () => {
    await expect(record(memberId, "k-legacy")).resolves.toBeDefined();
  });

  it("keeps working while a failed payment is inside its grace", async () => {
    await db.clinicBilling.create({
      data: {
        clinicId: clinic.id,
        status: "PAST_DUE",
        pastDueSince: new Date(NOW.getTime() - (GRACE_DAYS * DAY - 60_000))
      }
    });

    await expect(record(memberId, "k-grace")).resolves.toBeDefined();
  });

  it("is refused after the grace, with the payment message, and writes nothing", async () => {
    await db.clinicBilling.create({
      data: {
        clinicId: clinic.id,
        status: "PAST_DUE",
        pastDueSince: new Date(NOW.getTime() - GRACE_DAYS * DAY)
      }
    });

    await expect(record(memberId, "k-late")).rejects.toMatchObject({
      statusCode: 402,
      message: OPERATE_REFUSAL
    });
    expect(await db.paidVisit.count({ where: { clinicId: clinic.id } })).toBe(0);
    expect(await db.pointsTransaction.count({ where: { clinicId: clinic.id } })).toBe(0);
  });

  it("still answers the retry of a visit that was already recorded", async () => {
    await db.clinicBilling.create({
      data: { clinicId: clinic.id, status: "ACTIVE" }
    });
    await record(memberId, "k-replay");
    await db.clinicBilling.update({ where: { clinicId: clinic.id }, data: { status: "CANCELED" } });

    await expect(record(memberId, "k-replay")).resolves.toBeDefined();
    await expect(record(memberId, "k-new")).rejects.toBeInstanceOf(BillingRequiredError);
  });
});

describe("signing up a member", () => {
  const input = (phone = "612345678") =>
    membershipSignupSchema.parse({ name: "Verónica Navarro", phone, consentMarketing: false });

  it("is refused for a new clinic that has not paid, and creates no member", async () => {
    await expect(
      signUpMember(db, clinic, input(), "staff_entry", NOW, guard)
    ).rejects.toMatchObject({ statusCode: 402, message: OPERATE_REFUSAL });
    expect(await db.member.count({ where: { clinicId: clinic.id } })).toBe(0);
  });

  it("works for a paid clinic", async () => {
    await db.clinicBilling.create({ data: { clinicId: clinic.id, status: "ACTIVE" } });

    await expect(
      signUpMember(db, clinic, input(), "staff_entry", NOW, guard)
    ).resolves.toMatchObject({
      created: true
    });
  });

  it("still recognises a member who scans again after the clinic's access stopped", async () => {
    await db.clinicBilling.create({ data: { clinicId: clinic.id, status: "ACTIVE" } });
    await signUpMember(db, clinic, input(), "staff_entry", NOW, guard);
    await db.clinicBilling.update({ where: { clinicId: clinic.id }, data: { status: "CANCELED" } });

    await expect(
      signUpMember(db, clinic, input(), "staff_entry", NOW, guard)
    ).resolves.toMatchObject({
      created: false
    });
    await expect(
      signUpMember(db, clinic, input("623456789"), "staff_entry", NOW, guard)
    ).rejects.toMatchObject({ statusCode: 402 });
  });

  it("is not asked when billing is off", async () => {
    await expect(signUpMember(db, clinic, input(), "staff_entry", NOW)).resolves.toMatchObject({
      created: true
    });
  });
});
