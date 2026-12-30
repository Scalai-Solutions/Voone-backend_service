import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

import { PrismaClient } from "@prisma/client";
import express from "express";
import Stripe from "stripe";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { errorHandler } from "../../src/common/middleware/error-handler";
import { BillingEventService } from "../../src/modules/billing/billing-event.service";
import type { BillingSettings } from "../../src/modules/billing/billing.config";
import { StripeGateway, type StripeApi } from "../../src/modules/billing/stripe.gateway";
import { createStripeWebhookRouter } from "../../src/routes/v1/stripe-webhook.route";

/**
 * The webhook the way Stripe calls it: the raw bytes, a signature over exactly those bytes, through
 * the real StripeGateway and the real event service on a real database. Only Stripe's API is faked.
 * The app mounts this before express.json(), which would re-serialise the body and break the
 * signature, and the harness mounts it the same way.
 */
const SETTINGS: BillingSettings = {
  secretKey: "sk_test_x",
  webhookSecret: "whsec_route_secret",
  prices: { MONTH: "price_month", YEAR: "price_year" },
  taxRateId: "txr_iva21"
};

const db = new PrismaClient();
const stripe = new Stripe(SETTINGS.secretKey);
const PREFIX = "billing-hook";

let clinicId: string;
let server: Server | undefined;
let retrieveFails = false;
let eventNumber = 0;

const api: StripeApi = {
  checkout: { sessions: { create: async () => ({ url: "x" }) } },
  billingPortal: { sessions: { create: async () => ({ url: "x" }) } },
  prices: { retrieve: async () => ({}) },
  invoices: { list: async () => ({ data: [], has_more: false }) },
  subscriptions: {
    update: async () => ({}),
    retrieve: async () => {
      if (retrieveFails) throw new Error("Stripe is down");

      return {
        id: "sub_hook",
        customer: "cus_hook",
        status: "active",
        metadata: { clinicId },
        items: {
          data: [{ price: { recurring: { interval: "year" } }, current_period_end: 1_800_000_000 }]
        }
      };
    }
  }
};

const start = async (): Promise<string> => {
  const gateway = new StripeGateway(SETTINGS, api);
  const app = express();

  app.use(
    "/api/v1/webhooks/stripe",
    createStripeWebhookRouter({
      gateway,
      events: new BillingEventService(db, gateway, () => undefined)
    })
  );
  app.use(express.json());
  app.use(errorHandler);

  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", resolve);
  });

  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}/api/v1/webhooks/stripe`;
};

const event = (type: string, object: object, id = `evt_${PREFIX}_${++eventNumber}`) => ({
  id,
  object: "event",
  type,
  created: 1_796_000_000,
  data: { object }
});

const post = async (
  url: string,
  payload: object,
  signWith = SETTINGS.webhookSecret,
  signed = true
) => {
  const body = JSON.stringify(payload);
  const headers: Record<string, string> = { "content-type": "application/json" };

  if (signed)
    headers["stripe-signature"] = stripe.webhooks.generateTestHeaderString({
      payload: body,
      secret: signWith
    });

  const response = await fetch(url, { method: "POST", headers, body });

  return {
    status: response.status,
    body: (await response.json().catch(() => null)) as Record<string, unknown> | null
  };
};

const checkoutCompleted = (id?: string) =>
  event(
    "checkout.session.completed",
    {
      mode: "subscription",
      client_reference_id: clinicId,
      metadata: { clinicId },
      customer: "cus_hook",
      subscription: "sub_hook"
    },
    id
  );

const clean = async () => {
  await db.stripeEvent.deleteMany({ where: { id: { startsWith: `evt_${PREFIX}` } } });
  await db.clinic.deleteMany({ where: { slug: { startsWith: PREFIX } } });
};

beforeAll(clean);
afterAll(async () => {
  await clean();
  await db.$disconnect();
});

beforeEach(async () => {
  await clean();
  retrieveFails = false;
  clinicId = (
    await db.clinic.create({
      data: { name: "Billing hook", slug: `${PREFIX}-a`, addressLine: "Calle 1", pincode: "28001" }
    })
  ).id;
});

afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
});

describe("POST /webhooks/stripe", () => {
  it("applies a correctly signed event to the clinic", async () => {
    const url = await start();
    const result = await post(url, checkoutCompleted());

    expect(result.status).toBe(200);
    expect(await db.clinicBilling.findUnique({ where: { clinicId } })).toMatchObject({
      status: "ACTIVE",
      stripeCustomerId: "cus_hook",
      interval: "YEAR",
      currentPeriodEnd: new Date(1_800_000_000 * 1000)
    });
  });

  it("acknowledges a redelivery without applying it again", async () => {
    const url = await start();
    const payload = checkoutCompleted(`evt_${PREFIX}_dup`);

    await post(url, payload);
    await db.clinicBilling.update({ where: { clinicId }, data: { interval: "MONTH" } });

    expect((await post(url, payload)).status).toBe(200);
    expect((await db.clinicBilling.findUniqueOrThrow({ where: { clinicId } })).interval).toBe(
      "MONTH"
    );
  });

  it("refuses a signature made with another secret and changes nothing", async () => {
    const url = await start();

    expect((await post(url, checkoutCompleted(), "whsec_someone_else")).status).toBe(400);
    expect(await db.clinicBilling.findUnique({ where: { clinicId } })).toBeNull();
  });

  it("refuses a request with no signature", async () => {
    const url = await start();

    expect((await post(url, checkoutCompleted(), undefined, false)).status).toBe(400);
  });

  it("answers 500 when applying fails, so Stripe retries, and keeps no trace of the event", async () => {
    const url = await start();
    const payload = checkoutCompleted(`evt_${PREFIX}_retry`);

    retrieveFails = true;
    expect((await post(url, payload)).status).toBe(500);
    expect(await db.stripeEvent.count({ where: { id: payload.id } })).toBe(0);

    retrieveFails = false;
    expect((await post(url, payload)).status).toBe(200);
    expect(await db.clinicBilling.findUnique({ where: { clinicId } })).toMatchObject({
      status: "ACTIVE"
    });
  });

  it("acknowledges an event it cannot read, so Stripe does not retry it for days", async () => {
    const url = await start();
    const unreadable = event("customer.subscription.updated", { id: "sub_x" });

    expect((await post(url, unreadable)).status).toBe(200);
  });

  it("acknowledges an event that fails for a reason no retry can fix", async () => {
    const url = await start();
    const other = await db.clinic.create({
      data: { name: "Other", slug: `${PREFIX}-b`, addressLine: "Calle 2", pincode: "28002" }
    });

    await db.clinicBilling.create({ data: { clinicId: other.id, stripeCustomerId: "cus_hook" } });

    // The customer already belongs to another clinic: a unique violation on every attempt.
    expect((await post(url, checkoutCompleted())).status).toBe(200);
    expect(await db.clinicBilling.findUnique({ where: { clinicId } })).toBeNull();
  });

  it("acknowledges an event type billing does not use", async () => {
    const url = await start();

    expect((await post(url, event("customer.created", {}))).status).toBe(200);
  });
});
