import { createHash, randomBytes } from "node:crypto";

import type { BillingInterval, BillingStatus, PrismaClient } from "@prisma/client";

import {
  AlreadyPaidError,
  InvalidPriceError,
  InviteNotFoundError,
  NoSubscriptionError
} from "./billing.errors";
import type { BillingGateway } from "./billing.gateway";
import type { BillingStatusView, PrismaBillingGuard } from "./billing.guard";
import type { GlobalPrices } from "./billing.types";

const INVITE_DAYS = 14;
const DAY = 24 * 60 * 60 * 1000;

const GLOBAL_PRICES_TTL = 10 * 60 * 1000;
/** How long a page waits for Stripe's standard prices before showing what it has. The SDK's own limit is 80 s. */
const GLOBAL_PRICES_TIMEOUT = 2500;
const ADMIN_PAYMENTS = 12;
/** The largest amount a Postgres integer column holds. */
const MAX_CENTS = 2_147_483_647;

/** Each interval's standard amount (null when Stripe could not be read), the clinic's own, and what applies. */
export type PriceView = Record<
  BillingInterval,
  { globalCents: number | null; customCents: number | null; effectiveCents: number | null }
>;

export interface AdminPayment {
  invoiceNumber: string | null;
  amountPaidCents: number;
  taxCents: number;
  currency: string;
  paidAt: Date;
  hostedInvoiceUrl: string | null;
}

const customFor = (
  billing: { customMonthlyCents: number | null; customYearlyCents: number | null } | null,
  interval: BillingInterval
): number | null =>
  (interval === "MONTH" ? billing?.customMonthlyCents : billing?.customYearlyCents) ?? null;

const isValidCents = (cents: number) => Number.isInteger(cents) && cents > 0 && cents <= MAX_CENTS;

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

export interface BillingServiceOptions {
  /** Where the clinic's browser lands: payment pages, and the dashboard after the portal. */
  frontendUrl: string;
  now?: () => Date;
  /** Where a Stripe read that failed is reported. Defaults to the console. */
  warn?: (message: string) => void;
  /** How long to wait for Stripe's standard prices before giving up on them. Defaults to 2.5 s. */
  globalPricesTimeoutMs?: number;
}

/**
 * Payment links, Stripe checkout and portal, and the status the dashboard shows. It never changes
 * billing state from Stripe's side: that is the webhook's job alone. What an admin writes is the
 * start date of a clinic that was live before billing existed, and a clinic's own prices.
 */
export class BillingService {
  private readonly now: () => Date;
  private readonly warn: (message: string) => void;
  private globalPricesCache: { prices: GlobalPrices; at: number } | null = null;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly gateway: BillingGateway,
    private readonly guard: PrismaBillingGuard,
    private readonly options: BillingServiceOptions
  ) {
    this.now = options.now ?? (() => new Date());
    this.warn = options.warn ?? ((message) => console.warn(message));
  }

  /**
   * A payment link an admin sends to a clinic. Only the token's hash is stored, so the link
   * cannot be read back: it is shown once, and "re-send" is a new invite.
   */
  async createInvite(
    clinicId: string,
    { includesOnboarding }: { includesOnboarding: boolean }
  ): Promise<{ url: string; expiresAt: Date }> {
    const billing = await this.prisma.clinicBilling.findUnique({ where: { clinicId } });

    this.refuseIfSubscribed(billing?.status);

    const token = randomBytes(32).toString("base64url");
    const now = this.now();
    const expiresAt = new Date(now.getTime() + INVITE_DAYS * DAY);

    // One live link per clinic: an older one still open next to a new one is how a clinic pays twice.
    await this.prisma.$transaction([
      this.prisma.billingInvite.updateMany({
        where: { clinicId, usedAt: null, expiresAt: { gt: now } },
        data: { expiresAt: now }
      }),
      this.prisma.billingInvite.create({
        data: { clinicId, tokenHash: hashToken(token), expiresAt, includesOnboarding }
      })
    ]);

    return { url: `${this.options.frontendUrl}/pago/${token}`, expiresAt };
  }

  /** The Stripe checkout for a link. Unknown, expired and used links all answer the same. */
  async checkoutForInvite(token: string, interval: BillingInterval): Promise<{ url: string }> {
    const invite = await this.prisma.billingInvite.findUnique({
      where: { tokenHash: hashToken(token) },
      include: { clinic: { select: { billingEmail: true } } }
    });

    if (!invite || invite.usedAt || invite.expiresAt <= this.now()) throw new InviteNotFoundError();

    const billing = await this.prisma.clinicBilling.findUnique({
      where: { clinicId: invite.clinicId }
    });

    this.refuseIfSubscribed(billing?.status);

    // Only a clinic on its own price carries an amount; every other checkout is exactly the standard
    // one, and never needs Stripe's price list.
    const customAmountCents = customFor(billing, interval);

    return this.gateway.createCheckout({
      clinicId: invite.clinicId,
      inviteId: invite.id,
      interval,
      customerId: billing?.stripeCustomerId ?? undefined,
      customerEmail: invite.clinic.billingEmail ?? undefined,
      successUrl: `${this.options.frontendUrl}/pago/exito`,
      cancelUrl: `${this.options.frontendUrl}/pago/cancelado`,
      ...(customAmountCents === null ? {} : { customAmountCents })
    });
  }

  /** What an invite's clinic will pay before IVA, per interval. Null when it is unknown right now. */
  async invitePrices(token: string): Promise<Record<BillingInterval, number | null>> {
    const invite = await this.prisma.billingInvite.findUnique({
      where: { tokenHash: hashToken(token) },
      select: { clinicId: true, usedAt: true, expiresAt: true }
    });

    if (!invite || invite.usedAt || invite.expiresAt <= this.now()) throw new InviteNotFoundError();

    const view = await this.effectivePrices(invite.clinicId);

    return { MONTH: view.MONTH.effectiveCents, YEAR: view.YEAR.effectiveCents };
  }

  /** The standard prices from Stripe, kept for 10 minutes. A failed or slow read is not kept and returns null. */
  private async globalPrices(): Promise<GlobalPrices | null> {
    const nowMs = this.now().getTime();

    if (this.globalPricesCache && nowMs - this.globalPricesCache.at < GLOBAL_PRICES_TTL) {
      return this.globalPricesCache.prices;
    }

    let timer: NodeJS.Timeout | undefined;

    try {
      const timeoutMs = this.options.globalPricesTimeoutMs ?? GLOBAL_PRICES_TIMEOUT;
      const prices = await Promise.race([
        this.gateway.getGlobalPrices(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`no answer after ${timeoutMs} ms`)), timeoutMs);
        })
      ]);

      this.globalPricesCache = { prices, at: nowMs };

      return prices;
    } catch (error) {
      this.warn(
        `Billing: could not read the standard prices from Stripe: ${
          error instanceof Error ? error.message : String(error)
        }`
      );

      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async effectivePrices(clinicId: string): Promise<PriceView> {
    const [billing, global] = await Promise.all([
      this.prisma.clinicBilling.findUnique({ where: { clinicId } }),
      this.globalPrices()
    ]);

    return this.priceView(billing, global);
  }

  private priceView(
    billing: { customMonthlyCents: number | null; customYearlyCents: number | null } | null,
    global: GlobalPrices | null
  ): PriceView {
    const entry = (interval: BillingInterval) => {
      const customCents = customFor(billing, interval);
      const globalCents = global?.amountCents[interval] ?? null;

      return { globalCents, customCents, effectiveCents: customCents ?? globalCents };
    };

    return { MONTH: entry("MONTH"), YEAR: entry("YEAR") };
  }

  /** `undefined` leaves a field as it is, `null` clears it back to the standard price. */
  async setCustomPrices(
    clinicId: string,
    input: { monthlyCents?: number | null; yearlyCents?: number | null }
  ): Promise<PriceView> {
    for (const cents of [input.monthlyCents, input.yearlyCents]) {
      if (cents !== undefined && cents !== null && !isValidCents(cents)) {
        throw new InvalidPriceError();
      }
    }

    const data = {
      ...(input.monthlyCents !== undefined && { customMonthlyCents: input.monthlyCents }),
      ...(input.yearlyCents !== undefined && { customYearlyCents: input.yearlyCents })
    };

    await this.prisma.clinicBilling.upsert({
      where: { clinicId },
      create: { clinicId, ...data },
      update: data
    });

    return this.effectivePrices(clinicId);
  }

  /**
   * Moves a paying clinic's live subscription to its current custom amount, or back to the standard
   * price when there is none. The interval is the one it already pays on; changing it is the portal's job.
   */
  async applyPriceToSubscription(clinicId: string): Promise<void> {
    const billing = await this.prisma.clinicBilling.findUnique({ where: { clinicId } });

    if (
      !billing ||
      (billing.status !== "ACTIVE" && billing.status !== "PAST_DUE") ||
      !billing.stripeSubscriptionId ||
      !billing.interval
    ) {
      throw new NoSubscriptionError();
    }

    await this.gateway.updateSubscriptionPrice({
      subscriptionId: billing.stripeSubscriptionId,
      interval: billing.interval,
      amountCents: customFor(billing, billing.interval)
    });
  }

  async adminView(clinicId: string): Promise<{ prices: PriceView; payments: AdminPayment[] }> {
    const [prices, payments] = await Promise.all([
      this.effectivePrices(clinicId),
      this.prisma.clinicPayment.findMany({
        where: { clinicId },
        orderBy: { paidAt: "desc" },
        take: ADMIN_PAYMENTS,
        select: {
          invoiceNumber: true,
          amountPaidCents: true,
          taxCents: true,
          currency: true,
          paidAt: true,
          hostedInvoiceUrl: true
        }
      })
    ]);

    return { prices, payments };
  }

  /**
   * A clinic that pays, or whose payment failed, already has a subscription. A second checkout would
   * start another one that Stripe also charges, so it is sent to the portal to fix the first.
   */
  private refuseIfSubscribed(status: BillingStatus | undefined): void {
    if (status === "ACTIVE") throw new AlreadyPaidError();

    if (status === "PAST_DUE") {
      throw new AlreadyPaidError(
        "Este centro ya tiene una suscripción con un pago pendiente. Debe actualizar su método de pago desde «Gestionar facturación» en su panel."
      );
    }
  }

  async portalFor(clinicId: string): Promise<{ url: string }> {
    const billing = await this.prisma.clinicBilling.findUnique({ where: { clinicId } });

    if (!billing?.stripeCustomerId) throw new NoSubscriptionError();

    return this.gateway.createPortalSession({
      customerId: billing.stripeCustomerId,
      returnUrl: `${this.options.frontendUrl}/dashboard`,
      // A clinic on its own price must not switch to a standard plan from the portal.
      allowPlanSwitch: billing.customMonthlyCents == null && billing.customYearlyCents == null
    });
  }

  statusFor(clinicId: string): Promise<BillingStatusView> {
    return this.guard.statusFor(clinicId);
  }

  async setBillingStartsAt(clinicId: string, date: Date | null): Promise<void> {
    await this.prisma.clinicBilling.upsert({
      where: { clinicId },
      create: { clinicId, billingStartsAt: date },
      update: { billingStartsAt: date }
    });
  }
}
