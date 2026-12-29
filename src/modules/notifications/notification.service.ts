import {
  ClinicNotifyOnCredit,
  MemberBonoStatus,
  NotificationDeliveryStatus,
  NotificationStatus,
  NotificationType,
  Prisma,
  WalletProviderType,
  WalletSyncStatus,
  type PrismaClient
} from "@prisma/client";

import {
  WalletNotificationNotFoundError,
  WalletNotificationQuotaExceededError,
  WalletNotificationTransientError
} from "../../common/errors/wallet.errors";
import type { WalletPassEngine } from "../../wallet/engine/wallet-pass.engine";
import { hasPermission, PERMISSIONS } from "../auth/rbac";
import { NOT_TEST_ONLY_NOTIFICATION, REAL_MEMBER, REAL_VISIT_MEMBER } from "../members/test-member";
import { displayPoints } from "../onboarding/runtime/points-unit";
import {
  NotificationForbiddenError,
  NotificationNotFoundError,
  NotificationRateLimitError
} from "./notification.errors";
import type {
  ClinicLocationInput,
  NotificationMessageInput,
  NotificationSegmentInput,
  NotificationSettingsPatch,
  SegmentNotificationInput
} from "./notifications.schema";
import {
  AutomationSettingsService,
  NEW_CLINIC_SETTINGS
} from "./automations/automation-settings.service";
import { AutomationDispatchService } from "./automations/dispatch.service";
import { TierUpgradeNotifier, tierMessageKey } from "./automations/tier-upgrade";
import { objectHasUsers } from "../../wallet/providers/google/objectService";
import { ReviewRequestModeNotifier } from "./automations/triggers/rating-page.trigger";
import { REVIEW_REQUEST_DELAY_MS } from "./automations/triggers/review-request.trigger";
import { ReviewFeedbackService } from "../review-feedback/review-feedback.service";
import { NotificationQuotaService } from "./quota.service";
import { linkifyForGoogle, personalise, usesMemberName } from "./template";
import { CLINIC_TIME_ZONE } from "../../common/utils/zoned-month";
import { zonedDate, type ZonedDate } from "../../common/utils/zoned-time";

/**
 * Whole years on `today`, from the full birth date, or from the birth year alone for members
 * captured before the form asked for a date. Null when neither is known.
 * shortcut: a birth year alone can be one year high before the birthday; good enough to segment.
 */
export const memberAge = (
  member: { birthDate: Date | null; birthYear: number | null },
  today: ZonedDate
): number | null => {
  if (member.birthDate) {
    const month = member.birthDate.getUTCMonth() + 1;
    const beforeBirthday =
      today.month < month || (today.month === month && today.day < member.birthDate.getUTCDate());

    return today.year - member.birthDate.getUTCFullYear() - (beforeBirthday ? 1 : 0);
  }

  return member.birthYear ? today.year - member.birthYear : null;
};

const BROADCAST_LIMIT = 3;
const BROADCAST_WINDOW_MS = 24 * 60 * 60 * 1_000;
const PAGE_SIZE = 25;
const MANUAL_NOTIFICATION_TYPES = new Set<NotificationType>([
  NotificationType.BROADCAST,
  NotificationType.SEGMENT,
  NotificationType.SINGLE
]);

/** Whether a stored segment was made for test members only (it holds the criterion itself). */
const isTestOnlySegment = (segmentJson: Prisma.JsonValue | null): boolean =>
  typeof segmentJson === "object" &&
  segmentJson !== null &&
  !Array.isArray(segmentJson) &&
  segmentJson.testOnly === true;

export interface NotificationActor {
  userId?: string;
  clinicId?: string;
  role: string;
  permissions?: string[];
}

export interface PointsCreditNotificationJob {
  memberId: string;
  /** The balance when the job was queued. Informational: the job pushes the CURRENT balance. */
  newBalance: number;
  milestoneReached: boolean;
  tierChanged: boolean;
  /** Set only when the member moved UP into `newTier` (a demotion or no change leaves it unset). */
  tierUpgradedTo?: string;
}

/** One look at whether a member has saved their Google pass yet (see watchGooglePassSave). */
export interface GoogleSaveCheckJob {
  memberId: string;
  /** Index into GOOGLE_SAVE_CHECK_DELAYS_MS of this check. */
  attempt: number;
}

/**
 * When to look, after the save link is handed out: at 30 s, 1, 2, 3, 4 and 5 minutes, then the
 * watch stops (product decision 2026-11-04: the welcome belongs to the sign-up moment). A pass
 * saved later is still welcomed by the save callback where GOOGLE_WALLET_CALLBACK_URL is set.
 */
export const GOOGLE_SAVE_CHECK_DELAYS_MS = [
  30_000, 30_000, 60_000, 60_000, 60_000, 60_000
] as const;

/** The review request owed for one recorded visit, checked again when the job runs. */
export interface ReviewRequestJob {
  memberId: string;
  clinicId: string;
  visitId: string;
}

export interface NotificationJobQueue {
  enqueueNotification(notificationId: string, delayMs?: number): Promise<void>;
  enqueueDelivery(deliveryId: string, delayMs?: number): Promise<void>;
  enqueuePointsCredit(job: PointsCreditNotificationJob): Promise<void>;
  enqueueGoogleSaveCheck(job: GoogleSaveCheckJob, delayMs: number): Promise<void>;
  enqueueReviewRequest(job: ReviewRequestJob, delayMs: number): Promise<void>;
}

/**
 * How a message reaches an Apple card.
 *
 * Apple has no free-form push, so a message is stored for the member and the card is
 * refreshed: the rebuilt pass carries it in a field whose changeMessage fires on change.
 * A port, so this module never imports the wallet engine's sync internals and tests need
 * no network.
 *
 * Resolves only once the refreshed pass has been published and the device told (a wallet
 * outage rejects), because the delivery is marked SENT on the strength of it.
 */
export interface AppleCardRefresher {
  refreshMemberCard(memberId: string): Promise<void>;
}

export interface NotificationCounts {
  total: number;
  sent: number;
  downgraded: number;
  failed: number;
  skipped: number;
}

type NotificationRecord = Awaited<ReturnType<NotificationService["findNotification"]>>;

export class NotificationService {
  /** The one path automated messages are sent through; the scheduled dispatcher shares it. */
  readonly automationSender: AutomationDispatchService;
  private readonly automationSettings: AutomationSettingsService;
  private readonly tierUpgrades: TierUpgradeNotifier;
  /**
   * EVT-005, sent when a visit is recorded (wired to VisitService in the routes): the original
   * request, or the rating page for a clinic that switched it on.
   */
  readonly reviewRequests: ReviewRequestModeNotifier;
  private readonly reviewFeedback: ReviewFeedbackService;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly wallet: WalletPassEngine,
    private readonly quota: NotificationQuotaService,
    private readonly jobs: NotificationJobQueue,
    /** Null where Apple cards cannot be refreshed (no signing material / card secret). */
    private readonly appleCards: AppleCardRefresher | null = null,
    /** Whether a Google pass has been saved by anyone. Injected so tests need no Google. */
    private readonly googlePassSaved: (objectId: string) => Promise<boolean> = objectHasUsers
  ) {
    this.automationSender = new AutomationDispatchService(prisma, jobs);
    this.automationSettings = new AutomationSettingsService(prisma);
    this.tierUpgrades = new TierUpgradeNotifier(prisma, this.automationSender);
    this.reviewRequests = new ReviewRequestModeNotifier(prisma, this.automationSender);
    this.reviewFeedback = new ReviewFeedbackService(prisma);
  }

  /**
   * The after-visit hook: queues the visit's review request for REVIEW_REQUEST_DELAY_MS later
   * rather than sending it now. Whether it is due is decided when the job runs, so a visit
   * voided, a request switched off or a member already asked in the meantime sends nothing.
   * A job lost before it runs (an inline queue restarted) is picked up by the daily catch-up.
   */
  async scheduleReviewRequest(visit: ReviewRequestJob): Promise<void> {
    await this.jobs.enqueueReviewRequest(visit, REVIEW_REQUEST_DELAY_MS);
  }

  /** The delayed job queued by scheduleReviewRequest. */
  async processReviewRequest(job: ReviewRequestJob): Promise<void> {
    await this.reviewRequests.notifyIfDue(job);
  }

  async broadcast(
    clinicId: string,
    input: NotificationMessageInput,
    actor: NotificationActor,
    idempotencyKey?: string
  ) {
    this.assertSender(actor, clinicId);

    const existing = await this.findIdempotent(clinicId, idempotencyKey);
    if (existing) return existing;

    await this.assertMarketingEnabled(clinicId);

    // Google sends one shared message to every card, which cannot carry anyone's name. A message
    // that greets by name goes to each member on their own instead, on both wallets, like any
    // segment: an empty segment is everyone who agreed to hear from the clinic. That is fewer
    // people than a broadcast reaches (it ignores consent), which is the point of a marketing
    // message addressed to someone by name.
    if (usesMemberName(input.header, input.body)) {
      return this.segment(clinicId, { ...input, segment: {} }, actor, idempotencyKey);
    }

    await this.assertBroadcastCapacity(clinicId);
    // No Google class is not an error: a clinic whose Google publisher access is still pending
    // broadcasts to its Apple cards only (see processNotification).

    const notification = await this.prisma.notification.create({
      data: {
        clinicId,
        type: NotificationType.BROADCAST,
        header: input.header,
        body: input.body,
        actionUrl: input.actionUrl,
        notify: input.notify,
        scheduledAt: input.scheduledAt,
        createdBy: actor.userId,
        idempotencyKey
      }
    });

    await this.audit(
      notification.id,
      clinicId,
      actor,
      "BROADCAST_CREATED",
      await this.realMemberCount(clinicId)
    );
    await this.jobs.enqueueNotification(notification.id, this.delayFor(input.scheduledAt));

    return notification;
  }

  async segment(
    clinicId: string,
    input: SegmentNotificationInput,
    actor: NotificationActor,
    idempotencyKey?: string
  ) {
    this.assertSender(actor, clinicId);

    const existing = await this.findIdempotent(clinicId, idempotencyKey);
    if (existing) return existing;

    await this.assertMarketingEnabled(clinicId);
    const members = await this.resolveSegment(clinicId, input.segment);
    const appleMemberIds = await this.syncedMemberIds({ clinicId });

    const notification = await this.prisma.notification.create({
      data: {
        clinicId,
        type: NotificationType.SEGMENT,
        header: input.header,
        body: input.body,
        actionUrl: input.actionUrl,
        notify: input.notify,
        segmentJson: input.segment as Prisma.InputJsonValue,
        scheduledAt: input.scheduledAt,
        createdBy: actor.userId,
        idempotencyKey,
        deliveries: {
          // Google for everyone, as before (a member with no pass is skipped when processed);
          // Apple only where a synced Apple card exists, since there is nothing to refresh
          // otherwise.
          create: members.flatMap((member) => [
            {
              memberId: member.id,
              provider: WalletProviderType.GOOGLE,
              status: NotificationDeliveryStatus.QUEUED
            },
            ...(appleMemberIds.has(member.id)
              ? [
                  {
                    memberId: member.id,
                    provider: WalletProviderType.APPLE,
                    status: NotificationDeliveryStatus.QUEUED
                  }
                ]
              : [])
          ])
        }
      }
    });

    await this.audit(
      notification.id,
      clinicId,
      actor,
      "SEGMENT_CREATED",
      members.filter((member) => !member.isTest).length,
      input.segment
    );

    if (members.length === 0) {
      await this.refreshNotificationStatus(notification.id, notification);
      return (await this.findNotification(notification.id)) ?? notification;
    }

    for (const chunk of this.chunks(members, 100)) {
      const deliveries = await this.prisma.notificationDelivery.findMany({
        where: {
          notificationId: notification.id,
          memberId: { in: chunk.map((member) => member.id) }
        },
        select: { id: true }
      });

      await Promise.all(
        deliveries.map((delivery) =>
          this.jobs.enqueueDelivery(delivery.id, this.delayFor(input.scheduledAt))
        )
      );
    }

    return notification;
  }

  async single(
    memberId: string,
    input: NotificationMessageInput,
    actor: NotificationActor,
    idempotencyKey?: string
  ) {
    const member = await this.prisma.member.findFirst({
      where: { id: memberId, erasedAt: null },
      select: { id: true, clinicId: true, consentMarketing: true, isTest: true }
    });

    if (!member) throw new NotificationNotFoundError("Member not found");

    this.assertSender(actor, member.clinicId);

    // Manual sends need the member's consent; automatic messages do not.
    if (!member.consentMarketing) {
      throw new NotificationForbiddenError(
        "Este cliente no ha aceptado recibir notificaciones promocionales."
      );
    }

    const existing = await this.findIdempotent(member.clinicId, idempotencyKey);
    if (existing) return existing;

    await this.assertMarketingEnabled(member.clinicId);

    const hasApple = (await this.syncedMemberIds({ memberId: member.id })).has(member.id);

    const notification = await this.prisma.notification.create({
      data: {
        clinicId: member.clinicId,
        type: NotificationType.SINGLE,
        header: input.header,
        body: input.body,
        actionUrl: input.actionUrl,
        notify: input.notify,
        createdBy: actor.userId,
        idempotencyKey,
        deliveries: {
          create: [
            {
              memberId: member.id,
              provider: WalletProviderType.GOOGLE,
              status: NotificationDeliveryStatus.QUEUED
            },
            ...(hasApple
              ? [
                  {
                    memberId: member.id,
                    provider: WalletProviderType.APPLE,
                    status: NotificationDeliveryStatus.QUEUED
                  }
                ]
              : [])
          ]
        }
      },
      include: { deliveries: { select: { id: true } } }
    });

    await this.audit(
      notification.id,
      member.clinicId,
      actor,
      "SINGLE_CREATED",
      member.isTest ? 0 : 1
    );
    await Promise.all(
      notification.deliveries.map((delivery) => this.jobs.enqueueDelivery(delivery.id))
    );

    return notification;
  }

  async onPointsCredited(
    memberId: string,
    newBalance: number,
    flags: { milestoneReached: boolean; tierChanged: boolean; tierUpgradedTo?: string }
  ): Promise<void> {
    await this.jobs.enqueuePointsCredit({ memberId, newBalance, ...flags });
  }

  /**
   * A member just saved their Google pass: welcome them to the tier they start in (Bronce),
   * now that a device holds the pass and the push can reach it. Not after the first treatment:
   * they were in that tier from the start. The same automation and idempotency key as a real
   * upgrade, so a Google retry, or a later move into the same tier, never sends it twice.
   */
  async onGooglePassSaved(memberId: string) {
    const member = await this.prisma.member.findFirst({
      where: { id: memberId, erasedAt: null },
      select: { id: true, clinicId: true, tier: true }
    });

    if (!member?.tier) return null;

    return this.tierUpgrades.notify({
      memberId: member.id,
      clinicId: member.clinicId,
      newTier: member.tier,
      welcome: true
    });
  }

  /**
   * Starts watching for the member to save their Google pass, so the tier welcome above goes out
   * then. Google's save callback is instant but needs a public URL Google can reach
   * (GOOGLE_WALLET_CALLBACK_URL); this needs nothing, so it is what makes the welcome work on every
   * deployment, localhost included. Whichever sees the save first sends it; the other finds it sent.
   * shortcut: each hand-out of the save link starts its own watch (a few cheap reads each); store
   * a watch per member if that ever shows up in Google's quota.
   */
  async watchGooglePassSave(memberId: string): Promise<void> {
    await this.jobs.enqueueGoogleSaveCheck(
      { memberId, attempt: 0 },
      GOOGLE_SAVE_CHECK_DELAYS_MS[0]
    );
  }

  async processGoogleSaveCheck({ memberId, attempt }: GoogleSaveCheckJob): Promise<void> {
    const member = await this.prisma.member.findFirst({
      where: { id: memberId, erasedAt: null },
      select: {
        id: true,
        clinicId: true,
        tier: true,
        walletObjects: {
          where: { provider: WalletProviderType.GOOGLE, status: WalletSyncStatus.SYNCED },
          select: { externalObjectId: true }
        }
      }
    });
    const object = member?.walletObjects[0];

    if (!member?.tier || !object) return;

    // Already welcomed to this tier (by the callback, another watch, or a real upgrade): done.
    const welcomed = await this.prisma.notification.findFirst({
      where: { clinicId: member.clinicId, idempotencyKey: tierMessageKey(member.id, member.tier) },
      select: { id: true }
    });

    if (welcomed) return;

    if (await this.googlePassSaved(object.externalObjectId)) {
      await this.onGooglePassSaved(member.id);
      return;
    }

    const next = attempt + 1;

    if (next < GOOGLE_SAVE_CHECK_DELAYS_MS.length) {
      await this.jobs.enqueueGoogleSaveCheck(
        { memberId, attempt: next },
        GOOGLE_SAVE_CHECK_DELAYS_MS[next]
      );
    }
  }

  async processNotification(notificationId: string): Promise<void> {
    const notification = await this.findNotification(notificationId);

    if (!notification) throw new NotificationNotFoundError();
    if (notification.status === NotificationStatus.CANCELLED) return;
    if (notification.type !== NotificationType.BROADCAST) return;

    if (
      notification.status === NotificationStatus.SENT ||
      notification.status === NotificationStatus.PARTIAL_FAILED
    ) {
      // A retry after it finished: the fan-out is idempotent and creates nobody new.
      await this.fanOutBroadcast(notification);
      return;
    }

    if (notification.providerMessageId) {
      // Sent before broadcasts went per member: its shared Google class message is out, but the
      // run died before SENT. Finalise it and never send it again. Not counted here: whether the
      // first run counted it is not knowable, so under-count rather than double count.
      await this.prisma.notification.updateMany({
        where: {
          id: notification.id,
          status: {
            notIn: [
              NotificationStatus.CANCELLED,
              NotificationStatus.SENT,
              NotificationStatus.PARTIAL_FAILED
            ]
          }
        },
        data: { status: NotificationStatus.SENT }
      });
      console.warn("[notifications] broadcast already sent; finalised without resending", {
        notificationId: notification.id
      });
      await this.fanOutBroadcast(notification);

      return;
    }

    // Atomic claim: a clinic may cancel (or a stalled job's other processor may finish) between
    // the read above and this write. FAILED stays claimable so a retry can run again.
    const claimed = await this.prisma.notification.updateMany({
      where: {
        id: notification.id,
        status: {
          notIn: [
            NotificationStatus.CANCELLED,
            NotificationStatus.SENT,
            NotificationStatus.PARTIAL_FAILED
          ]
        }
      },
      data: { status: NotificationStatus.PROCESSING }
    });

    if (claimed.count === 0) return;

    // Every card gets its own delivery, Google included: a shared class message could not be
    // trimmed per card, and each card keeps only its newest messages of any kind. The deliveries
    // finish the notification (and count it) as they complete.
    const { total, queued } = await this.fanOutBroadcast(notification);

    if (total === 0) {
      // Nobody to send to: done, and nothing real was sent, so nothing is counted.
      await this.prisma.notification.updateMany({
        where: { id: notification.id, status: { notIn: [NotificationStatus.CANCELLED] } },
        data: { status: NotificationStatus.SENT }
      });
    } else if (queued === 0) {
      // A retry after every delivery already finished: nobody is left to finalise it.
      await this.refreshNotificationStatus(notification.id, notification);
    }
  }

  /**
   * A broadcast is one delivery per member with a synced card, per wallet, each queued as its own
   * job so a large clinic is updated at the queue's pace rather than all at once. A broadcast sent
   * before this (one shared Google class message, `providerMessageId` set) fans out to Apple only:
   * its Google members already have it.
   *
   * Idempotent: only members without a delivery for this notification and wallet get one, and only
   * deliveries still QUEUED are enqueued. All rows exist before any job is enqueued, so an early
   * finisher never sees "nothing queued" while the other wallet's rows are still being written.
   */
  private async fanOutBroadcast(notification: {
    id: string;
    clinicId: string;
    providerMessageId?: string | null;
  }): Promise<{ total: number; queued: number }> {
    const providers = notification.providerMessageId
      ? [WalletProviderType.APPLE]
      : [WalletProviderType.APPLE, WalletProviderType.GOOGLE];
    const existing = await this.prisma.notificationDelivery.findMany({
      where: { notificationId: notification.id },
      select: { memberId: true, provider: true }
    });
    let created = 0;

    for (const provider of providers) {
      const known = new Set(
        existing.filter((delivery) => delivery.provider === provider).map((d) => d.memberId)
      );
      const memberIds = await this.syncedMemberIds({ clinicId: notification.clinicId }, provider);
      const missing = [...memberIds].filter((memberId) => !known.has(memberId));

      for (const chunk of this.chunks(missing, 500)) {
        await this.prisma.notificationDelivery.createMany({
          data: chunk.map((memberId) => ({
            notificationId: notification.id,
            memberId,
            provider,
            status: NotificationDeliveryStatus.QUEUED
          }))
        });
      }

      created += missing.length;
    }

    const total = existing.length + created;

    if (total === 0) return { total: 0, queued: 0 };

    const queued = await this.prisma.notificationDelivery.findMany({
      where: { notificationId: notification.id, status: NotificationDeliveryStatus.QUEUED },
      select: { id: true }
    });

    for (const chunk of this.chunks(queued, 100)) {
      await Promise.all(chunk.map((delivery) => this.jobs.enqueueDelivery(delivery.id)));
    }

    return { total, queued: queued.length };
  }

  /** Members (not erased) holding a synced card of one wallet, of one clinic or one member. */
  private async syncedMemberIds(
    scope: { clinicId: string } | { memberId: string },
    provider: WalletProviderType = WalletProviderType.APPLE
  ): Promise<Set<string>> {
    const objects = await this.prisma.walletObject.findMany({
      where: {
        provider,
        status: WalletSyncStatus.SYNCED,
        ...("memberId" in scope ? { memberId: scope.memberId } : {}),
        member: { ...("clinicId" in scope ? { clinicId: scope.clinicId } : {}), erasedAt: null }
      },
      select: { memberId: true }
    });

    return new Set(objects.map((object) => object.memberId));
  }

  async processDelivery(deliveryId: string): Promise<void> {
    const found = await this.prisma.notificationDelivery.findUnique({
      where: { id: deliveryId },
      include: { notification: true, member: { include: { walletObjects: true } } }
    });

    if (!found) throw new NotificationNotFoundError("Notification delivery not found");

    if (found.notification.status === NotificationStatus.CANCELLED) return;
    if (found.status !== NotificationDeliveryStatus.QUEUED) return;

    const delivery = this.personalised(found);

    if (delivery.provider === WalletProviderType.APPLE) {
      await this.processAppleDelivery(delivery);
      return;
    }

    const object = delivery.member.walletObjects.find(
      (walletObject) =>
        walletObject.provider === delivery.provider &&
        walletObject.status === WalletSyncStatus.SYNCED
    );

    if (!object) {
      await this.markDelivery(delivery.id, NotificationDeliveryStatus.SKIPPED, "NO_GOOGLE_PASS");
      await this.refreshNotificationStatus(delivery.notificationId, delivery.notification);
      return;
    }

    const wantsPush = delivery.notification.notify;
    const canPush = wantsPush ? await this.quota.canMarketingPush(object.externalObjectId) : false;
    const notify = wantsPush && canPush;
    const status =
      wantsPush && !notify
        ? NotificationDeliveryStatus.DOWNGRADED
        : NotificationDeliveryStatus.SENT;

    try {
      const message = await this.wallet.addObjectMessage(object.externalObjectId, {
        header: delivery.header ?? delivery.notification.header,
        body: this.googleBody(delivery),
        notify,
        actionUrl: delivery.notification.actionUrl ?? undefined
      });

      await this.finishSentDelivery(delivery, status, null, message.messageId, {
        recordPushFor: notify ? object.externalObjectId : null
      });
    } catch (error) {
      if (error instanceof WalletNotificationQuotaExceededError && wantsPush) {
        const message = await this.wallet.addObjectMessage(object.externalObjectId, {
          header: delivery.header ?? delivery.notification.header,
          body: this.googleBody(delivery),
          notify: false,
          actionUrl: delivery.notification.actionUrl ?? undefined
        });

        await this.finishSentDelivery(
          delivery,
          NotificationDeliveryStatus.DOWNGRADED,
          "QUOTA_EXCEEDED",
          message.messageId,
          { recordPushFor: null }
        );
        return;
      }

      if (error instanceof WalletNotificationTransientError) throw error;

      await this.markDelivery(
        delivery.id,
        error instanceof WalletNotificationNotFoundError
          ? NotificationDeliveryStatus.SKIPPED
          : NotificationDeliveryStatus.FAILED,
        error instanceof Error ? error.name : "UNKNOWN"
      );
      await this.refreshNotificationStatus(delivery.notificationId, delivery.notification);
    }
  }

  /**
   * Bookkeeping after a Google object message went out. Nothing here may throw to the job:
   * a retry would post the same message to the member again. A failed push-quota record or
   * delivery write is logged (the error name only) and the job still succeeds; a delivery
   * that could not be marked stays QUEUED, which is the lesser harm.
   */
  private async finishSentDelivery(
    delivery: { id: string; notificationId: string; notification: NonNullable<NotificationRecord> },
    status: NotificationDeliveryStatus,
    errorCode: string | null,
    messageId: string,
    push: { recordPushFor: string | null }
  ): Promise<void> {
    if (push.recordPushFor) {
      try {
        await this.quota.recordPush(push.recordPushFor);
      } catch (error) {
        this.logPostSendFailure("quota record failed", delivery.id, error);
      }
    }

    try {
      await this.markDelivery(delivery.id, status, errorCode, messageId);
    } catch (error) {
      this.logPostSendFailure("delivery write failed", delivery.id, error);
      return;
    }

    try {
      await this.refreshNotificationStatus(delivery.notificationId, delivery.notification);
    } catch (error) {
      this.logPostSendFailure("notification refresh failed", delivery.id, error);
    }
  }

  private logPostSendFailure(what: string, deliveryId: string, error: unknown): void {
    console.error(`[notifications] ${what} after the message was sent`, {
      deliveryId,
      error: error instanceof Error ? error.name : "UNKNOWN"
    });
  }

  /**
   * Called by the worker once a delivery job has used its last attempt: the delivery is
   * FAILED for good, never re-run (a Google message may already have been written before the
   * job failed, and a second run would post it again).
   *
   * Only a still-QUEUED delivery is touched (atomically), so a job that ended some other way,
   * or a repeat call, changes nothing. Never throws: it runs inside a worker event handler.
   */
  async failExhaustedDelivery(deliveryId: string): Promise<void> {
    try {
      const delivery = await this.prisma.notificationDelivery.findUnique({
        where: { id: deliveryId },
        include: { notification: true }
      });

      if (!delivery || delivery.status !== NotificationDeliveryStatus.QUEUED) return;

      // Conditional on the row still being QUEUED, in the same statement: a stalled job is
      // failed while its original processor may still be running and may write SENT between
      // the read above and this write. Only the winner goes on. processDelivery's own writes
      // stay unconditional: if it writes SENT after this FAILED, the truth wins.
      const claimed = await this.prisma.notificationDelivery.updateMany({
        where: { id: delivery.id, status: NotificationDeliveryStatus.QUEUED },
        data: {
          status: NotificationDeliveryStatus.FAILED,
          errorCode: "JOB_RETRIES_EXHAUSTED"
        }
      });

      if (claimed.count !== 1) return;

      // A cancelled notification stays cancelled; the refresh would otherwise reopen it.
      if (delivery.notification.status === NotificationStatus.CANCELLED) return;

      await this.refreshNotificationStatus(delivery.notificationId, delivery.notification);
    } catch (error) {
      // The name only: an error message can carry connection strings or provider payloads.
      console.error("[notifications] could not close an exhausted delivery", {
        deliveryId,
        error: error instanceof Error ? error.name : "UNKNOWN"
      });
    }
  }

  /**
   * Called by the worker once a notification (broadcast) job has used its last attempt.
   *
   * A notification still QUEUED or PROCESSING is closed: PARTIAL_FAILED (counted, as
   * refreshNotificationStatus does) when some delivery already went out, FAILED otherwise,
   * judged on the same deliveries as there (see decidingDeliveries).
   * Deliveries still in flight are not cancelled; when they finish, refreshNotificationStatus
   * moves the status on from there. Anything else (SENT, PARTIAL_FAILED, FAILED, CANCELLED)
   * is left alone: a failed Google class message has already marked the notification FAILED.
   * Never throws.
   */
  async failExhaustedNotification(notificationId: string): Promise<void> {
    try {
      const notification = await this.findNotification(notificationId);

      if (
        !notification ||
        (notification.status !== NotificationStatus.QUEUED &&
          notification.status !== NotificationStatus.PROCESSING)
      ) {
        return;
      }

      const deliveries = await this.decidingDeliveries(notificationId);
      const wentOut = deliveries.some(
        (delivery) =>
          delivery.status === NotificationDeliveryStatus.SENT ||
          delivery.status === NotificationDeliveryStatus.DOWNGRADED ||
          delivery.status === NotificationDeliveryStatus.SKIPPED
      );
      const nextStatus = wentOut ? NotificationStatus.PARTIAL_FAILED : NotificationStatus.FAILED;
      // Conditional, so a delivery that finished the notification in the meantime wins.
      const claimed = await this.prisma.notification.updateMany({
        where: {
          id: notificationId,
          status: { in: [NotificationStatus.QUEUED, NotificationStatus.PROCESSING] }
        },
        data: { status: nextStatus }
      });

      if (claimed.count > 0 && nextStatus === NotificationStatus.PARTIAL_FAILED) {
        await this.countManualNotification(notificationId);
      }
    } catch (error) {
      console.error("[notifications] could not close an exhausted notification", {
        notificationId,
        error: error instanceof Error ? error.name : "UNKNOWN"
      });
    }
  }

  /**
   * An Apple message: store it as the member's latest, refresh the card so the changed
   * field notifies, and call the delivery SENT only once that refresh succeeded.
   *
   * Does not touch the Google notification quota: Apple's lock-screen notifications are
   * not metered by it.
   *
   * A failed refresh marks FAILED and does not throw, as a non-transient Google failure
   * does, so the queue does not retry-storm a wallet outage. The stored message stays: the
   * next successful card sync (a points change, say) shows it.
   */
  private async processAppleDelivery(delivery: {
    id: string;
    notificationId: string;
    memberId: string;
    header: string | null;
    body: string | null;
    notification: NonNullable<NotificationRecord>;
    member: { walletObjects: Array<{ provider: WalletProviderType; status: WalletSyncStatus }> };
  }): Promise<void> {
    const finish = async (status: NotificationDeliveryStatus, errorCode: string | null) => {
      await this.markDelivery(delivery.id, status, errorCode);
      await this.refreshNotificationStatus(delivery.notificationId, delivery.notification);
    };
    const hasApplePass = delivery.member.walletObjects.some(
      (walletObject) =>
        walletObject.provider === WalletProviderType.APPLE &&
        walletObject.status === WalletSyncStatus.SYNCED
    );

    if (!hasApplePass) {
      await finish(NotificationDeliveryStatus.SKIPPED, "NO_APPLE_PASS");
      return;
    }

    if (!this.appleCards) {
      await finish(NotificationDeliveryStatus.FAILED, "APPLE_REFRESH_UNAVAILABLE");
      return;
    }

    // Reprocessing must not take a new date (that would re-notify with a different value), and an
    // older notification must not overwrite a newer message.
    const stored = await this.prisma.memberWalletMessage.findUnique({
      where: { memberId: delivery.memberId },
      select: { notificationId: true }
    });
    const alreadyStored = stored?.notificationId === delivery.notification.id;

    if (stored?.notificationId && !alreadyStored) {
      const current = await this.prisma.notification.findUnique({
        where: { id: stored.notificationId },
        select: { createdAt: true }
      });

      if (current && current.createdAt > delivery.notification.createdAt) {
        await finish(NotificationDeliveryStatus.SKIPPED, "SUPERSEDED_BY_NEWER_MESSAGE");
        return;
      }
    }

    const message = {
      header: delivery.header ?? delivery.notification.header,
      body: delivery.body ?? delivery.notification.body,
      sentAt: new Date(),
      notificationId: delivery.notification.id
    };

    if (!alreadyStored) {
      await this.prisma.memberWalletMessage.upsert({
        where: { memberId: delivery.memberId },
        create: { memberId: delivery.memberId, ...message },
        update: message
      });
    }

    try {
      await this.appleCards.refreshMemberCard(delivery.memberId);
    } catch (error) {
      console.warn("[notifications] apple card refresh failed", {
        deliveryId: delivery.id,
        error: error instanceof Error ? error.name : "UNKNOWN"
      });
      await finish(NotificationDeliveryStatus.FAILED, "APPLE_REFRESH_FAILED");
      return;
    }

    await finish(NotificationDeliveryStatus.SENT, null);
  }

  async processPointsCredit(job: PointsCreditNotificationJob): Promise<void> {
    const member = await this.prisma.member.findFirst({
      where: { id: job.memberId, erasedAt: null },
      include: { walletObjects: true }
    });

    if (!member) return;

    // The member's balance AS OF NOW, not the one the job was queued with. A delayed or retried
    // job can run after a later credit has already synced the card; pushing its snapshot
    // (job.newBalance) would put an older number back on it. The cached balance is written before
    // the job is enqueued, so reading it here is never behind the credit that queued the job.
    // A programme centre keeps progress in euros and shows points (ten per euro), the unit the
    // pass was built with; sending the raw figure would overwrite the card with the money spent.
    const shownBalance = await displayPoints(this.prisma, member.clinicId, member.pointsBalance);

    const object = member.walletObjects.find(
      (walletObject) =>
        walletObject.provider === WalletProviderType.GOOGLE &&
        walletObject.status === WalletSyncStatus.SYNCED
    );

    // EVT-008: a tier upgrade gets its own congratulation (every wallet, personalised). It
    // replaces the generic "points updated" push below, so the member is not pushed twice.
    let upgradeSent = false;

    if (job.tierUpgradedTo) {
      try {
        const result = await this.tierUpgrades.notify({
          memberId: member.id,
          clinicId: member.clinicId,
          newTier: job.tierUpgradedTo
        });

        upgradeSent = !result.skipped;
      } catch (error) {
        console.error("[notifications] tier upgrade message failed", {
          memberId: member.id,
          error: error instanceof Error ? error.name : "UNKNOWN"
        });
      }
    }

    let outcome: { status: NotificationDeliveryStatus; errorCode: string | null };

    if (!object) {
      outcome = { status: NotificationDeliveryStatus.SKIPPED, errorCode: "NO_GOOGLE_PASS" };
    } else {
      const settings = await this.settingsFor(member.clinicId);
      const shouldNotify =
        settings.notifyOnCredit === ClinicNotifyOnCredit.ALWAYS ||
        (settings.notifyOnCredit === ClinicNotifyOnCredit.MILESTONE_AND_TIER &&
          (job.milestoneReached || (job.tierChanged && !upgradeSent)));
      const notify = shouldNotify && (await this.quota.canPush(object.externalObjectId));

      // The Google patch comes first and its failure leaves no row behind: a transient error
      // is rethrown for a retry, and a job that exhausts its attempts must not strand a QUEUED
      // notification and delivery per attempt.
      let pushed = false;

      try {
        await this.wallet.patchPoints(object.externalObjectId, {
          points: shownBalance,
          tier: member.tier ?? undefined,
          notify
        });
        pushed = notify;

        outcome =
          shouldNotify && !notify
            ? { status: NotificationDeliveryStatus.DOWNGRADED, errorCode: "QUOTA_RESERVED" }
            : { status: NotificationDeliveryStatus.SENT, errorCode: null };
      } catch (error) {
        if (error instanceof WalletNotificationQuotaExceededError) {
          await this.wallet.patchPoints(object.externalObjectId, {
            points: shownBalance,
            tier: member.tier ?? undefined,
            notify: false
          });
          outcome = {
            status: NotificationDeliveryStatus.DOWNGRADED,
            errorCode: "QUOTA_EXCEEDED"
          };
        } else if (error instanceof WalletNotificationNotFoundError) {
          outcome = { status: NotificationDeliveryStatus.SKIPPED, errorCode: "NOT_FOUND" };
        } else {
          throw error;
        }
      }

      // Its own try: the patch (and the push) already happened, so a failure recording it
      // must not fail the job, and a retry would push the member a second time.
      if (pushed) {
        try {
          await this.quota.recordPush(object.externalObjectId);
        } catch (error) {
          console.error("[notifications] quota record failed after the points patch", {
            memberId: member.id,
            error: error instanceof Error ? error.name : "UNKNOWN"
          });
        }
      }
    }

    // After the patch, recording the final outcome. A failure here is logged and swallowed:
    // the member's card is already updated, and a retry would patch (and maybe push) again.
    try {
      await this.prisma.notification.create({
        data: {
          clinicId: member.clinicId,
          type: job.tierChanged && !upgradeSent ? NotificationType.TIER : NotificationType.POINTS,
          header: "Puntos actualizados",
          body: `Tu saldo ahora es ${shownBalance}`,
          notify: false,
          // Every outcome here is a finished notification; the delivery carries the detail.
          status: NotificationStatus.SENT,
          deliveries: {
            create: {
              memberId: member.id,
              provider: WalletProviderType.GOOGLE,
              status: outcome.status,
              errorCode: outcome.errorCode,
              sentAt:
                outcome.status === NotificationDeliveryStatus.SENT ||
                outcome.status === NotificationDeliveryStatus.DOWNGRADED
                  ? new Date()
                  : undefined
            }
          }
        }
      });
    } catch (error) {
      // The name only: an error message can carry connection strings.
      console.error("[notifications] could not record a points credit notification", {
        memberId: member.id,
        error: error instanceof Error ? error.name : "UNKNOWN"
      });
    }
  }

  async list(
    clinicId: string,
    filters: { status?: string; type?: string; cursor?: string },
    actor: NotificationActor
  ) {
    this.assertReader(actor, clinicId);

    const notifications = await this.prisma.notification.findMany({
      where: {
        clinicId,
        ...(filters.status ? { status: filters.status as NotificationStatus } : {}),
        ...(filters.type ? { type: filters.type as NotificationType } : {})
      },
      orderBy: { createdAt: "desc" },
      take: PAGE_SIZE + 1,
      ...(filters.cursor ? { cursor: { id: filters.cursor }, skip: 1 } : {})
    });

    return {
      items: notifications.slice(0, PAGE_SIZE),
      nextCursor: notifications.length > PAGE_SIZE ? notifications[PAGE_SIZE].id : null
    };
  }

  /**
   * What came back from the review request's rating page, newest first (the clinic's Opiniones
   * page). Same guard as the notification history: the clinic's own staff with Comunicaciones.
   */
  async listReviewFeedback(clinicId: string, actor: NotificationActor, cursor?: string) {
    this.assertReader(actor, clinicId);

    return this.reviewFeedback.listRated(clinicId, cursor);
  }

  /** Whether the dashboard shows Opiniones. Same guard as the list; never writes. */
  async reviewFeedbackStatus(clinicId: string, actor: NotificationActor) {
    this.assertReader(actor, clinicId);

    return this.reviewFeedback.status(clinicId);
  }

  async get(notificationId: string, actor: NotificationActor) {
    const notification = await this.findNotification(notificationId);

    if (!notification) throw new NotificationNotFoundError();
    this.assertReader(actor, notification.clinicId);

    return { notification, counts: await this.countsFor(notification) };
  }

  async delete(notificationId: string, actor: NotificationActor): Promise<void> {
    const notification = await this.findNotification(notificationId);

    if (!notification) throw new NotificationNotFoundError();
    this.assertSender(actor, notification.clinicId);

    await this.prisma.notification.update({
      where: { id: notification.id },
      data: { status: NotificationStatus.CANCELLED }
    });

    if (notification.type === NotificationType.BROADCAST && notification.providerMessageId) {
      const walletClass = await this.googleClassForClinic(notification.clinicId);
      await this.bestEffortRemove(
        { kind: "class", id: walletClass.externalClassId },
        notification.providerMessageId
      );
      return;
    }

    const deliveries = await this.prisma.notificationDelivery.findMany({
      where: { notificationId: notification.id, providerMessageId: { not: null } },
      include: { member: { include: { walletObjects: true } } }
    });

    await Promise.all(
      deliveries.map(async (delivery) => {
        const object = delivery.member.walletObjects.find(
          (walletObject) => walletObject.provider === WalletProviderType.GOOGLE
        );

        if (object && delivery.providerMessageId) {
          await this.bestEffortRemove(
            { kind: "object", id: object.externalObjectId },
            delivery.providerMessageId
          );
        }
      })
    );
  }

  async quotaForMember(memberId: string, actor: NotificationActor) {
    const member = await this.prisma.member.findFirst({
      where: { id: memberId, erasedAt: null },
      include: { walletObjects: true }
    });

    if (!member) throw new NotificationNotFoundError("Member not found");
    this.assertReader(actor, member.clinicId);

    const object = member.walletObjects.find(
      (walletObject) => walletObject.provider === WalletProviderType.GOOGLE
    );

    if (!object) return { used: 0, remaining: 0, resetsAt: null };

    return this.quota.usage(object.externalObjectId);
  }

  async getSettings(clinicId: string, actor: NotificationActor) {
    this.assertReader(actor, clinicId);

    return this.automationSettings.get(clinicId);
  }

  async updateSettings(
    clinicId: string,
    patch: NotificationSettingsPatch,
    actor: NotificationActor
  ) {
    this.assertSender(actor, clinicId);

    return this.automationSettings.patch(clinicId, patch);
  }

  async getLocations(clinicId: string, actor: NotificationActor) {
    this.assertReader(actor, clinicId);

    return this.prisma.clinicLocation.findMany({
      where: { clinicId },
      orderBy: { createdAt: "asc" }
    });
  }

  async setLocations(clinicId: string, locations: ClinicLocationInput[], actor: NotificationActor) {
    this.assertSender(actor, clinicId);

    const walletClass = await this.googleClassForClinic(clinicId);

    await this.wallet.setLocations(walletClass.externalClassId, locations);

    const [, ...savedLocations] = await this.prisma.$transaction([
      this.prisma.clinicLocation.deleteMany({ where: { clinicId } }),
      ...locations.map((location) =>
        this.prisma.clinicLocation.create({ data: { clinicId, ...location } })
      )
    ]);

    return savedLocations;
  }

  /** Who a segment send reaches, test members included. For a figure, use countSegment. */
  async resolveSegment(clinicId: string, segment: NotificationSegmentInput) {
    return this.matchSegment(clinicId, segment);
  }

  /** How many real members a segment matches: the figure a clinic is shown. */
  async countSegment(clinicId: string, segment: NotificationSegmentInput): Promise<number> {
    // A test-only segment is made of test members, which are never counted.
    if (segment.testOnly) return 0;

    return (await this.matchSegment(clinicId, segment, REAL_MEMBER)).length;
  }

  private async matchSegment(
    clinicId: string,
    segment: NotificationSegmentInput,
    only: Prisma.MemberWhereInput = {}
  ) {
    const members = await this.prisma.member.findMany({
      where: {
        ...only,
        clinicId,
        erasedAt: null,
        // A segment is a manual send, so only members who consented.
        consentMarketing: true,
        ...(segment.testOnly ? { isTest: true } : {}),
        ...(segment.tier ? { tier: segment.tier } : {}),
        ...(segment.sex ? { sex: segment.sex } : {}),
        ...(segment.joinedAfter ? { createdAt: { gte: segment.joinedAfter } } : {}),
        // The auto-created segment: every member holding a bono with sessions left.
        ...(segment.activeBono ? { bonos: { some: { status: MemberBonoStatus.ACTIVE } } } : {})
      },
      include: { pointsLedger: { orderBy: { createdAt: "desc" }, take: 1 } },
      orderBy: { createdAt: "asc" }
    });
    const cutoff = segment.inactiveDays
      ? new Date(Date.now() - segment.inactiveDays * 24 * 60 * 60 * 1_000)
      : segment.lastVisitBefore;

    const today = zonedDate(new Date(), CLINIC_TIME_ZONE);
    const byAge = segment.ageMin !== undefined || segment.ageMax !== undefined;

    return members.filter((member) => {
      if (byAge) {
        const age = memberAge(member, today);

        if (age === null) return false;
        if (segment.ageMin !== undefined && age < segment.ageMin) return false;
        if (segment.ageMax !== undefined && age > segment.ageMax) return false;
      }

      // UTC getters: a DATE column comes back as midnight UTC, as the birthday trigger reads it.
      if (segment.birthMonth && member.birthDate?.getUTCMonth() !== segment.birthMonth - 1) {
        return false;
      }

      if (cutoff) {
        const lastVisitAt = member.pointsLedger[0]?.createdAt ?? member.createdAt;
        if (lastVisitAt >= cutoff) return false;
      }

      if (segment.categoryNotVisited) {
        const category = segment.categoryNotVisited.toLowerCase();
        const hasCategory = member.pointsLedger.some((entry) =>
          `${entry.reason ?? ""} ${entry.sourceRef ?? ""}`.toLowerCase().includes(category)
        );
        if (hasCategory) return false;
      }

      return true;
    });
  }

  private async findNotification(id: string) {
    return this.prisma.notification.findUnique({ where: { id } });
  }

  private async findIdempotent(clinicId: string, idempotencyKey?: string) {
    if (!idempotencyKey) return null;

    return this.prisma.notification.findFirst({ where: { clinicId, idempotencyKey } });
  }

  private async assertMarketingEnabled(clinicId: string): Promise<void> {
    const settings = await this.settingsFor(clinicId);

    if (!settings.marketingEnabled) {
      throw new NotificationForbiddenError("Marketing notifications are disabled for this clinic");
    }
  }

  private async assertBroadcastCapacity(clinicId: string): Promise<void> {
    const count = await this.prisma.notification.count({
      where: {
        clinicId,
        type: NotificationType.BROADCAST,
        createdAt: { gte: new Date(Date.now() - BROADCAST_WINDOW_MS) },
        status: { not: NotificationStatus.CANCELLED },
        // A broadcast only test members received is a trial, not one of the clinic's sends.
        ...NOT_TEST_ONLY_NOTIFICATION
      }
    });

    if (count >= BROADCAST_LIMIT) {
      throw new NotificationRateLimitError("Broadcast limit reached for this clinic");
    }
  }

  private async settingsFor(clinicId: string) {
    return this.prisma.clinicNotificationSettings.upsert({
      where: { clinicId },
      create: { clinicId, ...NEW_CLINIC_SETTINGS },
      update: {}
    });
  }

  private async findGoogleClass(clinicId: string) {
    return this.prisma.walletClass.findFirst({
      where: {
        provider: WalletProviderType.GOOGLE,
        status: WalletSyncStatus.SYNCED,
        clinicTemplate: { clinicId }
      }
    });
  }

  private async googleClassForClinic(clinicId: string) {
    const walletClass = await this.findGoogleClass(clinicId);

    if (!walletClass) throw new NotificationNotFoundError("Clinic has no Google Wallet class");

    return walletClass;
  }

  /** The clinic's membership as a figure; a broadcast itself goes to every synced card. */
  private async realMemberCount(clinicId: string): Promise<number> {
    return this.prisma.member.count({ where: { clinicId, erasedAt: null, ...REAL_MEMBER } });
  }

  private async audit(
    notificationId: string | null,
    clinicId: string,
    actor: NotificationActor,
    action: string,
    recipientCount: number,
    payload?: unknown
  ): Promise<void> {
    await this.prisma.notificationAuditLog.create({
      data: {
        notificationId,
        clinicId,
        actorId: actor.userId,
        action,
        recipientCount,
        payloadJson: payload === undefined ? undefined : (payload as Prisma.InputJsonValue)
      }
    });
  }

  private async markDelivery(
    deliveryId: string,
    status: NotificationDeliveryStatus,
    errorCode?: string | null,
    providerMessageId?: string
  ): Promise<void> {
    await this.prisma.notificationDelivery.update({
      where: { id: deliveryId },
      data: {
        status,
        errorCode,
        providerMessageId,
        sentAt:
          status === NotificationDeliveryStatus.SENT ||
          status === NotificationDeliveryStatus.DOWNGRADED
            ? new Date()
            : undefined
      }
    });
  }

  /**
   * The deliveries that decide what became of a notification: the real members' when it has any,
   * so a test card can neither rescue, spoil nor hold up a real send; all of them when it went
   * only to test members.
   */
  private async decidingDeliveries(
    notificationId: string
  ): Promise<Array<{ status: NotificationDeliveryStatus }>> {
    const deliveries = await this.prisma.notificationDelivery.findMany({
      where: { notificationId },
      select: { status: true, member: { select: { isTest: true } } }
    });
    const real = deliveries.filter((delivery) => !delivery.member.isTest);

    return real.length > 0 ? real : deliveries;
  }

  private async refreshNotificationStatus(
    notificationId: string,
    notificationRecord?: {
      clinicId: string;
      type: NotificationType;
      status: NotificationStatus;
      providerMessageId?: string | null;
    }
  ): Promise<void> {
    const notification = notificationRecord ?? (await this.findNotification(notificationId));

    if (!notification) throw new NotificationNotFoundError();

    const deliveries = await this.decidingDeliveries(notificationId);

    if (deliveries.some((delivery) => delivery.status === NotificationDeliveryStatus.QUEUED)) {
      return;
    }

    const failed = deliveries.some(
      (delivery) => delivery.status === NotificationDeliveryStatus.FAILED
    );
    // An older broadcast (one shared Google class message) has that message out by the time any
    // Apple delivery exists, so it is never wholly FAILED. A per-member broadcast has no such
    // message: there only its deliveries count.
    const completed =
      (notification.type === NotificationType.BROADCAST &&
        Boolean(notification.providerMessageId)) ||
      deliveries.some(
        (delivery) =>
          delivery.status === NotificationDeliveryStatus.SENT ||
          delivery.status === NotificationDeliveryStatus.DOWNGRADED ||
          delivery.status === NotificationDeliveryStatus.SKIPPED
      );
    const nextStatus =
      failed && completed
        ? NotificationStatus.PARTIAL_FAILED
        : failed
          ? NotificationStatus.FAILED
          : NotificationStatus.SENT;

    // Claim the first arrival at SENT or PARTIAL_FAILED atomically: two deliveries of one
    // notification (a single message has a Google and an Apple one) can both read "nothing
    // queued" from a stale snapshot, and only the one whose write changed the row may count.
    const claimed = await this.prisma.notification.updateMany({
      where: {
        id: notificationId,
        // CANCELLED is excluded too: a notification cancelled after this refresh read its
        // snapshot must stay cancelled, never be reopened by a late delivery.
        status: {
          notIn: [
            NotificationStatus.SENT,
            NotificationStatus.PARTIAL_FAILED,
            NotificationStatus.CANCELLED
          ]
        }
      },
      data: { status: nextStatus }
    });

    if (claimed.count === 0) {
      // Already SENT or PARTIAL_FAILED (a broadcast whose Apple deliveries later failed):
      // the status may still move, but it was counted when it first got there. Conditional
      // on that, in the same statement, so a CANCELLED row (or one that is gone) is untouched.
      await this.prisma.notification.updateMany({
        where: {
          id: notificationId,
          status: { in: [NotificationStatus.SENT, NotificationStatus.PARTIAL_FAILED] }
        },
        data: { status: nextStatus }
      });

      return;
    }

    if (
      nextStatus === NotificationStatus.SENT ||
      nextStatus === NotificationStatus.PARTIAL_FAILED
    ) {
      await this.countManualNotification(notificationId);
    }
  }

  private async countsFor(
    notification: NonNullable<NotificationRecord>
  ): Promise<NotificationCounts> {
    const perMemberBroadcast =
      notification.type === NotificationType.BROADCAST &&
      !notification.providerMessageId &&
      (notification.status === NotificationStatus.SENT ||
        notification.status === NotificationStatus.PARTIAL_FAILED);

    // An older broadcast (shared Google class message) counts as the whole membership; a
    // per-member one is just its deliveries, like a segment.
    if (notification.type === NotificationType.BROADCAST && !perMemberBroadcast) {
      const total = await this.realMemberCount(notification.clinicId);

      if (notification.status === NotificationStatus.PARTIAL_FAILED) {
        // The class message went to everyone on Google; what failed are the per-member Apple
        // deliveries. Real members only, as the total is.
        const failed = await this.prisma.notificationDelivery.count({
          where: {
            notificationId: notification.id,
            status: NotificationDeliveryStatus.FAILED,
            ...REAL_VISIT_MEMBER
          }
        });

        return { total, sent: Math.max(0, total - failed), downgraded: 0, failed, skipped: 0 };
      }

      const sent = notification.status === NotificationStatus.SENT ? total : 0;

      return {
        total,
        sent,
        downgraded: 0,
        failed: notification.status === NotificationStatus.FAILED ? total : 0,
        skipped: 0
      };
    }

    // Real members only, as every figure; a test-only send shows its own deliveries instead.
    const byStatus = (where: Prisma.NotificationDeliveryWhereInput) =>
      this.prisma.notificationDelivery.groupBy({
        by: ["status"],
        where: { notificationId: notification.id, ...where },
        _count: { _all: true }
      });
    const real = await byStatus(REAL_VISIT_MEMBER);
    const rows = real.length > 0 ? real : await byStatus({});
    const count = (status: NotificationDeliveryStatus) =>
      rows.find((row) => row.status === status)?._count._all ?? 0;

    return {
      total: rows.reduce((sum, row) => sum + row._count._all, 0),
      sent: count(NotificationDeliveryStatus.SENT),
      downgraded: count(NotificationDeliveryStatus.DOWNGRADED),
      failed: count(NotificationDeliveryStatus.FAILED),
      skipped: count(NotificationDeliveryStatus.SKIPPED)
    };
  }

  /**
   * Counts a finished hand-written send towards the clinic's month, unless it reached only test
   * members. Decided from its deliveries as they are now: every flow writes them before the first
   * one can finish, and an empty segment (none at all) counts as it always has. A send made for
   * test members only (`testOnly` in its segment) never counts, even when it matched nobody and
   * so has no deliveries to say so.
   */
  private async countManualNotification(notificationId: string): Promise<void> {
    const counted = await this.prisma.notification.findFirst({
      where: {
        id: notificationId,
        type: { in: [...MANUAL_NOTIFICATION_TYPES] },
        ...NOT_TEST_ONLY_NOTIFICATION
      },
      select: { clinicId: true, segmentJson: true }
    });

    if (!counted || isTestOnlySegment(counted.segmentJson)) return;

    await this.prisma.clinic.update({
      where: { id: counted.clinicId },
      data: { notificationsUsedThisMonth: { increment: 1 } }
    });
  }

  private assertSender(actor: NotificationActor, clinicId: string): void {
    this.assertReader(actor, clinicId);

    if (!hasPermission(actor, PERMISSIONS.notificationsSend)) {
      throw new NotificationForbiddenError("Notifications permission is required");
    }
  }

  private assertReader(actor: NotificationActor, clinicId: string): void {
    if (actor.role.toUpperCase() === "VOONE_ADMIN") return;
    if (actor.clinicId !== clinicId) throw new NotificationForbiddenError();
    if (!hasPermission(actor, PERMISSIONS.notificationsSend)) {
      throw new NotificationForbiddenError("Notifications permission is required");
    }
  }

  private async bestEffortRemove(
    target: { kind: "class"; id: string } | { kind: "object"; id: string },
    messageId: string
  ): Promise<void> {
    try {
      await this.wallet.removeMessage(target, messageId);
    } catch (error) {
      console.warn("[notifications] message removal failed", {
        targetKind: target.kind,
        notificationMessageId: messageId,
        error: error instanceof Error ? error.name : "UNKNOWN"
      });
    }
  }

  /**
   * A hand-written message (broadcast, segment, single) carries the template as typed; this fills
   * {first_name} for this delivery's member. Automations already rendered their text per member
   * into the delivery, and system messages (points, tier) have no placeholders, so both pass
   * through untouched.
   */
  private personalised<
    T extends {
      header: string | null;
      body: string | null;
      notification: { type: NotificationType; header: string; body: string };
      member: { name: string | null };
    }
  >(delivery: T): T {
    const { type, header, body } = delivery.notification;

    if (!MANUAL_NOTIFICATION_TYPES.has(type)) return delivery;

    return {
      ...delivery,
      header: delivery.header ?? personalise(header, delivery.member.name),
      body: delivery.body ?? personalise(body, delivery.member.name)
    };
  }

  /**
   * The body as a Google Wallet message: the member's rendered text and the action URL, with every
   * bare URL made a real `<a href>` hyperlink (as the Wallet docs specify), so links typed into a
   * manual message are tappable too. Apple's path builds its own text and is not affected.
   */
  private googleBody(delivery: {
    body: string | null;
    notification: { body: string; type: NotificationType; actionUrl: string | null };
  }): string {
    const text = delivery.body ?? delivery.notification.body;

    return linkifyForGoogle(this.bodyWithAction(text, delivery.notification.actionUrl));
  }

  private bodyWithAction(body: string, actionUrl?: string | null): string {
    return actionUrl ? `${body}\n${actionUrl}` : body;
  }

  private delayFor(scheduledAt?: Date): number | undefined {
    if (!scheduledAt) return undefined;

    return Math.max(0, scheduledAt.getTime() - Date.now());
  }

  private chunks<T>(items: T[], size: number): T[][] {
    const chunks: T[][] = [];

    for (let index = 0; index < items.length; index += size) {
      chunks.push(items.slice(index, index + size));
    }

    return chunks;
  }
}
