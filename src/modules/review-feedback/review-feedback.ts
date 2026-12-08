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

/** Stars from here up go on to the clinic's Google reviews; below, to the clinic's own form. */
export const GOOGLE_MIN_RATING = 4;

export const MIN_RATING = 1;
export const MAX_RATING = 5;

export type FeedbackDestination = "GOOGLE" | "FORM" | "NONE";

export interface FeedbackLinks {
  googleReviewUrl: string | null;
  googleFormUrl: string | null;
}

export interface RatingOutcome {
  rating: number;
  /** Where the page sends the customer after the progress bar. */
  destination: FeedbackDestination;
  /** That destination's link; null (destination NONE) when the clinic has none set. */
  url: string | null;
  /**
   * The clinic's Google link, offered to every rating. Google's policy forbids asking only
   * satisfied customers for reviews, so 1-3 stars keep a way to Google too.
   */
  googleUrl: string | null;
}

export const ratingOutcome = (rating: number, links: FeedbackLinks): RatingOutcome => {
  const url = rating >= GOOGLE_MIN_RATING ? links.googleReviewUrl : links.googleFormUrl;

  return {
    rating,
    destination: url ? (rating >= GOOGLE_MIN_RATING ? "GOOGLE" : "FORM") : "NONE",
    url,
    googleUrl: links.googleReviewUrl
  };
};
