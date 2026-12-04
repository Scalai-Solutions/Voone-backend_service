import type {
  BillingEvent,
  CreateCheckoutInput,
  CreatePortalInput,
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
  /** Throws BillingSignatureError unless the signature matches the exact raw bytes received. */
  verifyWebhook(rawBody: Buffer, signature: string | undefined): BillingEvent;
}
