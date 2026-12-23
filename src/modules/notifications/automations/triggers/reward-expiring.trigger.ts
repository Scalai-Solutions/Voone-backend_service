import { AutomationEvent, NotificationType, type PrismaClient } from "@prisma/client";

import { CLINIC_TIME_ZONE } from "../../../../common/utils/zoned-month";
import { timingValue } from "../catalog";
import type { AutomationRecipient } from "../dispatch.service";
import { DAY_MS, type ScheduledTrigger, type TriggerContext } from "./types";

/** "15 de enero", in the clinic's time zone. */
const expiryDateFormat = new Intl.DateTimeFormat("es-ES", {
  day: "numeric",
  month: "long",
  timeZone: CLINIC_TIME_ZONE
});

export const formatExpiryDate = (date: Date): string => expiryDateFormat.format(date);

/** Whole days left until `expiresAt`, rounded up: a reward expiring in 30 hours has 2 days. */
export const daysLeft = (expiresAt: Date, now: Date): number =>
  Math.max(1, Math.ceil((expiresAt.getTime() - now.getTime()) / DAY_MS));

/**
 * A member with an unredeemed reward that expires within the clinic's `daysBefore` (7 by
 * default). Once per reward: a reminder sent to the member since that reward entered the window
 * (or since it was issued, if it was issued already inside it) covers it, so the next day's run
 * does not ask again. A member with several rewards due gets one message, about the soonest.
 *
 * Every kind of reward counts (ladder prizes, perks, recurring and referral rewards): each has
 * an expiry the member loses it at.
 */
export class RewardExpiringTrigger implements ScheduledTrigger {
  readonly event = AutomationEvent.REWARD_EXPIRING;

  constructor(private readonly prisma: PrismaClient) {}

  isDue(): boolean {
    return true;
  }

  idempotencyKey(clinicId: string, today: { dateKey: string }): string {
    return `reward-expiring:${clinicId}:${today.dateKey}`;
  }

  async findRecipients({ clinicId, now, setting }: TriggerContext): Promise<AutomationRecipient[]> {
    const windowMs = timingValue(this.event, setting.timing, "daysBefore") * DAY_MS;
    const rewards = await this.prisma.memberReward.findMany({
      where: {
        clinicId,
        redeemedAt: null,
        expiresAt: { gt: now, lte: new Date(now.getTime() + windowMs) },
        member: { erasedAt: null }
      },
      orderBy: [{ expiresAt: "asc" }, { id: "asc" }],
      select: { memberId: true, title: true, issuedAt: true, expiresAt: true }
    });

    if (rewards.length === 0) return [];

    // When each reward became due a reminder: it entered the window, or was issued inside it.
    const due = rewards.map((reward) => ({
      ...reward,
      dueSince: Math.max(reward.expiresAt.getTime() - windowMs, reward.issuedAt.getTime())
    }));
    const reminders = await this.prisma.notificationDelivery.findMany({
      where: {
        memberId: { in: [...new Set(due.map((reward) => reward.memberId))] },
        notification: {
          clinicId,
          type: NotificationType.REWARD_EXPIRING,
          createdAt: { gte: new Date(Math.min(...due.map((reward) => reward.dueSince))) }
        }
      },
      select: { memberId: true, notification: { select: { createdAt: true } } }
    });
    const latestReminder = new Map<string, number>();

    for (const { memberId, notification } of reminders) {
      latestReminder.set(
        memberId,
        Math.max(latestReminder.get(memberId) ?? 0, notification.createdAt.getTime())
      );
    }

    // The soonest reward per member not yet covered by a reminder (rewards come soonest first).
    const soonest = new Map<string, (typeof due)[number]>();

    for (const reward of due) {
      const covered = (latestReminder.get(reward.memberId) ?? 0) >= reward.dueSince;

      if (!covered && !soonest.has(reward.memberId)) soonest.set(reward.memberId, reward);
    }

    return [...soonest.values()].map((reward) => ({
      memberId: reward.memberId,
      values: {
        reward_name: reward.title,
        expiry_date: formatExpiryDate(reward.expiresAt),
        days_left: String(daysLeft(reward.expiresAt, now))
      }
    }));
  }
}
