import { Router } from "express";
import { z } from "zod";

import {
  ReviewFeedbackNotFoundError,
  ReviewFeedbackValidationError
} from "../../common/errors/review-feedback.errors";
import { asyncHandler } from "../../common/middleware/async-handler";
import { createFixedWindowLimiter } from "../../common/middleware/rate-limit";
import { createRequireEdge } from "../../common/middleware/require-edge";
import { clientIp } from "../../common/utils/client-ip";
import { config } from "../../config/env";
import {
  MAX_COMMENT_LENGTH,
  MAX_RATING,
  MIN_RATING,
  isFeedbackToken
} from "../../modules/review-feedback/review-feedback";
import type {
  FeedbackClickTarget,
  ReviewFeedbackService
} from "../../modules/review-feedback/review-feedback.service";

export interface ReviewFeedbackRouterDeps {
  feedback: Pick<ReviewFeedbackService, "view" | "rate" | "comment" | "click">;
}

const ratingSchema = z.object({ rating: z.number().int().min(MIN_RATING).max(MAX_RATING) });
const commentSchema = z.object({ comment: z.string().max(MAX_COMMENT_LENGTH) });

/** The token from the path, refused before any query when it is not one we could have made. */
const tokenOf = (value: string): string => {
  if (!isFeedbackToken(value)) throw new ReviewFeedbackNotFoundError();

  return value;
};

const clickTarget = (value: string): FeedbackClickTarget | null =>
  value === "google" ? "GOOGLE" : value === "form" ? "FORM" : null;

/**
 * The review request's public rating page (/opina/<token> on the frontend). No login: the link
 * is the key, and it opens one member's one request. The read is what the page renders on the
 * server. The writes come from the customer's browser, so they must pass the edge and are
 * limited per address and link, like the public sign-up.
 */
export const createReviewFeedbackRouter = (deps: ReviewFeedbackRouterDeps): Router => {
  const router = Router();
  const requireEdge = createRequireEdge(config.EDGE_SHARED_SECRET);
  // A customer changing their mind a few times is fine; a script hammering one link is not.
  const limiter = createFixedWindowLimiter({
    limit: 30,
    windowMs: 10 * 60 * 1000,
    key: (req) => `${clientIp(req)}:${String(req.params.token)}`
  });

  router.get(
    "/review-feedback/:token",
    asyncHandler(async (req, res) => {
      res.setHeader("Cache-Control", "no-store");
      res.json(await deps.feedback.view(tokenOf(req.params.token)));
    })
  );

  router.post(
    "/review-feedback/:token/rating",
    requireEdge,
    limiter,
    asyncHandler(async (req, res) => {
      const parsed = ratingSchema.safeParse(req.body);

      if (!parsed.success) {
        throw new ReviewFeedbackValidationError(`Elige de ${MIN_RATING} a ${MAX_RATING} estrellas`);
      }

      res.json(await deps.feedback.rate(tokenOf(req.params.token), parsed.data.rating));
    })
  );

  router.post(
    "/review-feedback/:token/comment",
    requireEdge,
    limiter,
    asyncHandler(async (req, res) => {
      const parsed = commentSchema.safeParse(req.body);

      if (!parsed.success) {
        throw new ReviewFeedbackValidationError(
          `Escribe un comentario de hasta ${MAX_COMMENT_LENGTH} caracteres`
        );
      }

      res.json(await deps.feedback.comment(tokenOf(req.params.token), parsed.data.comment));
    })
  );

  // Body-less on purpose: the page sends it with navigator.sendBeacon as it leaves for Google or
  // the form, and a request without a JSON body needs no CORS preflight to get out in time.
  router.post(
    "/review-feedback/:token/click/:target",
    requireEdge,
    limiter,
    asyncHandler(async (req, res) => {
      const target = clickTarget(req.params.target);

      if (!target) throw new ReviewFeedbackNotFoundError();

      await deps.feedback.click(tokenOf(req.params.token), target);
      res.status(204).send();
    })
  );

  return router;
};
