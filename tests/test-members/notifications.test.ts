import {
  AutomationEvent,
  MemberBonoStatus,
  NotificationDeliveryStatus,
  NotificationStatus,
  NotificationType,
  PrismaClient,
  WalletProviderType,
  WalletSyncStatus
} from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { NOT_TEST_ONLY_NOTIFICATION } from "../../src/modules/members/test-member";
import { AudienceService } from "../../src/modules/notifications/audience.service";
import { AutomationReportService } from "../../src/modules/notifications/automation-report.service";
import { NotificationDispatcher } from "../../src/modules/notifications/automations/dispatcher";
import { BirthdayTrigger } from "../../src/modules/notifications/automations/triggers/birthday.trigger";
import { BonoInactiveTrigger } from "../../src/modules/notifications/automations/triggers/bono-inactive.trigger";
import {
  NotificationService,
  type NotificationActor
} from "../../src/modules/notifications/notification.service";
import {
  InMemoryNotificationQuotaRedis,
  NotificationQuotaService
} from "../../src/modules/notifications/quota.service";

/**
 * Test members receive every message, and no message that reached only them moves a figure.
 * Real database, real service; only Google and the job queue are stand-ins (jobs are collected
 * and run by hand, so a test decides which delivery finishes first).
 */
const db = new PrismaClient();
const SLUG = `test-members-notifications-${process.pid}`;
const actor: NotificationActor = { role: "VOONE_ADMIN" };
const MESSAGE = { header: "Hola", body: "Mensaje", notify: false };

let clinicId: string;
let realId: string;
let testId: string;
let seq = 0;
/** Wallet objects Google refuses, for good (not a transient error, so no retry). */
let refused: Set<string>;
let reached: string[];
let queuedDeliveries: string[];
let queuedNotifications: string[];
let service: NotificationService;

const objectOf = (memberId: string) => `notif-object-${memberId}`;

const wipe = async (): Promise<void> => {
  const clinic = await db.clinic.findUnique({ where: { slug: SLUG } });

  if (!clinic) return;

  const where = { clinicId: clinic.id };

  await db.notificationAuditLog.deleteMany({ where });
  await db.notification.deleteMany({ where });
  await db.clinicAudience.deleteMany({ where });
  await db.memberBono.deleteMany({ where: { member: where } });
  await db.bonoPlan.deleteMany({ where });
  await db.walletObject.deleteMany({ where: { member: where } });
  await db.member.deleteMany({ where });
  await db.clinic.deleteMany({ where: { id: clinic.id } });
};

const makeMember = async (name: string, isTest: boolean): Promise<string> => {
  seq += 1;

  const member = await db.member.create({
    data: {
      clinicId,
      name,
      phone: `+3469800${String(seq).padStart(4, "0")}`,
      consentMarketing: true,
      consentSource: "staff_entry",
      tier: "Bronce",
      birthDate: new Date(Date.UTC(1990, new Date().getUTCMonth(), new Date().getUTCDate())),
      isTest
    }
  });

  await db.walletObject.create({
    data: {
      memberId: member.id,
      provider: WalletProviderType.GOOGLE,
      externalObjectId: objectOf(member.id),
      status: WalletSyncStatus.SYNCED
    }
  });

  return member.id;
};

const used = async () =>
  (await db.clinic.findUniqueOrThrow({ where: { id: clinicId } })).notificationsUsedThisMonth;

const statusOf = async (id: string) =>
  (await db.notification.findUniqueOrThrow({ where: { id } })).status;

const deliveryOf = (notificationId: string, memberId: string) =>
  db.notificationDelivery.findFirstOrThrow({ where: { notificationId, memberId } });

const run = async (notificationId: string, memberId: string) =>
  service.processDelivery((await deliveryOf(notificationId, memberId)).id);

const recipientCountOf = async (notificationId: string) =>
  (await db.notificationAuditLog.findFirstOrThrow({ where: { notificationId } })).recipientCount;

/** A finished message with one delivery per member given. */
const sent = (type: NotificationType, memberIds: string[]) =>
  db.notification.create({
    data: {
      clinicId,
      type,
      ...MESSAGE,
      status: NotificationStatus.SENT,
      deliveries: {
        create: memberIds.map((memberId) => ({
          memberId,
          provider: WalletProviderType.GOOGLE,
          status: NotificationDeliveryStatus.SENT
        }))
      }
    }
  });

const classified = async (id: string) =>
  (await db.notification.count({ where: { id, ...NOT_TEST_ONLY_NOTIFICATION } })) === 1;

beforeEach(async () => {
  await wipe();
  clinicId = (
    await db.clinic.create({
      data: { slug: SLUG, name: SLUG, addressLine: "Calle Uno 1", pincode: "28001" }
    })
  ).id;
  realId = await makeMember("Real Member", false);
  testId = await makeMember("Test Member", true);
  refused = new Set();
  reached = [];
  queuedDeliveries = [];
  queuedNotifications = [];
  service = new NotificationService(
    db,
    {
      addObjectMessage: async (objectId: string) => {
        if (refused.has(objectId)) throw new Error("refused");
        reached.push(objectId);

        return { messageId: `message-${objectId}` };
      },
      patchPoints: async () => undefined
    } as never,
    new NotificationQuotaService(new InMemoryNotificationQuotaRedis()),
    {
      enqueueDelivery: async (id: string) => void queuedDeliveries.push(id),
      enqueueNotification: async (id: string) => void queuedNotifications.push(id)
    } as never
  );
});

afterAll(async () => {
  await wipe();
  await db.$disconnect();
});

describe("which notifications are test-only", () => {
  it("is only one with deliveries, all of them to test members", async () => {
    expect(await classified((await sent(NotificationType.BROADCAST, [])).id)).toBe(true);
    expect(await classified((await sent(NotificationType.BROADCAST, [realId])).id)).toBe(true);
    expect(await classified((await sent(NotificationType.BROADCAST, [realId, testId])).id)).toBe(
      true
    );
    expect(await classified((await sent(NotificationType.BROADCAST, [testId])).id)).toBe(false);
  });
});

describe("the monthly manual quota", () => {
  it("is not used by a single message to a test member, who still receives it", async () => {
    const { id } = await service.single(testId, MESSAGE, actor);

    await run(id, testId);

    expect(reached).toEqual([objectOf(testId)]);
    expect(await statusOf(id)).toBe(NotificationStatus.SENT);
    expect(await used()).toBe(0);
  });

  it("is used once by a single message to a real member", async () => {
    const { id } = await service.single(realId, MESSAGE, actor);

    await run(id, realId);

    expect(await used()).toBe(1);
  });

  it.each(["real first", "test first"])(
    "is used once by a segment reaching a real and a test member (%s)",
    async (order) => {
      const { id } = await service.segment(clinicId, { ...MESSAGE, segment: {} }, actor);
      const members = order === "real first" ? [realId, testId] : [testId, realId];

      for (const memberId of members) await run(id, memberId);

      expect([...reached].sort()).toEqual([objectOf(realId), objectOf(testId)].sort());
      expect(await statusOf(id)).toBe(NotificationStatus.SENT);
      expect(await used()).toBe(1);
    }
  );

  it("is not used by a segment that matches only test members", async () => {
    await db.member.update({ where: { id: testId }, data: { tier: "Oro" } });
    const { id } = await service.segment(clinicId, { ...MESSAGE, segment: { tier: "Oro" } }, actor);

    await run(id, testId);

    expect(await statusOf(id)).toBe(NotificationStatus.SENT);
    expect(await used()).toBe(0);
  });

  it("is used by an empty segment, as before", async () => {
    await service.segment(clinicId, { ...MESSAGE, segment: { tier: "Nadie" } }, actor);

    expect(await used()).toBe(1);
  });

  it("is used once by a broadcast to both, and not by one that reaches only test members", async () => {
    const mixed = await service.broadcast(clinicId, MESSAGE, actor);

    await service.processNotification(mixed.id);
    for (const id of [...queuedDeliveries]) await service.processDelivery(id);
    expect(await statusOf(mixed.id)).toBe(NotificationStatus.SENT);
    expect(await used()).toBe(1);

    await db.walletObject.deleteMany({ where: { memberId: realId } });
    queuedDeliveries.length = 0;
    const testOnly = await service.broadcast(clinicId, MESSAGE, actor);

    await service.processNotification(testOnly.id);
    for (const id of [...queuedDeliveries]) await service.processDelivery(id);
    expect(await statusOf(testOnly.id)).toBe(NotificationStatus.SENT);
    expect(await used()).toBe(1);
  });
});

describe("the status of a send", () => {
  it.each(["real first", "test first"])(
    "is FAILED and uncounted when the real card fails and the test card works (%s)",
    async (order) => {
      refused.add(objectOf(realId));
      const { id } = await service.segment(clinicId, { ...MESSAGE, segment: {} }, actor);
      const members = order === "real first" ? [realId, testId] : [testId, realId];

      for (const memberId of members) await run(id, memberId);

      expect((await deliveryOf(id, testId)).status).toBe(NotificationDeliveryStatus.SENT);
      expect(await statusOf(id)).toBe(NotificationStatus.FAILED);
      expect(await used()).toBe(0);
    }
  );

  it("is SENT and counted when the real card works and the test card fails", async () => {
    refused.add(objectOf(testId));
    const { id } = await service.segment(clinicId, { ...MESSAGE, segment: {} }, actor);

    await run(id, realId);
    await run(id, testId);

    expect(await statusOf(id)).toBe(NotificationStatus.SENT);
    expect(await used()).toBe(1);
  });

  it("does not wait for a test card once every real one is done", async () => {
    const { id } = await service.segment(clinicId, { ...MESSAGE, segment: {} }, actor);

    await run(id, realId);

    expect((await deliveryOf(id, testId)).status).toBe(NotificationDeliveryStatus.QUEUED);
    expect(await statusOf(id)).toBe(NotificationStatus.SENT);
    expect(await used()).toBe(1);
  });

  it("comes from the test cards when there are no real ones", async () => {
    refused.add(objectOf(testId));
    const { id } = await service.single(testId, MESSAGE, actor);

    await run(id, testId);

    expect(await statusOf(id)).toBe(NotificationStatus.FAILED);
    expect(await used()).toBe(0);
  });

  it("is FAILED and uncounted for an exhausted broadcast only a test card received", async () => {
    const { id } = await sent(NotificationType.BROADCAST, [realId, testId]);

    await db.notification.update({
      where: { id },
      data: { status: NotificationStatus.PROCESSING }
    });
    await db.notificationDelivery.updateMany({
      where: { notificationId: id, memberId: realId },
      data: { status: NotificationDeliveryStatus.FAILED }
    });

    await service.failExhaustedNotification(id);

    expect(await statusOf(id)).toBe(NotificationStatus.FAILED);
    expect(await used()).toBe(0);
  });
});

describe("audience counts and sends", () => {
  it("counts real members in a saved audience", async () => {
    const audience = await new AudienceService(db, service).create(actor, clinicId, {
      name: "Todos",
      criteria: {}
    });

    expect(audience.memberCount).toBe(1);
    expect(await service.countSegment(clinicId, {})).toBe(1);
    expect((await service.resolveSegment(clinicId, {})).map((member) => member.id).sort()).toEqual(
      [realId, testId].sort()
    );
  });

  it("audits a broadcast with its real recipients and still sends it to the test member", async () => {
    const { id } = await service.broadcast(clinicId, MESSAGE, actor);

    await service.processNotification(id);

    expect(queuedNotifications).toEqual([id]);
    expect(await recipientCountOf(id)).toBe(1);
    expect((await deliveryOf(id, testId)).status).toBe(NotificationDeliveryStatus.QUEUED);
  });

  it("does the same for a broadcast that greets by name, which goes out as a segment", async () => {
    const { id } = await service.broadcast(
      clinicId,
      { ...MESSAGE, header: "Hola {first_name}" },
      actor
    );

    expect(await recipientCountOf(id)).toBe(1);
    expect(await deliveryOf(id, testId)).toBeDefined();
  });

  it("audits an automation with its real recipients and still sends it to the test member", async () => {
    const result = await service.automationSender.dispatch({
      clinicId,
      event: AutomationEvent.BIRTHDAY,
      idempotencyKey: "test-members-birthday",
      recipients: [{ memberId: realId }, { memberId: testId }]
    });

    expect(result).toMatchObject({ recipients: 2, deliveriesCreated: 2 });
    expect(await recipientCountOf(result.notificationId!)).toBe(1);
  });
});

describe("the audit of a single message", () => {
  it("records no recipient for a test member and one for a real member", async () => {
    const toTest = await service.single(testId, MESSAGE, actor);
    const toReal = await service.single(realId, MESSAGE, actor);

    expect(await recipientCountOf(toTest.id)).toBe(0);
    expect(await recipientCountOf(toReal.id)).toBe(1);
  });
});

describe("the figures of one notification", () => {
  const countsOf = async (id: string) => (await service.get(id, actor)).counts;

  it("leaves test members out of a mixed send, and shows a test-only one as it went", async () => {
    const mixed = await sent(NotificationType.SEGMENT, [realId, testId]);
    const testOnly = await sent(NotificationType.SINGLE, [testId]);

    expect(await countsOf(mixed.id)).toMatchObject({ total: 1, sent: 1 });
    expect(await countsOf(testOnly.id)).toMatchObject({ total: 1, sent: 1 });
  });

  it("keeps sent = total - failed among real members for a shared-class broadcast", async () => {
    const { id } = await sent(NotificationType.BROADCAST, [realId, testId]);

    await db.notification.update({
      where: { id },
      data: { providerMessageId: "class-message", status: NotificationStatus.PARTIAL_FAILED }
    });
    await db.notificationDelivery.updateMany({
      where: { notificationId: id, memberId: testId },
      data: { status: NotificationDeliveryStatus.FAILED }
    });

    expect(await countsOf(id)).toMatchObject({ total: 1, sent: 1, failed: 0 });
  });
});

describe("the automation report", () => {
  const readings = async () => {
    const reports = new AutomationReportService(db);
    const overview = await reports.automationOverview();

    return {
      overview: overview.clinics.find((clinic) => clinic.clinicId === clinicId),
      report: await reports.clinicAutomationReport(clinicId)
    };
  };

  const giveBono = async (memberId: string, planId: string) =>
    db.memberBono.create({
      data: {
        memberId,
        clinicId,
        planId,
        name: "Bono",
        pricePerSessionCents: 1_000,
        totalSessions: 5,
        status: MemberBonoStatus.ACTIVE
      }
    });

  it("does not move when a test visit, an automation or a bono concerns only test members", async () => {
    const plan = await db.bonoPlan.create({
      data: { clinicId, name: "Bono", pricePerSessionCents: 1_000, totalSessions: 5 }
    });

    // The first points credit of any member creates the clinic's default settings row, which the
    // report shows as usesDefaults; that is clinic setup, not a figure, so it is there from the start.
    await db.clinicNotificationSettings.create({ data: { clinicId } });
    await giveBono(realId, plan.id);
    await sent(NotificationType.BIRTHDAY, [realId]);
    const before = await readings();

    // Sanity: the baseline is not empty, so the equality below means something.
    expect(before.overview).toMatchObject({
      totalNotificationsSent: 1,
      recentBirthdayNotifications: 1,
      upcomingBirthdayCandidates: 1,
      bonoCandidates: 1
    });

    await giveBono(testId, plan.id);
    // The real path of a test visit: one clinic-level POINTS row per visit.
    await service.processPointsCredit({
      memberId: testId,
      newBalance: 10,
      milestoneReached: false,
      tierChanged: false
    });
    for (const type of [NotificationType.TIER, NotificationType.REVIEW_REQUEST]) {
      await sent(type, [testId]);
    }
    expect(await db.notification.count({ where: { clinicId } })).toBe(4);

    expect(await readings()).toEqual(before);
  });

  it("names and counts only the real members of a shared automation", async () => {
    await sent(NotificationType.BIRTHDAY, [realId, testId]);

    const { overview, report } = await readings();

    expect(overview?.totalNotificationsSent).toBe(1);
    expect(report?.notifications).toHaveLength(1);
    expect(report?.notifications[0]).toMatchObject({
      deliveriesTotal: 1,
      breakdown: [{ count: 1 }],
      deliveries: [{ memberId: realId }]
    });
  });

  const upgrade = (memberId: string) =>
    service.processPointsCredit({
      memberId,
      newBalance: 10,
      milestoneReached: false,
      tierChanged: true,
      tierUpgradedTo: "Oro"
    });
  const withoutCard = (memberId: string) => db.walletObject.deleteMany({ where: { memberId } });

  it.each(["no card", "a card"])(
    "does not move when a test member with %s goes up a tier",
    async (card) => {
      await db.clinicNotificationSettings.create({ data: { clinicId } });
      if (card === "no card") await withoutCard(testId);
      const before = await readings();

      await upgrade(testId);
      for (const id of [...queuedDeliveries]) await service.processDelivery(id);

      expect(before.overview?.lastAutomationSentAt).toBeNull();
      expect(await readings()).toEqual(before);
      expect(reached).toEqual(card === "a card" ? [objectOf(testId)] : []);
    }
  );

  it("still moves when a real member with no card goes up a tier, as before", async () => {
    await withoutCard(realId);

    await upgrade(realId);

    expect((await readings()).overview?.lastAutomationSentAt).not.toBeNull();
  });

  /** The real daily tick, on this test's clinic only: other files share the database. */
  const dailyTick = async () => {
    const onlyThisClinic = db.$extends({
      query: {
        clinic: {
          findMany: ({ args, query }) => query({ ...args, where: { ...args.where, id: clinicId } })
        }
      }
    }) as unknown as PrismaClient;

    queuedDeliveries.length = 0;
    const summary = await new NotificationDispatcher(
      onlyThisClinic,
      service.automationSender,
      [new BirthdayTrigger(db), new BonoInactiveTrigger(db)],
      { timeZone: "UTC", hour: 9, minute: 0, lockKey: 900_000_000 + process.pid }
    ).runOnce();

    expect(summary).toMatchObject({ clinicsChecked: 1, failures: 0 });
    for (const id of [...queuedDeliveries]) await service.processDelivery(id);
  };

  /** What the report shows, without the ids and times that differ between any two runs. */
  const comparable = async () => {
    const { overview, report } = await readings();
    const day = overview?.lastAutomationSentAt?.slice(0, 10) ?? null;

    return {
      overview: { ...overview, lastAutomationSentAt: day },
      report: {
        ...report,
        notifications: report?.notifications
          .map((n) => ({ ...n, id: "", createdAt: n.createdAt.slice(0, 10) }))
          .sort((left, right) => left.type.localeCompare(right.type))
      }
    };
  };

  it.each(["a card", "no card"])(
    "shows the same daily run with nobody due and with only a test member (%s) due",
    async (card) => {
      const plan = await db.bonoPlan.create({
        data: { clinicId, name: "Bono", pricePerSessionCents: 1_000, totalSessions: 5 }
      });
      const birthDate = (await db.member.findUniqueOrThrow({ where: { id: testId } })).birthDate;

      await db.member.updateMany({ where: { clinicId }, data: { birthDate: null } });
      if (card === "no card") await withoutCard(testId);
      await dailyTick();
      const nobody = await comparable();

      expect(nobody.overview).toMatchObject({
        recentBirthdayNotifications: 1,
        recentBonoNotifications: 1,
        totalNotificationsSent: 0,
        settings: { birthdayLastRunDate: new Date().toISOString().slice(0, 10) }
      });
      expect(nobody.overview.lastAutomationSentAt).not.toBeNull();

      await db.notification.deleteMany({ where: { clinicId } });
      await db.member.update({ where: { id: testId }, data: { birthDate } });
      const bono = await giveBono(testId, plan.id);

      await db.memberBono.update({
        where: { id: bono.id },
        data: { startedAt: new Date("2020-01-01T00:00:00Z") }
      });
      await dailyTick();

      expect(reached).toEqual(card === "a card" ? [objectOf(testId), objectOf(testId)] : []);
      expect(await comparable()).toEqual(nobody);
    }
  );
});
