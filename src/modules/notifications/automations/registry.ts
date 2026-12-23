import type { PrismaClient } from "@prisma/client";

import { config } from "../../../config/env";
import type { AutomationDispatchService } from "./dispatch.service";
import { NotificationDispatcher } from "./dispatcher";
import { BirthdayTrigger } from "./triggers/birthday.trigger";
import { BonoInactiveTrigger } from "./triggers/bono-inactive.trigger";
import { ReferralPromoTrigger } from "./triggers/referral-promo.trigger";
import { ReviewRequestModeTrigger } from "./triggers/rating-page.trigger";
import { RewardExpiringTrigger } from "./triggers/reward-expiring.trigger";
import type { ScheduledTrigger } from "./triggers/types";

/** The scheduled automations. Register a new trigger here and nowhere else. */
export const buildScheduledTriggers = (
  prisma: PrismaClient,
  sender: AutomationDispatchService
): ScheduledTrigger[] => [
  new BirthdayTrigger(prisma),
  ...(config.BONO_REMINDER_CRON_ENABLED ? [new BonoInactiveTrigger(prisma)] : []),
  // The original review request, or the clinic's rating page when it switched that on.
  new ReviewRequestModeTrigger(prisma, sender),
  new ReferralPromoTrigger(prisma, config.REFERRAL_PUSH_DAY_OF_MONTH),
  new RewardExpiringTrigger(prisma)
];

export const buildNotificationDispatcher = (
  prisma: PrismaClient,
  sender: AutomationDispatchService
): NotificationDispatcher =>
  new NotificationDispatcher(prisma, sender, buildScheduledTriggers(prisma, sender));
