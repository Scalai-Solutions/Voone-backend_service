import { describe, expect, it } from "vitest";

import { blockingReview } from "../../src/modules/onboarding/engine";
import type { Answers, CatalogItem, Program } from "../../src/modules/onboarding/engine.types";
import { isEngineError } from "../../src/modules/onboarding/engine.types";
import { generatorOf } from "../../src/modules/onboarding/generator";
import { snapFrequency, runTierAlgorithm } from "../../src/modules/onboarding/tier-generator";
import { PRESET_A_REWARDS } from "../../src/modules/onboarding/tier-algorithm";
import expected from "./reference/algoritmo_2.expected.json";
import sapphira from "./reference/sapphira.catalogo.json";

/**
 * The generator: a catalogue and answers in, a Program of the stored shape out, built by the tier
 * algorithm. Thresholds are checked against the team's reference; the rest is that every field the
 * stored programme's readers need is there.
 */

const answers = (ticket: number, visits: number): Answers => ({
  ticket: null,
  freq: null,
  ticketValue: ticket,
  visitsValue: visits,
  objective: "equilibrado",
  investment: "equilibrado",
  occupancy: "o2",
  members: "m3"
});

const generate = (
  ticket = 80,
  visits = 7.4,
  options: Parameters<typeof runTierAlgorithm>[2] = {},
  items: CatalogItem[] = sapphira as CatalogItem[]
): Program => {
  const result = runTierAlgorithm(items, answers(ticket, visits), options);

  if (isEngineError(result)) throw new Error(result.error);

  return result;
};

describe("runTierAlgorithm: the reference's thresholds", () => {
  it.each([
    ["A_excel", 80, 7.4, expected.cases.A_excel.program],
    ["B_monthly", 65, 12.1, expected.cases.B_monthly.program]
  ])("reproduces %s row for row", (_name, ticket, visits, rows) => {
    const program = generate(ticket, visits);

    expect(program.lad.ms.map((m) => m.th * 10)).toEqual(rows.map((r) => r.xp_threshold));
  });

  it.each(Object.entries(expected.every_frequency_at_100_eur))(
    "reproduces %s at a 100 € ticket",
    (_name, want) => {
      const visits = {
        weekly: 48,
        every_3_weeks: 17.3,
        monthly: 12.1,
        every_6_8_weeks: 7.4,
        every_2_3_months: 5.1,
        every_4_6_months: 2.4
      }[want.input.frequency as string]!;
      const program = generate(100, visits);

      expect(program.lad.ms.map((m) => m.th * 10)).toEqual(want.program.map((r) => r.xp_threshold));
      expect(program.rec.every).toBeCloseTo(want.diamond.xp_per_cycle / 10, 9);
    }
  );

  it("sets the Diamante repeat from the algorithm's cycle, in progress euros", () => {
    const program = generate();

    expect(program.rec.every).toBeCloseTo(expected.cases.A_excel.diamond.xp_per_cycle / 10, 9);
  });
});

describe("runTierAlgorithm: what it stores", () => {
  const program = generate();

  it("is tagged as the new generator and remembers how it was built", () => {
    expect(generatorOf(program)).toBe("v2");
    expect(program.algorithm).toEqual({
      version: program.engineVersion,
      frequency: "every_6_8_weeks",
      firstMilestoneVisits: 1.25
    });
  });

  it("fills every field the stored programme's readers need", () => {
    expect(program.est.A).toBeCloseTo(80 * 7.4, 9);
    expect(program.lad.inv).toBe(0.05);
    expect(Object.keys(program.realTh)).toHaveLength(program.lad.ms.length);
    expect(program.diamondReal).toBeGreaterThan(0);
    expect(program.costPct).toBeGreaterThan(0);
    expect(program.refLad.length).toBeGreaterThan(0);
    expect(program.gifts).toBeDefined();
    expect(program.welcome).toBe(15);
    expect(program.perks.kinds.length).toBeGreaterThan(0);
    expect(program.guarantees.length).toBeGreaterThan(0);
    expect(program.rec.every).toBeGreaterThan(0);
  });

  it("gives every perk slot its perk and every chosen premio an item", () => {
    for (const m of program.lad.ms.filter((x) => x.type === "ventaja")) {
      expect(m.perk).toBeDefined();
    }
    expect(program.chosen.length).toBeGreaterThan(0);
    expect(program.chosen.every((c) => c.o.items.length > 0)).toBe(true);
  });

  it("maps a booster to double points and a diagnosis to the free diagnosis", () => {
    const kinds = program.lad.ms.filter((m) => m.perk).map((m) => m.perk!.kind);

    expect(kinds).toContain("doble");
    expect(kinds).toContain("diag");
  });

  it("holds itself to the new guarantees, with only the cost warning allowed to be false", () => {
    expect(program.guarantees.filter(([, ok]) => !ok).map(([label]) => label)).toEqual(
      program.guarantees
        .filter(([label, ok]) => !ok && label.startsWith("Premios y ventajas cuestan"))
        .map(([label]) => label)
    );
  });

  it("is the same programme every time", () => {
    expect(generate()).toEqual(program);
  });
});

describe("runTierAlgorithm: the undecided slots block publishing", () => {
  it("names every pending slot in a blocking note: Platinum's rewards and Diamante's recurring one", () => {
    const program = generate();
    const blocking = blockingReview(program.review);
    const platinum = program.lad.ms.filter((m) => m.tramo === 4 && m.type === "premio");

    expect(platinum).toHaveLength(3);
    expect(blocking.some((note) => note.includes("Platino, hito 1"))).toBe(true);
    expect(blocking.some((note) => note.includes("Platino, hito 3"))).toBe(true);
    expect(blocking.some((note) => note.includes("Diamante, premio recurrente"))).toBe(true);
    expect(platinum.some((m) => program.chosen.some((c) => c.m.n === m.n))).toBe(false);
  });
});

describe("runTierAlgorithm: the first milestone", () => {
  it("moves only the Bronce reward and what follows it by the difference in visits", () => {
    const standard = generate(80, 7.4);
    const earlier = generate(80, 7.4, { firstMilestoneVisits: 1 });

    expect(earlier.algorithm!.firstMilestoneVisits).toBe(1);
    expect(earlier.lad.ms[0].th).toBe(80);
    expect(standard.lad.ms[0].th).toBe(100);
    // A quarter of a visit at 80 € is 20 € of progress, carried by every later threshold.
    standard.lad.ms.forEach((m, i) => expect(m.th - earlier.lad.ms[i].th).toBe(20));
  });
});

describe("runTierAlgorithm: the visit frequency", () => {
  it("snaps to the nearest of the six options, and the programme uses that figure", () => {
    expect(snapFrequency(6.0)).toBe("every_2_3_months");
    expect(snapFrequency(9.3)).toBe("every_6_8_weeks");
    expect(snapFrequency(7.4)).toBe("every_6_8_weeks");
    expect(snapFrequency(100)).toBe("weekly");
    expect(snapFrequency(0.5)).toBe("every_4_6_months");

    const program = generate(80, 6.0);

    expect(program.algorithm!.frequency).toBe("every_2_3_months");
    expect(program.est.visits).toBe(5.1);
    expect(program.est.A).toBeCloseTo(80 * 5.1, 9);
  });

  it("sends a tie to the more frequent option, always", () => {
    // 14.7 is exactly between 17.3 and 12.1.
    expect(snapFrequency(14.7)).toBe("every_3_weeks");
    expect(snapFrequency(14.7)).toBe(snapFrequency(14.7));
  });
});

describe("runTierAlgorithm: a booster before Diamante", () => {
  it("lengthens Diamante's cycle by a visit", () => {
    const plain = generate();
    const boosted = generate(80, 7.4, {
      rewards: { ...PRESET_A_REWARDS, "platinum to diamond": "booster_x2" }
    });

    // One more visit at the Diamante rate: 80 € x 1.3.
    expect(boosted.rec.every - plain.rec.every).toBeCloseTo(80 * 1.3, 9);
  });
});

describe("runTierAlgorithm: what the catalogue lacks", () => {
  it("returns today's error for a catalogue with nothing that earns points", () => {
    const result = runTierAlgorithm([], answers(80, 7.4));

    expect(isEngineError(result)).toBe(true);
  });

  it("gives the slot a retail reward, with a note, when there is no diagnosis row", () => {
    const withoutDia = (sapphira as CatalogItem[]).filter(
      (row) => !/diagn|valoraci/i.test(row.name)
    );
    const program = generate(80, 7.4, {}, withoutDia);
    const slot = program.lad.ms[1]; // bronze milestone 2, the diagnosis in Preset A

    expect(slot.perk?.kind).not.toBe("diag");
    expect(program.adapt.some((note) => /valoración|diagnóstico/i.test(note))).toBe(true);
  });

  it("never throws for a catalogue with no products: those slots are pending and named", () => {
    const noProducts = (sapphira as CatalogItem[]).filter((row) => !row.product);
    const program = generate(80, 7.4, {}, noProducts);

    expect(blockingReview(program.review).length).toBeGreaterThan(0);
  });
});
