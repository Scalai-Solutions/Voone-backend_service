import type { BillingInterval, BillingStatus } from "@prisma/client";

/** What Stripe says about a subscription, reduced to what Voone stores. */
export interface SubscriptionSnapshot {
  id: string;
  customerId: string;
  /** PENDING: Stripe has not settled it (incomplete, paused). Nothing is stored for it. */
  state: BillingStatus | "PENDING";
  interval: BillingInterval | null;
  currentPeriodEnd: Date | null;
  /** The clinic id Voone put in the subscription's metadata at checkout. */
  clinicId?: string;
}

interface EventBase {
  /** Stripe's event id, the key that makes redelivery a no-op. */
  id: string;
  /** When Stripe created the event, which orders events that arrive out of order. */
  createdAt: Date;
}

/** Stripe's events, normalised, so nothing outside the adapter knows Stripe's object shapes. */
export type BillingEvent =
  | (EventBase & {
      type: "checkout.completed";
      clinicId: string;
      inviteId?: string;
      customerId: string;
      subscriptionId: string;
    })
  | (EventBase & { type: "subscription.updated"; subscription: SubscriptionSnapshot })
  | (EventBase & { type: "subscription.deleted"; subscription: SubscriptionSnapshot })
  | (EventBase & {
      type: "invoice.paid" | "invoice.payment_failed";
      customerId: string;
      subscriptionId: string | null;
    })
  /** Any other event type: stored so a redelivery is a no-op, and otherwise ignored. */
  | (EventBase & { type: "ignored"; stripeType: string });

export interface CreateCheckoutInput {
  clinicId: string;
  inviteId: string;
  interval: BillingInterval;
  /** The clinic's existing Stripe customer, so a clinic that cancelled and returns keeps one. */
  customerId?: string;
  /** Used only when there is no customer yet. */
  customerEmail?: string;
  successUrl: string;
  cancelUrl: string;
}

export interface CreatePortalInput {
  customerId: string;
  returnUrl: string;
}
