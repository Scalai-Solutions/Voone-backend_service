import { describe, expect, it } from "vitest";

import {
  ALGORITHM_PARAMS,
  BOOSTER_REWARD,
  DEFAULT_MULTIPLIERS,
  PRESET_A_REWARDS,
  TIER_NAMES,
  buildProgram,
  diamondThreshold,
  roundExcel,
  spacing,
  type AlgorithmTier,
  type BuiltProgram,
  type ClinicInput,
  type FrequencyKey
} from "../../src/modules/onboarding/tier-algorithm";
import expected from "./reference/algoritmo_2.expected.json";

/**
 * The port against the team's executable reference. `algoritmo_2.expected.json` is that reference's
 * own output (`algoritmo_2.py`, run as it was supplied), for the four cases of the spec and for every
 * visit frequency a clinic can pick, which between them cover every spacing band. The port must
 * match it row for row, to the point.
 */

interface ExpectedCase {
  input: {
    frequency: FrequencyKey;
    average_ticket: number;
    multipliers: Record<AlgorithmTier, number>;
    rewards: Record<string, string>;
  };
  t_total: number;
  program: Array<{
    milestone: string;
    tier: string;
    T: number;
    reward: string;
    xp_threshold: number;
  }>;
  diamond: {
    T: number;
    base_xp: number;
    xp_per_cycle: number;
    reward: string;
    cycle1: number;
    cycle2: number;
    cycle5: number;
  };
}

const clinicOf = (input: ExpectedCase["input"]): ClinicInput => ({
  frequency: input.frequency,
  averageTicket: input.average_ticket,
  multipliers: input.multipliers,
  rewards: input.rewards
});

const matches = (built: BuiltProgram, want: ExpectedCase): void => {
  expect(built.tTotal).toBe(want.t_total);
  expect(
    built.rows.map((row) => ({
      milestone: row.milestone,
      tier: row.tier,
      T: row.T,
      reward: row.reward,
      xp_threshold: row.xpThreshold
    }))
  ).toEqual(want.program);
  expect(built.diamond.T).toBe(want.diamond.T);
  expect(built.diamond.baseXp).toBe(want.diamond.base_xp);
  expect(built.diamond.xpPerCycle).toBe(want.diamond.xp_per_cycle);
  expect(built.diamond.reward).toBe(want.diamond.reward);
  expect(diamondThreshold(built.diamond, 1)).toBe(want.diamond.cycle1);
  expect(diamondThreshold(built.diamond, 2)).toBe(want.diamond.cycle2);
  expect(diamondThreshold(built.diamond, 5)).toBe(want.diamond.cycle5);
};

describe("tier algorithm: the reference's four cases", () => {
  it.each(Object.entries(expected.cases) as Array<[string, ExpectedCase]>)(
    "reproduces %s",
    (_name, want) => {
      matches(buildProgram(clinicOf(want.input)), want);
    }
  );

  it("uses the reference's own preset and multipliers", () => {
    expect(PRESET_A_REWARDS).toEqual(expected.preset_a_rewards);
    expect(DEFAULT_MULTIPLIERS).toEqual(expected.default_multipliers);
  });
});

describe("tier algorithm: every visit frequency", () => {
  it.each(Object.entries(expected.every_frequency_at_100_eur) as Array<[string, ExpectedCase]>)(
    "reproduces %s at a 100 € ticket",
    (_name, want) => {
      matches(buildProgram(clinicOf(want.input)), want);
    }
  );

  it("covers all four spacing bands, from the shortest programme to the longest", () => {
    const totals = Object.values(expected.every_frequency_at_100_eur).map((c) => c.t_total);

    expect(totals.some((t) => t <= 40)).toBe(true);
    expect(totals.some((t) => t > 40 && t <= 70)).toBe(true);
    expect(totals.some((t) => t > 70 && t <= 120)).toBe(true);
    expect(totals.some((t) => t > 120)).toBe(true);
  });
});

describe("tier algorithm: the rules, one at a time", () => {
  const caseA = (rewards: Record<string, string> = { ...PRESET_A_REWARDS }): ClinicInput => ({
    frequency: "every_6_8_weeks",
    averageTicket: 80,
    multipliers: DEFAULT_MULTIPLIERS,
    rewards
  });
  const rowOf = (built: BuiltProgram, milestone: string) =>
    built.rows.find((row) => row.milestone === milestone);

  it("rounds a half up, as Excel does", () => {
    expect([roundExcel(0.5), roundExcel(1.5), roundExcel(2.5), roundExcel(2.4999)]).toEqual([
      1, 2, 3, 2
    ]);
  });

  it("spaces milestones by the length of the programme, and bronze by its two ends only", () => {
    const at = (t: number) => spacing("silver", t);

    expect([at(40), at(41), at(70), at(71), at(120), at(121)]).toEqual([
      1.75,
      1.75 + (4 - 1.75) / 4,
      1.75 + (4 - 1.75) / 4,
      1.75 + (4 - 1.75) / 2,
      1.75 + (4 - 1.75) / 2,
      4
    ]);
    expect([spacing("bronze", 120), spacing("bronze", 121)]).toEqual([1, 2]);
    expect([spacing("diamond", 12), spacing("diamond", 240)]).toEqual([4.5, 16.5]);
  });

  it("puts bronze's first milestone 1.25 visits in, and every step up one visit long", () => {
    const built = buildProgram(caseA());

    expect(built.rows[0]).toMatchObject({ milestone: "bronze milestone 1", T: 1.25 });
    // An x2 booster before a tier-up makes it two: that is the next rule.
    expect(rowOf(built, "silver to gold")?.T).toBe(1);
    expect(rowOf(built, "gold to platinum")?.T).toBe(1);
    expect(rowOf(built, "platinum to diamond")?.T).toBe(1);
  });

  it("makes the stretch after an x2 booster one visit longer, wherever the booster is", () => {
    const base = buildProgram(caseA());
    const moved = buildProgram(
      caseA({
        ...PRESET_A_REWARDS,
        "bronze milestone 3": "low_cost_treatment",
        "gold milestone 2": BOOSTER_REWARD
      })
    );

    // Bronze's third milestone is the booster in the preset, so the step up to silver is two visits.
    expect(rowOf(base, "bronze to silver")?.T).toBe(2);
    expect(rowOf(moved, "bronze to silver")?.T).toBe(1);
    // Moved to gold's second milestone, the third gold milestone grows instead.
    expect(rowOf(base, "gold milestone 3")?.T).toBe(2.5);
    expect(rowOf(moved, "gold milestone 3")?.T).toBe(3.5);
  });

  it("lengthens Diamond's cycle by a visit when a booster comes right before it", () => {
    const plain = buildProgram(caseA());
    const boosted = buildProgram(
      caseA({ ...PRESET_A_REWARDS, "platinum to diamond": BOOSTER_REWARD })
    );

    expect(boosted.diamond.T).toBe(plain.diamond.T + 1);
  });

  it("accumulates before rounding, so rounding never compounds", () => {
    const built = buildProgram({
      frequency: "monthly",
      averageTicket: 65,
      multipliers: DEFAULT_MULTIPLIERS,
      rewards: PRESET_A_REWARDS
    });
    // 65 € × 10 points × 2.3125 visits is 1503.125 points: the step's own rounded size is not the
    // difference between two rounded thresholds.
    const [a, b] = [rowOf(built, "silver milestone 1"), rowOf(built, "silver milestone 2")];

    expect(a?.xpThreshold).toBe(4920);
    expect(b?.xpThreshold).toBe(6420);
  });

  it("counts a clinic's milestones within each tier's minimum and maximum, at every frequency", () => {
    for (const frequency of Object.keys(ALGORITHM_PARAMS.frequencies) as FrequencyKey[]) {
      const built = buildProgram({ ...caseA(), frequency });

      for (const tier of ["bronze", "silver", "gold", "platinum"] as const) {
        const [min, max] = ALGORITHM_PARAMS.milestonesMinMax[tier];
        const count = built.rows.filter(
          (r) => r.tier === tier && r.milestone.includes("milestone")
        ).length;

        expect(count, `${tier} at ${frequency}`).toBeGreaterThanOrEqual(min);
        expect(count, `${tier} at ${frequency}`).toBeLessThanOrEqual(max);
      }
    }
  });

  it("only ever climbs: every threshold is above the one before, and the tiers come in order", () => {
    for (const frequency of Object.keys(ALGORITHM_PARAMS.frequencies) as FrequencyKey[]) {
      const { rows } = buildProgram({ ...caseA(), frequency });
      const tierOrder = rows.map((row) => TIER_NAMES.indexOf(row.tier));

      expect(rows.map((row) => row.xpThreshold)).toEqual(
        [...rows.map((row) => row.xpThreshold)].sort((x, y) => x - y)
      );
      expect(new Set(rows.map((row) => row.xpThreshold)).size).toBe(rows.length);
      expect(tierOrder).toEqual([...tierOrder].sort((x, y) => x - y));
      expect(rows.at(-1)?.milestone).toBe("platinum to diamond");
    }
  });

  it("leaves a position with no reward blank rather than inventing one", () => {
    const built = buildProgram(caseA({}));

    expect(built.rows.every((row) => row.reward === "")).toBe(true);
    expect(built.diamond.reward).toBe("");
  });

  it("scales every threshold with the ticket", () => {
    const small = buildProgram({ ...caseA(), averageTicket: 40 });
    const large = buildProgram({ ...caseA(), averageTicket: 80 });

    expect(large.rows.at(-1)!.xpThreshold).toBe(2 * small.rows.at(-1)!.xpThreshold);
    expect(large.rows.map((r) => r.T)).toEqual(small.rows.map((r) => r.T));
  });
});

describe("tier algorithm: input it refuses", () => {
  const valid: ClinicInput = {
    frequency: "monthly",
    averageTicket: 80,
    multipliers: DEFAULT_MULTIPLIERS,
    rewards: PRESET_A_REWARDS
  };

  it.each([
    ["an unknown frequency", { ...valid, frequency: "daily" as FrequencyKey }],
    ["a zero ticket", { ...valid, averageTicket: 0 }],
    ["a negative ticket", { ...valid, averageTicket: -5 }],
    ["a ticket that is not a number", { ...valid, averageTicket: Number.NaN }],
    ["a zero multiplier", { ...valid, multipliers: { ...DEFAULT_MULTIPLIERS, gold: 0 } }]
  ])("throws for %s", (_label, input) => {
    expect(() => buildProgram(input)).toThrow(RangeError);
  });
});
