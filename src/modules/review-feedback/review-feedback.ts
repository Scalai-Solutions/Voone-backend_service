import { randomBytes } from "node:crypto";

/**
 * The review request's rating page: the member's link, and where their stars send them.
 * Pure, so the trigger, the public routes and the tests share one definition.
 */

/** The page's path on the frontend: /opina/<token>. */
export const RATING_PAGE_PATH = "/opina";

/** 9 random bytes as 12 URL-safe characters: ~72 bits, short enough for a wallet message. */
export const newFeedbackToken = (): string => randomBytes(9).toString("base64url");

/** Only what newFeedbackToken makes is looked up; anything else is simply not found. */
export const isFeedbackToken = (value: string): boolean => /^[A-Za-z0-9_-]{12}$/.test(value);

export const feedbackLink = (frontendUrl: string, token: string): string =>
  `${frontendUrl.replace(/\/+$/, "")}${RATING_PAGE_PATH}/${token}`;

/**
 * Only a perfect rating is asked to go on to the clinic's Google reviews, and only by a button
 * the customer presses: the page never moves on by itself. Below it, the page asks for a comment
 * that stays in Voone for the clinic, with a quiet link to Google too.
 */
export const GOOGLE_MIN_RATING = 5;

export const MIN_RATING = 1;
export const MAX_RATING = 5;

/** Longest comment kept, in characters. */
export const MAX_COMMENT_LENGTH = 2000;

/**
 * "GOOGLE": the page asks for a Google review with a prominent button. "NONE": it does not
 * (fewer stars, or the clinic has no Google link). "FORM" is no longer produced: comments
 * replaced the clinic's own form; the value stays in the type for a page still open on it.
 */
export type FeedbackDestination = "GOOGLE" | "FORM" | "NONE";

export interface FeedbackLinks {
  googleReviewUrl: string | null;
}

export interface RatingOutcome {
  rating: number;
  destination: FeedbackDestination;
  /** The Google link for the prominent button; null unless destination is GOOGLE. */
  url: string | null;
  /**
   * The clinic's Google link, offered to every rating. Google's policy forbids asking only
   * satisfied customers for reviews, so 1-4 stars keep a (quiet) way to Google too.
   */
  googleUrl: string | null;
  /** Whether the page asks for a written comment: every rating below a perfect one. */
  asksComment: boolean;
  /** The comment already left on this link, shown again when it is reopened. */
  comment: string | null;
}

export const ratingOutcome = (
  rating: number,
  links: FeedbackLinks,
  comment: string | null = null
): RatingOutcome => {
  const google = rating >= GOOGLE_MIN_RATING && Boolean(links.googleReviewUrl);

  return {
    rating,
    destination: google ? "GOOGLE" : "NONE",
    url: google ? links.googleReviewUrl : null,
    googleUrl: links.googleReviewUrl,
    asksComment: rating < GOOGLE_MIN_RATING,
    comment
  };
};

/** The comment as stored: trimmed, line endings unified; null when nothing is left. */
export const normalizeComment = (text: string): string | null => {
  const value = text.replace(/\r\n?/g, "\n").trim();

  return value.length > 0 ? value : null;
};
