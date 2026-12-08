import Stripe from "stripe";
import { describe, expect, it } from "vitest";

import {
  BillingEventUnreadableError,
  BillingSignatureError
} from "../../src/modules/billing/billing.errors";
import { StripeGateway } from "../../src/modules/billing/stripe.gateway";
import type { BillingSettings } from "../../src/modules/billing/billing.config";

const SETTINGS: BillingSettings = {
  secretKey: "sk_test_x",
  webhookSecret: "whsec_test_secret",
  prices: { MONTH: "price_month", YEAR: "price_year" },
  taxRateId: "txr_iva21",
  portalConfigurationId: "bpc_portal"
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
      returnUrl: "https://voone.es/dashboard"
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
