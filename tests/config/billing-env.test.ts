import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const NAMES = [
  "STRIPE_SECRET_KEY",
  "STRIPE_WEBHOOK_SECRET",
  "STRIPE_PRICE_MONTHLY",
  "STRIPE_PRICE_YEARLY",
  "STRIPE_TAX_RATE_ES_21",
  "STRIPE_PORTAL_CONFIGURATION"
] as const;

const FULL = {
  STRIPE_SECRET_KEY: "sk_test_abc",
  STRIPE_WEBHOOK_SECRET: "whsec_abc",
  STRIPE_PRICE_MONTHLY: "price_month",
  STRIPE_PRICE_YEARLY: "price_year",
  STRIPE_TAX_RATE_ES_21: "txr_iva21",
  STRIPE_PORTAL_CONFIGURATION: "bpc_portal"
};

const without = <K extends keyof typeof FULL>(key: K): Partial<typeof FULL> =>
  Object.fromEntries(Object.entries(FULL).filter(([name]) => name !== key));

const saved: Record<string, string | undefined> = {};

// config/env.ts parses at import time; empty strings stand for "unset" (see bunny-env.test.ts).
const load = async (values: Partial<Record<(typeof NAMES)[number], string>>) => {
  for (const name of NAMES) process.env[name] = values[name] ?? "";

  vi.resetModules();

  const { config } = await import("../../src/config/env");
  const { billingSettings } = await import("../../src/modules/billing/billing.config");

  return { config, settings: billingSettings(config) };
};

beforeEach(() => {
  for (const name of NAMES) saved[name] = process.env[name];
});

afterEach(() => {
  for (const name of NAMES) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
});

describe("billing configuration", () => {
  it("is off when nothing is set, so a deploy without Stripe runs as before", async () => {
    const { settings } = await load({});

    expect(settings).toBeNull();
  });

  it("is on when the key, webhook secret, both prices and the tax rate are set", async () => {
    const { settings } = await load(FULL);

    expect(settings).toMatchObject({
      secretKey: "sk_test_abc",
      webhookSecret: "whsec_abc",
      prices: { MONTH: "price_month", YEAR: "price_year" },
      taxRateId: "txr_iva21",
      portalConfigurationId: "bpc_portal"
    });
  });

  it("stays off when any required value is missing", async () => {
    for (const name of NAMES.filter((n) => n !== "STRIPE_PORTAL_CONFIGURATION")) {
      const { settings } = await load(without(name));

      expect(settings, name).toBeNull();
    }
  });

  it("does not need the portal configuration id", async () => {
    const { settings } = await load(without("STRIPE_PORTAL_CONFIGURATION"));

    expect(settings?.portalConfigurationId).toBeUndefined();
  });

  it("refuses values that are obviously the wrong kind of id", async () => {
    await expect(load({ ...FULL, STRIPE_PRICE_MONTHLY: "prod_wrong" })).rejects.toThrow();
    await expect(load({ ...FULL, STRIPE_WEBHOOK_SECRET: "sk_test_oops" })).rejects.toThrow();
    await expect(load({ ...FULL, STRIPE_SECRET_KEY: "pk_test_publishable" })).rejects.toThrow();
  });
});
