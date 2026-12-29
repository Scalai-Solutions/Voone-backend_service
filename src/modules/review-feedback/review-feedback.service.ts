import type { PrismaClient } from "@prisma/client";

import {
  ReviewFeedbackNotFoundError,
  ReviewFeedbackValidationError
} from "../../common/errors/review-feedback.errors";
import { REAL_VISIT_MEMBER } from "../members/test-member";
import {
  GOOGLE_MIN_RATING,
  normalizeComment,
  ratingOutcome,
  type RatingOutcome
} from "./review-feedback";

export type FeedbackClickTarget = "GOOGLE" | "FORM";

/** What the public rating page shows. Nothing about the member: the link alone is the key. */
export interface RatingPageView {
  clinic: { name: string; logoUrl: string | null; color: string | null };
  /** Set once the link was rated: the page then shows where the stars lead, without redirecting. */
  outcome: RatingOutcome | null;
}

/** One rating, as the clinic's Opiniones page lists it. */
export interface RatedFeedbackItem {
  id: string;
  memberId: string;
  memberName: string;
  /** When the visit that triggered the request happened; null if that visit row is gone. */
  visitDate: string | null;
  rating: number;
  ratedAt: string;
  /** Sent on to the clinic's Google reviews (by the redirect or the link). */
  googleClicked: boolean;
  /** Sent on to the clinic's own form (ratings from before comments replaced it). */
  formClicked: boolean;
  /** What the customer wrote on the page; null when they wrote nothing. */
  comment: string | null;
}

export const FEEDBACK_PAGE_SIZE = 25;

/** Whether the clinic's Opiniones page has a reason to be in its menu. */
export interface ReviewFeedbackStatus {
  /** The rating page is on now. */
  ratingPageEnabled: boolean;
  /** It is on, or was at some point: its ratings stay reachable after it is switched off. */
  everEnabled: boolean;
}

/**
 * The review request's rating page behind its public link, and the clinic's list of what came
 * back. Every public call looks the link up the same way: an unknown token, or one whose clinic
 * is no longer active, is a 404.
 */
export class ReviewFeedbackService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly now: () => Date = () => new Date()
  ) {}

  async view(token: string): Promise<RatingPageView> {
    const feedback = await this.find(token);
    const { clinic } = feedback;

    return {
      clinic: {
        name: clinic.name,
        logoUrl: clinic.template?.logoUrl ?? null,
        color: clinic.template?.hexBackgroundColor ?? null
      },
      outcome:
        feedback.rating === null
          ? null
          : ratingOutcome(feedback.rating, linksOf(feedback.clinic), feedback.comment)
    };
  }

  /**
   * Saves the stars, which is what stops any further request to the member. A second call on the
   * same link (the customer changed their mind before the redirect) replaces the stars but keeps
   * the first rating time.
   */
  async rate(token: string, rating: number): Promise<RatingOutcome> {
    const feedback = await this.find(token);
    const now = this.now();

    await this.prisma.$transaction([
      this.prisma.reviewFeedback.update({ where: { id: feedback.id }, data: { rating } }),
      this.prisma.reviewFeedback.updateMany({
        where: { id: feedback.id, ratedAt: null },
        data: { ratedAt: now }
      })
    ]);

    return ratingOutcome(rating, linksOf(feedback.clinic), feedback.comment);
  }

  /**
   * Saves what the customer wrote under their stars. Only a rated link below a perfect rating
   * asks for one; saving again replaces it, and an empty text clears it.
   */
  async comment(token: string, text: string): Promise<RatingOutcome> {
    const feedback = await this.find(token);

    if (feedback.rating === null) {
      throw new ReviewFeedbackValidationError("Elige primero tus estrellas");
    }
    if (feedback.rating >= GOOGLE_MIN_RATING) {
      throw new ReviewFeedbackValidationError("Esta valoración no lleva comentario");
    }

    const comment = normalizeComment(text);

    await this.prisma.reviewFeedback.update({
      where: { id: feedback.id },
      data: { comment, commentedAt: comment === null ? null : this.now() }
    });

    return ratingOutcome(feedback.rating, linksOf(feedback.clinic), comment);
  }

  /** Records, the first time only, that the page sent the customer on to Google or the form. */
  async click(token: string, target: FeedbackClickTarget): Promise<void> {
    const { id } = await this.find(token);
    const now = this.now();

    await (target === "GOOGLE"
      ? this.prisma.reviewFeedback.updateMany({
          where: { id, googleClickedAt: null },
          data: { googleClickedAt: now }
        })
      : this.prisma.reviewFeedback.updateMany({
          where: { id, formClickedAt: null },
          data: { formClickedAt: now }
        }));
  }

  /**
   * Read only, unlike the settings read: a clinic without a settings row must not get one just
   * because its dashboard was opened (the admin automation report counts those as on defaults).
   */
  async status(clinicId: string): Promise<ReviewFeedbackStatus> {
    const settings = await this.prisma.clinicNotificationSettings.findUnique({
      where: { clinicId },
      select: { ratingPageEnabled: true, ratingPageEnabledAt: true }
    });
    const ratingPageEnabled = settings?.ratingPageEnabled ?? false;

    return {
      ratingPageEnabled,
      everEnabled: ratingPageEnabled || Boolean(settings?.ratingPageEnabledAt)
    };
  }

  /** The clinic's ratings, newest first. Links never opened or never rated are not listed. */
  async listRated(
    clinicId: string,
    cursor?: string
  ): Promise<{ items: RatedFeedbackItem[]; nextCursor: string | null }> {
    const rows = await this.prisma.reviewFeedback.findMany({
      where: { clinicId, rating: { not: null }, ratedAt: { not: null }, ...REAL_VISIT_MEMBER },
      orderBy: [{ ratedAt: "desc" }, { id: "desc" }],
      take: FEEDBACK_PAGE_SIZE + 1,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      select: {
        id: true,
        memberId: true,
        rating: true,
        ratedAt: true,
        createdAt: true,
        googleClickedAt: true,
        formClickedAt: true,
        comment: true,
        member: { select: { name: true } },
        visit: { select: { occurredAt: true } }
      }
    });
    const page = rows.slice(0, FEEDBACK_PAGE_SIZE);

    return {
      items: page.map((row) => ({
        id: row.id,
        memberId: row.memberId,
        memberName: row.member.name,
        visitDate: row.visit?.occurredAt.toISOString() ?? null,
        // Both are set together and the query keeps only rated rows; the fallbacks are for types.
        rating: row.rating ?? 0,
        ratedAt: (row.ratedAt ?? row.createdAt).toISOString(),
        googleClicked: row.googleClickedAt !== null,
        formClicked: row.formClickedAt !== null,
        comment: row.comment
      })),
      nextCursor: rows.length > FEEDBACK_PAGE_SIZE ? page[page.length - 1].id : null
    };
  }

  private async find(token: string) {
    const feedback = await this.prisma.reviewFeedback.findUnique({
      where: { token },
      select: {
        id: true,
        rating: true,
        comment: true,
        clinic: {
          select: {
            name: true,
            isActive: true,
            template: { select: { logoUrl: true, hexBackgroundColor: true } },
            notificationSettings: { select: { googleReviewUrl: true } }
          }
        }
      }
    });

    if (!feedback || !feedback.clinic.isActive) throw new ReviewFeedbackNotFoundError();

    return feedback;
  }
}

const linksOf = (clinic: { notificationSettings: { googleReviewUrl: string | null } | null }) => ({
  googleReviewUrl: clinic.notificationSettings?.googleReviewUrl ?? null
});
