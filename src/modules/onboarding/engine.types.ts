import type { FrequencyKey } from "./tier-algorithm";
import type { SlotKind } from "./tier-algorithm-slots";

/**
 * The onboarding engine's vocabulary.
 *
 * A centre uploads its catalogue and answers six questions; the engine turns that into a
 * complete loyalty programme — tier thresholds, a ladder of rewards drawn from the
 * centre's own price list, interleaved perks, a recurring reward and a referral ladder.
 *
 * Ported from the reference implementation `src/engine.cjs` v1.2.0, which the partners
 * validated against a spreadsheet. The reference is the specification: where this file
 * and the guide disagree, the reference wins, and tests/onboarding/reference holds a copy
 * so that claim is checked rather than asserted.
 */

/** Category codes. Each catalogue row ends up in exactly one. */
export type CategoryCode =
  | "FAC"
  | "APF"
  | "MAS"
  | "COR"
  | "LAS"
  | "CER"
  | "PEL"
  | "UNA"
  | "CEJ"
  | "COS"
  | "PRE"
  | "DIA"
  | "MFA"
  | "MNF";

export type TierCode = "bronce" | "plata" | "oro" | "platino" | "diamante";

export type Segment = "low" | "mid" | "high";

export type Objective = "equilibrado" | "mas_visitas" | "mas_gasto" | "mas_clientes_nuevos";

export type InvestmentLevel = "conservador" | "equilibrado" | "generoso";

export type OccupancyLevel = "o1" | "o2" | "o3" | "o4";

/** One row of the centre's price list, before classification. */
export interface CatalogItem {
  /**
   * Stable per centre, and part of every tie-break — so it must not change between runs.
   * Two runs over the same catalogue with different ids can produce different ladders.
   */
  id: string;
  name: string;
  /** Sale price in euros, VAT included. Rows priced at 0 are never rewards. */
  price: number;
  /** Retail product. Forces category COS. */
  product?: boolean;
  /** Category chosen by the centre. Beats keyword classification. */
  cat?: CategoryCode;
  /** Per-item cost ratio, 0 to 1. Beats the category default. */
  costPct?: number | null;
  /** The price is a guess, so the row is excluded from ticket estimation. */
  estimated?: boolean;
  /**
   * The centre's "Prize (Y/N)" answer: true for Y, false for N, absent when it never said. Once any
   * row of a catalogue has an answer, only the rows marked Y can be a prize.
   */
  prize?: boolean;
  /** Where an existing classification came from. Set by classify. */
  src?: string;
}

/** A catalogue row after classification. `cat` is now certain. */
export interface ClassifiedItem extends CatalogItem {
  cat: CategoryCode;
  src: string;
  /** Nothing matched, so the centre must choose. Blocks approval. */
  review?: boolean;
  /**
   * Set by `classify` when the catalogue carries prize answers and this row is not marked Y. Such a
   * row is never a prize: not a milestone reward, a tier gift, a perk's item, nor a hand pick.
   */
  prizeOff?: boolean;
}

/**
 * The six onboarding answers.
 *
 * `ticket` and `freq` are null when the centre accepted the engine's own estimate, which
 * is the common case — the pre-selected bucket is computed from the catalogue.
 */
export interface Answers {
  ticket?: string | null;
  freq?: string | null;
  /**
   * The centre's own exact figures, which win over the buckets above when set. The buckets stay
   * as quick picks; these are what the programme is actually built from. Everything downstream
   * — every threshold, budget and reward — flows from annual spend (ticket × visits), so
   * changing either one regenerates the whole programme.
   */
  ticketValue?: number | null;
  visitsValue?: number | null;
  objective: Objective;
  investment: InvestmentLevel;
  occupancy: OccupancyLevel;
  /**
   * Active clients per year. Sizes an internal revenue projection that this port
   * deliberately omits, so it changes nothing about the programme. Carried only so the
   * answer set matches the reference.
   */
  members?: string;
}

/** A reward candidate: one catalogue row priced at what it costs the centre. */
export interface Candidate {
  id: string;
  name: string;
  cat: CategoryCode;
  /** What the client sees: the sale price. */
  value: number;
  /** What the centre pays, after the category ratio and any chair-time multiplier. */
  cost: number;
}

/** One or more candidates given together. Pairs must come from different categories. */
export interface RewardOption {
  items: Candidate[];
  value: number;
  cost: number;
}

export type PerkKind = "diag" | "doble" | "mejora" | "sorpresa";

export interface Perk {
  kind: PerkKind;
  name: string;
  desc: string;
  /** Imputed cost to the centre. Zero for a free diagnosis. */
  cost: number;
  /** Only for `sorpresa`: the items the centre may choose from at redemption. */
  pool?: Candidate[];
}

export type MilestoneType = "premio" | "ventaja" | "nivel";

/** One rung of the ladder, before a reward or perk is attached. */
export interface Milestone {
  /** 1-based position across the whole ladder. */
  n: number;
  /** Which of the four tier-to-tier segments this sits in, 1 to 4. */
  tramo: number;
  type: MilestoneType;
  /** Progress euros at which it unlocks. */
  th: number;
  /** Only on a `nivel` milestone: the tier entered. */
  tier?: TierCode;
  /** Cost budget, cost cap and value target. Zero on perk and tier milestones. */
  cb: number;
  cap: number;
  V: number;
  /** True in the first segment, where only `early` categories are normally allowed. */
  early?: boolean;
  perk?: Perk;
  /**
   * Only on a programme the tier algorithm built: what kind of step this is (a product gift, a
   * treatment gift, a perk, a tier-up, or one still to be chosen). Edits read it to keep a step what
   * the algorithm made it. Absent on every programme the old engine made.
   */
  slot?: SlotKind;
}

export interface LadderSegment {
  i: number;
  tier: TierCode;
  gap: number;
  start: number;
  end: number;
  budget: number;
  realVisits?: number;
  hitos?: number;
  ventajas?: number;
}

export interface Ladder {
  /** Geometric growth between segments. */
  R: number;
  /** Total years to Diamante. */
  Y: number;
  tramos: LadderSegment[];
  ms: Milestone[];
  inv: number;
  P: number;
  S: number;
  visitsSilver: number;
  floorApplied: boolean;
  counts: number[];
  last: Milestone;
}

/**
 * What a programme built by the tier algorithm remembers about how it was built, so that redrafting
 * it asks the same question and an edit knows which rules apply. Absent on every programme the old
 * engine made.
 */
export interface AlgorithmMeta {
  /** The generator's own version, as stamped in `engineVersion`. */
  version: string;
  /** The visit frequency the clinic's programme was built for (one of the algorithm's six). */
  frequency: FrequencyKey;
  /** How many visits in the first Bronce milestone sits: Voone staff choose 1 or 1.25 when onboarding. */
  firstMilestoneVisits: 1 | 1.25;
}

export interface Estimates {
  segment: Segment;
  /** Estimated from the catalogue. */
  tEst: number;
  fEst: number;
  /** The pre-selected bucket ids. */
  tPre: string;
  fPre: string;
  /** What the programme actually uses, after the centre's answers. */
  ticket: number;
  visits: number;
  /** Annual spend of a regular client. Everything scales from this. */
  A: number;
  AEst: number;
  inRange: boolean;
  hasDia: boolean;
  catRows: Array<{
    cat: CategoryCode;
    name: string;
    n: number;
    median: number;
    w: number;
    iv: number;
  }>;
}

/** A reward the admin chose that is not catalogue items: double points, a surprise, or free text. */
export type SpecialRewardKind = "doble" | "sorpresa" | "libre";

export interface SpecialReward {
  kind: SpecialRewardKind;
  /** The title a member sees, unless the centre wrote a `label`. For `libre`, the admin's text. */
  name: string;
  /** What it is, for the screens that describe it. Empty for `libre`. */
  desc: string;
  /** Only for `sorpresa`: what reception may give when it is redeemed. */
  pool?: Candidate[];
}

export interface ChosenReward {
  m: Milestone;
  /** For a `special` reward: no items, its value (0, or the free text's price) and its cost. */
  o: RewardOption;
  /**
   * Set when the admin turned this reward into double points, a surprise or a free text. It is then
   * issued as that (see `programView`); absent, the reward is the catalogue items in `o`.
   */
  special?: SpecialReward;
  /** Up to two swaps the centre may make without breaking the ladder's ordering. */
  alts: RewardOption[];
  /**
   * The title the centre wrote for this reward, replacing the one derived from the item names.
   * Text only: the items, their value and the cost are what issuing and the rules read, and a
   * label never changes them. Cleared whenever the reward is swapped.
   */
  label?: string;
}

export interface ReferralStep {
  n: number;
  V: number;
  cap: number;
  o: RewardOption;
  name: string;
}

export interface TierGift {
  birthday?: RewardOption;
  /** Set only when the centre typed the gift: `birthday` then has no items and its price as value. */
  birthdayName?: string;
}

/** A tier's multiplier and discount when the centre changed them; an absent field is the config's. */
export interface TierRule {
  mult?: number;
  discount?: number;
}

/** Everything the engine produces. Persist it whole, with the catalogue and answers. */
/** One generated line's display override. An absent field means "as generated". */
export interface BenefitOverride {
  text?: string;
  hidden?: boolean;
}

export interface Program {
  engineVersion: string;
  configVersion: string;
  catalog: ClassifiedItem[];
  est: Estimates;
  lad: Ladder;
  chosen: ChosenReward[];
  /**
   * The reward that repeats after Diamante. `label` and `special` as on ChosenReward; the label is
   * cleared whenever the reward is re-picked. `picked`: the admin chose it on "Cambiar", so a swap
   * of the last ladder reward never re-picks it.
   */
  rec: {
    every: number;
    o: RewardOption;
    label?: string;
    special?: SpecialReward;
    picked?: true;
  };
  gifts: Record<TierCode, TierGift>;
  /**
   * Benefits the centre wrote itself, per tier (founders' E2E item 27). Shown after the ones the
   * engine derives from its rules; they are text only and change nothing at runtime.
   */
  customBenefits?: Partial<Record<TierCode, string[]>>;
  /**
   * What the centre changed in the lines the engine GENERATES for a tier: new words, or hidden,
   * by the line's stable key (see `benefit-lines.ts`). Display only, like `customBenefits`: the
   * multiplier, the discount and every other rule keep running as generated, only the sentence a
   * client reads changes. Absent until the centre edits one; the engine never writes it.
   */
  benefitOverrides?: Partial<Record<TierCode, Record<string, BenefitOverride>>>;
  /**
   * The multiplier and discount the centre set for a tier, over `TIER_BENEFITS` (see
   * `tierBenefitOf`). Unlike the two fields above these are REAL: visits apply them. Absent until
   * the centre changes one, so every programme made before it runs exactly as generated.
   */
  tierRules?: Partial<Record<TierCode, TierRule>>;
  perks: { kinds: string[]; pool: Candidate[]; dias: ClassifiedItem[] };
  refLad: ReferralStep[];
  /** Progress granted to a referred client when they join: `P.welcomeProgress`, whatever was stored. */
  welcome: number;
  /** How the programme bent to fit the catalogue. Informational, not errors. */
  adapt: string[];
  /** Real problems the centre must resolve before approving. Blocking. */
  review: string[];
  guarantees: Array<[string, boolean]>;
  /** Set only on a programme the tier algorithm built. */
  algorithm?: AlgorithmMeta;
  totalCost: number;
  perkCost: number;
  costPct: number;
  diamondReal: number;
  /** Progress euros actually required at each milestone, after tier multipliers. */
  realTh: Record<number, number>;
  /**
   * The programme exactly as the engine generated it, before any edit (see `createDraft`). Written
   * once when a draft is created, copied verbatim by a clone, and never modified: it is what the
   * five-year comparison measures an edited plan against. The engine itself never sets it, and no
   * presentation or response carries it. Absent on drafts made before it existed.
   */
  recommended?: Omit<Program, "recommended">;
}

/** Returned instead of a Program when the catalogue cannot support one. */
export interface EngineError {
  error: string;
  catalog: ClassifiedItem[];
  est?: Estimates;
}

export type EngineResult = Program | EngineError;

export const isEngineError = (result: EngineResult): result is EngineError =>
  (result as EngineError).error !== undefined;
