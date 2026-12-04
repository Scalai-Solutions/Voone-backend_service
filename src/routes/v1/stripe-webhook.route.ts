import express, { Router } from "express";

import { asyncHandler } from "../../common/middleware/async-handler";
import type { BillingEventService } from "../../modules/billing/billing-event.service";
import { Prisma } from "@prisma/client";

import {
  BillingEventUnreadableError,
  BillingSignatureError
} from "../../modules/billing/billing.errors";
import type { BillingGateway } from "../../modules/billing/billing.gateway";

export interface StripeWebhookDeps {
  gateway: Pick<BillingGateway, "verifyWebhook">;
  events: Pick<BillingEventService, "apply">;
}

/**
 * Stripe's webhook: the only way a clinic's billing state changes.
 *
 * It needs the RAW body, because the signature is over the exact bytes Stripe sent and
 * express.json() would re-serialise them. app.ts therefore mounts this router BEFORE
 * express.json(); tests/billing/billing-wiring.test.ts holds that order in place. It has no staff
 * key, no edge guard and no rate limiter, as Stripe's own servers call it: the signature is the
 * authentication. A bad signature is 400; a transient failure while applying is 500, which makes
 * Stripe retry; everything else, duplicates, unrelated events and failures no retry can fix, is 200.
 */
/**
 * An error a retry cannot fix: a unique or foreign-key violation, a missing row, or Stripe saying
 * the object does not exist. Answering 500 would make Stripe retry for days and then disable the
 * endpoint, which loses every later event. Anything else (the database down, Stripe slow) is
 * transient and stays a 500.
 */
const isPermanent = (error: unknown): boolean => {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    return ["P2002", "P2003", "P2025"].includes(error.code);
  }

  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "resource_missing"
  );
};

export const createStripeWebhookRouter = ({ gateway, events }: StripeWebhookDeps): Router => {
  const router = Router();

  router.post(
    "/",
    express.raw({ type: "application/json", limit: "1mb" }),
    asyncHandler(async (req, res) => {
      // Not a Buffer means the content type was not JSON, so the body was never read as raw bytes.
      if (!Buffer.isBuffer(req.body)) throw new BillingSignatureError();

      let event;

      try {
        event = gateway.verifyWebhook(req.body, req.header("stripe-signature"));
      } catch (error) {
        if (!(error instanceof BillingEventUnreadableError)) throw error;

        console.error(
          "Stripe webhook: unreadable event acknowledged without applying it.",
          error.cause
        );
        res.status(200).json({ received: true, result: "unreadable" });

        return;
      }

      try {
        const result = await events.apply(event);

        res.status(200).json({ received: true, result });
      } catch (error) {
        if (!isPermanent(error)) throw error;

        console.error(
          `Stripe webhook: event ${event.id} cannot be applied and a retry would fail the same way.`,
          error
        );
        res.status(200).json({ received: true, result: "failed" });
      }
    })
  );

  return router;
};
