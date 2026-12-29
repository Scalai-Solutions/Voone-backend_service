import type { BillingInterval } from "@prisma/client";

/** The slice of the app config billing reads, so tests can pass plain values. */
export interface BillingEnv {
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  STRIPE_PRICE_MONTHLY?: string;
  STRIPE_PRICE_YEARLY?: string;
  STRIPE_TAX_RATE_ES_21?: string;
  STRIPE_PORTAL_CONFIGURATION?: string;
  STRIPE_PORTAL_CONFIGURATION_CUSTOM?: string;
}

export interface BillingSettings {
  secretKey: string;
  webhookSecret: string;
  prices: Record<BillingInterval, string>;
  taxRateId: string;
  portalConfigurationId?: string;
  /** The portal configuration without plan switching, for clinics on their own price. */
  portalConfigurationCustomId?: string;
}

/**
 * Null means billing is off: a deploy without the Stripe variables behaves exactly as before.
 * It is all or nothing, so a half-configured environment never charges at a wrong price or
 * collects without VAT.
 */
export const billingSettings = (env: BillingEnv): BillingSettings | null => {
  const {
    STRIPE_SECRET_KEY: secretKey,
    STRIPE_WEBHOOK_SECRET: webhookSecret,
    STRIPE_PRICE_MONTHLY: monthly,
    STRIPE_PRICE_YEARLY: yearly,
    STRIPE_TAX_RATE_ES_21: taxRateId
  } = env;

  if (!secretKey || !webhookSecret || !monthly || !yearly || !taxRateId) return null;

  return {
    secretKey,
    webhookSecret,
    prices: { MONTH: monthly, YEAR: yearly },
    taxRateId,
    portalConfigurationId: env.STRIPE_PORTAL_CONFIGURATION,
    portalConfigurationCustomId: env.STRIPE_PORTAL_CONFIGURATION_CUSTOM
  };
};
