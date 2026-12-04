import cors from "cors";
import express, { RequestHandler } from "express";
import path from "node:path";

import { errorHandler } from "./common/middleware/error-handler";
import { config } from "./config/env";
import { v1Router } from "./routes/v1";
import { billing } from "./routes/v1/billing.module";
import { createStripeWebhookRouter } from "./routes/v1/stripe-webhook.route";

export const buildApp = () => {
  const app = express();

  // Stripe signs the exact bytes it sends, so its webhook must be mounted before express.json()
  // re-serialises them. Not mounted at all when billing is off. See stripe-webhook.route.ts.
  if (billing) {
    app.use(
      "/api/v1/webhooks/stripe",
      createStripeWebhookRouter({ gateway: billing.gateway, events: billing.events })
    );
  }

  app.use(express.json());
  app.use(
    cors({
      origin: config.FRONTEND_URL
    })
  );

  app.use(express.static(path.resolve(process.cwd(), "public")));
  app.use("/api/v1", v1Router);

  const notFoundHandler: RequestHandler = (_req, res) => {
    res.status(404).json({ message: "Not found" });
  };

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
};
