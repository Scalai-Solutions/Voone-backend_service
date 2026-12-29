import {
  AutomationEvent,
  NotificationType,
  PrismaClient,
  VisitKind,
  WalletProviderType,
  WalletSyncStatus
} from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { notificationSegmentSchema } from "../../src/modules/notifications/notifications.schema";
import { NotificationRateLimitError } from "../../src/modules/notifications/notification.errors";
import { ReviewRequestTrigger } from "../../src/modules/notifications/automations/triggers/review-request.trigger";
import {
  NotificationService,
  type NotificationActor
} from "../../src/modules/notifications/notification.service";
import {
  InMemoryNotificationQuotaRedis,
  NotificationQuotaService
} from "../../src/modules/notifications/quota.service";
import { ReviewFeedbackService } from "../../src/modules/review-feedback/review-feedback.service";

/**
 * Trying a message on test members only, and keeping their visits from asking for a real
 * Google review. Real database, real service; only Google and the job queue are stand-ins.
 */
const db = new PrismaClient();
const SLUG = `test-members-test-only-${process.pid}`;
const actor: NotificationActor = { role: "VOONE_ADMIN" };
const MESSAGE = { header: "Hola", body: "Mensaje", notify: false };
const TEST_ONLY = { testOnly: true };

let clinicId: string;
let realId: string;
let testId: string;
let seq = 0;
let queuedDeliveries: string[];
let service: NotificationService;

const wipe = async (): Promise<void> => {
  const clinic = await db.clinic.findUnique({ where: { slug: SLUG } });

  if (!clinic) return;

  const where = { clinicId: clinic.id };

  await db.reviewFeedback.deleteMany({ where });
  await db.notificationAuditLog.deleteMany({ where });
  await db.notification.deleteMany({ where });
  await db.clinicAudience.deleteMany({ where });
  await db.paidVisit.deleteMany({ where });
  await db.walletObject.deleteMany({ where: { member: where } });
  await db.member.deleteMany({ where });
  await db.clinicAutomation.deleteMany({ where });
  await db.clinicNotificationSettings.deleteMany({ where });
  await db.clinic.deleteMany({ where: { id: clinic.id } });
};

const makeMember = async (name: string, isTest: boolean): Promise<string> => {
  seq += 1;

  const member = await db.member.create({
    data: {
      clinicId,
      name,
      phone: `+3469700${String(seq).padStart(4, "0")}`,
      consentMarketing: true,
      consentSource: "staff_entry",
      tier: "Bronce",
      isTest
    }
  });

  await db.walletObject.create({
    data: {
      memberId: member.id,
      provider: WalletProviderType.GOOGLE,
      externalObjectId: `test-only-object-${member.id}`,
      status: WalletSyncStatus.SYNCED
    }
  });

  return member.id;
};

const visit = async (memberId: string, n: number): Promise<string> =>
  (
    await db.paidVisit.create({
      data: {
        clinicId,
        memberId,
        kind: VisitKind.PAYMENT,
        amountCents: 5_000,
        paidCents: 5_000,
        idempotencyKey: `test-only-${memberId}-${n}`,
        occurredAt: new Date(Date.now() - 2 * 60 * 60 * 1_000),
        createdAt: new Date(Date.now() - 2 * 60 * 60 * 1_000)
      }
    })
  ).id;

const used = async () =>
  (await db.clinic.findUniqueOrThrow({ where: { id: clinicId } })).notificationsUsedThisMonth;

const reviewRequests = () =>
  db.notification.count({ where: { clinicId, type: NotificationType.REVIEW_REQUEST } });

beforeEach(async () => {
  await wipe();
  clinicId = (
    await db.clinic.create({
      data: { slug: SLUG, name: SLUG, addressLine: "Calle Uno 1", pincode: "28001" }
    })
  ).id;
  realId = await makeMember("Real Member", false);
  testId = await makeMember("Test Member", true);
  queuedDeliveries = [];
  service = new NotificationService(
    db,
    {
      addObjectMessage: async (objectId: string) => ({ messageId: `message-${objectId}` }),
      patchPoints: async () => undefined
    } as never,
    new NotificationQuotaService(new InMemoryNotificationQuotaRedis()),
    {
      enqueueDelivery: async (id: string) => void queuedDeliveries.push(id),
      enqueueNotification: async () => undefined
    } as never
  );
});

afterAll(async () => {
  await wipe();
  await db.$disconnect();
});

describe("a testOnly segment", () => {
  it("is accepted by the segment schema, so a saved audience can hold it", () => {
    expect(notificationSegmentSchema.parse(TEST_ONLY)).toEqual(TEST_ONLY);
    expect(notificationSegmentSchema.parse({ tier: "Oro", testOnly: false })).toEqual({
      tier: "Oro",
      testOnly: false
    });
  });

  it("resolves only test members", async () => {
    const members = await service.resolveSegment(clinicId, TEST_ONLY);

    expect(members.map((member) => member.id)).toEqual([testId]);
  });

  it("still needs the member's consent", async () => {
    await db.member.update({ where: { id: testId }, data: { consentMarketing: false } });

    expect(await service.resolveSegment(clinicId, TEST_ONLY)).toEqual([]);
  });

  it("combines with the other criteria", async () => {
    expect(await service.resolveSegment(clinicId, { ...TEST_ONLY, tier: "Oro" })).toEqual([]);
    expect(
      (await service.resolveSegment(clinicId, { ...TEST_ONLY, tier: "Bronce" })).map((m) => m.id)
    ).toEqual([testId]);
  });

  it("resolves nobody when the clinic has no test members", async () => {
    await db.member.update({ where: { id: testId }, data: { isTest: false } });

    expect(await service.resolveSegment(clinicId, TEST_ONLY)).toEqual([]);
  });

  it("matches no real member, so a figure for it is 0", async () => {
    expect(await service.countSegment(clinicId, TEST_ONLY)).toBe(0);
    expect(await service.countSegment(clinicId, {})).toBe(1);
  });

  it("leaves an ordinary segment as it was: real and test members both", async () => {
    const members = await service.resolveSegment(clinicId, {});

    expect(members.map((member) => member.id).sort()).toEqual([realId, testId].sort());
    expect(
      (await service.resolveSegment(clinicId, { testOnly: false })).map((member) => member.id)
    ).toHaveLength(2);
  });

  it("sends only to test members", async () => {
    const { id } = await service.segment(clinicId, { ...MESSAGE, segment: TEST_ONLY }, actor);
    const deliveries = await db.notificationDelivery.findMany({ where: { notificationId: id } });

    expect(deliveries.map((delivery) => delivery.memberId)).toEqual([testId]);
  });
});

describe("the broadcast limit", () => {
  it("is used up by three real broadcasts, but not for a testOnly send", async () => {
    for (let i = 0; i < 3; i += 1) await service.broadcast(clinicId, MESSAGE, actor);

    await expect(service.broadcast(clinicId, MESSAGE, actor)).rejects.toBeInstanceOf(
      NotificationRateLimitError
    );

    const { id } = await service.segment(clinicId, { ...MESSAGE, segment: TEST_ONLY }, actor);

    expect(await db.notificationDelivery.count({ where: { notificationId: id } })).toBe(1);
  });

  it("is not used by a broadcast that reached only test members", async () => {
    for (let i = 0; i < 3; i += 1) {
      await db.notification.create({
        data: {
          clinicId,
          type: NotificationType.BROADCAST,
          ...MESSAGE,
          deliveries: {
            create: [{ memberId: testId, provider: WalletProviderType.GOOGLE, status: "SENT" }]
          }
        }
      });
    }

    await expect(service.broadcast(clinicId, MESSAGE, actor)).resolves.toBeTruthy();
  });
});

describe("the monthly quota of a testOnly send", () => {
  it("is not used when it reaches the test member", async () => {
    const { id } = await service.segment(clinicId, { ...MESSAGE, segment: TEST_ONLY }, actor);

    for (const deliveryId of queuedDeliveries) await service.processDelivery(deliveryId);

    expect((await db.notification.findUniqueOrThrow({ where: { id } })).status).toBe("SENT");
    expect(await used()).toBe(0);
  });

  it("is not used when it matches nobody, though an empty segment otherwise counts", async () => {
    await db.member.update({ where: { id: testId }, data: { isTest: false } });

    const { id } = await service.segment(clinicId, { ...MESSAGE, segment: TEST_ONLY }, actor);

    expect(await db.notificationDelivery.count({ where: { notificationId: id } })).toBe(0);
    expect(await used()).toBe(0);

    await service.segment(clinicId, { ...MESSAGE, segment: { tier: "Nadie" } }, actor);

    expect(await used()).toBe(1);
  });
});

describe("review requests", () => {
  const setup = async (): Promise<void> => {
    await db.clinicNotificationSettings.create({
      data: { clinicId, googleReviewUrl: "https://g.page/r/abc/review" }
    });
    await db.clinicAutomation.create({
      data: {
        clinicId,
        event: AutomationEvent.REVIEW_REQUEST,
        enabled: true,
        header: "Opina",
        body: "Hola {first_name}, opina {google_maps_link}",
        notify: false
      }
    });
    for (const id of [realId, testId]) {
      await visit(id, 1);
      await visit(id, 2);
    }
  };

  it("queues nothing for a test member after a visit", async () => {
    await setup();

    expect(await service.reviewRequests.notifyIfDue({ memberId: testId, clinicId })).toBeNull();
    expect(await reviewRequests()).toBe(0);
    expect(queuedDeliveries).toEqual([]);
  });

  it("still queues one for a real member", async () => {
    await setup();

    const result = await service.reviewRequests.notifyIfDue({ memberId: realId, clinicId });

    expect(result).toMatchObject({ recipients: 1, deliveriesCreated: 1 });
    expect(await reviewRequests()).toBe(1);
    expect(queuedDeliveries).toHaveLength(1);
  });

  it("leaves a test member out of the daily catch-up too", async () => {
    await setup();
    const trigger = new ReviewRequestTrigger(db);
    const now = new Date();
    const found = await trigger.findRecipients({
      clinicId,
      now,
      today: { dateKey: "2026-12-29", year: 2026, month: 12, day: 29 },
      setting: {
        enabled: true,
        header: "x",
        body: "y",
        notify: false,
        timing: { minVisits: 2 }
      } as never
    });

    expect(found.map((recipient) => recipient.memberId)).toEqual([realId]);
  });

  describe("with the rating page on", () => {
    const pageOn = async (): Promise<void> => {
      await setup();
      await db.clinicNotificationSettings.update({
        where: { clinicId },
        data: { ratingPageEnabled: true, ratingEveryVisits: 2, ratingPageEnabledAt: new Date(0) }
      });
      await db.clinicAutomation.update({
        where: { clinicId_event: { clinicId, event: AutomationEvent.REVIEW_REQUEST } },
        data: { body: "Hola {first_name}, tu opinion {feedback_link}" }
      });
    };

    it("sends no link to a test member and creates no rating link for them", async () => {
      await pageOn();
      const visitId = (await db.paidVisit.findFirstOrThrow({ where: { memberId: testId } })).id;

      expect(
        await service.reviewRequests.notifyIfDue({ memberId: testId, clinicId, visitId })
      ).toBeNull();
      expect(await reviewRequests()).toBe(0);
      expect(await db.reviewFeedback.count({ where: { memberId: testId } })).toBe(0);
      expect(queuedDeliveries).toEqual([]);
    });

    it("still sends a real member their link", async () => {
      await pageOn();

      await service.reviewRequests.notifyIfDue({ memberId: realId, clinicId });

      expect(await reviewRequests()).toBe(1);
      expect(await db.reviewFeedback.count({ where: { memberId: realId } })).toBe(1);
    });

    it("keeps collecting a rating from a test member who has a link", async () => {
      await pageOn();
      const link = await db.reviewFeedback.create({
        data: { clinicId, memberId: testId, visitNumber: 2, token: "testmember01" }
      });
      const feedback = new ReviewFeedbackService(db);

      await feedback.rate(link.token, 3);
      await feedback.comment(link.token, "Muy bien");

      expect(await db.reviewFeedback.findUniqueOrThrow({ where: { id: link.id } })).toMatchObject({
        rating: 3,
        comment: "Muy bien"
      });
    });
  });
});
