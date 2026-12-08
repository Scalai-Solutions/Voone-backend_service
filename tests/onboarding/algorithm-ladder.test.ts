import { describe, expect, it } from "vitest";

import { buildAlgorithmLadder } from "../../src/modules/onboarding/algorithm-ladder";
import { realThresholds } from "../../src/modules/onboarding/engine";
import { OCCUPANCY, P, TIERS } from "../../src/modules/onboarding/engine.config";
import { slotKindOf } from "../../src/modules/onboarding/tier-algorithm-slots";
import type { Answers, Estimates } from "../../src/modules/onboarding/engine.types";
import {
  ALGORITHM_PARAMS,
  DEFAULT_MULTIPLIERS,
  PRESET_A_REWARDS,
  buildProgram,
  type ClinicInput,
  type FrequencyKey
} from "../../src/modules/onboarding/tier-algorithm";
import expected from "./reference/algoritmo_2.expected.json";

/**
 * The algorithm's ladder as the stored programme's ladder. The thresholds are the requirement
 * (docs/superpowers/specs/2026-11-30-tier-algorithm-wiring-design.md, "worked example"); everything
 * else is that the runtime can read what comes out.
 */

const ANSWERS: Answers = {
  ticket: null,
  freq: null,
  objective: "equilibrado",
  investment: "equilibrado",
  occupancy: "o2",
  members: "m3"
};

const estFor = (ticket: number, visits: number): Estimates => ({
  segment: "mid",
  tEst: ticket,
  fEst: visits,
  tPre: "t2",
  fPre: "f3",
  ticket,
  visits,
  A: ticket * visits,
  AEst: ticket * visits,
  inRange: true,
  hasDia: true,
  catRows: []
});

const caseA: ClinicInput = {
  frequency: "every_6_8_weeks",
  averageTicket: 80,
  multipliers: DEFAULT_MULTIPLIERS,
  rewards: PRESET_A_REWARDS
};

const ladderOf = (clinic: ClinicInput) => {
  const built = buildProgram(clinic);
  const visits = ALGORITHM_PARAMS.frequencies[clinic.frequency];

  return {
    built,
    est: estFor(clinic.averageTicket, visits),
    ladder: buildAlgorithmLadder(built, estFor(clinic.averageTicket, visits), ANSWERS)
  };
};

describe("buildAlgorithmLadder: the worked example (case A)", () => {
  const { ladder } = ladderOf(caseA);

  it("starts with the reference's milestones, in progress euros (points ÷ 10)", () => {
    expect(ladder.ms.slice(0, 5).map((m) => [m.n, m.tramo, m.type, m.th, m.tier])).toEqual([
      [1, 1, "premio", 100, undefined],
      [2, 1, "ventaja", 180, undefined],
      [3, 1, "ventaja", 260, undefined],
      [4, 1, "nivel", 420, "plata"],
      [5, 2, "premio", 560, undefined]
    ]);
  });

  it("ends with the step up to Diamante at 32,120 points", () => {
    expect(ladder.last).toBe(ladder.ms.at(-1));
    expect(ladder.last).toMatchObject({ tramo: 4, type: "nivel", tier: "diamante", th: 3212 });
  });

  it("has exactly four tier-ups, one per segment, entering the next tier", () => {
    const niveles = ladder.ms.filter((m) => m.type === "nivel");

    expect(niveles.map((m) => [m.tramo, m.tier])).toEqual([
      [1, "plata"],
      [2, "oro"],
      [3, "platino"],
      [4, "diamante"]
    ]);
    expect(niveles.map((m) => m.tier)).toEqual(TIERS.slice(1));
  });

  it("gives a reward the investment share of the progress euros of its stretch", () => {
    const first = ladder.ms[0];
    const silverFirst = ladder.ms[4];

    // 5% of the 100 € of progress it takes to reach it, and of the 140 € from Plata to it.
    expect(first.cb).toBeCloseTo(0.05 * 100, 9);
    expect(first.cap).toBeCloseTo(first.cb * (1 + P.tol), 9);
    expect(first.V).toBeCloseTo(((first.cb / 0.05) * P.vb) / OCCUPANCY.o2.svc, 9);
    expect(silverFirst.cb).toBeCloseTo(0.05 * 140, 9);
    expect(first.early).toBe(true);
    expect(silverFirst.early).toBeFalsy();
  });

  it("gives a perk or a tier-up no budget, and leaves the perk for Task 5 to attach", () => {
    for (const m of ladder.ms.filter((x) => x.type !== "premio")) {
      expect([m.cb, m.cap, m.V]).toEqual([0, 0, 0]);
      expect(m.perk).toBeUndefined();
    }
  });

  it("makes a pending (tbd) slot a premio with a budget like any other", () => {
    const platinum = ladder.ms.filter((m) => m.tramo === 4 && m.type !== "nivel");

    expect(platinum).toHaveLength(3);
    expect(platinum.every((m) => m.type === "premio" && m.cb > 0)).toBe(true);
  });
});

describe("buildAlgorithmLadder: what the runtime and the editors read", () => {
  const { ladder, est } = ladderOf(caseA);

  it("numbers milestones 1..n uniquely and keeps thresholds strictly ascending", () => {
    expect(ladder.ms.map((m) => m.n)).toEqual(ladder.ms.map((_, i) => i + 1));
    expect(ladder.ms.map((m) => m.th)).toEqual(
      [...ladder.ms.map((m) => m.th)].sort((a, b) => a - b)
    );
    expect(new Set(ladder.ms.map((m) => m.th)).size).toBe(ladder.ms.length);
  });

  it("gives realThresholds a real euro figure for every milestone, climbing", () => {
    const real = realThresholds(ladder.ms);

    expect(Object.keys(real)).toHaveLength(ladder.ms.length);
    expect(ladder.ms.map((m) => real[m.n])).toEqual(
      [...ladder.ms.map((m) => real[m.n])].sort((a, b) => a - b)
    );
    expect(real[ladder.last.n]).toBeGreaterThan(0);
  });

  it("carries the investment the cost warning will use, and four segments", () => {
    expect(ladder.inv).toBe(0.05);
    expect(ladder.tramos).toHaveLength(4);
    expect(ladder.tramos.map((t) => t.tier)).toEqual(TIERS.slice(1));
    expect(ladder.tramos.map((t) => t.i)).toEqual([1, 2, 3, 4]);
  });

  it("measures each segment from the previous tier-up, in years of annual spend", () => {
    const [first, second] = ladder.tramos;

    expect(first.start).toBe(0);
    expect(first.end).toBeCloseTo(420 / est.A, 9);
    expect(second.start).toBeCloseTo(first.end, 9);
    expect(first.gap).toBeCloseTo(first.end - first.start, 9);
    expect(ladder.tramos.at(-1)!.end).toBeCloseTo(ladder.last.th / est.A, 9);
  });

  it("sums each segment's reward budgets and counts what it holds", () => {
    for (const t of ladder.tramos) {
      const inside = ladder.ms.filter((m) => m.tramo === t.i && m.type !== "nivel");

      expect(t.budget).toBeCloseTo(
        inside.reduce((s, m) => s + m.cb, 0),
        9
      );
      expect(t.hitos).toBe(inside.length);
      expect(t.ventajas).toBe(inside.filter((m) => m.type === "ventaja").length);
    }
    expect(ladder.counts).toEqual(ladder.tramos.map((t) => t.hitos));
  });

  it("states the legacy fields it has no meaning for as neutral, and the ones it has from the ladder", () => {
    expect(ladder.floorApplied).toBe(false);
    expect(ladder.R).toBe(1);
    expect(ladder.Y).toBeCloseTo(ladder.last.th / est.A, 9);
    expect(ladder.visitsSilver).toBeCloseTo(ladder.tramos[0].realVisits!, 9);
    // Nothing downstream may divide by a neutral field.
    for (const field of [ladder.P, ladder.S, ladder.Y, ladder.visitsSilver]) {
      expect(Number.isFinite(field) && field > 0).toBe(true);
    }
  });
});

describe("buildAlgorithmLadder: a slot kind the caller decides", () => {
  it("turns a perk the catalogue cannot support into a reward with a budget, and counts it", () => {
    const built = buildProgram(caseA);
    const est = estFor(80, 7.4);
    // Bronce's second milestone is the free diagnosis in Preset A.
    const diagnosisRow = built.rows[1];
    const plain = buildAlgorithmLadder(built, est, ANSWERS);
    const asReward = buildAlgorithmLadder(built, est, ANSWERS, (row) =>
      row === diagnosisRow ? "premio-retail" : slotKindOf(row.reward)
    );

    expect(plain.ms[1].type).toBe("ventaja");
    expect(asReward.ms[1]).toMatchObject({ type: "premio", th: 180 });
    expect(asReward.ms[1].cb).toBeCloseTo(0.05 * (180 - 100), 9);
    // The segment's totals include it: one more reward, one fewer perk, and its budget.
    expect(asReward.tramos[0].ventajas).toBe(plain.tramos[0].ventajas! - 1);
    expect(asReward.tramos[0].budget).toBeCloseTo(plain.tramos[0].budget + asReward.ms[1].cb, 9);
  });
});

describe("buildAlgorithmLadder: every reference case", () => {
  type Case = {
    input: {
      frequency: FrequencyKey;
      average_ticket: number;
      multipliers: typeof DEFAULT_MULTIPLIERS;
      rewards: Record<string, string>;
    };
    program: Array<{ xp_threshold: number; milestone: string }>;
    diamond: { xp_per_cycle: number };
  };
  const all = [
    ...Object.entries(expected.cases),
    ...Object.entries(expected.every_frequency_at_100_eur)
  ] as Array<[string, Case]>;

  it.each(all)("%s: every threshold is the reference's points ÷ 10", (_name, want) => {
    const { ladder } = ladderOf({
      frequency: want.input.frequency,
      averageTicket: want.input.average_ticket,
      multipliers: want.input.multipliers,
      rewards: want.input.rewards
    });

    expect(ladder.ms.map((m) => m.th * 10)).toEqual(want.program.map((row) => row.xp_threshold));
    expect(ladder.ms.filter((m) => m.type === "nivel")).toHaveLength(4);
  });
});
