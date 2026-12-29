import type { BillingInterval } from "@prisma/client";

import type {
  BillingEvent,
  CreateCheckoutInput,
  CreatePortalInput,
  GlobalPrices,
  PaidInvoice,
  SubscriptionSnapshot
} from "./billing.types";

/**
 * Stripe, behind a port. The real implementation is `StripeGateway`; tests use a fake and never
 * call Stripe. Everything crossing this boundary is already Voone's own shape.
 */
export interface BillingGateway {
  createCheckout(input: CreateCheckoutInput): Promise<{ url: string }>;
  createPortalSession(input: CreatePortalInput): Promise<{ url: string }>;
  getSubscription(subscriptionId: string): Promise<SubscriptionSnapshot>;
  /** Every paid invoice of a customer with an amount paid above zero, newest first. */
  listPaidInvoices(
    customerId: string
  ): Promise<Array<PaidInvoice & { subscriptionId: string | null }>>;
  /** The standard monthly and yearly amounts and their product, read live from Stripe. */
  getGlobalPrices(): Promise<GlobalPrices>;
  /** Moves a live subscription to a custom amount, or back to the standard price with null. No proration. */
  updateSubscriptionPrice(input: {
    subscriptionId: string;
    interval: BillingInterval;
    amountCents: number | null;
  }): Promise<void>;
  /** Throws BillingSignatureError unless the signature matches the exact raw bytes received. */
  verifyWebhook(rawBody: Buffer, signature: string | undefined): BillingEvent;
}
