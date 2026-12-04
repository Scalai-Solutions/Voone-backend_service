import express, { Router } from "express";

import { asyncHandler } from "../../common/middleware/async-handler";
import type { BillingEventService } from "../../modules/billing/billing-event.service";
import { BillingSignatureError } from "../../modules/billing/billing.errors";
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
 * authentication. A bad signature is 400; a failure while applying is 500, which makes Stripe
 * retry; everything else, duplicates and unrelated events included, is 200.
 */
export const createStripeWebhookRouter = ({ gateway, events }: StripeWebhookDeps): Router => {
  const router = Router();

  router.post(
    "/",
    express.raw({ type: "application/json", limit: "1mb" }),
    asyncHandler(async (req, res) => {
      // Not a Buffer means the content type was not JSON, so the body was never read as raw bytes.
      if (!Buffer.isBuffer(req.body)) throw new BillingSignatureError();

      const event = gateway.verifyWebhook(req.body, req.header("stripe-signature"));
      const result = await events.apply(event);

      res.status(200).json({ received: true, result });
    })
  );

  return router;
};
