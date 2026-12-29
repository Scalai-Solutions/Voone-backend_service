import { createHash } from "node:crypto";

import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { GRACE_DAYS } from "../../src/modules/billing/billing-access";
import {
  AlreadyPaidError,
  BillingRequiredError,
  InviteNotFoundError,
  NoSubscriptionError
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
