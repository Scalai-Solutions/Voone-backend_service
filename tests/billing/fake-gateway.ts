import { BillingSignatureError } from "../../src/modules/billing/billing.errors";
import type { BillingGateway } from "../../src/modules/billing/billing.gateway";
import type {
  BillingEvent,
  CreateCheckoutInput,
  CreatePortalInput,
  SubscriptionSnapshot
} from "../../src/modules/billing/billing.types";

/** The signature the fake accepts. Anything else is a forged webhook. */
export const GOOD_SIGNATURE = "good-signature";

/**
 * Stripe stand-in for tests: no network, and every call is recorded. Subscriptions are whatever a
 * test put in `subscriptions`; webhooks are JSON bodies in Voone's own event shape.
 */
export class FakeGateway implements BillingGateway {
  subscriptions = new Map<string, SubscriptionSnapshot>();
  checkouts: CreateCheckoutInput[] = [];
  portals: CreatePortalInput[] = [];
  failNextRetrieve = false;

  async createCheckout(input: CreateCheckoutInput): Promise<{ url: string }> {
    this.checkouts.push(input);

    return { url: `https://checkout.fake/${input.clinicId}/${input.interval}` };
  }

  async createPortalSession(input: CreatePortalInput): Promise<{ url: string }> {
    this.portals.push(input);

    return { url: `https://portal.fake/${input.customerId}` };
  }

  async getSubscription(subscriptionId: string): Promise<SubscriptionSnapshot> {
    if (this.failNextRetrieve) {
      this.failNextRetrieve = false;
      throw new Error("Stripe is down");
    }

    const found = this.subscriptions.get(subscriptionId);

    if (!found) throw new Error(`no fake subscription ${subscriptionId}`);

    return found;
  }

  verifyWebhook(rawBody: Buffer, signature: string | undefined): BillingEvent {
    if (signature !== GOOD_SIGNATURE) throw new BillingSignatureError();

    const parsed = JSON.parse(rawBody.toString()) as BillingEvent & { createdAt: string };

    return { ...parsed, createdAt: new Date(parsed.createdAt) } as BillingEvent;
  }
}

export const subscription = (over: Partial<SubscriptionSnapshot> = {}): SubscriptionSnapshot => ({
  id: "sub_1",
  customerId: "cus_1",
  state: "ACTIVE",
  interval: "MONTH",
  currentPeriodEnd: new Date("2027-01-10T00:00:00.000Z"),
  ...over
});
