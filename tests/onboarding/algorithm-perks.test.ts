import { describe, expect, it } from "vitest";

import { perkForSlot } from "../../src/modules/onboarding/algorithm-perks";
import {
  DOUBLE_PERK_TEXT,
  candidates,
  classify,
  doublePerkCost,
  estimate,
  perkSourcesFor,
  run
} from "../../src/modules/onboarding/engine";
import type { Answers, CatalogItem } from "../../src/modules/onboarding/engine.types";
import { isEngineError } from "../../src/modules/onboarding/engine.types";
import sapphira from "./reference/sapphira.catalogo.json";

/**
 * The perks a tier-algorithm slot becomes: double points, a free diagnosis, a surprise. There is
 * one definition of each, shared with the old engine's own placement, so a perk reads the same
 * whichever generator made the programme.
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

const setup = () => {
  const cls = classify(sapphira as CatalogItem[]);
  const est = estimate(cls, ANSWERS);

  if ("error" in est) throw new Error(est.error);

  return { cls, est, cands: candidates(cls, ANSWERS), inv: 0.05 };
};

describe("perkForSlot", () => {
  const { cls, est, cands, inv } = setup();
  const sources = perkSourcesFor(cls, cands, est, inv);

  it("has diagnosis rows and a surprise pool to work with, so the cases below are real", () => {
    expect(sources.dias.length).toBeGreaterThan(0);
    expect(sources.pool.length).toBeGreaterThan(0);
  });

  it("makes a booster the double-points perk, costed as the old engine costs it", () => {
    expect(perkForSlot("perk-doble", sources).perk).toEqual({
      kind: "doble",
      ...DOUBLE_PERK_TEXT,
      cost: doublePerkCost(inv, est.ticket)
    });
  });

  it("makes a diagnosis slot the free diagnosis, from the first diagnosis row, rotating through them", () => {
    const first = perkForSlot("perk-diag", sources, 0).perk!;

    expect(first).toMatchObject({ kind: "diag", cost: 0 });
    expect(first.name).toBe(`${sources.dias[0].name} gratis`);
    expect(perkForSlot("perk-diag", sources, sources.dias.length).perk!.name).toBe(first.name);
  });

  it("falls back to a retail reward, without a perk, when the catalogue has no diagnosis row", () => {
    const withoutDia = perkSourcesFor(
      cls.filter((i) => i.cat !== "DIA"),
      cands,
      est,
      inv
    );
    const result = perkForSlot("perk-diag", withoutDia);

    expect(result).toEqual({ fallbackToRetail: true });
  });

  it("makes a surprise slot the surprise reward over a non-empty pool", () => {
    const { perk } = perkForSlot("perk-sorpresa", sources);

    expect(perk).toMatchObject({ kind: "sorpresa", name: "Premio sorpresa" });
    expect(perk!.pool!.length).toBeGreaterThan(0);
    expect(perk!.pool).toEqual(sources.pool);
    expect(perk!.cost).toBeGreaterThan(0);
  });

  it("leaves a surprise slot pending when the catalogue has nothing cheap enough for a pool", () => {
    const empty = perkSourcesFor(cls, [], est, inv);

    expect(perkForSlot("perk-sorpresa", empty)).toEqual({ pending: true });
  });

  it("gives nothing for a slot that is not a perk", () => {
    for (const kind of ["premio-retail", "premio-treatment", "tier-benefits", "pending"] as const) {
      expect(perkForSlot(kind, sources)).toEqual({});
    }
  });
});

describe("one definition of each perk", () => {
  it("is the perk the old engine places, field for field", () => {
    const program = run(sapphira as CatalogItem[], ANSWERS);

    if (isEngineError(program)) throw new Error(program.error);

    const cands = candidates(program.catalog, ANSWERS);
    const sources = perkSourcesFor(program.catalog, cands, program.est, program.lad.inv);
    const placed = (kind: string) => program.lad.ms.find((m) => m.perk?.kind === kind)?.perk;

    expect(placed("doble")).toEqual(perkForSlot("perk-doble", sources).perk);
    expect(placed("diag")).toEqual(perkForSlot("perk-diag", sources, 0).perk);
  });
});
