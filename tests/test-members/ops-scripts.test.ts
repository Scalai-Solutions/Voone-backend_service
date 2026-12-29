import { execFile } from "node:child_process";
import { promisify } from "node:util";

import {
  MemberBonoStatus,
  NotificationDeliveryStatus,
  NotificationStatus,
  NotificationType,
  OnboardingProgramStatus,
  PointsTransactionKind,
  PrismaClient,
  WalletProviderType,
  WalletSyncStatus
} from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { assertLocalDatabaseUrl } from "../assert-local-database";

/**
 * The ops reports print figures too: what they say about a clinic must be the same with and
 * without its test members. Each script runs as staff run it, as its own process, against the
 * test database (the one tests/db-global-setup.ts has checked is local).
 */
const db = new PrismaClient();
const SLUG = "test-members-ops-scripts";
const NAME = "Ops Scripts Test Members";
/** Ahead of every other row, so the report's newest-30 list always reaches this clinic. */
const SENT_AT = new Date(Date.now() + 24 * 60 * 60 * 1_000);

let clinicId: string;
let dailyRunId: string;

const run = async (script: string, ...args: string[]): Promise<string> => {
  // The script opens its own connection, so it gets its own check.
  assertLocalDatabaseUrl(process.env.DATABASE_URL);

  const { stdout } = await promisify(execFile)(
    "node_modules/.bin/tsx",
    [`scripts/${script}`, ...args],
    { env: process.env }
  );

  return stdout;
};

const linesOfClinic = (output: string): string[] =>
  output.split("\n").filter((line) => line.includes(NAME));

const wipe = async (): Promise<void> => {
  const where = { clinic: { slug: SLUG } };

  await db.notification.deleteMany({ where });
  await db.memberBono.deleteMany({ where });
  await db.bonoPlan.deleteMany({ where });
  await db.pointsTransaction.deleteMany({ where });
  await db.onboardingProgram.deleteMany({ where });
  await db.walletObject.deleteMany({ where: { member: where } });
  await db.member.deleteMany({ where });
  await db.clinic.deleteMany({ where: { slug: SLUG } });
};

/** A member with a card, a birthday today and an active bono: in every candidate list. */
const makeMember = async (name: string, phone: string, isTest: boolean): Promise<string> => {
  const plan = await db.bonoPlan.findFirstOrThrow({ where: { clinicId } });
  const today = new Date();
  const member = await db.member.create({
    data: {
      clinicId,
      name,
      phone,
      isTest,
      consentMarketing: true,
      consentSource: "staff_entry",
      birthDate: new Date(Date.UTC(1992, today.getUTCMonth(), today.getUTCDate())),
      walletObjects: {
        create: {
          provider: WalletProviderType.APPLE,
          externalObjectId: `${SLUG}-${phone}`,
          status: WalletSyncStatus.SYNCED
        }
      }
    }
  });

  await db.memberBono.create({
    data: {
      clinicId,
      memberId: member.id,
      planId: plan.id,
      name: plan.name,
      pricePerSessionCents: plan.pricePerSessionCents,
      totalSessions: plan.totalSessions,
      status: MemberBonoStatus.ACTIVE
    }
  });

  return member.id;
};

const givePointsBeforeProgramme = async (memberId: string, points: number): Promise<void> => {
  await db.member.update({ where: { id: memberId }, data: { pointsBalance: points } });
  await db.pointsTransaction.create({
    data: {
      clinicId,
      memberId,
      points,
      kind: PointsTransactionKind.EARN,
      idempotencyKey: `${SLUG}-${memberId}`,
      createdAt: new Date("2026-01-15T00:00:00Z")
    }
  });
};

const notify = (type: NotificationType, memberIds: string[], daily = false) =>
  db.notification.create({
    data: {
      clinicId,
      type,
      header: "h",
      body: "b",
      notify: true,
      createdAt: SENT_AT,
      status: memberIds.length > 0 ? NotificationStatus.SENT : NotificationStatus.QUEUED,
      ...(daily ? { segmentJson: { scheduled: true } } : {}),
      deliveries: { create: memberIds.map(delivered) }
    }
  });

const delivered = (memberId: string) => ({
  memberId,
  provider: WalletProviderType.APPLE,
  status: NotificationDeliveryStatus.SENT
});

beforeAll(async () => {
  await wipe();
  clinicId = (
    await db.clinic.create({ data: { slug: SLUG, name: NAME, addressLine: "x", pincode: "46000" } })
  ).id;
  await db.bonoPlan.create({
    data: { clinicId, name: "Bono", pricePerSessionCents: 1_000, totalSessions: 5 }
  });
});

afterAll(async () => {
  await wipe();
  await db.$disconnect();
});

describe("ops scripts leave test members out of what they report", () => {
  it(
    "prints the same clinic lines with and without test members",
    { timeout: 90_000 },
    async () => {
      const realId = await makeMember("Real Ops", "+34698110001", false);
      const shared = await notify(NotificationType.TIER, [realId]);

      // A daily run with nobody due still leaves its row.
      dailyRunId = (await notify(NotificationType.BIRTHDAY, [], true)).id;

      const report = linesOfClinic(await run("report-notification-automations.ts"));
      const cards = linesOfClinic(await run("refresh-wallet-cards.ts", "--clinic", clinicId));

      expect(report.join("\n")).toContain("Real Ops");
      expect(report.filter((line) => line.includes("deliveries:"))).toHaveLength(2);
      expect(cards).toEqual([`${NAME}: 1 card would be synced`]);

      const testId = await makeMember("Prueba Ops", "+34698110002", true);

      await notify(NotificationType.TIER, [testId]);
      await db.notificationDelivery.create({
        data: { notificationId: shared.id, ...delivered(testId) }
      });
      await db.notification.update({
        where: { id: dailyRunId },
        data: { status: NotificationStatus.SENT, deliveries: { create: delivered(testId) } }
      });

      const reportAfter = linesOfClinic(await run("report-notification-automations.ts"));
      const cardsAfter = linesOfClinic(await run("refresh-wallet-cards.ts", "--clinic", clinicId));

      expect([...reportAfter].sort()).toEqual([...report].sort());
      expect(cardsAfter).toEqual(cards);
    }
  );

  it(
    "prints the same legacy balances with and without a test member",
    { timeout: 60_000 },
    async () => {
      await db.onboardingProgram.create({
        data: {
          clinicId,
          version: 1,
          status: OnboardingProgramStatus.ACTIVO,
          engineVersion: "test",
          configVersion: "test",
          answers: {},
          output: {},
          catalogSnapshot: [],
          publishedAt: new Date("2026-06-01T00:00:00Z")
        }
      });
      await givePointsBeforeProgramme(await makeMember("Real Legacy", "+34698110003", false), 40);

      const legacy = async () =>
        (await run("check-legacy-balances.ts")).split("\n").filter((line) => line.startsWith(SLUG));
      const before = await legacy();

      expect(before).toHaveLength(1);
      expect(before[0]).toContain("heldPointsBeforeFirstProgramme=1 | balanceSum=40");

      await givePointsBeforeProgramme(await makeMember("Prueba Legacy", "+34698110004", true), 500);

      expect(await legacy()).toEqual(before);
    }
  );

  it("still picks a clinic whose only card is a test member's", { timeout: 60_000 }, async () => {
    await db.walletObject.deleteMany({ where: { member: { clinicId, isTest: false } } });

    const cards = linesOfClinic(await run("refresh-wallet-cards.ts", "--clinic", clinicId));

    expect(cards).toEqual([`${NAME}: 0 cards would be synced`]);
  });
});
