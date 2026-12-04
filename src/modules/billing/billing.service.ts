import { createHash, randomBytes } from "node:crypto";

import type { BillingInterval, PrismaClient } from "@prisma/client";

import { AlreadyPaidError, InviteNotFoundError, NoSubscriptionError } from "./billing.errors";
import type { BillingGateway } from "./billing.gateway";
import type { BillingStatusView, PrismaBillingGuard } from "./billing.guard";

const INVITE_DAYS = 14;
const DAY = 24 * 60 * 60 * 1000;

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

export interface BillingServiceOptions {
  /** Where the clinic's browser lands: payment pages, and the dashboard after the portal. */
  frontendUrl: string;
  now?: () => Date;
}

/**
 * Payment links, Stripe checkout and portal, and the status the dashboard shows. It never changes
 * billing state from Stripe's side: that is the webhook's job alone. The one thing an admin
 * writes is the start date of a clinic that was live before billing existed.
 */
export class BillingService {
  private readonly now: () => Date;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly gateway: BillingGateway,
    private readonly guard: PrismaBillingGuard,
    private readonly options: BillingServiceOptions
  ) {
    this.now = options.now ?? (() => new Date());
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

    if (billing?.status === "ACTIVE") throw new AlreadyPaidError();

    const token = randomBytes(32).toString("base64url");
    const expiresAt = new Date(this.now().getTime() + INVITE_DAYS * DAY);

    await this.prisma.billingInvite.create({
      data: { clinicId, tokenHash: hashToken(token), expiresAt, includesOnboarding }
    });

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

    if (billing?.status === "ACTIVE") throw new AlreadyPaidError();

    return this.gateway.createCheckout({
      clinicId: invite.clinicId,
      inviteId: invite.id,
      interval,
      customerEmail: invite.clinic.billingEmail ?? undefined,
      successUrl: `${this.options.frontendUrl}/pago/exito`,
      cancelUrl: `${this.options.frontendUrl}/pago/cancelado`
    });
  }

  async portalFor(clinicId: string): Promise<{ url: string }> {
    const billing = await this.prisma.clinicBilling.findUnique({ where: { clinicId } });

    if (!billing?.stripeCustomerId) throw new NoSubscriptionError();

    return this.gateway.createPortalSession({
      customerId: billing.stripeCustomerId,
      returnUrl: `${this.options.frontendUrl}/dashboard`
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
