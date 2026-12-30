import type { ClinicBilling, Prisma, PrismaClient } from "@prisma/client";

import type { BillingGateway } from "./billing.gateway";
import type { BillingEvent, SubscriptionSnapshot } from "./billing.types";
import { recordClinicPayment } from "./clinic-payment";

/**
 * applied: state changed. duplicate: this event id was already handled. stale: older than the
 * stored state, or about a subscription the clinic no longer uses. unmatched: no clinic of ours.
 * ignored: an event type billing does not act on.
 */
export type ApplyResult = "applied" | "duplicate" | "stale" | "unmatched" | "ignored";

type Tx = Prisma.TransactionClient;

/**
 * Applies Stripe's events to `ClinicBilling`. Webhooks are the only way billing state changes.
 *
 * The event's id, the state change and its processed time are written in ONE transaction. A
 * redelivery finds the id taken and does nothing; a failure rolls the id back too, so Stripe's
 * retry is applied rather than skipped as a duplicate. Network calls to Stripe happen before the
 * transaction opens, so no row is locked while Stripe is slow.
 */
export class BillingEventService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly gateway: Pick<BillingGateway, "getSubscription">,
    private readonly warn: (message: string) => void = (message) => console.warn(message)
  ) {}

  async apply(event: BillingEvent): Promise<ApplyResult> {
    // Cheap early exit for the common redelivery. The insert below is what actually guarantees it.
    const seen = await this.prisma.stripeEvent.findUnique({
      where: { id: event.id },
      select: { id: true }
    });

    if (seen) return "duplicate";

    const snapshot = await this.snapshotFor(event);

    return this.prisma.$transaction(async (tx) => {
      const inserted = await tx.stripeEvent.createMany({
        data: [
          {
            id: event.id,
            type: event.type === "ignored" ? event.stripeType : event.type,
            processedAt: new Date()
          }
        ],
        skipDuplicates: true
      });

      if (inserted.count === 0) return "duplicate";
      if (event.type === "ignored") return "ignored";

      const clinicId = await this.resolveClinicId(tx, event, snapshot);
      const clinic = clinicId
        ? await tx.clinic.findUnique({ where: { id: clinicId }, select: { id: true } })
        : null;

      if (!clinic) {
        this.warn(
          `Billing event ${event.id} (${event.type}) matches no clinic; stored and ignored.`
        );

        return "unmatched";
      }

      // A payment is a fact, whatever the billing state does with the event: recorded before the
      // staleness checks below, which only guard the state.
      if (event.type === "invoice.paid" && event.invoice) {
        await recordClinicPayment(tx, clinic.id, event.invoice);
      }

      // Created if missing without failing when another event creates it first (two first events
      // for one clinic can arrive together), then locked.
      await tx.clinicBilling.createMany({ data: [{ clinicId: clinic.id }], skipDuplicates: true });

      // Two events for one clinic in flight at once must not overwrite each other's change.
      await tx.$queryRaw`SELECT 1 FROM "ClinicBilling" WHERE "clinicId" = ${clinic.id} FOR UPDATE`;

      const current = await tx.clinicBilling.findUniqueOrThrow({ where: { clinicId: clinic.id } });

      if (current.lastStripeEventAt && event.createdAt < current.lastStripeEventAt) return "stale";

      // A second subscription while one is live is never allowed to replace it: the clinic would be
      // billed by Stripe for both while this table knew about one. Left for a person to refund.
      if (
        event.type === "checkout.completed" &&
        (current.status === "ACTIVE" || current.status === "PAST_DUE") &&
        current.stripeSubscriptionId &&
        current.stripeSubscriptionId !== event.subscriptionId
      ) {
        this.warn(
          `Clinic ${clinic.id} completed a second subscription ${event.subscriptionId} while ${current.stripeSubscriptionId} is ${current.status}. Not applied: cancel and refund the new one in Stripe.`
        );

        return "stale";
      }

      // Events about a subscription the clinic replaced describe the past, except a new checkout,
      // which is how a clinic that cancelled starts again.
      const about = event.type === "checkout.completed" ? null : (snapshot?.id ?? null);

      if (about && current.stripeSubscriptionId && about !== current.stripeSubscriptionId) {
        return "stale";
      }

      await tx.clinicBilling.update({
        where: { id: current.id },
        data: this.nextState(current, event, snapshot)
      });

      if (event.type === "checkout.completed" && event.inviteId) {
        await tx.billingInvite.updateMany({
          where: { id: event.inviteId, clinicId: clinic.id, usedAt: null },
          data: { usedAt: new Date() }
        });
      }

      return "applied";
    });
  }

  /** What Stripe says about the subscription an event concerns, read before the transaction. */
  private async snapshotFor(event: BillingEvent): Promise<SubscriptionSnapshot | null> {
    switch (event.type) {
      case "checkout.completed":
        return this.gateway.getSubscription(event.subscriptionId);

      case "subscription.updated":
      case "subscription.deleted":
        return event.subscription;

      case "invoice.paid":
        return event.subscriptionId ? this.gateway.getSubscription(event.subscriptionId) : null;

      // Read from Stripe whatever we already know: whether the CLINIC is past due is the
      // subscription's status, not the fact that some invoice failed. A failed proration invoice
      // from a plan switch leaves the subscription active.
      case "invoice.payment_failed":
        return event.subscriptionId ? this.gateway.getSubscription(event.subscriptionId) : null;

      default:
        return null;
    }
  }

  private async resolveClinicId(
    tx: Tx,
    event: Exclude<BillingEvent, { type: "ignored" }>,
    snapshot: SubscriptionSnapshot | null
  ): Promise<string | undefined> {
    if (event.type === "checkout.completed") return event.clinicId;

    const customerId =
      snapshot?.customerId ?? ("customerId" in event ? event.customerId : undefined);
    const byCustomer = customerId
      ? await tx.clinicBilling.findUnique({
          where: { stripeCustomerId: customerId },
          select: { clinicId: true }
        })
      : null;

    return byCustomer?.clinicId ?? snapshot?.clinicId;
  }

  private nextState(
    current: ClinicBilling,
    event: Exclude<BillingEvent, { type: "ignored" }>,
    snapshot: SubscriptionSnapshot | null
  ): Prisma.ClinicBillingUpdateInput {
    const data: Prisma.ClinicBillingUpdateInput = {
      lastStripeEventAt: event.createdAt
    };

    if (snapshot) {
      // A checkout replaces the subscription; anything else only fills in what is missing.
      if (event.type === "checkout.completed" || !current.stripeCustomerId) {
        data.stripeCustomerId = snapshot.customerId;
      }

      if (event.type === "checkout.completed" || !current.stripeSubscriptionId) {
        data.stripeSubscriptionId = snapshot.id;
      }

      if (snapshot.interval) data.interval = snapshot.interval;
      if (snapshot.currentPeriodEnd) data.currentPeriodEnd = snapshot.currentPeriodEnd;

      const state = event.type === "subscription.deleted" ? "CANCELED" : snapshot.state;

      if (state === "ACTIVE") {
        data.status = "ACTIVE";
        data.pastDueSince = null;
      } else if (state === "PAST_DUE") {
        data.status = "PAST_DUE";
        data.pastDueSince = current.pastDueSince ?? event.createdAt;
      } else if (state === "CANCELED") {
        data.status = "CANCELED";
      }
    }

    return data;
  }
}
