import { describe, expect, it } from "vitest";

import { PRESET_A_REWARDS } from "../../src/modules/onboarding/tier-algorithm";
import { slotKindOf } from "../../src/modules/onboarding/tier-algorithm-slots";

/**
 * What kind of thing each reward name in the preset is, in the product's terms: a gift from the
 * catalogue (retail or treatment), a perk, the benefits of a new tier, or not decided yet.
 */
describe("slotKindOf", () => {
  it.each([
    ["retail_product", "premio-retail"],
    ["low_cost_treatment", "premio-treatment"],
    ["booster_x2", "perk-doble"],
    ["diagnosis_cross_sell", "perk-diag"],
    ["surprise_reward", "perk-sorpresa"],
    ["silver_tier_benefits", "tier-benefits"],
    ["gold_tier_benefits", "tier-benefits"],
    ["platinum_tier_benefits", "tier-benefits"],
    ["diamond_tier_benefits", "tier-benefits"],
    ["tbd", "pending"],
    ["", "pending"]
  ])("maps %j to %s", (reward, kind) => {
    expect(slotKindOf(reward)).toBe(kind);
  });

  it("knows every reward name Preset A uses, so no slot is silently left pending", () => {
    const pendingNames = new Set(
      Object.values(PRESET_A_REWARDS).filter((reward) => slotKindOf(reward) === "pending")
    );

    // `tbd` is the one name the team has not decided yet (Platinum 1-4 and Diamond 1).
    expect([...pendingNames]).toEqual(["tbd"]);
  });

  it("treats a name it does not know as pending, never as an error", () => {
    for (const unknown of ["mystery_gift", "retail_product ", "RETAIL_PRODUCT", "constructor"]) {
      expect(slotKindOf(unknown)).toBe("pending");
    }
  });
});
