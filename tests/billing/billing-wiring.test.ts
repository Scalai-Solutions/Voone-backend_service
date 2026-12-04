import { readFileSync } from "node:fs";
import path from "node:path";

import { PrismaClient } from "@prisma/client";
import { describe, expect, it } from "vitest";

import type { BillingSettings } from "../../src/modules/billing/billing.config";
import { buildBilling } from "../../src/modules/billing/billing.composition";

const SETTINGS: BillingSettings = {
  secretKey: "sk_test_x",
  webhookSecret: "whsec_x",
  prices: { MONTH: "price_m", YEAR: "price_y" },
  taxRateId: "txr_x"
};

describe("billing composition", () => {
  const db = new PrismaClient();

  it("builds nothing when billing is off, so nothing is enforced", () => {
    expect(buildBilling(null, db, "https://app.voone.test")).toBeNull();
  });

  it("builds the whole module when billing is configured", () => {
    const billing = buildBilling(SETTINGS, db, "https://app.voone.test");

    expect(billing).not.toBeNull();
    expect(billing?.guard).toBeDefined();
    expect(billing?.service).toBeDefined();
    expect(billing?.events).toBeDefined();
    expect(billing?.gateway).toBeDefined();
  });
});

describe("app.ts", () => {
  /**
   * The webhook verifies a signature over the exact bytes Stripe sent. express.json() would parse
   * and re-serialise them, so the webhook has to be mounted first. buildApp pulls in queues and
   * Redis and is imported by no test, so this holds the order by reading the file.
   */
  it("mounts the Stripe webhook before the JSON body parser", () => {
    const source = readFileSync(path.resolve(__dirname, "../../src/app.ts"), "utf8");
    const webhook = source.indexOf('"/api/v1/webhooks/stripe"');
    const json = source.indexOf("app.use(express.json())");

    expect(webhook).toBeGreaterThan(-1);
    expect(json).toBeGreaterThan(-1);
    expect(webhook).toBeLessThan(json);
  });
});
