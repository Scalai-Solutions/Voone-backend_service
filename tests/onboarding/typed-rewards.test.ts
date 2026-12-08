import { describe, expect, it } from "vitest";

import { buildAlgorithmLadder } from "../../src/modules/onboarding/algorithm-ladder";
import {
  candidates,
  chooseRewards,
  chooseTypedRewards,
  classify,
  estimate,
  relaxationSteps
} from "../../src/modules/onboarding/engine";
import { CATEGORIES } from "../../src/modules/onboarding/engine.config";
import type {
  Answers,
  CatalogItem,
  ChosenReward,
  Milestone
} from "../../src/modules/onboarding/engine.types";
import {
  DEFAULT_MULTIPLIERS,
  PRESET_A_REWARDS,
  buildProgram
} from "../../src/modules/onboarding/tier-algorithm";
import { slotKindOf } from "../../src/modules/onboarding/tier-algorithm-slots";
import sapphira from "./reference/sapphira.catalogo.json";

/**
 * Choosing the catalogue item for each reward slot of a tier-algorithm ladder: the old engine's
 * budgeted search, but a slot of a given kind only sees the candidates of that kind.
 */

const ANSWERS: Answers = {
  ticket: null,
  freq: null,
  ticketValue: 80,
  visitsValue: 7.4,
  objective: "equilibrado",
  investment: "equilibrado",
  occupancy: "o2",
  members: "m3"
};

const setup = (items: CatalogItem[] = sapphira as CatalogItem[]) => {
  const cls = classify(items);
  const est = estimate(cls, ANSWERS);

  if ("error" in est) throw new Error(est.error);

  const cands = candidates(cls, ANSWERS);
  const built = buildProgram({
    frequency: "every_6_8_weeks",
    averageTicket: 80,
    multipliers: DEFAULT_MULTIPLIERS,
    rewards: PRESET_A_REWARDS
  });
  const ladder = buildAlgorithmLadder(built, est, ANSWERS);
  const kindOf = (m: Milestone) => slotKindOf(built.rows[m.n - 1].reward);

  return { cls, cands, ladder, kindOf };
};

/** The first relaxation the catalogue allows, as the generator will try them, strictest first. */
const firstWorking = (ctx: ReturnType<typeof setup>) => {
  for (const [, rx] of relaxationSteps(ctx.cands.length)) {
    const result = chooseTypedRewards(ctx.ladder.ms, ctx.cands, rx, ctx.kindOf);

    if (result) return { result, rx };
  }

  return null;
};

const items = (c: ChosenReward) => c.o.items;

describe("chooseTypedRewards", () => {
  const ctx = setup();
  const found = firstWorking(ctx);

  it("finds a ladder for a real catalogue", () => {
    expect(found).not.toBeNull();
    expect(found!.result.chosen.length).toBeGreaterThan(0);
  });

  it("gives a retail slot only products and a treatment slot only treatments", () => {
    for (const c of found!.result.chosen) {
      const kind = ctx.kindOf(c.m);

      if (kind === "premio-retail") expect(items(c).every((i) => i.cat === "COS")).toBe(true);
      if (kind === "premio-treatment") expect(items(c).every((i) => i.cat !== "COS")).toBe(true);
    }
  });

  it("gives every choice within its slot's cost and value cap", () => {
    const { rx, result } = found!;

    for (const c of result.chosen) {
      expect(c.o.cost).toBeLessThanOrEqual(c.m.cb * (1 + rx.tol) + 1e-9);
      expect(c.o.value).toBeLessThanOrEqual(rx.capMult * c.m.V + 1e-9);
    }
  });

  it("never gives the same item in two rewards in a row", () => {
    const { chosen } = found!.result;

    chosen.slice(1).forEach((c, i) => {
      const before = new Set(items(chosen[i]).map((x) => x.id));

      expect(items(c).some((x) => before.has(x.id))).toBe(false);
    });
  });

  it("leaves a slot the preset has not decided (tbd) pending, and never chooses it", () => {
    const { chosen, pending } = found!.result;
    const tbd = ctx.ladder.ms.filter((m) => m.type === "premio" && ctx.kindOf(m) === "pending");

    expect(tbd.length).toBeGreaterThan(0);
    expect(tbd.every((m) => pending.some((p) => p.n === m.n))).toBe(true);
    expect(chosen.some((c) => tbd.some((m) => m.n === c.m.n))).toBe(false);
  });

  it("never chooses a medical item, however tempting its price", () => {
    const medical = ctx.cls.filter((i) => !CATEGORIES[i.cat].manualReward);

    // The catalogue really does hold medical rows, so this has teeth.
    expect(medical.length).toBeGreaterThan(0);

    for (const c of found!.result.chosen) {
      for (const item of items(c)) {
        expect(CATEGORIES[item.cat].reward).toBe(true);
        expect(medical.some((m) => m.id === item.id)).toBe(false);
      }
    }
  });

  it("lists the retail slots as pending, without throwing, when the catalogue has no retail items", () => {
    const noRetail = (sapphira as CatalogItem[]).filter((row) => !row.product);
    const bare = setup(noRetail);

    expect(bare.cands.some((c) => c.cat === "COS")).toBe(false);

    const run = firstWorking(bare);

    expect(run).not.toBeNull();

    const retailSlots = bare.ladder.ms.filter(
      (m) => m.type === "premio" && bare.kindOf(m) === "premio-retail"
    );

    expect(retailSlots.length).toBeGreaterThan(0);
    expect(retailSlots.every((m) => run!.result.pending.some((p) => p.n === m.n))).toBe(true);
    expect(run!.result.chosen.some((c) => bare.kindOf(c.m) === "premio-retail")).toBe(false);
  });
});

describe("chooseRewards: the optional filter", () => {
  it("is neutral: a filter that accepts everything changes nothing", () => {
    const ctx = setup();
    const rx = relaxationSteps(ctx.cands.length).at(-1)![1];
    const premios = ctx.ladder.ms.filter((m) => m.type === "premio");

    const plain = chooseRewards(premios, ctx.cands, rx);
    const filtered = chooseRewards(premios, ctx.cands, rx, () => true);

    expect(filtered).toEqual(plain);
  });
});
