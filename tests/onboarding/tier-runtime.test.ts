import { describe, expect, it } from "vitest";

import { clubView } from "../../src/modules/onboarding/club-view";
import { TIERS } from "../../src/modules/onboarding/engine.config";
import type { Answers, CatalogItem, Program } from "../../src/modules/onboarding/engine.types";
import { isEngineError } from "../../src/modules/onboarding/engine.types";
import { presentProgram } from "../../src/modules/onboarding/presentation";
import { programView } from "../../src/modules/onboarding/runtime/program-view";
import {
  milestonesCrossed,
  nextRewardFor,
  recurringCrossed,
  resolveTier
} from "../../src/modules/onboarding/runtime/rules";
import { runTierAlgorithm } from "../../src/modules/onboarding/tier-generator";
import expected from "./reference/algoritmo_2.expected.json";
import sapphira from "./reference/sapphira.catalogo.json";

/**
 * A tier-algorithm programme, read the way the live system reads a stored one: through `programView`
 * and the runtime rules that decide a member's tier and what they are issued. If the adapter put a
 * tier floor one step off, every member would be in the wrong tier, and these fail.
 */

const generate = (ticket: number, visits: number): Program => {
  const answers: Answers = {
    ticket: null,
    freq: null,
    ticketValue: ticket,
    visitsValue: visits,
    objective: "equilibrado",
    investment: "equilibrado",
    occupancy: "o2",
    members: "m3"
  };
  const result = runTierAlgorithm(sapphira as CatalogItem[], answers);

  if (isEngineError(result)) throw new Error(result.error);

  return result;
};

const FREQUENCY_VISITS: Record<string, number> = {
  weekly: 48,
  every_3_weeks: 17.3,
  monthly: 12.1,
  every_6_8_weeks: 7.4,
  every_2_3_months: 5.1,
  every_4_6_months: 2.4
};

const progressOf = (points: number): number => points / 10;

type Row = { milestone: string; xp_threshold: number };
const tierUps = (rows: Row[]): number[] =>
  rows.filter((r) => / to /.test(r.milestone)).map((r) => progressOf(r.xp_threshold));

describe("tier floors, member by member", () => {
  const profiles: Array<[string, number, number, Row[]]> = [
    ["case A", 80, 7.4, expected.cases.A_excel.program],
    ["case B", 65, 12.1, expected.cases.B_monthly.program],
    ...Object.entries(expected.every_frequency_at_100_eur).map(
      ([name, want]): [string, number, number, Row[]] => [
        name,
        100,
        FREQUENCY_VISITS[name],
        want.program
      ]
    )
  ];

  it.each(profiles)(
    "%s: the runtime's tier floors are the algorithm's",
    (_n, ticket, visits, rows) => {
      const view = programView(generate(ticket, visits));

      expect(view.tiers.map((t) => t.floor)).toEqual([0, ...tierUps(rows)]);
    }
  );

  it.each(profiles)(
    "%s: a member is in the lower tier just short of a floor and in the higher one at it",
    (_n, ticket, visits, rows) => {
      const view = programView(generate(ticket, visits));

      tierUps(rows).forEach((floor, i) => {
        const below = resolveTier(view, { progress: floor - 0.1, tenureMonths: 0, current: null });
        const at = resolveTier(view, { progress: floor, tenureMonths: 0, current: null });

        expect(below.tier.key).toBe(TIERS[i]);
        expect(at.tier.key).toBe(TIERS[i + 1]);
      });
    }
  );

  it("starts everyone in Bronce and puts the top tier at the last tier-up", () => {
    const view = programView(generate(80, 7.4));

    expect(resolveTier(view, { progress: 0, tenureMonths: 0, current: null }).tier.key).toBe(
      "bronce"
    );
    expect(resolveTier(view, { progress: 3212, tenureMonths: 0, current: null }).tier.key).toBe(
      "diamante"
    );
    expect(resolveTier(view, { progress: 99999, tenureMonths: 0, current: null }).tier.key).toBe(
      "diamante"
    );
  });

  it("keeps the multipliers the algorithm was built with, which the runtime reads from its own config", () => {
    const view = programView(generate(80, 7.4));

    expect(view.tiers.map((t) => t.multiplier)).toEqual([1, 1, 1.1, 1.2, 1.3]);
  });
});

describe("what crossing a milestone issues (case A)", () => {
  const program = generate(80, 7.4);
  const view = programView(program);

  it("issues the first reward on reaching it, not after", () => {
    const crossed = milestonesCrossed(view, 0, 100);

    expect(crossed.map((m) => m.th)).toEqual([100]);
    expect(crossed[0].issue?.kind).toBe("PREMIO");
    expect(milestonesCrossed(view, 0, 99.9)).toEqual([]);
  });

  it("issues the diagnosis and the double-points perk as the perks they are", () => {
    const crossed = milestonesCrossed(view, 100, 260);

    expect(
      crossed.map((m) => [
        m.th,
        m.issue?.kind,
        (m.issue as { detail: { perk: string } }).detail.perk
      ])
    ).toEqual([
      [180, "VENTAJA", "diag"],
      [260, "VENTAJA", "doble"]
    ]);
  });

  it("issues nothing for a tier-up itself, and the next tier's first reward after it", () => {
    const crossed = milestonesCrossed(view, 260, 560);

    expect(crossed.map((m) => m.th)).toEqual([560]);
    expect(crossed[0].issue?.kind).toBe("PREMIO");
    expect(view.milestones.find((m) => m.th === 420)).toMatchObject({
      type: "nivel",
      tier: "plata"
    });
    expect(view.milestones.find((m) => m.th === 420)?.issue).toBeUndefined();
  });

  it("issues each rewarding milestone exactly once, in order, over the whole ladder", () => {
    const last = view.milestones[view.milestones.length - 1].th;

    expect(milestonesCrossed(view, 0, last).map((m) => m.n)).toEqual(
      view.milestones.filter((m) => m.issue).map((m) => m.n)
    );
  });

  it("issues nothing at a slot nobody has chosen yet (Platinum's tbd rewards)", () => {
    const undecided = view.milestones.filter((m) => m.tramo === 4 && m.type === "premio");

    expect(undecided).toHaveLength(3);
    expect(undecided.every((m) => m.issue === undefined)).toBe(true);
  });
});

describe("Diamante's repeating reward", () => {
  const program = generate(80, 7.4);
  const view = programView(program);

  it("starts at the Diamante floor and repeats every cycle of the algorithm", () => {
    expect(view.recurring.startsAt).toBe(3212);
    expect(view.recurring.every).toBe(program.rec.every);
    expect(view.recurring.every).toBeCloseTo(expected.cases.A_excel.diamond.xp_per_cycle / 10, 9);
  });

  it("is crossed once a cycle, and never before the floor", () => {
    const { every, startsAt } = view.recurring;

    expect(recurringCrossed(view, 0, startsAt - 1)).toEqual([]);
    expect(recurringCrossed(view, startsAt, startsAt + every)).toEqual([1]);
    expect(recurringCrossed(view, startsAt + every, startsAt + 2 * every)).toEqual([2]);
  });
});

describe("what the member and the admin screens read", () => {
  const program = generate(80, 7.4);
  const view = programView(program);

  it("names the next reward from the first visit, and never throws anywhere on the ladder", () => {
    expect(nextRewardFor(view, 0)).toMatchObject({ remaining: 100, source: "milestone" });

    for (let progress = 0; progress <= 4000; progress += 37) {
      expect(() => nextRewardFor(view, progress)).not.toThrow();
    }
  });

  it("is presentable to the admin and to a client", () => {
    expect(() => presentProgram(program)).not.toThrow();
    expect(() => presentProgram(program, { forAdmin: true })).not.toThrow();
    expect(() => clubView(program)).not.toThrow();
  });

  it("shows a client exactly the milestones that issue something", () => {
    const stepsShown = clubView(program).ladder.reduce((sum, group) => sum + group.steps.length, 0);

    expect(stepsShown).toBe(view.milestones.filter((m) => m.issue).length);
  });

  it("carries the welcome progress, which is 150 points", () => {
    expect(view.welcome).toBe(15);
  });
});
