import {
  AutomationEvent,
  Prisma,
  WalletProviderType,
  WalletSyncStatus,
  type PrismaClient
} from "@prisma/client";

import { config } from "../../../../config/env";
import { REAL_MEMBER } from "../../../members/test-member";
import { feedbackLink, newFeedbackToken } from "../../../review-feedback/review-feedback";
import { templateVariables } from "../../template";
import { resolveAutomations, type AutomationSetting } from "../automation-settings.service";
import { FEEDBACK_LINK_VARIABLE } from "../catalog";
import type {
  AutomationDispatchService,
  AutomationRecipient,
  DispatchResult
} from "../dispatch.service";
import {
  REVIEW_REQUEST_DELAY_MS,
  REVIEW_WINDOW_DAYS,
  ReviewRequestNotifier,
  ReviewRequestTrigger
} from "./review-request.trigger";
import { DAY_MS, type ScheduledTrigger, type TriggerContext } from "./types";

/**
 * EVT-005 with the clinic's rating page on. Instead of the original one-time message with the
 * Google link, the member gets their own link to Voone's rating page (/opina/<token>) after
 * every `ratingEveryVisits` visits, until they rate. The page then asks 5 stars to leave a Google
 * review (by a button) and 1-4 for a comment kept in Voone.
 *
 * The mode classes at the bottom decide which request runs. With the page off, which every
 * clinic is until it opts in, they hand over to the original ReviewRequestNotifier and
 * ReviewRequestTrigger, unchanged.
 */

/** The clinic settings the rating page runs on. */
export interface RatingPageSettings {
  ratingPageEnabled: boolean;
  ratingEveryVisits: number;
  ratingPageEnabledAt: Date | null;
  marketingEnabled: boolean;
  googleReviewUrl: string | null;
  googleFormUrl: string | null;
}

export type FeedbackLinkFor = (token: string) => string;

const linkFromConfig: FeedbackLinkFor = (token) => feedbackLink(config.FRONTEND_URL, token);

const WALLET_PROVIDERS = [WalletProviderType.GOOGLE, WalletProviderType.APPLE];

/** The clinic's settings when its rating page is on; null means the original request runs. */
export const ratingPageSettings = async (
  prisma: PrismaClient,
  clinicId: string
): Promise<RatingPageSettings | null> => {
  // Read only: the settings row is never created here, so a clinic that never opened its
  // settings still has none.
  const settings = await prisma.clinicNotificationSettings.findUnique({
    where: { clinicId },
    select: {
      ratingPageEnabled: true,
      ratingEveryVisits: true,
      ratingPageEnabledAt: true,
      marketingEnabled: true,
      googleReviewUrl: true,
      googleFormUrl: true
    }
  });

  return settings?.ratingPageEnabled ? settings : null;
};

/**
 * Whether a request could go out at all: the dispatcher's own switches plus the Google link.
 * Checked before any link is created, so a send that would be skipped creates nothing. The
 * clinic's form link is no longer needed: 1-4 stars leave their comment in Voone.
 */
const canSend = (
  settings: RatingPageSettings,
  automation: Pick<AutomationSetting, "enabled">
): boolean => automation.enabled && settings.marketingEnabled && Boolean(settings.googleReviewUrl);

export interface RatingCandidate {
  memberId: string;
  /** The member's position in their non-voided visits at the clinic. */
  visitNumber: number;
  /** The visit at that position; the member's latest when not known. */
  visitId?: string;
}

/**
 * Of `candidates`, those due a rating-page link. A candidate is due when all of these hold:
 * - their visit number is a multiple of `everyVisits`;
 * - they never rated a link from this clinic;
 * - no link was sent to them for that number yet;
 * - they are not a test member, and have a synced pass to receive it.
 *
 * An unsent link (an earlier attempt that stopped before sending) does not count as asked.
 * Shared by the after-visit send and the daily catch-up, so both apply one rule.
 */
export const dueForRatingPage = async (
  prisma: PrismaClient,
  clinicId: string,
  candidates: readonly RatingCandidate[],
  everyVisits: number
): Promise<RatingCandidate[]> => {
  const multiples = candidates.filter(
    (candidate) =>
      everyVisits >= 1 && candidate.visitNumber > 0 && candidate.visitNumber % everyVisits === 0
  );

  if (multiples.length === 0) return [];

  const ids = [...new Set(multiples.map((candidate) => candidate.memberId))];
  const [links, reachable] = await Promise.all([
    prisma.reviewFeedback.findMany({
      where: { clinicId, memberId: { in: ids } },
      select: { memberId: true, visitNumber: true, rating: true, sentAt: true }
    }),
    prisma.member.findMany({
      where: {
        clinicId,
        id: { in: ids },
        erasedAt: null,
        // A test member gets no link: the page leads on to the clinic's real Google reviews. A
        // rating on a link they already hold is still collected (ReviewFeedbackService).
        ...REAL_MEMBER,
        walletObjects: {
          some: { status: WalletSyncStatus.SYNCED, provider: { in: WALLET_PROVIDERS } }
        }
      },
      select: { id: true }
    })
  ]);
  const rated = new Set(links.filter((link) => link.rating !== null).map((link) => link.memberId));
  const sent = new Set(
    links
      .filter((link) => link.sentAt !== null)
      .map((link) => `${link.memberId}:${link.visitNumber}`)
  );
  const withPass = new Set(reachable.map((member) => member.id));

  return multiples.filter(
    (candidate) =>
      !rated.has(candidate.memberId) &&
      !sent.has(`${candidate.memberId}:${candidate.visitNumber}`) &&
      withPass.has(candidate.memberId)
  );
};

/**
 * The member's link for this visit number: a new one, or one an earlier attempt made but
 * never sent. Null when that number's link already went out or was rated. The unique (clinic,
 * member, visit number) key is what lets the after-visit send and the daily catch-up race.
 */
const openRequest = async (
  prisma: PrismaClient,
  clinicId: string,
  candidate: RatingCandidate
): Promise<{ id: string; token: string } | null> => {
  const visitId =
    candidate.visitId ??
    (
      await prisma.paidVisit.findFirst({
        where: { clinicId, memberId: candidate.memberId, voidedAt: null },
        orderBy: { createdAt: "desc" },
        select: { id: true }
      })
    )?.id ??
    null;

  try {
    return await prisma.reviewFeedback.create({
      data: {
        clinicId,
        memberId: candidate.memberId,
        visitNumber: candidate.visitNumber,
        visitId,
        token: newFeedbackToken()
      },
      select: { id: true, token: true }
    });
  } catch (error) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")) {
      throw error;
    }

    return prisma.reviewFeedback.findFirst({
      where: {
        clinicId,
        memberId: candidate.memberId,
        visitNumber: candidate.visitNumber,
        sentAt: null,
        rating: null
      },
      select: { id: true, token: true }
    });
  }
};

/** The review copy to send with the page on: only one that carries the member's link. */
type RatingCopy = Pick<AutomationSetting, "header" | "body">;

const carriesLink = (copy: RatingCopy): boolean =>
  templateVariables(copy.body).includes(FEEDBACK_LINK_VARIABLE);

/**
 * Sends one member their link. The idempotency key is the same from both paths and on every
 * retry, so a link reused after a failed attempt never reaches a phone twice. The link counts
 * as asked only once the message was queued to a wallet.
 *
 * `copy` is the copy read alongside the switch, and dispatch renders exactly it: a save that
 * switches the page off mid-send cannot turn this into a message without the link that still
 * counts as asked.
 */
const sendRatingRequest = async (
  prisma: PrismaClient,
  sender: AutomationDispatchService,
  linkFor: FeedbackLinkFor,
  clinicId: string,
  candidate: RatingCandidate,
  copy: RatingCopy
): Promise<DispatchResult | null> => {
  const request = await openRequest(prisma, clinicId, candidate);

  if (!request) return null;

  const result = await sender.dispatch({
    clinicId,
    event: AutomationEvent.REVIEW_REQUEST,
    idempotencyKey: `review-page:member:${candidate.memberId}:v${candidate.visitNumber}`,
    recipients: [
      { memberId: candidate.memberId, values: { feedback_link: linkFor(request.token) } }
    ],
    copy: { header: copy.header, body: copy.body },
    meta: { ratingPage: true, visitNumber: candidate.visitNumber }
  });

  if (!result.skipped && result.recipients > 0) {
    await prisma.reviewFeedback.updateMany({
      where: { id: request.id, sentAt: null },
      data: { sentAt: new Date() }
    });
  }

  return result;
};

/** The after-visit send with the rating page on (the original's ReviewRequestNotifier role). */
export class RatingPageNotifier {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly sender: AutomationDispatchService,
    private readonly linkFor: FeedbackLinkFor = linkFromConfig
  ) {}

  async notifyIfDue(
    input: { memberId: string; clinicId: string; visitId?: string },
    settings: RatingPageSettings
  ): Promise<DispatchResult | null> {
    const rows = await this.prisma.clinicAutomation.findMany({
      where: { clinicId: input.clinicId, event: AutomationEvent.REVIEW_REQUEST }
    });
    const automation = resolveAutomations(rows).REVIEW_REQUEST;

    if (!canSend(settings, automation) || !carriesLink(automation)) return null;

    const candidate = await this.candidate(input);

    if (!candidate) return null;

    const [due] = await dueForRatingPage(
      this.prisma,
      input.clinicId,
      [candidate],
      settings.ratingEveryVisits
    );

    return due
      ? sendRatingRequest(this.prisma, this.sender, this.linkFor, input.clinicId, due, automation)
      : null;
  }

  /**
   * The recorded visit's own position: two visits recorded in quick succession must not both
   * read the later count, or the multiple between them would be skipped.
   */
  private async candidate(input: {
    memberId: string;
    clinicId: string;
    visitId?: string;
  }): Promise<RatingCandidate | null> {
    const scope = { clinicId: input.clinicId, memberId: input.memberId, voidedAt: null };

    if (!input.visitId) {
      return {
        memberId: input.memberId,
        visitNumber: await this.prisma.paidVisit.count({ where: scope })
      };
    }

    const visit = await this.prisma.paidVisit.findFirst({
      where: { ...scope, id: input.visitId },
      select: { id: true, createdAt: true }
    });

    if (!visit) return null;

    const visitNumber = await this.prisma.paidVisit.count({
      where: { ...scope, createdAt: { lte: visit.createdAt } }
    });

    return { memberId: input.memberId, visitNumber, visitId: visit.id };
  }
}

/**
 * The daily catch-up with the rating page on (the original's ReviewRequestTrigger role). It
 * covers members who came in during the last week, since the page was switched on, and were
 * not sent their link. It sends each one itself, under the after-visit send's key, and gives
 * the dispatcher no recipients of its own.
 *
 * Each recent visit is judged at its own position, as the after-visit send does: a member who
 * reached a multiple (visit 3) and came back before the catch-up ran (visit 4) is still asked
 * for visit 3.
 */
export class RatingPageTrigger {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly sender: AutomationDispatchService,
    private readonly linkFor: FeedbackLinkFor = linkFromConfig
  ) {}

  async findRecipients(
    { clinicId, now, setting }: TriggerContext,
    settings: RatingPageSettings
  ): Promise<AutomationRecipient[]> {
    if (!canSend(settings, setting) || !carriesLink(setting)) return [];

    const recent = await this.prisma.paidVisit.findMany({
      where: {
        clinicId,
        voidedAt: null,
        occurredAt: { gte: new Date(now.getTime() - REVIEW_WINDOW_DAYS * DAY_MS) },
        createdAt: {
          // Since the page was switched on, and not within the hour: a visit that recent is the
          // delayed after-visit job's to ask (REVIEW_REQUEST_DELAY_MS).
          ...(settings.ratingPageEnabledAt ? { gte: settings.ratingPageEnabledAt } : {}),
          lte: new Date(now.getTime() - REVIEW_REQUEST_DELAY_MS)
        }
      },
      select: { id: true, memberId: true }
    });

    if (recent.length === 0) return [];

    // Every non-voided visit of those members, in the order the after-visit send counts them.
    const history = await this.prisma.paidVisit.findMany({
      where: {
        clinicId,
        memberId: { in: [...new Set(recent.map((visit) => visit.memberId))] },
        voidedAt: null
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { id: true, memberId: true }
    });
    const recentIds = new Set(recent.map((visit) => visit.id));
    const seen = new Map<string, number>();
    const candidates: RatingCandidate[] = [];

    for (const visit of history) {
      const visitNumber = (seen.get(visit.memberId) ?? 0) + 1;

      seen.set(visit.memberId, visitNumber);
      if (recentIds.has(visit.id)) {
        candidates.push({ memberId: visit.memberId, visitNumber, visitId: visit.id });
      }
    }

    const due = await dueForRatingPage(
      this.prisma,
      clinicId,
      candidates,
      settings.ratingEveryVisits
    );
    // At most one message per member a day: their latest due visit.
    const latest = new Map<string, RatingCandidate>();

    for (const candidate of due) {
      const kept = latest.get(candidate.memberId);

      if (!kept || candidate.visitNumber > kept.visitNumber) {
        latest.set(candidate.memberId, candidate);
      }
    }

    for (const candidate of latest.values()) {
      // One member failing must not stop the rest; their unsent link is retried next time.
      try {
        await sendRatingRequest(
          this.prisma,
          this.sender,
          this.linkFor,
          clinicId,
          candidate,
          setting
        );
      } catch (error) {
        console.error("[notifications] rating page request failed", {
          clinicId,
          memberId: candidate.memberId,
          error: error instanceof Error ? error.message : String(error)
        });
      }
    }

    return [];
  }
}

/**
 * The review request the visit hook calls. It reads the clinic's rating-page switch and runs
 * either the rating page or the original notifier, untouched.
 */
export class ReviewRequestModeNotifier {
  constructor(
    private readonly prisma: PrismaClient,
    sender: AutomationDispatchService,
    private readonly original = new ReviewRequestNotifier(prisma, sender),
    private readonly ratingPage = new RatingPageNotifier(prisma, sender)
  ) {}

  async notifyIfDue(input: { memberId: string; clinicId: string; visitId?: string }) {
    const settings = await ratingPageSettings(this.prisma, input.clinicId);

    return settings
      ? this.ratingPage.notifyIfDue(input, settings)
      : this.original.notifyIfDue({ memberId: input.memberId, clinicId: input.clinicId });
  }
}

/**
 * The review request the daily dispatcher runs. It reads the clinic's rating-page switch and
 * runs either the rating page or the original trigger, untouched. It keeps the original's
 * schedule and idempotency key, so the dispatcher sees one REVIEW_REQUEST trigger as before.
 */
export class ReviewRequestModeTrigger implements ScheduledTrigger {
  readonly event = AutomationEvent.REVIEW_REQUEST;

  constructor(
    private readonly prisma: PrismaClient,
    sender: AutomationDispatchService,
    private readonly original = new ReviewRequestTrigger(prisma),
    private readonly ratingPage = new RatingPageTrigger(prisma, sender)
  ) {}

  isDue(): boolean {
    return this.original.isDue();
  }

  idempotencyKey(clinicId: string, today: TriggerContext["today"]): string {
    return this.original.idempotencyKey(clinicId, today);
  }

  async findRecipients(context: TriggerContext): Promise<AutomationRecipient[]> {
    const settings = await ratingPageSettings(this.prisma, context.clinicId);

    return settings
      ? this.ratingPage.findRecipients(context, settings)
      : this.original.findRecipients(context);
  }
}
