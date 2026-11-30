import { BOOSTER_REWARD } from "./tier-algorithm";

/**
 * What a reward name in the tier algorithm's preset is, in the product's terms.
 *
 * The algorithm only names a *type* ("retail_product", "booster_x2"); the stored programme needs a
 * milestone kind and, for a gift, a catalogue item. This is the one place that mapping lives:
 *
 * - `premio-retail` / `premio-treatment`: a gift chosen from the clinic's catalogue, products or
 *   treatments respectively;
 * - `perk-doble` / `perk-diag` / `perk-sorpresa`: the existing perks (double points on the next
 *   paid visit, a free diagnosis, a surprise from a pool);
 * - `tier-benefits`: the step up to a tier, which issues nothing itself (the tier's benefits do);
 * - `pending`: not decided (`tbd`) or not recognised. Nothing is invented for it: the clinic
 *   chooses, and a programme cannot be published while one is left.
 */
export type SlotKind =
  | "premio-retail"
  | "premio-treatment"
  | "perk-doble"
  | "perk-diag"
  | "perk-sorpresa"
  | "tier-benefits"
  | "pending";

// A Map, not an object: a name such as "constructor" must not find a property of Object.prototype.
const KINDS = new Map<string, SlotKind>([
  ["retail_product", "premio-retail"],
  ["low_cost_treatment", "premio-treatment"],
  [BOOSTER_REWARD, "perk-doble"],
  ["diagnosis_cross_sell", "perk-diag"],
  ["surprise_reward", "perk-sorpresa"]
]);

export const slotKindOf = (reward: string): SlotKind =>
  /^(silver|gold|platinum|diamond)_tier_benefits$/.test(reward)
    ? "tier-benefits"
    : (KINDS.get(reward) ?? "pending");
