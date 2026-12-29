import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { BillingEventService } from "../../src/modules/billing/billing-event.service";
import type { BillingEvent, PaidInvoice } from "../../src/modules/billing/billing.types";
import { FakeGateway, subscription } from "./fake-gateway";

const db = new PrismaClient();
const PREFIX = "billing-events";
const T0 = new Date("2026-12-10T10:00:00.000Z");
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);

let gateway: FakeGateway;
let service: BillingEventService;
let clinicId: string;
let n = 0;

const newEventId = () => `evt_${PREFIX}_${++n}`;

const checkout = (over: Partial<Extract<BillingEvent, { type: "checkout.completed" }>> = {}) =>
  ({
    id: newEventId(),
    createdAt: at(0),
    type: "checkout.completed",
    clinicId,
    customerId: "cus_1",
    subscriptionId: "sub_1",
    ...over
  }) as BillingEvent;

const invoice = (
  type: "invoice.paid" | "invoice.payment_failed",
  minutes: number,
  over: Partial<Extract<BillingEvent, { type: "invoice.paid" | "invoice.payment_failed" }>> = {}
) =>
  ({
    id: newEventId(),
    createdAt: at(minutes),
    type,
    customerId: "cus_1",
    subscriptionId: "sub_1",
    ...(type === "invoice.paid" ? { invoice: null } : {}),
    ...over
  }) as BillingEvent;

const paidInvoice = (over: Partial<PaidInvoice> = {}): PaidInvoice => ({
  invoiceId: "in_1",
  number: "VOO-0001",
  amountPaidCents: 5929,
  taxCents: 1029,
  currency: "eur",
  paidAt: at(5),
  periodStart: new Date("2026-12-10T00:00:00.000Z"),
  periodEnd: new Date("2027-01-10T00:00:00.000Z"),
  hostedInvoiceUrl: "https://invoice.stripe.test/in_1",
  ...over
});

const payments = () => db.clinicPayment.findMany({ where: { clinicId } });

const row = () => db.clinicBilling.findUnique({ where: { clinicId } });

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
  const clinic = await db.clinic.create({
    data: { name: "Billing events", slug: `${PREFIX}-a`, addressLine: "Calle 1", pincode: "28001" }
  });

  clinicId = clinic.id;
  gateway = new FakeGateway();
  gateway.subscriptions.set("sub_1", subscription({ clinicId }));
  service = new BillingEventService(db, gateway);
});

describe("checkout completed", () => {
  it("starts billing: ids, interval and paid-up date are stored and the clinic is ACTIVE", async () => {
    expect(await service.apply(checkout())).toBe("applied");

    expect(await row()).toMatchObject({
      status: "ACTIVE",
      stripeCustomerId: "cus_1",
      stripeSubscriptionId: "sub_1",
      interval: "MONTH",
      currentPeriodEnd: new Date("2027-01-10T00:00:00.000Z"),
      pastDueSince: null,
      lastStripeEventAt: at(0)
    });
  });

  it("marks the invite it came from as used", async () => {
    const invite = await db.billingInvite.create({
      data: { clinicId, tokenHash: `${PREFIX}-hash`, expiresAt: at(60 * 24) }
    });

    await service.apply(checkout({ inviteId: invite.id }));

    expect(
      (await db.billingInvite.findUniqueOrThrow({ where: { id: invite.id } })).usedAt
    ).not.toBeNull();
  });

  it("does not make a clinic ACTIVE while Stripe has not settled the subscription", async () => {
    gateway.subscriptions.set("sub_1", subscription({ clinicId, state: "PENDING" }));

    await service.apply(checkout());

    expect(await row()).toMatchObject({ status: "NONE", stripeSubscriptionId: "sub_1" });
  });

  it("lets a cancelled clinic subscribe again with a new subscription", async () => {
    await service.apply(checkout());
    await service.apply({
      id: newEventId(),
      createdAt: at(10),
      type: "subscription.deleted",
      subscription: subscription({ clinicId, state: "CANCELED" })
    });
    gateway.subscriptions.set("sub_2", subscription({ id: "sub_2", clinicId, interval: "YEAR" }));

    await service.apply(checkout({ createdAt: at(20), subscriptionId: "sub_2" }));

    expect(await row()).toMatchObject({
      status: "ACTIVE",
      stripeSubscriptionId: "sub_2",
      interval: "YEAR"
    });
  });
});

describe("idempotence and ordering", () => {
  it("applies a redelivered event once and leaves the state alone", async () => {
    const event = checkout();

    expect(await service.apply(event)).toBe("applied");
    await db.clinicBilling.update({ where: { clinicId }, data: { interval: "YEAR" } });

    expect(await service.apply(event)).toBe("duplicate");
    expect((await row())?.interval).toBe("YEAR");
  });

  it("applies exactly once when the same event is delivered twice at the same moment", async () => {
    const event = checkout();

    const results = await Promise.all([service.apply(event), service.apply(event)]);

    expect([...results].sort()).toEqual(["applied", "duplicate"]);
    expect(await db.stripeEvent.count({ where: { id: event.id } })).toBe(1);
  });

  it("ignores an event older than the state already stored", async () => {
    await service.apply(checkout({ createdAt: at(30) }));

    const result = await service.apply({
      id: newEventId(),
      createdAt: at(5),
      type: "subscription.updated",
      subscription: subscription({ clinicId, state: "CANCELED" })
    });

    expect(result).toBe("stale");
    expect((await row())?.status).toBe("ACTIVE");
  });

  it("leaves no trace of an event whose handling failed, so Stripe's retry can apply it", async () => {
    const event = checkout();

    gateway.failNextRetrieve = true;

    await expect(service.apply(event)).rejects.toThrow("Stripe is down");
    expect(await db.stripeEvent.count({ where: { id: event.id } })).toBe(0);
    expect(await row()).toBeNull();

    expect(await service.apply(event)).toBe("applied");
  });

  it("rolls the event id back when the state change itself fails, after the id was written", async () => {
    // Another clinic already holds this Stripe customer, so the update violates a unique index
    // AFTER the event row was inserted: the whole transaction must undo both.
    const other = await db.clinic.create({
      data: { name: "Other", slug: `${PREFIX}-b`, addressLine: "Calle 2", pincode: "28002" }
    });

    await db.clinicBilling.create({ data: { clinicId: other.id, stripeCustomerId: "cus_1" } });

    const event = checkout();

    await expect(service.apply(event)).rejects.toMatchObject({ code: "P2002" });
    expect(await db.stripeEvent.count({ where: { id: event.id } })).toBe(0);
  });

  it("does not replace a live subscription with a second one, and says so", async () => {
    const warnings: string[] = [];
    const watching = new BillingEventService(db, gateway, (m) => warnings.push(m));

    await watching.apply(checkout());
    gateway.subscriptions.set(
      "sub_2",
      subscription({ id: "sub_2", customerId: "cus_2", clinicId })
    );

    const result = await watching.apply(
      checkout({ createdAt: at(10), customerId: "cus_2", subscriptionId: "sub_2" })
    );

    expect(result).toBe("stale");
    expect(await row()).toMatchObject({ stripeSubscriptionId: "sub_1", stripeCustomerId: "cus_1" });
    expect(warnings.join(" ")).toMatch(/second subscription.*sub_2/i);
  });
});

describe("failed and recovered payments", () => {
  const stripeSays = (state: "ACTIVE" | "PAST_DUE") =>
    gateway.subscriptions.set("sub_1", subscription({ clinicId, state }));

  it("goes past due at the first failure, keeps that moment, and recovers on payment", async () => {
    await service.apply(checkout());
    stripeSays("PAST_DUE");

    await service.apply(invoice("invoice.payment_failed", 60));
    expect(await row()).toMatchObject({ status: "PAST_DUE", pastDueSince: at(60) });

    await service.apply(invoice("invoice.payment_failed", 120));
    expect((await row())?.pastDueSince).toEqual(at(60));

    stripeSays("ACTIVE");
    await service.apply(invoice("invoice.paid", 180));
    expect(await row()).toMatchObject({ status: "ACTIVE", pastDueSince: null });
  });

  it("does not block a paying clinic over a failed one-off invoice while Stripe says the subscription is active", async () => {
    await service.apply(checkout());
    // A proration invoice from a plan switch failed; the subscription itself carries on.
    stripeSays("ACTIVE");

    await service.apply(invoice("invoice.payment_failed", 60));

    expect(await row()).toMatchObject({ status: "ACTIVE", pastDueSince: null });
  });

  it("takes the new paid-up date from the paid invoice's subscription", async () => {
    await service.apply(checkout());
    gateway.subscriptions.set(
      "sub_1",
      subscription({ clinicId, currentPeriodEnd: new Date("2027-02-10T00:00:00.000Z") })
    );

    await service.apply(invoice("invoice.paid", 30));

    expect((await row())?.currentPeriodEnd).toEqual(new Date("2027-02-10T00:00:00.000Z"));
  });

  it("finds the clinic through the subscription when no checkout was seen first", async () => {
    await service.apply(invoice("invoice.paid", 5));

    expect(await row()).toMatchObject({
      status: "ACTIVE",
      stripeCustomerId: "cus_1",
      stripeSubscriptionId: "sub_1"
    });
  });

  it("follows Stripe's subscription status changes", async () => {
    await service.apply(checkout());
    await service.apply({
      id: newEventId(),
      createdAt: at(40),
      type: "subscription.updated",
      subscription: subscription({ clinicId, state: "PAST_DUE" })
    });

    expect(await row()).toMatchObject({ status: "PAST_DUE", pastDueSince: at(40) });
  });
});

describe("cancellation", () => {
  it("cancels when the subscription is deleted", async () => {
    await service.apply(checkout());
    await service.apply({
      id: newEventId(),
      createdAt: at(15),
      type: "subscription.deleted",
      subscription: subscription({ clinicId, state: "CANCELED" })
    });

    expect((await row())?.status).toBe("CANCELED");
  });

  it("ignores the deletion of a subscription the clinic no longer uses", async () => {
    await service.apply(checkout());

    const result = await service.apply({
      id: newEventId(),
      createdAt: at(15),
      type: "subscription.deleted",
      subscription: subscription({ id: "sub_old", clinicId, state: "CANCELED" })
    });

    expect(result).toBe("stale");
    expect((await row())?.status).toBe("ACTIVE");
  });
});

describe("events it cannot place", () => {
  it("stores an event for a clinic that does not exist and changes nothing", async () => {
    gateway.subscriptions.set("sub_1", subscription({ clinicId: "no-such-clinic" }));
    const event = checkout({ clinicId: "no-such-clinic" });

    expect(await service.apply(event)).toBe("unmatched");
    expect(await db.stripeEvent.count({ where: { id: event.id } })).toBe(1);
    expect(await row()).toBeNull();
  });

  it("stores an unrelated event type so a redelivery is a no-op", async () => {
    const event: BillingEvent = {
      id: newEventId(),
      createdAt: at(0),
      type: "ignored",
      stripeType: "customer.created"
    };

    expect(await service.apply(event)).toBe("ignored");
    expect(await service.apply(event)).toBe("duplicate");
  });
});

describe("recording payments", () => {
  it("invoice.paid stores a ClinicPayment", async () => {
    await service.apply(checkout());
    await service.apply(invoice("invoice.paid", 5, { invoice: paidInvoice() }));

    const stored = await payments();

    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      clinicId,
      stripeInvoiceId: "in_1",
      invoiceNumber: "VOO-0001",
      amountPaidCents: 5929,
      taxCents: 1029,
      currency: "eur",
      paidAt: at(5),
      periodStart: new Date("2026-12-10T00:00:00.000Z"),
      periodEnd: new Date("2027-01-10T00:00:00.000Z"),
      hostedInvoiceUrl: "https://invoice.stripe.test/in_1"
    });
  });

  it("the same invoice twice stores one row", async () => {
    await service.apply(checkout());
    await service.apply(invoice("invoice.paid", 5, { invoice: paidInvoice() }));
    await service.apply(invoice("invoice.paid", 6, { invoice: paidInvoice() }));

    expect(await payments()).toHaveLength(1);
  });

  it("fills fields that were empty on a repeat, and changes nothing else", async () => {
    await service.apply(
      invoice("invoice.paid", 5, {
        invoice: paidInvoice({ number: null, hostedInvoiceUrl: null, periodStart: null })
      })
    );
    await service.apply(
      invoice("invoice.paid", 6, { invoice: paidInvoice({ amountPaidCents: 1 }) })
    );

    const [stored] = await payments();

    expect(await payments()).toHaveLength(1);
    expect(stored).toMatchObject({
      invoiceNumber: "VOO-0001",
      hostedInvoiceUrl: "https://invoice.stripe.test/in_1",
      periodStart: new Date("2026-12-10T00:00:00.000Z"),
      amountPaidCents: 5929
    });
  });

  it("an invoice with amount 0 stores nothing", async () => {
    await service.apply(checkout());
    await service.apply(invoice("invoice.paid", 5, { invoice: null }));

    expect(await payments()).toHaveLength(0);
  });

  it("invoice.paid before checkout.completed still records the payment", async () => {
    expect(await service.apply(invoice("invoice.paid", 5, { invoice: paidInvoice() }))).toBe(
      "applied"
    );

    expect(await payments()).toHaveLength(1);
  });

  it("a payment is recorded even when the event is older than the billing state", async () => {
    await service.apply(checkout({ createdAt: at(60) }));

    const result = await service.apply(invoice("invoice.paid", 30, { invoice: paidInvoice() }));

    expect(result).toBe("stale");
    expect(await payments()).toHaveLength(1);
  });

  it("a payment is recorded even when the invoice is of a replaced subscription", async () => {
    await service.apply(checkout());
    gateway.subscriptions.set("sub_old", subscription({ id: "sub_old", clinicId }));

    const result = await service.apply(
      invoice("invoice.paid", 30, { subscriptionId: "sub_old", invoice: paidInvoice() })
    );

    expect(result).toBe("stale");
    expect(await payments()).toHaveLength(1);
    expect((await row())?.stripeSubscriptionId).toBe("sub_1");
  });

  it("an unmatched invoice stores nothing", async () => {
    gateway.subscriptions.set("sub_1", subscription({ clinicId: "no-such-clinic" }));

    const result = await service.apply(invoice("invoice.paid", 5, { invoice: paidInvoice() }));

    expect(result).toBe("unmatched");
    expect(await db.clinicPayment.count({ where: { stripeInvoiceId: "in_1" } })).toBe(0);
  });
});
