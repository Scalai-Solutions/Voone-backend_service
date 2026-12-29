import {
  NotificationDeliveryStatus,
  Prisma,
  WalletProviderType,
  WalletSyncStatus,
  type AutomationEvent,
  type PrismaClient
} from "@prisma/client";

import { firstName, renderTemplate, type TemplateValues } from "../template";
import { NOT_TEST_ONLY_NOTIFICATION } from "../../members/test-member";
import { resolveAutomations } from "./automation-settings.service";
import { automationDefinition } from "./catalog";

export interface AutomationRecipient {
  memberId: string;
  /**
   * Values specific to this send (new_tier, benefits_summary, referral_reward, birthday_gift, …).
   * first_name, clinic_name and google_maps_link are filled in by the dispatcher.
   */
  values?: TemplateValues;
}

export interface DispatchRequest {
  clinicId: string;
  event: AutomationEvent;
  /** Deterministic for the send (e.g. "referral:<clinic>:2026-11"): a re-run never duplicates. */
  idempotencyKey: string;
  recipients: readonly AutomationRecipient[];
  /** Stored on the Notification for the audit trail. */
  meta?: Record<string, unknown>;
  /**
   * The clinic's daily run of the event rather than one member's own message. Its row records
   * that the run happened, so it is written even with nobody due, and the report counts it
   * whoever was due (see RAN_NOTIFICATION).
   */
  scheduled?: boolean;
  /** Fixed copy for this send in place of the clinic's template for the event. */
  copy?: { header: string; body: string };
}

export type DispatchSkip = "DISABLED" | "MARKETING_OFF" | "MISSING_CLINIC_VALUE" | "NO_CLINIC";

export interface DispatchResult {
  skipped?: DispatchSkip;
  notificationId?: string;
  recipients: number;
  deliveriesCreated: number;
}

export interface DeliveryEnqueuer {
  enqueueDelivery(deliveryId: string, delayMs?: number): Promise<void>;
}

/** Stored in the segmentJson of a daily run's notification. */
const SCHEDULED_RUN = { scheduled: true } as const;

/**
 * Notifications that show an automation ran: all but those that exist only because of test
 * members. A daily run counts whoever was due, since it leaves the same row when nobody is; for
 * how many messages were sent, use NOT_TEST_ONLY_NOTIFICATION.
 */
export const RAN_NOTIFICATION: Prisma.NotificationWhereInput = {
  OR: [
    NOT_TEST_ONLY_NOTIFICATION,
    { segmentJson: { path: ["scheduled"], equals: SCHEDULED_RUN.scheduled } }
  ]
};

const WALLET_PROVIDERS = [WalletProviderType.GOOGLE, WalletProviderType.APPLE];
const skipped = (reason: DispatchSkip): DispatchResult => ({
  skipped: reason,
  recipients: 0,
  deliveriesCreated: 0
});

/**
 * Sends one automated message to a list of members: the single path every automation uses
 * (birthday, inactive bono, review request, referral promo, tier upgrade).
 *
 * It owns the rules that are the same for all of them: the clinic's on/off switch, "a required
 * clinic value is set", rendering the copy per member, finding or
 * creating the Notification under its idempotency key, and queueing one delivery per member
 * and wallet. Which members, and when, is the caller's business.
 */
export class AutomationDispatchService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly jobs: DeliveryEnqueuer
  ) {}

  async dispatch(request: DispatchRequest): Promise<DispatchResult> {
    const { clinicId, event, idempotencyKey } = request;
    const definition = automationDefinition(event);
    const clinic = await this.prisma.clinic.findUnique({
      where: { id: clinicId },
      select: {
        name: true,
        notificationSettings: true,
        automations: { where: { event } }
      }
    });

    if (!clinic) return skipped("NO_CLINIC");

    const settings = clinic.notificationSettings;
    const automation = { ...resolveAutomations(clinic.automations)[event], ...request.copy };

    if (!automation.enabled) return skipped("DISABLED");
    if (definition.marketing && settings?.marketingEnabled === false) {
      return skipped("MARKETING_OFF");
    }
    if (definition.requires && !settings?.[definition.requires]) {
      return skipped("MISSING_CLINIC_VALUE");
    }

    const clinicValues: Record<string, string> = {
      clinic_name: clinic.name,
      google_maps_link: settings?.googleReviewUrl ?? ""
    };
    const members = await this.eligibleMembers(
      clinicId,
      request.recipients.map((recipient) => recipient.memberId)
    );

    // A real member no card can reach still leaves a row, which the report counts as activity. A
    // test member must not: with no delivery to tell it apart, that row would count too.
    if (members.length === 0 && !request.scheduled && (await this.onlyTestMembers(request))) {
      return { recipients: 0, deliveriesCreated: 0 };
    }

    const valuesByMember = new Map(request.recipients.map((r) => [r.memberId, r.values ?? {}]));
    const notification = await this.prisma.notification.upsert({
      where: { clinicId_idempotencyKey: { clinicId, idempotencyKey } },
      // The template, for reference; every delivery carries the text rendered for its member.
      create: {
        clinicId,
        type: definition.notificationType,
        header: automation.header,
        body: automation.body,
        notify: automation.notify,
        idempotencyKey,
        segmentJson: {
          automation: event,
          ...(request.scheduled ? SCHEDULED_RUN : {}),
          ...request.meta
        } as Prisma.InputJsonValue
      },
      update: {}
    });

    const deliveries = members.flatMap((member) => {
      const values = {
        ...clinicValues,
        ...valuesByMember.get(member.id),
        first_name: firstName(member.name)
      };

      return member.walletObjects.map((walletObject) => ({
        notificationId: notification.id,
        memberId: member.id,
        provider: walletObject.provider,
        status: NotificationDeliveryStatus.QUEUED,
        header: renderTemplate(automation.header, values),
        body: renderTemplate(automation.body, values)
      }));
    });
    const created = deliveries.length
      ? await this.prisma.notificationDelivery.createMany({
          data: deliveries,
          skipDuplicates: true
        })
      : { count: 0 };

    // Everything still QUEUED, not just what this run created: a run that died between creating
    // and queueing is finished by the next one.
    const queued = await this.prisma.notificationDelivery.findMany({
      where: { notificationId: notification.id, status: NotificationDeliveryStatus.QUEUED },
      select: { id: true }
    });

    await Promise.all(queued.map((delivery) => this.jobs.enqueueDelivery(delivery.id)));

    if (created.count > 0) {
      await this.prisma.notificationAuditLog.create({
        data: {
          notificationId: notification.id,
          clinicId,
          action: `${event}_CREATED`,
          recipientCount: members.filter((member) => !member.isTest).length,
          payloadJson: (request.meta ?? {}) as Prisma.InputJsonValue
        }
      });
    }

    return {
      notificationId: notification.id,
      recipients: members.length,
      deliveriesCreated: created.count
    };
  }

  private async onlyTestMembers({ clinicId, recipients }: DispatchRequest): Promise<boolean> {
    if (recipients.length === 0) return false;

    const ids = [...new Set(recipients.map((recipient) => recipient.memberId))];

    return (
      (await this.prisma.member.count({ where: { clinicId, id: { in: ids }, isTest: true } })) ===
      ids.length
    );
  }

  /**
   * Members with at least one synced pass. Marketing consent is not asked for: automatic
   * messages go to every member; only manual sends need consent.
   */
  private async eligibleMembers(clinicId: string, memberIds: readonly string[]) {
    const members: Array<{
      id: string;
      name: string;
      isTest: boolean;
      walletObjects: Array<{ provider: WalletProviderType }>;
    }> = [];

    for (let i = 0; i < memberIds.length; i += 1_000) {
      members.push(
        ...(await this.prisma.member.findMany({
          where: {
            clinicId,
            id: { in: memberIds.slice(i, i + 1_000) },
            erasedAt: null,
            walletObjects: {
              some: { status: WalletSyncStatus.SYNCED, provider: { in: WALLET_PROVIDERS } }
            }
          },
          select: {
            id: true,
            name: true,
            isTest: true,
            walletObjects: {
              where: { status: WalletSyncStatus.SYNCED, provider: { in: WALLET_PROVIDERS } },
              select: { provider: true }
            }
          }
        }))
      );
    }

    return members;
  }
}
