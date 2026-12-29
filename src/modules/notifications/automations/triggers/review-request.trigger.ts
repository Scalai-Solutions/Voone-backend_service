import { AutomationEvent, NotificationType, type PrismaClient } from "@prisma/client";

import { REAL_MEMBER } from "../../../members/test-member";
import { isSandboxClinic } from "../../../sandbox/sandbox.guard";
import { resolveAutomations } from "../automation-settings.service";
import { timingValue } from "../catalog";
import type { AutomationDispatchService, AutomationRecipient } from "../dispatch.service";
import { DAY_MS, type ScheduledTrigger, type TriggerContext } from "./types";

/** How recent the visit that made the member eligible must be for the daily catch-up. */
export const REVIEW_WINDOW_DAYS = 7;

/**
 * How long after the visit the review request goes out (the after-visit send is a delayed job).
 * Sent straight away it arrived together with the visit's points message, and an iPhone shows
 * only one of two Apple Wallet updates that land at the same moment, so the review request was
 * lost (client request 2026-12-23). The daily catch-up leaves visits younger than this to that
 * delayed job, so it cannot send ahead of it.
 */
export const REVIEW_REQUEST_DELAY_MS = 60 * 60 * 1_000;

/** Members with a visit recorded less than REVIEW_REQUEST_DELAY_MS ago: their delayed job is pending. */
export const membersWithPendingReviewJob = async (
  prisma: PrismaClient,
  clinicId: string,
  now: Date
): Promise<Set<string>> =>
  new Set(
    (
      await prisma.paidVisit.findMany({
        where: {
          clinicId,
          voidedAt: null,
          createdAt: { gt: new Date(now.getTime() - REVIEW_REQUEST_DELAY_MS) }
        },
        select: { memberId: true },
        distinct: ["memberId"]
      })
    ).map((visit) => visit.memberId)
  );

/**
 * Of `memberIds`, those with at least `minVisits` visits (the clinic's setting) who were never
 * asked for a review. Shared by the instant send after a visit and the daily catch-up, so both
 * apply the same rule.
 */
export const membersDueForReview = async (
  prisma: PrismaClient,
  clinicId: string,
  memberIds: readonly string[],
  minVisits: number
): Promise<string[]> => {
  if (memberIds.length === 0) return [];

  const [totals, alreadyAsked] = await Promise.all([
    prisma.paidVisit.groupBy({
      by: ["memberId"],
      // A test member is never asked: the request carries a real Google-review link.
      where: { clinicId, memberId: { in: [...memberIds] }, voidedAt: null, member: REAL_MEMBER },
      _count: { _all: true },
      having: { memberId: { _count: { gte: minVisits } } }
    }),
    prisma.notificationDelivery.findMany({
      where: {
        memberId: { in: [...memberIds] },
        notification: { clinicId, type: NotificationType.REVIEW_REQUEST }
      },
      select: { memberId: true },
      distinct: ["memberId"]
    })
  ]);
  const asked = new Set(alreadyAsked.map((delivery) => delivery.memberId));

  return totals.map((row) => row.memberId).filter((memberId) => !asked.has(memberId));
};

/**
 * EVT-005, sent REVIEW_REQUEST_DELAY_MS after the visit that reaches the clinic's `minVisits`
 * (2nd by default) is recorded (a delayed job runs this), whatever it earned (a 0 € visit queues
 * no points credit). Without this the request waited for the next
 * daily dispatcher run. One request per member, ever: the key is the
 * member, and the eligibility check skips anyone already asked by either path.
 */
export class ReviewRequestNotifier {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly sender: AutomationDispatchService
  ) {}

  async notifyIfDue(input: { memberId: string; clinicId: string }) {
    // A review request asks for a Google review of the REAL clinic (the address is copied into
    // the twin's settings), so a test visit must never queue one. The same goes for a test
    // member in the real clinic: membersDueForReview leaves them out below.
    if (await isSandboxClinic(this.prisma, input.clinicId)) return null;

    const rows = await this.prisma.clinicAutomation.findMany({
      where: { clinicId: input.clinicId, event: AutomationEvent.REVIEW_REQUEST }
    });
    const { timing } = resolveAutomations(rows).REVIEW_REQUEST;
    const due = await membersDueForReview(
      this.prisma,
      input.clinicId,
      [input.memberId],
      timingValue(AutomationEvent.REVIEW_REQUEST, timing, "minVisits")
    );

    if (due.length === 0) return null;

    return this.sender.dispatch({
      clinicId: input.clinicId,
      event: AutomationEvent.REVIEW_REQUEST,
      idempotencyKey: `review:member:${input.memberId}`,
      recipients: [{ memberId: input.memberId }]
    });
  }
}

/** EVT-005: ask for a Google review from the clinic's `minVisits`, once per member (daily catch-up). */
export class ReviewRequestTrigger implements ScheduledTrigger {
  readonly event = AutomationEvent.REVIEW_REQUEST;

  constructor(private readonly prisma: PrismaClient) {}

  isDue(): boolean {
    return true;
  }

  idempotencyKey(clinicId: string, today: { dateKey: string }): string {
    return `review:${clinicId}:${today.dateKey}`;
  }

  async findRecipients({ clinicId, now, setting }: TriggerContext): Promise<AutomationRecipient[]> {
    const recent = await this.prisma.paidVisit.findMany({
      where: {
        clinicId,
        voidedAt: null,
        occurredAt: { gte: new Date(now.getTime() - REVIEW_WINDOW_DAYS * DAY_MS) }
      },
      select: { memberId: true },
      distinct: ["memberId"]
    });

    if (recent.length === 0) return [];

    // A member who came in within the hour is the delayed after-visit job's to ask.
    const pending = await membersWithPendingReviewJob(this.prisma, clinicId, now);

    return (
      await membersDueForReview(
        this.prisma,
        clinicId,
        recent.map((visit) => visit.memberId).filter((memberId) => !pending.has(memberId)),
        timingValue(this.event, setting.timing, "minVisits")
      )
    ).map((memberId) => ({ memberId }));
  }
}
