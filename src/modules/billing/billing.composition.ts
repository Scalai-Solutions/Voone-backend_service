import type { PrismaClient } from "@prisma/client";

import type { BillingSettings } from "./billing.config";
import { BillingEventService } from "./billing-event.service";
import type { BillingGateway } from "./billing.gateway";
import { PrismaBillingGuard } from "./billing.guard";
import { BillingService } from "./billing.service";
import { StripeGateway } from "./stripe.gateway";

export interface BillingModule {
  gateway: BillingGateway;
  guard: PrismaBillingGuard;
  service: BillingService;
  events: BillingEventService;
}

/**
 * Null when billing is off. Callers then pass no guard to the services that enforce, mount no
 * webhook, and answer 503 on the routes that need Stripe, so a deploy without the Stripe variables
 * behaves exactly as it did before billing existed.
 */
export const buildBilling = (
  settings: BillingSettings | null,
  prisma: PrismaClient,
  frontendUrl: string
): BillingModule | null => {
  if (!settings) return null;

  const gateway = new StripeGateway(settings);
  const guard = new PrismaBillingGuard(prisma);

  return {
    gateway,
    guard,
    service: new BillingService(prisma, gateway, guard, { frontendUrl }),
    events: new BillingEventService(prisma, gateway)
  };
};
