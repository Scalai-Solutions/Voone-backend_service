import { describe, expect, it } from "vitest";

import { buildAlgorithmLadder } from "../../src/modules/onboarding/algorithm-ladder";
import {
  candidates,
  chooseTypedRewards,
  classify,
  estimate,
  relaxationSteps
} from "../../src/modules/onboarding/engine";
import { CATEGORIES } from "../../src/modules/onboarding/engine.config";
import type {
  AlgorithmMeta,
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
import { buildGuaranteesV2 } from "../../src/modules/onboarding/tier-guarantees";
import sapphira from "./reference/sapphira.catalogo.json";

/**
 * The checks a tier-algorithm programme is held to. Each is flipped on its own from a programme that
 * passes them all, so a guarantee that is always true (as three of the old engine's were) shows up.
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

const ALGORITHM: AlgorithmMeta = {
  version: "2.0.0",
  frequency: "every_6_8_weeks",
  firstMilestoneVisits: 1.25
};

const valid = () => {
  const cls = classify(sapphira as CatalogItem[]);
  const est = estimate(cls, ANSWERS);

  if ("error" in est) throw new Error(est.error);

  const cands = candidates(cls, ANSWERS);
  const built = buildProgram({
    frequency: "every_6_8_weeks",
    averageTicket: 80,
    multipliers: DEFAULT_MULTIPLIERS,
    rewards: PRESET_A_REWARDS
  });
  const lad = buildAlgorithmLadder(built, est, ANSWERS);
  const kindOf = (m: Milestone) => slotKindOf(built.rows[m.n - 1].reward);

  for (const [, rx] of relaxationSteps(cands.length)) {
    const result = chooseTypedRewards(lad.ms, cands, rx, kindOf);

    if (result) return { lad, est, chosen: result.chosen, pending: result.pending };
  }

  throw new Error("the catalogue should allow a ladder");
};

const verdict = (guarantees: Array<[string, boolean]>, startsWith: string): boolean | undefined =>
  guarantees.find(([label]) => label.startsWith(startsWith))?.[1];

const check = (
  p: ReturnType<typeof valid>,
  over: { algorithm?: AlgorithmMeta; costPct?: number } = {}
) =>
  buildGuaranteesV2(
    p.lad,
    p.est,
    p.chosen,
    p.pending,
    over.algorithm ?? ALGORITHM,
    over.costPct ?? 0.05
  );

const LABELS = {
  ascending: "Los umbrales suben",
  shape: "Hay cuatro subidas de nivel",
  items: "Todo premio tiene un regalo",
  medical: "Ningún tratamiento médico",
  first: "El primer premio llega",
  repeat: "Ningún regalo se repite",
  cost: "Premios y ventajas cuestan"
};

describe("buildGuaranteesV2", () => {
  it("is true on every count for a programme that is right", () => {
    const guarantees = check(valid());

    expect(guarantees.map(([label]) => label.split(" ").slice(0, 3).join(" "))).toHaveLength(7);
    expect(guarantees.filter(([, ok]) => !ok)).toEqual([]);
  });

  it("does not carry the old engine's checks, which a correct new programme would fail", () => {
    const labels = check(valid()).map(([label]) => label);

    expect(labels.some((l) => /primera visita/.test(l))).toBe(false);
    expect(labels.some((l) => /visitas sin un premio/.test(l))).toBe(false);
    expect(labels.some((l) => /puntos dobles/.test(l))).toBe(false);
    expect(labels.some((l) => /veces el anterior/.test(l))).toBe(false);
  });

  it("fails when two thresholds are not strictly climbing", () => {
    const p = valid();

    p.lad.ms[2].th = p.lad.ms[1].th;

    expect(verdict(check(p), LABELS.ascending)).toBe(false);
  });

  it("fails when a tier-up is missing", () => {
    const p = valid();

    p.lad.ms = p.lad.ms.filter((m) => m.type !== "nivel" || m.tramo !== 2);

    expect(verdict(check(p), LABELS.shape)).toBe(false);
  });

  it("fails when a tier holds fewer milestones than its minimum", () => {
    const p = valid();
    const keep = p.lad.ms.filter((m) => m.tramo === 2 && m.type !== "nivel").slice(0, 1);

    p.lad.ms = p.lad.ms.filter((m) => m.tramo !== 2 || m.type === "nivel" || keep.includes(m));

    expect(verdict(check(p), LABELS.shape)).toBe(false);
  });

  it("fails when a reward has neither an item nor a place on the pending list", () => {
    const p = valid();

    p.chosen = p.chosen.slice(1);

    expect(verdict(check(p), LABELS.items)).toBe(false);
  });

  it("passes when the reward without an item is on the pending list", () => {
    const p = valid();
    const [dropped, ...rest] = p.chosen;

    p.chosen = rest;
    p.pending = [...p.pending, dropped.m];

    expect(verdict(check(p), LABELS.items)).toBe(true);
  });

  it("fails when a medical item is a reward", () => {
    const p = valid();
    const medical = Object.entries(CATEGORIES).find(([, c]) => !c.manualReward)![0];
    const tampered: ChosenReward = {
      ...p.chosen[0],
      o: {
        ...p.chosen[0].o,
        items: [{ ...p.chosen[0].o.items[0], id: "med", cat: medical as never }]
      }
    };

    p.chosen = [tampered, ...p.chosen.slice(1)];

    expect(verdict(check(p), LABELS.medical)).toBe(false);
  });

  it("fails when the first reward is not where the onboarding put it", () => {
    const p = valid();

    expect(
      verdict(check(p, { algorithm: { ...ALGORITHM, firstMilestoneVisits: 1 } }), LABELS.first)
    ).toBe(false);

    p.lad.ms[0].th += 30;

    expect(verdict(check(p), LABELS.first)).toBe(false);
  });

  it("names the distance the onboarding chose", () => {
    const labels = check(valid(), { algorithm: { ...ALGORITHM, firstMilestoneVisits: 1 } }).map(
      ([l]) => l
    );

    expect(labels.find((l) => l.startsWith(LABELS.first))).toBe(
      "El primer premio llega en la primera visita"
    );
    expect(
      check(valid())
        .map(([l]) => l)
        .find((l) => l.startsWith(LABELS.first))
    ).toBe("El primer premio llega a las 1,25 visitas");
  });

  it("fails when the same item is given twice in a row", () => {
    const p = valid();

    p.chosen = [p.chosen[0], { ...p.chosen[1], o: p.chosen[0].o }, ...p.chosen.slice(2)];

    expect(verdict(check(p), LABELS.repeat)).toBe(false);
  });

  it("flags a cost over the warning, and only that", () => {
    const guarantees = check(valid(), { costPct: 0.5 });

    expect(verdict(guarantees, LABELS.cost)).toBe(false);
    expect(guarantees.filter(([, ok]) => !ok)).toHaveLength(1);
  });
});
