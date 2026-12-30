import { createHash } from "node:crypto";

import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { GRACE_DAYS } from "../../src/modules/billing/billing-access";
import {
  AlreadyPaidError,
  BillingRequiredError,
  InvalidPriceError,
  InviteNotFoundError,
  NoSubscriptionError,
  PortalNotConfiguredError
} from "../../src/modules/billing/billing.errors";
import { BillingService } from "../../src/modules/billing/billing.service";
import { PrismaBillingGuard } from "../../src/modules/billing/billing.guard";
import { FakeGateway } from "./fake-gateway";

const db = new PrismaClient();
const PREFIX = "billing-svc";
const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-12-10T12:00:00.000Z");
const FRONTEND = "https://app.voone.test";

let gateway: FakeGateway;
let service: BillingService;
let guard: PrismaBillingGuard;
let clinicId: string;

const clean = async () => {
  await db.clinic.deleteMany({ where: { slug: { startsWith: PREFIX } } });
};

const makeLive = () =>
  db.onboardingProgram.create({
    data: {
      clinicId,
      version: 1,
      status: "ACTIVO",
      engineVersion: "1.0.0",
      configVersion: "test",
      answers: {},
      output: {},
      catalogSnapshot: []
    }
  });

beforeAll(clean);
afterAll(async () => {
  await clean();
  await db.$disconnect();
});

beforeEach(async () => {
  await clean();
  const clinic = await db.clinic.create({
    data: {
      name: "Billing svc",
      slug: `${PREFIX}-a`,
      addressLine: "Calle 1",
      pincode: "28001",
      billingEmail: "pagos@clinica.test",
      // A centre still being set up. Provisioning creates clinics inactive; an active one counts
      // as already established and is never blocked by billing.
      isActive: false
    }
  });

  clinicId = clinic.id;
  gateway = new FakeGateway();
  guard = new PrismaBillingGuard(db, () => NOW);
  service = new BillingService(db, gateway, guard, { frontendUrl: FRONTEND, now: () => NOW });
});

describe("createInvite", () => {
  it("returns a link, stores only the token's hash, and expires in 14 days", async () => {
    const { url, expiresAt } = await service.createInvite(clinicId, { includesOnboarding: true });
    const token = url.replace(`${FRONTEND}/pago/`, "");

    expect(url.startsWith(`${FRONTEND}/pago/`)).toBe(true);
    expect(token.length).toBeGreaterThanOrEqual(40);
    expect(expiresAt).toEqual(new Date(NOW.getTime() + 14 * DAY));

    const stored = await db.billingInvite.findFirstOrThrow({ where: { clinicId } });

    expect(stored.tokenHash).toBe(createHash("sha256").update(token).digest("hex"));
    expect(JSON.stringify(stored)).not.toContain(token);
    expect(stored.includesOnboarding).toBe(true);
  });

  it("makes a different link every time", async () => {
    const a = await service.createInvite(clinicId, { includesOnboarding: false });
    const b = await service.createInvite(clinicId, { includesOnboarding: false });

    expect(a.url).not.toBe(b.url);
  });

  it("refuses an invite for a clinic that already pays", async () => {
    await db.clinicBilling.create({ data: { clinicId, status: "ACTIVE" } });

    await expect(service.createInvite(clinicId, { includesOnboarding: false })).rejects.toThrow(
      AlreadyPaidError
    );
  });

  it("sends a clinic with a failed payment to the portal instead of starting a second subscription", async () => {
    await db.clinicBilling.create({
      data: { clinicId, status: "PAST_DUE", stripeCustomerId: "cus_svc_pastdue" }
    });

    await expect(service.createInvite(clinicId, { includesOnboarding: false })).rejects.toThrow(
      AlreadyPaidError
    );
  });

  it("cancels the clinic's earlier unused links when a new one is made", async () => {
    const first = (await service.createInvite(clinicId, { includesOnboarding: false })).url.replace(
      `${FRONTEND}/pago/`,
      ""
    );

    await service.createInvite(clinicId, { includesOnboarding: false });

    await expect(service.checkoutForInvite(first, "MONTH")).rejects.toThrow(InviteNotFoundError);
  });
});

describe("checkoutForInvite", () => {
  const tokenOf = async () =>
    (await service.createInvite(clinicId, { includesOnboarding: false })).url.replace(
      `${FRONTEND}/pago/`,
      ""
    );

  it("opens a Stripe checkout for the clinic and returns nothing but the URL", async () => {
    const token = await tokenOf();
    const result = await service.checkoutForInvite(token, "YEAR");
    const invite = await db.billingInvite.findFirstOrThrow({ where: { clinicId } });

    expect(result).toEqual({ url: `https://checkout.fake/${clinicId}/YEAR` });
    expect(gateway.checkouts).toEqual([
      {
        clinicId,
        inviteId: invite.id,
        interval: "YEAR",
        customerEmail: "pagos@clinica.test",
        successUrl: `${FRONTEND}/pago/exito`,
        cancelUrl: `${FRONTEND}/pago/cancelado`
      }
    ]);
  });

  it("answers the same neutral way for an unknown, expired and used link", async () => {
    const expired = await tokenOf();
    await db.billingInvite.updateMany({ data: { expiresAt: new Date(NOW.getTime() - 1000) } });
    const used = await tokenOf();
    await db.billingInvite.updateMany({
      where: { expiresAt: { gt: NOW } },
      data: { usedAt: NOW }
    });

    for (const token of ["nope", expired, used]) {
      await expect(service.checkoutForInvite(token, "MONTH")).rejects.toThrow(InviteNotFoundError);
    }

    expect(gateway.checkouts).toHaveLength(0);
  });

  it("checks out against the clinic's existing Stripe customer once it has cancelled", async () => {
    const token = await tokenOf();

    await db.clinicBilling.create({
      data: { clinicId, status: "CANCELED", stripeCustomerId: "cus_old" }
    });
    await service.checkoutForInvite(token, "MONTH");

    expect(gateway.checkouts[0]).toMatchObject({ customerId: "cus_old" });
  });

  it("refuses a clinic that is past due, which has a subscription to fix and not a new one to start", async () => {
    const token = await tokenOf();

    await db.clinicBilling.create({
      data: { clinicId, status: "PAST_DUE", stripeCustomerId: "cus_svc_pastdue" }
    });

    await expect(service.checkoutForInvite(token, "MONTH")).rejects.toThrow(AlreadyPaidError);
    expect(gateway.checkouts).toHaveLength(0);
  });

  it("tells a clinic that already pays instead of starting a second subscription", async () => {
    const token = await tokenOf();
    await db.clinicBilling.create({ data: { clinicId, status: "ACTIVE" } });

    await expect(service.checkoutForInvite(token, "MONTH")).rejects.toThrow(AlreadyPaidError);
    expect(gateway.checkouts).toHaveLength(0);
  });
});

describe("checkout with a custom amount", () => {
  const tokenOf = async () =>
    (await service.createInvite(clinicId, { includesOnboarding: false })).url.replace(
      `${FRONTEND}/pago/`,
      ""
    );

  it("checkout passes customAmountCents for the chosen interval when set", async () => {
    await db.clinicBilling.create({
      data: { clinicId, customMonthlyCents: 3000, customYearlyCents: 30000 }
    });

    await service.checkoutForInvite(await tokenOf(), "YEAR");
    await service.checkoutForInvite(await tokenOf(), "MONTH");

    expect(gateway.checkouts.map((c) => c.customAmountCents)).toEqual([30000, 3000]);
  });

  it("checkout passes none when only the other interval is custom", async () => {
    await db.clinicBilling.create({ data: { clinicId, customMonthlyCents: 3000 } });

    await service.checkoutForInvite(await tokenOf(), "YEAR");

    expect(gateway.checkouts).toHaveLength(1);
    expect("customAmountCents" in gateway.checkouts[0]!).toBe(false);
  });

  it("a clinic with no custom amount checks out with no customAmountCents, even when Stripe cannot be read for prices", async () => {
    gateway.getGlobalPrices = async () => {
      throw new Error("Stripe is down");
    };

    await service.checkoutForInvite(await tokenOf(), "MONTH");

    expect(gateway.checkouts[0]?.customAmountCents).toBeUndefined();
    expect(gateway.globalPriceReads).toBe(0);
  });
});

describe("portalFor", () => {
  it("opens the customer portal and returns to the dashboard", async () => {
    await db.clinicBilling.create({
      data: { clinicId, status: "ACTIVE", stripeCustomerId: "cus_9" }
    });

    await expect(service.portalFor(clinicId)).resolves.toEqual({
      url: "https://portal.fake/cus_9"
    });
    expect(gateway.portals).toEqual([
      { customerId: "cus_9", returnUrl: `${FRONTEND}/dashboard`, allowPlanSwitch: true }
    ]);
  });

  it("allows plan switching only for a clinic with no custom amount", async () => {
    await db.clinicBilling.create({
      data: { clinicId, status: "ACTIVE", stripeCustomerId: "cus_9" }
    });
    await service.portalFor(clinicId);
    await db.clinicBilling.update({ where: { clinicId }, data: { customMonthlyCents: 3000 } });
    await service.portalFor(clinicId);
    await db.clinicBilling.update({
      where: { clinicId },
      data: { customMonthlyCents: null, customYearlyCents: 30000 }
    });
    await service.portalFor(clinicId);
    await db.clinicBilling.update({
      where: { clinicId },
      data: { customMonthlyCents: 3000, customYearlyCents: 30000 }
    });
    await service.portalFor(clinicId);

    expect(gateway.portals.map((p) => p.allowPlanSwitch)).toEqual([true, false, false, false]);
  });

  it("lets a PortalNotConfiguredError from the gateway reach the caller", async () => {
    await db.clinicBilling.create({
      data: { clinicId, status: "ACTIVE", stripeCustomerId: "cus_9", customMonthlyCents: 3000 }
    });
    gateway.createPortalSession = async () => {
      throw new PortalNotConfiguredError();
    };

    await expect(service.portalFor(clinicId)).rejects.toThrow(PortalNotConfiguredError);
  });

  it("refuses a clinic with no Stripe customer", async () => {
    await expect(service.portalFor(clinicId)).rejects.toThrow(NoSubscriptionError);
  });
});

describe("statusFor", () => {
  it("shows a clinic that was live before billing as fine, with no banner", async () => {
    await makeLive();

    expect(await service.statusFor(clinicId)).toMatchObject({
      status: "NONE",
      allowed: true,
      banner: { kind: "none" }
    });
  });

  it("shows a past-due clinic the date access stops", async () => {
    const since = new Date(NOW.getTime() - 2 * DAY);
    await db.clinicBilling.create({
      data: { clinicId, status: "PAST_DUE", pastDueSince: since, interval: "MONTH" }
    });

    expect(await service.statusFor(clinicId)).toMatchObject({
      status: "PAST_DUE",
      interval: "MONTH",
      allowed: true,
      banner: { kind: "payment_failed", accessUntil: new Date(since.getTime() + GRACE_DAYS * DAY) }
    });
  });

  it("asks a new clinic with no payment for payment", async () => {
    expect(await service.statusFor(clinicId)).toMatchObject({
      status: "NONE",
      allowed: false,
      banner: { kind: "payment_required" }
    });
  });
});

describe("setBillingStartsAt", () => {
  it("sets and clears an existing clinic's billing start date", async () => {
    const date = new Date(NOW.getTime() + 30 * DAY);

    await service.setBillingStartsAt(clinicId, date);
    expect(
      (await db.clinicBilling.findUniqueOrThrow({ where: { clinicId } })).billingStartsAt
    ).toEqual(date);

    await service.setBillingStartsAt(clinicId, null);
    expect(
      (await db.clinicBilling.findUniqueOrThrow({ where: { clinicId } })).billingStartsAt
    ).toBeNull();
  });
});

describe("PrismaBillingGuard and established clinics", () => {
  it("never blocks an active clinic that has no programme, as clinics on the older template model have none", async () => {
    await db.clinic.update({ where: { id: clinicId }, data: { isActive: true } });

    await expect(guard.assertCanOperate(clinicId)).resolves.toBeUndefined();
    await expect(guard.assertCanPublishFirstProgramme(clinicId)).resolves.toBeUndefined();
  });

  it("still blocks an inactive clinic that has not paid", async () => {
    await expect(guard.assertCanOperate(clinicId)).rejects.toThrow(BillingRequiredError);
  });
});

describe("PrismaBillingGuard", () => {
  it("refuses a first programme until the clinic has paid", async () => {
    await expect(guard.assertCanPublishFirstProgramme(clinicId)).rejects.toThrow(
      BillingRequiredError
    );

    await db.clinicBilling.create({ data: { clinicId, status: "ACTIVE" } });

    await expect(guard.assertCanPublishFirstProgramme(clinicId)).resolves.toBeUndefined();
  });

  it("lets a clinic with a billing start date publish before it has paid", async () => {
    await db.clinicBilling.create({
      data: { clinicId, billingStartsAt: new Date(NOW.getTime() + 30 * DAY) }
    });

    await expect(guard.assertCanPublishFirstProgramme(clinicId)).resolves.toBeUndefined();
  });

  it("lets a clinic that already has a live programme publish a new version", async () => {
    await makeLive();

    await expect(guard.assertCanPublishFirstProgramme(clinicId)).resolves.toBeUndefined();
  });

  it("lets an unbilled live clinic operate, and an unpaid new clinic not", async () => {
    await expect(guard.assertCanOperate(clinicId)).rejects.toThrow(BillingRequiredError);

    await makeLive();

    await expect(guard.assertCanOperate(clinicId)).resolves.toBeUndefined();
  });

  it("keeps a past-due clinic working inside the grace and stops it after", async () => {
    await makeLive();
    await db.clinicBilling.create({
      data: {
        clinicId,
        status: "PAST_DUE",
        pastDueSince: new Date(NOW.getTime() - (GRACE_DAYS * DAY - 1000))
      }
    });

    await expect(guard.assertCanOperate(clinicId)).resolves.toBeUndefined();

    await db.clinicBilling.update({
      where: { clinicId },
      data: { pastDueSince: new Date(NOW.getTime() - GRACE_DAYS * DAY) }
    });

    await expect(guard.assertCanOperate(clinicId)).rejects.toMatchObject({
      statusCode: 402,
      message: expect.stringContaining("pago")
    });
  });
});

describe("custom prices", () => {
  const makeBilling = (data: Record<string, unknown> = {}) =>
    db.clinicBilling.create({ data: { clinicId, ...data } });

  it("setCustomPrices sets, leaves and clears fields independently", async () => {
    // No ClinicBilling row yet: it is created.
    await service.setCustomPrices(clinicId, { monthlyCents: 3000, yearlyCents: 30000 });
    expect(await db.clinicBilling.findUnique({ where: { clinicId } })).toMatchObject({
      customMonthlyCents: 3000,
      customYearlyCents: 30000
    });

    // undefined leaves the other field alone.
    await service.setCustomPrices(clinicId, { monthlyCents: 3500 });
    expect(await db.clinicBilling.findUnique({ where: { clinicId } })).toMatchObject({
      customMonthlyCents: 3500,
      customYearlyCents: 30000
    });

    // null clears one field only.
    const view = await service.setCustomPrices(clinicId, { yearlyCents: null });
    expect(await db.clinicBilling.findUnique({ where: { clinicId } })).toMatchObject({
      customMonthlyCents: 3500,
      customYearlyCents: null
    });
    expect(view).toEqual({
      MONTH: { globalCents: 4900, customCents: 3500, effectiveCents: 3500 },
      YEAR: { globalCents: 49000, customCents: null, effectiveCents: 49000 }
    });

    // An empty input changes nothing.
    await service.setCustomPrices(clinicId, {});
    expect(await db.clinicBilling.findUnique({ where: { clinicId } })).toMatchObject({
      customMonthlyCents: 3500,
      customYearlyCents: null
    });
  });

  it("setCustomPrices rejects an amount that is not a positive whole number of cents", async () => {
    for (const bad of [0, -100, 12.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 31]) {
      await expect(service.setCustomPrices(clinicId, { monthlyCents: bad })).rejects.toThrow(
        InvalidPriceError
      );
    }

    await expect(service.setCustomPrices(clinicId, { yearlyCents: -1 })).rejects.toThrow(
      InvalidPriceError
    );
    expect(await db.clinicBilling.findUnique({ where: { clinicId } })).toBeNull();
  });

  it("effectivePrices shows the standard prices when nothing is custom", async () => {
    expect(await service.effectivePrices(clinicId)).toEqual({
      MONTH: { globalCents: 4900, customCents: null, effectiveCents: 4900 },
      YEAR: { globalCents: 49000, customCents: null, effectiveCents: 49000 }
    });
  });

  it("effectivePrices falls back to custom-only when Stripe cannot be read", async () => {
    await makeBilling({ customMonthlyCents: 3000 });
    gateway.getGlobalPrices = async () => {
      throw new Error("Stripe is down");
    };

    expect(await service.effectivePrices(clinicId)).toEqual({
      MONTH: { globalCents: null, customCents: 3000, effectiveCents: 3000 },
      YEAR: { globalCents: null, customCents: null, effectiveCents: null }
    });
  });

  it("gives up on a Stripe read that never answers, falling back like any failure", async () => {
    await makeBilling({ customMonthlyCents: 3000 });
    const warnings: string[] = [];
    const bounded = new BillingService(db, gateway, guard, {
      frontendUrl: FRONTEND,
      globalPricesTimeoutMs: 20,
      warn: (message) => warnings.push(message)
    });

    gateway.getGlobalPrices = () => new Promise(() => undefined);

    expect(await bounded.effectivePrices(clinicId)).toEqual({
      MONTH: { globalCents: null, customCents: 3000, effectiveCents: 3000 },
      YEAR: { globalCents: null, customCents: null, effectiveCents: null }
    });
    expect(warnings).toHaveLength(1);

    // Nothing was cached, so the next request reads again and recovers.
    gateway.getGlobalPrices = async () => gateway.globalPrices;
    expect((await bounded.effectivePrices(clinicId)).YEAR.globalCents).toBe(49000);
  });

  it("caches the global prices for 10 minutes and never caches a failed read", async () => {
    let clock = NOW;
    const cached = new BillingService(db, gateway, guard, {
      frontendUrl: FRONTEND,
      now: () => clock
    });
    let failing = true;
    const read = gateway.getGlobalPrices.bind(gateway);

    gateway.getGlobalPrices = async () => {
      if (failing) throw new Error("Stripe is down");

      return read();
    };

    expect((await cached.effectivePrices(clinicId)).MONTH.globalCents).toBeNull();

    failing = false;
    expect((await cached.effectivePrices(clinicId)).MONTH.globalCents).toBe(4900);
    expect(gateway.globalPriceReads).toBe(1);

    gateway.globalPrices = { productId: "prod_fake", amountCents: { MONTH: 5900, YEAR: 59000 } };
    clock = new Date(NOW.getTime() + 9 * 60 * 1000);
    expect((await cached.effectivePrices(clinicId)).MONTH.globalCents).toBe(4900);
    expect(gateway.globalPriceReads).toBe(1);

    clock = new Date(NOW.getTime() + 10 * 60 * 1000);
    expect((await cached.effectivePrices(clinicId)).MONTH.globalCents).toBe(5900);
    expect(gateway.globalPriceReads).toBe(2);
  });

  it("invitePrices returns effective amounts and rejects an unknown token", async () => {
    await makeBilling({ customYearlyCents: 30000 });
    const { url } = await service.createInvite(clinicId, { includesOnboarding: false });
    const token = url.replace(`${FRONTEND}/pago/`, "");

    expect(await service.invitePrices(token)).toEqual({ MONTH: 4900, YEAR: 30000 });
    await expect(service.invitePrices("nope")).rejects.toThrow(InviteNotFoundError);

    await db.billingInvite.updateMany({ data: { usedAt: NOW } });
    await expect(service.invitePrices(token)).rejects.toThrow(InviteNotFoundError);
  });
});

describe("applyPriceToSubscription", () => {
  it("sends the custom amount for the subscription's interval", async () => {
    await db.clinicBilling.create({
      data: {
        clinicId,
        status: "ACTIVE",
        interval: "YEAR",
        stripeSubscriptionId: "sub_apply",
        customMonthlyCents: 3000,
        customYearlyCents: 30000
      }
    });

    await service.applyPriceToSubscription(clinicId);

    expect(gateway.subscriptionPriceUpdates).toEqual([
      { subscriptionId: "sub_apply", interval: "YEAR", amountCents: 30000 }
    ]);
  });

  it("sends null (global price id) after the custom amount is cleared", async () => {
    await db.clinicBilling.create({
      data: {
        clinicId,
        status: "PAST_DUE",
        interval: "MONTH",
        stripeSubscriptionId: "sub_apply",
        customMonthlyCents: 3000
      }
    });
    await service.setCustomPrices(clinicId, { monthlyCents: null });

    await service.applyPriceToSubscription(clinicId);

    expect(gateway.subscriptionPriceUpdates).toEqual([
      { subscriptionId: "sub_apply", interval: "MONTH", amountCents: null }
    ]);
  });

  it("throws NoSubscriptionError without an active or past-due subscription", async () => {
    await expect(service.applyPriceToSubscription(clinicId)).rejects.toThrow(NoSubscriptionError);

    for (const status of ["CANCELED", "NONE"] as const) {
      await db.clinicBilling.upsert({
        where: { clinicId },
        create: { clinicId, status, interval: "MONTH", stripeSubscriptionId: "sub_x" },
        update: { status, interval: "MONTH", stripeSubscriptionId: "sub_x" }
      });
      await expect(service.applyPriceToSubscription(clinicId)).rejects.toThrow(NoSubscriptionError);
    }

    await db.clinicBilling.update({
      where: { clinicId },
      data: { status: "ACTIVE", stripeSubscriptionId: null }
    });
    await expect(service.applyPriceToSubscription(clinicId)).rejects.toThrow(NoSubscriptionError);
    expect(gateway.subscriptionPriceUpdates).toHaveLength(0);
  });
});

describe("adminView", () => {
  it("lists the last 12 payments newest first with the prices", async () => {
    await db.clinicBilling.create({ data: { clinicId, customMonthlyCents: 3000 } });
    await db.clinicPayment.createMany({
      data: Array.from({ length: 14 }, (_, i) => ({
        clinicId,
        stripeInvoiceId: `in_${PREFIX}_${i}`,
        invoiceNumber: `N-${i}`,
        amountPaidCents: 3630,
        taxCents: 630,
        paidAt: new Date(NOW.getTime() - (14 - i) * DAY),
        hostedInvoiceUrl: i === 13 ? "https://invoice.test/13" : null
      }))
    });

    const view = await service.adminView(clinicId);

    expect(view.payments).toHaveLength(12);
    expect(view.payments.map((p) => p.invoiceNumber)).toEqual(
      Array.from({ length: 12 }, (_, i) => `N-${13 - i}`)
    );
    expect(view.payments[0]).toEqual({
      invoiceNumber: "N-13",
      amountPaidCents: 3630,
      taxCents: 630,
      currency: "eur",
      paidAt: new Date(NOW.getTime() - DAY),
      hostedInvoiceUrl: "https://invoice.test/13"
    });
    expect(view.prices.MONTH).toEqual({
      globalCents: 4900,
      customCents: 3000,
      effectiveCents: 3000
    });
  });
});
