/**
 * Voone's tier and milestone algorithm ("Algoritmo_2", Preset A), as the team's executable reference
 * defines it (`tests/onboarding/reference/algoritmo_2.py`), ported without changing a rule.
 *
 * What it does. From how often a clinic's clients come back it works out how many visits a member
 * makes over the programme's five years (`T`), shares that between the four tiers below Diamond,
 * spaces a tier's milestones by how many visits it holds, and turns each milestone's distance in
 * visits into the points that reach it: visits × average ticket × 10 points a euro × the tier's
 * multiplier. Diamond is one stretch that repeats.
 *
 * What it is not, yet. Nothing calls this: the live engine (`engine.ts`) still builds every
 * programme. This module is the algorithm alone, proved against the reference's cases, so that wiring
 * it in is a separate and reviewable step. Tier names are the reference's (English); the product's
 * are Spanish (bronce, plata, oro, platino, diamante) and are mapped where it is wired in.
 *
 * Every figure the reference marks "fixed by Voone, not editable by the clinic" lives in
 * `ALGORITHM_PARAMS`; what a clinic brings is `ClinicInput`.
 */

export const ALGORITHM_VERSION = "2.0.0-reference";

export const TIER_NAMES = ["bronze", "silver", "gold", "platinum", "diamond"] as const;
export type AlgorithmTier = (typeof TIER_NAMES)[number];

export type FrequencyKey =
  | "weekly"
  | "every_3_weeks"
  | "monthly"
  | "every_6_8_weeks"
  | "every_2_3_months"
  | "every_4_6_months";

type TierRange = Record<Exclude<AlgorithmTier, "diamond">, readonly [number, number]>;

export interface AlgorithmParams {
  programYears: number;
  xpPerEuro: number;
  /** Thresholds are rounded to a multiple of this many points. */
  xpRounding: number;
  /** Visits a year for each frequency a clinic can pick. */
  frequencies: Record<FrequencyKey, number>;
  /** Share of the programme's total visits a member spends in each tier before moving up. */
  share: Record<AlgorithmTier, number>;
  /** How few and how many milestones a tier holds. */
  milestonesMinMax: TierRange;
  /** The shortest and longest distance, in visits, between two milestones of a tier. */
  spacingMinMax: Record<AlgorithmTier, readonly [number, number]>;
  /** Bronze's first milestone is this many visits in. */
  bronzeFirstMilestoneT: number;
  /** The last step of a tier, up to the next, is this many visits. */
  tierUpT: number;
  /** After an x2 booster the next stretch is this many visits longer, to keep its pace. */
  boosterExtraT: number;
}

export const ALGORITHM_PARAMS: AlgorithmParams = {
  programYears: 5,
  xpPerEuro: 10,
  xpRounding: 10,
  frequencies: {
    weekly: 48,
    every_3_weeks: 17.3,
    monthly: 12.1,
    every_6_8_weeks: 7.4,
    every_2_3_months: 5.1,
    every_4_6_months: 2.4
  },
  share: { bronze: 0.1, silver: 0.23, gold: 0.32, platinum: 0.35, diamond: 0 },
  milestonesMinMax: { bronze: [2, 3], silver: [2, 5], gold: [2, 6], platinum: [2, 4] },
  spacingMinMax: {
    bronze: [1, 2],
    silver: [1.75, 4],
    gold: [2.5, 6.5],
    platinum: [3.5, 11.5],
    diamond: [4.5, 16.5]
  },
  bronzeFirstMilestoneT: 1.25,
  tierUpT: 1,
  boosterExtraT: 1
};

/** The reward a milestone gives, by the name the preset uses for its place in the ladder. */
export type RewardsByPosition = Readonly<Record<string, string>>;

/** The reward name that makes the next stretch longer. */
export const BOOSTER_REWARD = "booster_x2";

export interface ClinicInput {
  frequency: FrequencyKey;
  /** Euros. */
  averageTicket: number;
  /** What a euro is worth in each tier. The reference's defaults are `DEFAULT_MULTIPLIERS`. */
  multipliers: Readonly<Record<AlgorithmTier, number>>;
  rewards: RewardsByPosition;
}

export const DEFAULT_MULTIPLIERS: Readonly<Record<AlgorithmTier, number>> = {
  bronze: 1,
  silver: 1,
  gold: 1.1,
  platinum: 1.2,
  diamond: 1.3
};

/** Preset A: the reward type at each position, `tbd` where the team has not decided yet. */
export const PRESET_A_REWARDS: RewardsByPosition = {
  "bronze milestone 1": "retail_product",
  "bronze milestone 2": "diagnosis_cross_sell",
  "bronze milestone 3": "booster_x2",
  "bronze to silver": "silver_tier_benefits",
  "silver milestone 1": "low_cost_treatment",
  "silver milestone 2": "booster_x2",
  "silver milestone 3": "surprise_reward",
  "silver milestone 4": "low_cost_treatment",
  "silver milestone 5": "low_cost_treatment",
  "silver to gold": "gold_tier_benefits",
  "gold milestone 1": "retail_product",
  "gold milestone 2": "low_cost_treatment",
  "gold milestone 3": "surprise_reward",
  "gold milestone 4": "low_cost_treatment",
  "gold milestone 5": "low_cost_treatment",
  "gold milestone 6": "retail_product",
  "gold to platinum": "platinum_tier_benefits",
  "platinum milestone 1": "tbd",
  "platinum milestone 2": "tbd",
  "platinum milestone 3": "tbd",
  "platinum milestone 4": "tbd",
  "platinum to diamond": "diamond_tier_benefits",
  "diamond milestone 1": "tbd"
};

export interface MilestoneRow {
  tier: AlgorithmTier;
  /** The position's name, such as "silver milestone 2" or "gold to platinum". */
  milestone: string;
  /** Visits from the previous milestone to this one, including any booster allowance. */
  T: number;
  reward: string;
  /** Points that reach it, counted from the start of the programme. */
  xpThreshold: number;
}

/** The last tier: one stretch, and one reward, repeating for as long as the member stays. */
export interface DiamondCycle {
  T: number;
  /** Points at which Diamond starts, unrounded. */
  baseXp: number;
  xpPerCycle: number;
  reward: string;
}

export interface BuiltProgram {
  /** Visits over the programme's years. */
  tTotal: number;
  rows: MilestoneRow[];
  diamond: DiamondCycle;
}

/** Excel's ROUND for the non-negative figures here: a half rounds up (Python's own `round` takes 2.5 to 2). */
export const roundExcel = (x: number): number => Math.floor(x + 0.5 + 1e-9);

/**
 * The distance, in visits, between two milestones of `tier`: its shortest when the programme is
 * short, its longest when it is long, and a step in between. Bronze has only the two ends.
 */
export const spacing = (
  tier: AlgorithmTier,
  tTotal: number,
  params: AlgorithmParams = ALGORITHM_PARAMS
): number => {
  const [lo, hi] = params.spacingMinMax[tier];

  if (tier === "bronze") return tTotal > 120 ? hi : lo;
  if (tTotal > 120) return hi;
  if (tTotal > 70) return lo + (hi - lo) / 2;
  if (tTotal > 40) return lo + (hi - lo) / 4;

  return lo;
};

const assertInput = (clinic: ClinicInput, params: AlgorithmParams): void => {
  if (!(clinic.frequency in params.frequencies)) {
    throw new RangeError(`Unknown visit frequency "${String(clinic.frequency)}"`);
  }

  if (!Number.isFinite(clinic.averageTicket) || clinic.averageTicket <= 0) {
    throw new RangeError("The average ticket must be a positive number of euros");
  }

  for (const tier of TIER_NAMES) {
    const multiplier = clinic.multipliers[tier];

    if (!Number.isFinite(multiplier) || multiplier <= 0) {
      throw new RangeError(`The ${tier} multiplier must be a positive number`);
    }
  }
};

/** Builds a clinic's whole ladder: every milestone with its distance and its points. */
export const buildProgram = (
  clinic: ClinicInput,
  params: AlgorithmParams = ALGORITHM_PARAMS
): BuiltProgram => {
  assertInput(clinic, params);

  const tTotal = Math.ceil(params.frequencies[clinic.frequency] * params.programYears - 1e-9);
  const xpPerT = Object.fromEntries(
    TIER_NAMES.map((tier) => [
      tier,
      clinic.averageTicket * params.xpPerEuro * clinic.multipliers[tier]
    ])
  ) as Record<AlgorithmTier, number>;

  // 1) The structure: an ordered list of milestones with their base distance in visits.
  const structure: Array<{ tier: AlgorithmTier; milestone: string; baseT: number }> = [];

  for (const tier of ["bronze", "silver", "gold", "platinum"] as const) {
    const target = tTotal * params.share[tier];
    const gap = spacing(tier, tTotal, params);
    const [min, max] = params.milestonesMinMax[tier];
    const count =
      tier === "bronze"
        ? Math.min(
            max,
            Math.max(
              min,
              roundExcel(target - params.bronzeFirstMilestoneT),
              roundExcel(target - gap)
            )
          )
        : Math.min(max, Math.max(min, roundExcel((target - params.tierUpT) / gap)));

    for (let i = 1; i <= count; i += 1) {
      structure.push({
        tier,
        milestone: `${tier} milestone ${i}`,
        baseT: tier === "bronze" && i === 1 ? params.bronzeFirstMilestoneT : gap
      });
    }

    const next = TIER_NAMES[TIER_NAMES.indexOf(tier) + 1];

    structure.push({ tier, milestone: `${tier} to ${next}`, baseT: params.tierUpT });
  }

  // 2) The rewards by position, the booster's extra visit, and the points that reach each step.
  const rows: MilestoneRow[] = [];
  let xpTotal = 0;
  let afterBooster = false;

  for (const { tier, milestone, baseT } of structure) {
    const reward = clinic.rewards[milestone] ?? "";
    const T = baseT + (afterBooster ? params.boosterExtraT : 0);

    // Accumulated unrounded, so rounding never compounds from one row to the next.
    xpTotal += T * xpPerT[tier];
    rows.push({
      tier,
      milestone,
      T,
      reward,
      xpThreshold: roundExcel(xpTotal / params.xpRounding) * params.xpRounding
    });
    afterBooster = reward === BOOSTER_REWARD;
  }

  // 3) Diamond: a single stretch that repeats.
  const diamondT = spacing("diamond", tTotal, params) + (afterBooster ? params.boosterExtraT : 0);

  return {
    tTotal,
    rows,
    diamond: {
      T: diamondT,
      baseXp: xpTotal,
      xpPerCycle: diamondT * xpPerT.diamond,
      reward: clinic.rewards["diamond milestone 1"] ?? ""
    }
  };
};

/** The points at which Diamond's `k`th reward arrives (k = 1, 2, 3 ...). */
export const diamondThreshold = (
  diamond: DiamondCycle,
  k: number,
  params: AlgorithmParams = ALGORITHM_PARAMS
): number =>
  roundExcel((diamond.baseXp + k * diamond.xpPerCycle) / params.xpRounding) * params.xpRounding;
