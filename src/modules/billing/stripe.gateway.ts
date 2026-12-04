import type { BillingInterval } from "@prisma/client";
import Stripe from "stripe";

import type { BillingSettings } from "./billing.config";
import { BillingEventUnreadableError, BillingSignatureError } from "./billing.errors";
import type { BillingGateway } from "./billing.gateway";
import type {
  BillingEvent,
  CreateCheckoutInput,
  CreatePortalInput,
  SubscriptionSnapshot
} from "./billing.types";

/** The few Stripe calls billing makes, so tests can hand in a fake instead of the SDK. */
export interface StripeApi {
  checkout: {
    // Typed with Stripe's own params, so a parameter the SDK drops fails the build, not a payment.
    sessions: {
      create(params: Stripe.Checkout.SessionCreateParams): Promise<{ url: string | null }>;
    };
  };
  billingPortal: {
    sessions: {
      create(params: Stripe.BillingPortal.SessionCreateParams): Promise<{ url: string }>;
    };
  };
  subscriptions: { retrieve(id: string): Promise<unknown> };
}

type Raw = Record<string, unknown>;

const isRaw = (value: unknown): value is Raw => typeof value === "object" && value !== null;

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

/** Stripe returns an id as a string, or the whole object when it is expanded. */
const idOf = (value: unknown): string | undefined =>
  text(value) ?? (isRaw(value) ? text(value.id) : undefined);

const seconds = (value: unknown): Date | null =>
  typeof value === "number" ? new Date(value * 1000) : null;

const STATE: Record<string, SubscriptionSnapshot["state"]> = {
  active: "ACTIVE",
  trialing: "ACTIVE",
  past_due: "PAST_DUE",
  // Retries exhausted. Treated as past due so the grace runs from the first failure and then
  // blocks; our Stripe settings leave a subscription past due rather than cancelling it.
  unpaid: "PAST_DUE",
  canceled: "CANCELED",
  incomplete_expired: "CANCELED",
  incomplete: "PENDING",
  paused: "PENDING"
};

const INTERVAL: Record<string, BillingInterval> = { month: "MONTH", year: "YEAR" };

/**
 * Stripe moved a subscription's period end onto its items in newer API versions, so both places
 * are read, and an invoice's subscription likewise.
 */
export const toSubscriptionSnapshot = (value: unknown): SubscriptionSnapshot => {
  if (!isRaw(value)) throw new Error("Stripe devolvió una suscripción ilegible.");

  const items = isRaw(value.items) && Array.isArray(value.items.data) ? value.items.data : [];
  const item = isRaw(items[0]) ? items[0] : {};
  const recurring = isRaw(item.price) && isRaw(item.price.recurring) ? item.price.recurring : {};
  const metadata = isRaw(value.metadata) ? value.metadata : {};
  const id = idOf(value);
  const customerId = idOf(value.customer);

  if (!id || !customerId) throw new Error("Stripe devolvió una suscripción sin id o sin cliente.");

  return {
    id,
    customerId,
    state: STATE[String(value.status)] ?? "PENDING",
    interval: INTERVAL[String(recurring.interval)] ?? null,
    currentPeriodEnd: seconds(value.current_period_end) ?? seconds(item.current_period_end),
    clinicId: text(metadata.clinicId)
  };
};

const invoiceSubscriptionId = (invoice: Raw): string | null => {
  const parent = isRaw(invoice.parent) ? invoice.parent : {};
  const details = isRaw(parent.subscription_details) ? parent.subscription_details : {};

  return idOf(invoice.subscription) ?? idOf(details.subscription) ?? null;
};

export class StripeGateway implements BillingGateway {
  private readonly webhooks: Stripe["webhooks"];

  constructor(
    private readonly settings: BillingSettings,
    private readonly api: StripeApi = new Stripe(settings.secretKey) as unknown as StripeApi
  ) {
    // Verifying a signature is local arithmetic: no network, whatever client the calls use.
    this.webhooks = new Stripe(settings.secretKey).webhooks;
  }

  async createCheckout(input: CreateCheckoutInput): Promise<{ url: string }> {
    const session = await this.api.checkout.sessions.create({
      mode: "subscription",
      // Card first: it confirms in seconds, so the programme can start. SEPA is added later by
      // the clinic in the customer portal.
      allowed_payment_method_types: ["card"],
      line_items: [
        {
          price: this.settings.prices[input.interval],
          quantity: 1,
          tax_rates: [this.settings.taxRateId]
        }
      ],
      billing_address_collection: "required",
      tax_id_collection: { enabled: true },
      name_collection: { business: { enabled: true, optional: false } },
      ...(input.customerId
        ? { customer: input.customerId }
        : input.customerEmail
          ? { customer_email: input.customerEmail }
          : {}),
      client_reference_id: input.clinicId,
      metadata: { clinicId: input.clinicId, inviteId: input.inviteId },
      subscription_data: {
        metadata: { clinicId: input.clinicId },
        // On the subscription as well as on the line, so a plan switch in the portal keeps the IVA.
        default_tax_rates: [this.settings.taxRateId]
      },
      // The shortest Stripe allows. An abandoned session cannot be paid later, which keeps one
      // clinic from ending up with two subscriptions from two old tabs.
      expires_at: Math.floor(Date.now() / 1000) + 30 * 60,
      locale: "es",
      success_url: input.successUrl,
      cancel_url: input.cancelUrl
    });

    if (!session.url) throw new Error("Stripe creó la sesión de pago sin URL.");

    return { url: session.url };
  }

  async createPortalSession(input: CreatePortalInput): Promise<{ url: string }> {
    const session = await this.api.billingPortal.sessions.create({
      customer: input.customerId,
      return_url: input.returnUrl,
      // Explicit, so the portal always has the options Voone chose and never the account default.
      ...(this.settings.portalConfigurationId
        ? { configuration: this.settings.portalConfigurationId }
        : {})
    });

    return { url: session.url };
  }

  async getSubscription(subscriptionId: string): Promise<SubscriptionSnapshot> {
    return toSubscriptionSnapshot(await this.api.subscriptions.retrieve(subscriptionId));
  }

  verifyWebhook(rawBody: Buffer, signature: string | undefined): BillingEvent {
    if (!signature) throw new BillingSignatureError();

    let event: Stripe.Event;

    try {
      event = this.webhooks.constructEvent(rawBody, signature, this.settings.webhookSecret);
    } catch (error) {
      throw new BillingSignatureError(error);
    }

    try {
      return this.normalise(event);
    } catch (error) {
      throw new BillingEventUnreadableError(error);
    }
  }

  private normalise(event: Stripe.Event): BillingEvent {
    const base = { id: event.id, createdAt: new Date(event.created * 1000) };
    const object: unknown = event.data.object;
    const raw = isRaw(object) ? object : {};

    switch (event.type) {
      case "checkout.session.completed": {
        const metadata = isRaw(raw.metadata) ? raw.metadata : {};
        const clinicId = text(raw.client_reference_id) ?? text(metadata.clinicId);
        const customerId = idOf(raw.customer);
        const subscriptionId = idOf(raw.subscription);

        if (raw.mode !== "subscription" || !clinicId || !customerId || !subscriptionId) {
          return { ...base, type: "ignored", stripeType: event.type };
        }

        return {
          ...base,
          type: "checkout.completed",
          clinicId,
          inviteId: text(metadata.inviteId),
          customerId,
          subscriptionId
        };
      }

      case "customer.subscription.updated":
        return { ...base, type: "subscription.updated", subscription: toSubscriptionSnapshot(raw) };

      case "customer.subscription.deleted":
        return { ...base, type: "subscription.deleted", subscription: toSubscriptionSnapshot(raw) };

      case "invoice.paid":
      case "invoice.payment_failed": {
        const customerId = idOf(raw.customer);

        if (!customerId) return { ...base, type: "ignored", stripeType: event.type };

        return {
          ...base,
          type: event.type,
          customerId,
          subscriptionId: invoiceSubscriptionId(raw)
        };
      }

      default:
        return { ...base, type: "ignored", stripeType: event.type };
    }
  }
}
