import Stripe from "stripe";
import { describe, expect, it } from "vitest";

import {
  BillingEventUnreadableError,
  BillingSignatureError,
  IntervalMismatchError,
  PortalNotConfiguredError
} from "../../src/modules/billing/billing.errors";
import { StripeGateway } from "../../src/modules/billing/stripe.gateway";
import type { BillingSettings } from "../../src/modules/billing/billing.config";

const SETTINGS: BillingSettings = {
  secretKey: "sk_test_x",
  webhookSecret: "whsec_test_secret",
  prices: { MONTH: "price_month", YEAR: "price_year" },
  taxRateId: "txr_iva21",
  portalConfigurationId: "bpc_portal",
  portalConfigurationCustomId: "bpc_custom"
};

const stripe = new Stripe(SETTINGS.secretKey);

/** A webhook exactly as Stripe sends it: the raw bytes plus a signature over those bytes. */
const signed = (event: object, secret = SETTINGS.webhookSecret) => {
  const payload = JSON.stringify(event);

  return {
    body: Buffer.from(payload),
    signature: stripe.webhooks.generateTestHeaderString({ payload, secret })
  };
};

const envelope = (type: string, object: object, id = "evt_1", created = 1_796_000_000) => ({
  id,
  object: "event",
  type,
  created,
  data: { object }
});

const gateway = () => new StripeGateway(SETTINGS, {} as never);

describe("StripeGateway.verifyWebhook", () => {
  it("refuses a signature made with another secret", () => {
    const { body, signature } = signed(envelope("invoice.paid", {}), "whsec_other");

    expect(() => gateway().verifyWebhook(body, signature)).toThrow(BillingSignatureError);
  });

  it("refuses a missing signature", () => {
    expect(() => gateway().verifyWebhook(Buffer.from("{}"), undefined)).toThrow(
      BillingSignatureError
    );
  });

  it("refuses a body changed after signing", () => {
    const { body, signature } = signed(envelope("invoice.paid", { customer: "cus_1" }));
    const tampered = Buffer.from(body.toString().replace("cus_1", "cus_2"));

    expect(() => gateway().verifyWebhook(tampered, signature)).toThrow(BillingSignatureError);
  });

  it("accepts a good signature and orders the event by Stripe's own clock", () => {
    const { body, signature } = signed(envelope("customer.created", {}, "evt_9", 1_796_000_123));

    expect(gateway().verifyWebhook(body, signature)).toEqual({
      id: "evt_9",
      type: "ignored",
      stripeType: "customer.created",
      createdAt: new Date(1_796_000_123 * 1000)
    });
  });
});

describe("StripeGateway unreadable events", () => {
  it("tells an event it cannot read apart from a forged one", () => {
    const { body, signature } = signed(envelope("customer.subscription.updated", { id: "sub_1" }));

    expect(() => gateway().verifyWebhook(body, signature)).toThrow(BillingEventUnreadableError);
  });
});

describe("StripeGateway event normalisation", () => {
  const verify = (event: object) => {
    const { body, signature } = signed(event);

    return gateway().verifyWebhook(body, signature);
  };

  it("reads a completed subscription checkout, with the clinic and invite Voone put in", () => {
    const event = verify(
      envelope("checkout.session.completed", {
        mode: "subscription",
        client_reference_id: "clinic-1",
        metadata: { clinicId: "clinic-1", inviteId: "invite-1" },
        customer: "cus_1",
        subscription: "sub_1"
      })
    );

    expect(event).toMatchObject({
      type: "checkout.completed",
      clinicId: "clinic-1",
      inviteId: "invite-1",
      customerId: "cus_1",
      subscriptionId: "sub_1"
    });
  });

  it("ignores a checkout that is not a subscription or carries no clinic", () => {
    expect(
      verify(envelope("checkout.session.completed", { mode: "payment", customer: "cus_1" })).type
    ).toBe("ignored");
    expect(
      verify(
        envelope("checkout.session.completed", {
          mode: "subscription",
          customer: "cus_1",
          subscription: "sub_1"
        })
      ).type
    ).toBe("ignored");
  });

  const subscription = (over: object = {}) => ({
    id: "sub_1",
    customer: "cus_1",
    status: "active",
    metadata: { clinicId: "clinic-1" },
    items: {
      data: [{ price: { recurring: { interval: "month" } }, current_period_end: 1_798_000_000 }]
    },
    ...over
  });

  it("reads a subscription whose period end is on its item (newer API shape)", () => {
    expect(verify(envelope("customer.subscription.updated", subscription()))).toMatchObject({
      type: "subscription.updated",
      subscription: {
        id: "sub_1",
        customerId: "cus_1",
        state: "ACTIVE",
        interval: "MONTH",
        currentPeriodEnd: new Date(1_798_000_000 * 1000),
        clinicId: "clinic-1"
      }
    });
  });

  it("reads a subscription whose period end is on the subscription (older API shape)", () => {
    const old = subscription({
      current_period_end: 1_799_000_000,
      items: { data: [{ price: { recurring: { interval: "year" } } }] }
    });

    expect(verify(envelope("customer.subscription.updated", old))).toMatchObject({
      subscription: { interval: "YEAR", currentPeriodEnd: new Date(1_799_000_000 * 1000) }
    });
  });

  it.each([
    ["active", "ACTIVE"],
    ["trialing", "ACTIVE"],
    ["past_due", "PAST_DUE"],
    ["unpaid", "PAST_DUE"],
    ["canceled", "CANCELED"],
    ["incomplete_expired", "CANCELED"],
    ["incomplete", "PENDING"],
    ["paused", "PENDING"]
  ])("maps Stripe's %s to %s", (status, state) => {
    const event = verify(envelope("customer.subscription.updated", subscription({ status })));

    expect(event).toMatchObject({ subscription: { state } });
  });

  it("reads a deleted subscription", () => {
    const event = verify(
      envelope("customer.subscription.deleted", subscription({ status: "canceled" }))
    );

    expect(event).toMatchObject({
      type: "subscription.deleted",
      subscription: { state: "CANCELED" }
    });
  });

  it("reads an invoice's subscription from either API shape", () => {
    const flat = verify(envelope("invoice.paid", { customer: "cus_1", subscription: "sub_1" }));
    const nested = verify(
      envelope("invoice.payment_failed", {
        customer: "cus_1",
        parent: { subscription_details: { subscription: "sub_2" } }
      })
    );

    expect(flat).toMatchObject({
      type: "invoice.paid",
      customerId: "cus_1",
      subscriptionId: "sub_1"
    });
    expect(nested).toMatchObject({
      type: "invoice.payment_failed",
      customerId: "cus_1",
      subscriptionId: "sub_2"
    });
  });
});

describe("StripeGateway.createCheckout", () => {
  const captured: { params?: Record<string, unknown> } = {};
  const client = {
    checkout: {
      sessions: {
        create: async (params: Record<string, unknown>) => {
          captured.params = params;

          return { url: "https://checkout.stripe.test/c/pay_1" };
        }
      }
    }
  };

  const input = {
    clinicId: "clinic-1",
    inviteId: "invite-1",
    interval: "YEAR" as const,
    customerEmail: "pagos@clinica.test",
    successUrl: "https://voone.es/pago/exito",
    cancelUrl: "https://voone.es/pago/cancelado"
  };

  it("asks Stripe for a card-only subscription at the right price with IVA", async () => {
    const result = await new StripeGateway(SETTINGS, client as never).createCheckout(input);

    expect(result).toEqual({ url: "https://checkout.stripe.test/c/pay_1" });
    expect(captured.params).toMatchObject({
      mode: "subscription",
      allowed_payment_method_types: ["card"],
      line_items: [{ price: "price_year", quantity: 1, tax_rates: ["txr_iva21"] }],
      billing_address_collection: "required",
      tax_id_collection: { enabled: true },
      customer_email: "pagos@clinica.test",
      client_reference_id: "clinic-1",
      metadata: { clinicId: "clinic-1", inviteId: "invite-1" },
      subscription_data: {
        metadata: { clinicId: "clinic-1" },
        // On the subscription as well as on the line, so a plan switch in the portal keeps the IVA.
        default_tax_rates: ["txr_iva21"]
      },
      success_url: "https://voone.es/pago/exito",
      cancel_url: "https://voone.es/pago/cancelado"
    });
  });

  it("charges in euros only: Stripe's currency conversion for foreign visitors is switched off", async () => {
    await new StripeGateway(SETTINGS, client as never).createCheckout(input);

    expect(captured.params).toMatchObject({ adaptive_pricing: { enabled: false } });
  });

  it("never sends the parameter the current Stripe SDK removed", async () => {
    await new StripeGateway(SETTINGS, client as never).createCheckout(input);

    expect(captured.params).not.toHaveProperty("payment_method_types");
  });

  it("lets the session expire after 30 minutes, so an abandoned one cannot be paid later", async () => {
    const before = Math.floor(Date.now() / 1000);

    await new StripeGateway(SETTINGS, client as never).createCheckout(input);

    const expires = captured.params?.expires_at as number;

    expect(expires).toBeGreaterThanOrEqual(before + 30 * 60);
    expect(expires).toBeLessThanOrEqual(before + 31 * 60);
  });

  it("checks out for the clinic's existing Stripe customer instead of making a second one", async () => {
    await new StripeGateway(SETTINGS, client as never).createCheckout({
      ...input,
      customerId: "cus_existing"
    });

    expect(captured.params).toMatchObject({ customer: "cus_existing" });
    expect(captured.params).not.toHaveProperty("customer_email");
  });

  it("uses the monthly price for a monthly checkout and omits an unknown email", async () => {
    await new StripeGateway(SETTINGS, client as never).createCheckout({
      ...input,
      interval: "MONTH",
      customerEmail: undefined
    });

    expect(captured.params?.line_items).toMatchObject([{ price: "price_month" }]);
    expect(captured.params).not.toHaveProperty("customer_email");
  });

  it("fails clearly when Stripe returns no URL", async () => {
    const empty = { checkout: { sessions: { create: async () => ({ url: null }) } } };

    await expect(new StripeGateway(SETTINGS, empty as never).createCheckout(input)).rejects.toThrow(
      /sin URL/
    );
  });
});

describe("StripeGateway.createPortalSession", () => {
  it("passes the portal configuration explicitly and returns to the dashboard", async () => {
    let params: Record<string, unknown> = {};
    const client = {
      billingPortal: {
        sessions: {
          create: async (p: Record<string, unknown>) => {
            params = p;

            return { url: "https://billing.stripe.test/p/session" };
          }
        }
      }
    };

    const result = await new StripeGateway(SETTINGS, client as never).createPortalSession({
      customerId: "cus_1",
      returnUrl: "https://voone.es/dashboard",
      allowPlanSwitch: true
    });

    expect(result.url).toBe("https://billing.stripe.test/p/session");
    expect(params).toEqual({
      customer: "cus_1",
      return_url: "https://voone.es/dashboard",
      configuration: "bpc_portal"
    });
  });
});

describe("StripeGateway.getSubscription", () => {
  it("normalises what Stripe returns", async () => {
    const client = {
      subscriptions: {
        retrieve: async () => ({
          id: "sub_1",
          customer: "cus_1",
          status: "past_due",
          metadata: { clinicId: "clinic-1" },
          items: {
            data: [
              { price: { recurring: { interval: "month" } }, current_period_end: 1_798_000_000 }
            ]
          }
        })
      }
    };

    await expect(
      new StripeGateway(SETTINGS, client as never).getSubscription("sub_1")
    ).resolves.toEqual({
      id: "sub_1",
      customerId: "cus_1",
      state: "PAST_DUE",
      interval: "MONTH",
      currentPeriodEnd: new Date(1_798_000_000 * 1000),
      clinicId: "clinic-1"
    });
  });
});

/** A StripeApi stand-in that records every call and answers from what a test put in `answers`. */
const recordingApi = (
  answers: {
    prices?: Record<string, unknown>;
    subscriptions?: Record<string, unknown>;
    invoicePages?: Array<{ data: unknown[]; has_more: boolean }>;
  } = {}
) => {
  const calls = {
    checkout: [] as Array<Record<string, unknown>>,
    portal: [] as Array<Record<string, unknown>>,
    priceRetrieves: [] as string[],
    subscriptionRetrieves: [] as string[],
    subscriptionUpdates: [] as Array<{ id: string; params: Record<string, unknown> }>,
    invoiceLists: [] as Array<Record<string, unknown>>
  };
  const pages = [...(answers.invoicePages ?? [])];
  const api = {
    checkout: {
      sessions: {
        create: async (params: Record<string, unknown>) => {
          calls.checkout.push(params);

          return { url: "https://checkout.stripe.test/c/pay_1" };
        }
      }
    },
    billingPortal: {
      sessions: {
        create: async (params: Record<string, unknown>) => {
          calls.portal.push(params);

          return { url: "https://billing.stripe.test/p/session" };
        }
      }
    },
    prices: {
      retrieve: async (id: string) => {
        calls.priceRetrieves.push(id);

        return answers.prices?.[id];
      }
    },
    subscriptions: {
      retrieve: async (id: string) => {
        calls.subscriptionRetrieves.push(id);

        return answers.subscriptions?.[id];
      },
      update: async (id: string, params: Record<string, unknown>) => {
        calls.subscriptionUpdates.push({ id, params });

        return {};
      }
    },
    invoices: {
      list: async (params: Record<string, unknown>) => {
        calls.invoiceLists.push(params);

        return pages.shift() ?? { data: [], has_more: false };
      }
    }
  };

  return { api, calls };
};

const GLOBAL_PRICES = {
  price_month: { id: "price_month", unit_amount: 4900, product: "prod_voone" },
  price_year: { id: "price_year", unit_amount: 49000, product: { id: "prod_voone" } }
};

const CHECKOUT_INPUT = {
  clinicId: "clinic-1",
  inviteId: "invite-1",
  interval: "MONTH" as const,
  customerEmail: "pagos@clinica.test",
  successUrl: "https://voone.es/pago/exito",
  cancelUrl: "https://voone.es/pago/cancelado"
};

describe("StripeGateway.createCheckout with a per-clinic amount", () => {
  it("checkout without a custom amount sends the global price id and no price_data", async () => {
    const { api, calls } = recordingApi({ prices: GLOBAL_PRICES });

    await new StripeGateway(SETTINGS, api as never).createCheckout(CHECKOUT_INPUT);

    expect(calls.checkout[0]?.line_items).toEqual([
      { price: "price_month", quantity: 1, tax_rates: ["txr_iva21"] }
    ]);
    expect(calls.priceRetrieves).toEqual([]);
  });

  it("checkout with a custom amount sends price_data on the global product", async () => {
    const { api, calls } = recordingApi({ prices: GLOBAL_PRICES });

    await new StripeGateway(SETTINGS, api as never).createCheckout({
      ...CHECKOUT_INPUT,
      customAmountCents: 3900
    });

    const [line] = calls.checkout[0]?.line_items as Array<Record<string, unknown>>;

    expect(line).toEqual({
      price_data: {
        currency: "eur",
        product: "prod_voone",
        unit_amount: 3900,
        recurring: { interval: "month" }
      },
      quantity: 1,
      tax_rates: ["txr_iva21"]
    });
    expect(line).not.toHaveProperty("price");
    expect(calls.checkout[0]).toMatchObject({
      mode: "subscription",
      subscription_data: {
        metadata: { clinicId: "clinic-1" },
        default_tax_rates: ["txr_iva21"]
      }
    });
  });

  it("uses a yearly interval for a yearly custom amount, reading an expanded product", async () => {
    const { api, calls } = recordingApi({ prices: GLOBAL_PRICES });

    await new StripeGateway(SETTINGS, api as never).createCheckout({
      ...CHECKOUT_INPUT,
      interval: "YEAR",
      customAmountCents: 39000
    });

    expect(calls.priceRetrieves).toEqual(["price_year"]);
    expect(calls.checkout[0]?.line_items).toMatchObject([
      { price_data: { product: "prod_voone", recurring: { interval: "year" } } }
    ]);
  });
});

describe("StripeGateway.createPortalSession choice of configuration", () => {
  const input = { customerId: "cus_1", returnUrl: "https://voone.es/dashboard" };

  it("portal uses the standard configuration when plan switching is allowed", async () => {
    const { api, calls } = recordingApi();

    await new StripeGateway(SETTINGS, api as never).createPortalSession({
      ...input,
      allowPlanSwitch: true
    });

    expect(calls.portal[0]).toMatchObject({ configuration: "bpc_portal" });
  });

  it("portal uses the custom configuration when plan switching is not allowed", async () => {
    const { api, calls } = recordingApi();

    await new StripeGateway(SETTINGS, api as never).createPortalSession({
      ...input,
      allowPlanSwitch: false
    });

    expect(calls.portal[0]).toEqual({
      customer: "cus_1",
      return_url: "https://voone.es/dashboard",
      configuration: "bpc_custom"
    });
  });

  it("portal throws PortalNotConfiguredError when plan switching is off and no custom configuration is set", async () => {
    const { api, calls } = recordingApi();
    const settings = { ...SETTINGS, portalConfigurationCustomId: undefined };

    await expect(
      new StripeGateway(settings, api as never).createPortalSession({
        ...input,
        allowPlanSwitch: false
      })
    ).rejects.toThrow(PortalNotConfiguredError);
    expect(calls.portal).toEqual([]);
  });
});

describe("StripeGateway invoice.paid details", () => {
  const verify = (event: object) => {
    const { body, signature } = signed(event);

    return gateway().verifyWebhook(body, signature);
  };

  const paid = (over: object = {}) => ({
    id: "in_1",
    number: "VOONE-0001",
    customer: "cus_1",
    subscription: "sub_1",
    amount_paid: 5929,
    total_taxes: [{ amount: 1029, tax_behavior: "exclusive" }],
    currency: "eur",
    status_transitions: { paid_at: 1_796_100_000 },
    period_start: 1_796_000_000,
    period_end: 1_798_600_000,
    hosted_invoice_url: "https://invoice.stripe.test/i/in_1",
    ...over
  });

  it("invoice.paid carries the invoice details", () => {
    expect(verify(envelope("invoice.paid", paid()))).toMatchObject({
      type: "invoice.paid",
      customerId: "cus_1",
      subscriptionId: "sub_1",
      invoice: {
        invoiceId: "in_1",
        number: "VOONE-0001",
        amountPaidCents: 5929,
        taxCents: 1029,
        currency: "eur",
        paidAt: new Date(1_796_100_000 * 1000),
        periodStart: new Date(1_796_000_000 * 1000),
        periodEnd: new Date(1_798_600_000 * 1000),
        hostedInvoiceUrl: "https://invoice.stripe.test/i/in_1"
      }
    });
  });

  it("reads tax from the older flat `tax` field and the period from the first line", () => {
    const old = paid({
      total_taxes: undefined,
      tax: 1029,
      period_start: undefined,
      period_end: undefined,
      lines: { data: [{ period: { start: 1_796_000_100, end: 1_798_600_100 } }] }
    });

    expect(verify(envelope("invoice.paid", old))).toMatchObject({
      invoice: {
        taxCents: 1029,
        periodStart: new Date(1_796_000_100 * 1000),
        periodEnd: new Date(1_798_600_100 * 1000)
      }
    });
  });

  it("sums several taxes and defaults a missing number, tax and url", () => {
    const bare = paid({
      number: undefined,
      total_taxes: [{ amount: 500 }, { amount: 29 }],
      hosted_invoice_url: undefined,
      period_start: undefined,
      period_end: undefined
    });

    expect(verify(envelope("invoice.paid", bare))).toMatchObject({
      invoice: {
        number: null,
        taxCents: 529,
        hostedInvoiceUrl: null,
        periodStart: null,
        periodEnd: null
      }
    });
    expect(
      verify(envelope("invoice.paid", paid({ total_taxes: null, tax: undefined })))
    ).toMatchObject({ invoice: { taxCents: 0 } });
  });

  it("invoice.paid with amount_paid 0 has invoice null", () => {
    expect(verify(envelope("invoice.paid", paid({ amount_paid: 0 })))).toMatchObject({
      type: "invoice.paid",
      customerId: "cus_1",
      invoice: null
    });
  });

  it("keeps the old minimal invoice.paid readable, with no invoice", () => {
    expect(verify(envelope("invoice.paid", { customer: "cus_1" }))).toMatchObject({
      type: "invoice.paid",
      invoice: null
    });
  });

  it("does not attach an invoice to a failed payment", () => {
    const event = verify(envelope("invoice.payment_failed", paid()));

    expect(event.type).toBe("invoice.payment_failed");
    expect(event).not.toHaveProperty("invoice");
  });
});

describe("StripeGateway.getGlobalPrices", () => {
  it("getGlobalPrices reads unit_amount and product of both prices", async () => {
    const { api, calls } = recordingApi({ prices: GLOBAL_PRICES });

    await expect(new StripeGateway(SETTINGS, api as never).getGlobalPrices()).resolves.toEqual({
      productId: "prod_voone",
      amountCents: { MONTH: 4900, YEAR: 49000 }
    });
    expect(calls.priceRetrieves.sort()).toEqual(["price_month", "price_year"]);
  });

  it("fails clearly when a global price has no fixed amount", async () => {
    const { api } = recordingApi({
      prices: { ...GLOBAL_PRICES, price_year: { id: "price_year", unit_amount: null } }
    });

    await expect(new StripeGateway(SETTINGS, api as never).getGlobalPrices()).rejects.toThrow(
      /precio/
    );
  });
});

describe("StripeGateway.updateSubscriptionPrice", () => {
  const live = (interval: unknown) => ({
    id: "sub_1",
    items: {
      data: [{ id: "si_1", price: interval === undefined ? {} : { recurring: { interval } } }]
    }
  });

  it("updateSubscriptionPrice with an amount sends price_data and proration_behavior none; with null sends the global price id", async () => {
    const { api, calls } = recordingApi({
      prices: GLOBAL_PRICES,
      subscriptions: {
        sub_m: { ...live("month"), id: "sub_m" },
        sub_y: { ...live("year"), id: "sub_y" }
      }
    });
    const gw = new StripeGateway(SETTINGS, api as never);

    await gw.updateSubscriptionPrice({
      subscriptionId: "sub_m",
      interval: "MONTH",
      amountCents: 3900
    });
    await gw.updateSubscriptionPrice({
      subscriptionId: "sub_y",
      interval: "YEAR",
      amountCents: null
    });

    expect(calls.subscriptionRetrieves).toEqual(["sub_m", "sub_y"]);
    expect(calls.subscriptionUpdates).toEqual([
      {
        id: "sub_m",
        params: {
          items: [
            {
              id: "si_1",
              price_data: {
                currency: "eur",
                product: "prod_voone",
                unit_amount: 3900,
                recurring: { interval: "month" }
              },
              tax_rates: ["txr_iva21"]
            }
          ],
          proration_behavior: "none"
        }
      },
      {
        id: "sub_y",
        params: {
          items: [{ id: "si_1", price: "price_year", tax_rates: ["txr_iva21"] }],
          proration_behavior: "none"
        }
      }
    ]);
  });

  it("fails clearly, changing nothing, when the subscription has no item", async () => {
    const { api, calls } = recordingApi({
      prices: GLOBAL_PRICES,
      subscriptions: { sub_1: { id: "sub_1", items: { data: [] } } }
    });

    await expect(
      new StripeGateway(SETTINGS, api as never).updateSubscriptionPrice({
        subscriptionId: "sub_1",
        interval: "MONTH",
        amountCents: null
      })
    ).rejects.toThrow(/suscripci/);
    expect(calls.subscriptionUpdates).toEqual([]);
  });

  it("refuses, changing nothing, when the live subscription is on another interval than the one asked", async () => {
    const { api, calls } = recordingApi({
      prices: GLOBAL_PRICES,
      subscriptions: { sub_1: live("year") }
    });

    await expect(
      new StripeGateway(SETTINGS, api as never).updateSubscriptionPrice({
        subscriptionId: "sub_1",
        interval: "MONTH",
        amountCents: 3900
      })
    ).rejects.toThrow(IntervalMismatchError);
    expect(calls.subscriptionUpdates).toEqual([]);
  });

  it.each([
    ["no recurring interval", undefined],
    ["an interval it does not know", "week"]
  ])(
    "refuses, changing nothing, when the live interval is unreadable (%s)",
    async (_name, interval) => {
      const { api, calls } = recordingApi({
        prices: GLOBAL_PRICES,
        subscriptions: { sub_1: live(interval) }
      });

      await expect(
        new StripeGateway(SETTINGS, api as never).updateSubscriptionPrice({
          subscriptionId: "sub_1",
          interval: "MONTH",
          amountCents: null
        })
      ).rejects.toThrow(IntervalMismatchError);
      expect(calls.subscriptionUpdates).toEqual([]);
    }
  );
});

describe("StripeGateway.listPaidInvoices", () => {
  const invoice = (id: string, over: object = {}) => ({
    id,
    number: id.toUpperCase(),
    customer: "cus_1",
    parent: { subscription_details: { subscription: "sub_1" } },
    amount_paid: 5929,
    total_taxes: [{ amount: 1029 }],
    currency: "eur",
    status_transitions: { paid_at: 1_796_100_000 },
    period_start: 1_796_000_000,
    period_end: 1_798_600_000,
    hosted_invoice_url: null,
    ...over
  });

  it("listPaidInvoices pages through status paid invoices", async () => {
    const { api, calls } = recordingApi({
      invoicePages: [
        { data: [invoice("in_1"), invoice("in_2", { amount_paid: 0 })], has_more: true },
        { data: [invoice("in_3", { parent: undefined, subscription: undefined })], has_more: false }
      ]
    });

    const result = await new StripeGateway(SETTINGS, api as never).listPaidInvoices("cus_1");

    expect(calls.invoiceLists).toEqual([
      { customer: "cus_1", status: "paid", limit: 100 },
      { customer: "cus_1", status: "paid", limit: 100, starting_after: "in_2" }
    ]);
    // A zero-amount invoice is not a payment, so it is left out.
    expect(result.map((i) => [i.invoiceId, i.subscriptionId])).toEqual([
      ["in_1", "sub_1"],
      ["in_3", null]
    ]);
    expect(result[0]).toMatchObject({ amountPaidCents: 5929, taxCents: 1029, currency: "eur" });
  });
});
