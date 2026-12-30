import type { BillingInterval } from "@prisma/client";
import Stripe from "stripe";

import type { BillingSettings } from "./billing.config";
import {
  BillingEventUnreadableError,
  BillingSignatureError,
  IntervalMismatchError,
  PortalNotConfiguredError
} from "./billing.errors";
import type { BillingGateway } from "./billing.gateway";
import type {
  BillingEvent,
  CreateCheckoutInput,
  CreatePortalInput,
  GlobalPrices,
  PaidInvoice,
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
  prices: { retrieve(id: string): Promise<unknown> };
  invoices: {
    list(params: Stripe.InvoiceListParams): Promise<{ data: unknown[]; has_more: boolean }>;
  };
  subscriptions: {
    retrieve(id: string): Promise<unknown>;
    update(id: string, params: Stripe.SubscriptionUpdateParams): Promise<unknown>;
  };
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

const STRIPE_INTERVAL: Record<BillingInterval, "month" | "year"> = { MONTH: "month", YEAR: "year" };

/** Every amount is EUR cents. */
const CURRENCY = "eur";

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

const firstOf = (value: unknown): Raw => {
  const data = isRaw(value) && Array.isArray(value.data) ? value.data : [];

  return isRaw(data[0]) ? data[0] : {};
};

/**
 * The IVA on an invoice. Newer API versions list it in `total_taxes`, older ones in a flat `tax`,
 * so both are read and the first that is present wins.
 */
const invoiceTaxCents = (invoice: Raw): number => {
  if (Array.isArray(invoice.total_taxes)) {
    return invoice.total_taxes.reduce<number>(
      (sum, tax) => sum + (isRaw(tax) && typeof tax.amount === "number" ? tax.amount : 0),
      0
    );
  }

  return typeof invoice.tax === "number" ? invoice.tax : 0;
};

/**
 * A paid invoice as Voone records it, or null when nothing was paid: a zero-amount invoice (a
 * trial, a full credit) is not a payment. The billing period is the subscription line's own period
 * when Stripe gives it, else the invoice's.
 */
export const toPaidInvoice = (value: unknown): PaidInvoice | null => {
  if (!isRaw(value)) return null;

  const amountPaidCents = value.amount_paid;

  if (typeof amountPaidCents !== "number" || amountPaidCents <= 0) return null;

  const invoiceId = text(value.id);
  const transitions = isRaw(value.status_transitions) ? value.status_transitions : {};
  const paidAt = seconds(transitions.paid_at) ?? seconds(value.created);

  if (!invoiceId || !paidAt) throw new Error("Stripe devolvió una factura pagada ilegible.");

  const linePeriod = firstOf(value.lines).period;
  const period = isRaw(linePeriod) ? linePeriod : {};

  return {
    invoiceId,
    number: text(value.number) ?? null,
    amountPaidCents,
    taxCents: invoiceTaxCents(value),
    currency: text(value.currency) ?? CURRENCY,
    paidAt,
    periodStart: seconds(period.start) ?? seconds(value.period_start),
    periodEnd: seconds(period.end) ?? seconds(value.period_end),
    hostedInvoiceUrl: text(value.hosted_invoice_url) ?? null
  };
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
    // Only a clinic with its own amount needs the product; the rest are sent exactly as before.
    const price: Stripe.Checkout.SessionCreateParams.LineItem =
      input.customAmountCents === undefined
        ? { price: this.settings.prices[input.interval] }
        : {
            price_data: {
              currency: CURRENCY,
              product: (await this.globalPrice(input.interval)).productId,
              unit_amount: input.customAmountCents,
              recurring: { interval: STRIPE_INTERVAL[input.interval] }
            }
          };
    const session = await this.api.checkout.sessions.create({
      mode: "subscription",
      // Card first: it confirms in seconds, so the programme can start. SEPA is added later by
      // the clinic in the customer portal.
      allowed_payment_method_types: ["card"],
      line_items: [
        {
          ...price,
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
      // Euros only. Left on, Stripe shows a visitor from another country the price converted into
      // their own currency, with a conversion fee on top, which is not what a Spanish clinic is quoted.
      adaptive_pricing: { enabled: false },
      locale: "es",
      success_url: input.successUrl,
      cancel_url: input.cancelUrl
    });

    if (!session.url) throw new Error("Stripe creó la sesión de pago sin URL.");

    return { url: session.url };
  }

  async createPortalSession(input: CreatePortalInput): Promise<{ url: string }> {
    // A clinic on its own price must not switch plan: that would drop it onto a standard price.
    const configuration = input.allowPlanSwitch
      ? this.settings.portalConfigurationId
      : this.settings.portalConfigurationCustomId;

    if (!input.allowPlanSwitch && !configuration) throw new PortalNotConfiguredError();

    const session = await this.api.billingPortal.sessions.create({
      customer: input.customerId,
      return_url: input.returnUrl,
      // Explicit, so the portal always has the options Voone chose and never the account default.
      ...(configuration ? { configuration } : {})
    });

    return { url: session.url };
  }

  async getSubscription(subscriptionId: string): Promise<SubscriptionSnapshot> {
    return toSubscriptionSnapshot(await this.api.subscriptions.retrieve(subscriptionId));
  }

  async listPaidInvoices(
    customerId: string
  ): Promise<Array<PaidInvoice & { subscriptionId: string | null }>> {
    const found: Array<PaidInvoice & { subscriptionId: string | null }> = [];
    let startingAfter: string | undefined;

    for (;;) {
      const page = await this.api.invoices.list({
        customer: customerId,
        status: "paid",
        limit: 100,
        ...(startingAfter ? { starting_after: startingAfter } : {})
      });

      for (const raw of page.data) {
        const invoice = toPaidInvoice(raw);

        if (invoice) {
          found.push({
            ...invoice,
            subscriptionId: isRaw(raw) ? invoiceSubscriptionId(raw) : null
          });
        }
      }

      const last = page.data[page.data.length - 1];
      const lastId = isRaw(last) ? text(last.id) : undefined;

      if (!page.has_more || !lastId) return found;

      startingAfter = lastId;
    }
  }

  /** Not cached here: the service decides how long a price may be remembered. */
  async getGlobalPrices(): Promise<GlobalPrices> {
    const [month, year] = await Promise.all([this.globalPrice("MONTH"), this.globalPrice("YEAR")]);

    return {
      productId: month.productId,
      amountCents: { MONTH: month.amountCents, YEAR: year.amountCents }
    };
  }

  async updateSubscriptionPrice(input: {
    subscriptionId: string;
    interval: BillingInterval;
    amountCents: number | null;
  }): Promise<void> {
    const subscription = await this.api.subscriptions.retrieve(input.subscriptionId);
    const item = isRaw(subscription) ? firstOf(subscription.items) : {};
    const itemId = text(item.id);

    if (!itemId)
      throw new Error("Stripe devolvió una suscripción sin ningún elemento que cambiar.");

    // A price on another interval restarts the cycle and invoices now, whatever the proration
    // setting says. The stored interval can lag a portal plan switch, so the live one decides.
    const liveInterval =
      isRaw(item.price) && isRaw(item.price.recurring) ? item.price.recurring.interval : undefined;

    if (liveInterval !== STRIPE_INTERVAL[input.interval]) throw new IntervalMismatchError();

    const price: Stripe.SubscriptionUpdateParams.Item =
      input.amountCents === null
        ? { price: this.settings.prices[input.interval] }
        : {
            price_data: {
              currency: CURRENCY,
              product: (await this.globalPrice(input.interval)).productId,
              unit_amount: input.amountCents,
              recurring: { interval: STRIPE_INTERVAL[input.interval] }
            }
          };

    await this.api.subscriptions.update(input.subscriptionId, {
      items: [{ id: itemId, ...price, tax_rates: [this.settings.taxRateId] }],
      // Nothing is credited or charged now: the new amount starts at the next renewal.
      proration_behavior: "none"
    });
  }

  private async globalPrice(
    interval: BillingInterval
  ): Promise<{ productId: string; amountCents: number }> {
    const price = await this.api.prices.retrieve(this.settings.prices[interval]);
    const productId = isRaw(price) ? idOf(price.product) : undefined;
    const amountCents = isRaw(price) ? price.unit_amount : undefined;

    if (!productId || typeof amountCents !== "number") {
      throw new Error("Stripe devolvió un precio sin producto o sin importe fijo.");
    }

    return { productId, amountCents };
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

        const subscriptionId = invoiceSubscriptionId(raw);

        if (event.type === "invoice.payment_failed") {
          return { ...base, type: event.type, customerId, subscriptionId };
        }

        return {
          ...base,
          type: event.type,
          customerId,
          subscriptionId,
          invoice: toPaidInvoice(raw)
        };
      }

      default:
        return { ...base, type: "ignored", stripeType: event.type };
    }
  }
}
