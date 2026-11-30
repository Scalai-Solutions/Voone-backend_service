import { OnboardingProgramStatus, type PrismaClient } from "@prisma/client";
import { describe, expect, it } from "vitest";

import type { CatalogRepository } from "../../src/modules/onboarding/catalog.repository";
import { toEngineCatalog } from "../../src/modules/onboarding/catalog.repository";
import { manualRefusal, run } from "../../src/modules/onboarding/engine";
import { CATEGORIES } from "../../src/modules/onboarding/engine.config";
import type { Answers, CatalogItem, Program } from "../../src/modules/onboarding/engine.types";
import { isEngineError } from "../../src/modules/onboarding/engine.types";
import { generatorOf } from "../../src/modules/onboarding/generator";
import { OnboardingService } from "../../src/modules/onboarding/onboarding.service";
import { presentProgram } from "../../src/modules/onboarding/presentation";
import { runTierAlgorithm } from "../../src/modules/onboarding/tier-generator";
import sapphira from "./reference/sapphira.catalogo.json";

/**
 * Editing a draft. The old engine's edit tools are unchanged; a programme the tier algorithm built
 * may only have the gift at each of its rewards changed (within the slot's kind) and undecided
 * slots chosen. Anything that would stop it being the algorithm's is refused with a reason and
 * leaves the draft untouched.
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

const rows = (sapphira as CatalogItem[]).map((item) => ({
  externalId: item.id,
  name: item.name,
  priceCents: Math.round(item.price * 100),
  isProduct: Boolean(item.product),
  categoryId: null,
  costPctOverride: item.costPct ?? null,
  estimated: Boolean(item.estimated),
  prizeEligible: null
}));
const catalogue = { listForClinic: async () => rows } as unknown as CatalogRepository;

const newProgram = (): Program => {
  const result = runTierAlgorithm(toEngineCatalog(rows as never), ANSWERS);

  if (isEngineError(result)) throw new Error(result.error);

  return result;
};
const oldProgram = (): Program => {
  const result = run(toEngineCatalog(rows as never), ANSWERS);

  if (isEngineError(result)) throw new Error(result.error);

  return result;
};

/** A one-draft database, counting the writes so a refused edit can be shown to have written nothing. */
const draftOf = (program: Program) => {
  const row = {
    id: "p1",
    clinicId: "c1",
    status: OnboardingProgramStatus.BORRADOR,
    output: program,
    answers: ANSWERS,
    updatedAt: new Date(0)
  };
  const writes: unknown[] = [];
  const prisma = {
    onboardingProgram: {
      findFirst: async () => row,
      updateMany: async (args: { data: { output: Program } }) => {
        writes.push(args);
        row.output = args.data.output;

        return { count: 1 };
      }
    }
  } as unknown as PrismaClient;

  return { service: new OnboardingService(prisma, catalogue), row, writes };
};

const items = (program: Program) => {
  const giftable = program.catalog.filter((i) => manualRefusal(i) === null);

  return {
    product: giftable.find((i) => i.cat === "COS")!.id,
    treatment: giftable.find((i) => i.cat !== "COS")!.id,
    medical: program.catalog.find((i) => !CATEGORIES[i.cat]?.manualReward)!.id
  };
};

const outputOf = (draft: ReturnType<typeof draftOf>): Program => draft.row.output;

describe("a new-generator programme marks what each milestone is", () => {
  it("gives every milestone its slot kind, which edits check", () => {
    const program = newProgram();
    const kinds = program.lad.ms.map((m) => m.slot);

    expect(kinds.every((k) => k !== undefined)).toBe(true);
    expect(
      program.lad.ms.filter((m) => m.type === "nivel").every((m) => m.slot === "tier-benefits")
    ).toBe(true);
    expect(program.lad.ms[0].slot).toBe("premio-retail");
    expect(program.lad.ms[1].slot).toBe("perk-diag");
    expect(
      program.lad.ms
        .filter((m) => m.tramo === 4 && m.type === "premio")
        .every((m) => m.slot === "pending")
    ).toBe(true);
  });
});

describe("what a new-generator programme allows", () => {
  it("lets the gift at a reward be changed to another of the same kind, and checks it the new way", async () => {
    const program = newProgram();
    const draft = draftOf(program);
    const retail = program.lad.ms.find((m) => m.slot === "premio-retail")!;
    const other = items(program).product;

    await draft.service.swapMilestone("c1", "p1", retail.n, { itemId: other });

    const after = outputOf(draft);

    expect(after.chosen.find((c) => c.m.n === retail.n)!.o.items[0].id).toBe(other);
    expect(generatorOf(after)).toBe("v2");
    expect(after.guarantees.some(([label]) => label.startsWith("Los umbrales suben"))).toBe(true);
    expect(after.guarantees.some(([label]) => /primera visita/.test(label))).toBe(false);
  });

  it("never re-picks the recurring reward when the last ladder reward changes: the cycle is the algorithm's", async () => {
    const program = newProgram();
    const draft = draftOf(program);
    const last = program.chosen[program.chosen.length - 1];

    await draft.service.swapMilestone("c1", "p1", last.m.n, { itemId: items(program).treatment });

    expect(outputOf(draft).rec.every).toBe(program.rec.every);
    expect(outputOf(draft).rec.picked).toBeUndefined();
  });

  it("lets the clinic choose an undecided slot, and clears that slot's blocking note only", async () => {
    const program = newProgram();
    const draft = draftOf(program);
    const [first, second] = program.lad.ms.filter((m) => m.slot === "pending");

    expect(presentProgram(program, { forAdmin: true }).pendingMilestones).toContain(first.n);

    await draft.service.swapMilestone("c1", "p1", first.n, { itemId: items(program).treatment });

    const after = outputOf(draft);
    const presented = presentProgram(after, { forAdmin: true });

    expect(after.chosen.some((c) => c.m.n === first.n)).toBe(true);
    expect(presented.pendingMilestones).not.toContain(first.n);
    expect(presented.pendingMilestones).toContain(second.n);
    expect(after.review.some((note) => note.includes("Platino, hito 1"))).toBe(false);
    expect(after.review.some((note) => note.includes("Platino, hito 2"))).toBe(true);
    expect(
      after.guarantees.find(([label]) => label.startsWith("Todo premio tiene un regalo"))?.[1]
    ).toBe(true);
  });

  it("saves a tier's rules with the multiplier it already has, as the admin screen always sends it", async () => {
    const program = newProgram();
    const draft = draftOf(program);

    // Oro's multiplier is 1.1. The screen sends it with every save, changed or not.
    await draft.service.setTierRules("c1", "p1", "oro", { multiplier: 1.1, discountPercent: 5 });

    expect(draft.writes).toHaveLength(1);
    expect(outputOf(draft).rec.every).toBe(program.rec.every);
  });

  it("lets the clinic choose the recurring reward, and clears its note, keeping the cycle", async () => {
    const program = newProgram();
    const draft = draftOf(program);

    expect(presentProgram(program, { forAdmin: true }).recurringPending).toBe(true);

    await draft.service.swapRecurringReward("c1", "p1", { itemId: items(program).treatment });

    const after = outputOf(draft);

    expect(presentProgram(after, { forAdmin: true }).recurringPending).toBe(false);
    expect(after.review.some((note) => note.includes("Diamante, premio recurrente"))).toBe(false);
    expect(after.rec.every).toBe(program.rec.every);
  });
});

describe("what a new-generator programme refuses, and leaves untouched", () => {
  const refused = async (
    call: (d: ReturnType<typeof draftOf>, p: Program) => Promise<unknown>,
    reason: RegExp
  ) => {
    const program = newProgram();
    const draft = draftOf(program);
    const before = structuredClone(draft.row.output);

    await expect(call(draft, program)).rejects.toThrow(reason);
    expect(draft.writes).toHaveLength(0);
    expect(draft.row.output).toEqual(before);
  };

  it("a treatment in a product slot, and a product in a treatment slot", async () => {
    await refused(
      (d, p) =>
        d.service.swapMilestone("c1", "p1", p.lad.ms.find((m) => m.slot === "premio-retail")!.n, {
          itemId: items(p).treatment
        }),
      /producto/
    );
    await refused(
      (d, p) =>
        d.service.swapMilestone(
          "c1",
          "p1",
          p.lad.ms.find((m) => m.slot === "premio-treatment")!.n,
          { itemId: items(p).product }
        ),
      /tratamiento/
    );
  });

  it("a medical item, as always", async () => {
    await refused(
      (d, p) =>
        d.service.swapMilestone("c1", "p1", p.lad.ms.find((m) => m.slot === "pending")!.n, {
          itemId: items(p).medical
        }),
      /médic/i
    );
  });

  it("turning a reward into double points, a surprise or free text", async () => {
    for (const choice of [
      { kind: "doble" },
      { kind: "sorpresa" },
      { kind: "libre", name: "Algo", priceEuro: 20 }
    ] as const) {
      await refused(
        (d, p) =>
          d.service.swapMilestone(
            "c1",
            "p1",
            p.lad.ms.find((m) => m.slot === "premio-retail")!.n,
            choice
          ),
        /artículo/
      );
    }
  });

  it("changing a perk: a diagnosis or a booster is the algorithm's", async () => {
    await refused(
      (d, p) =>
        d.service.swapMilestone("c1", "p1", p.lad.ms.find((m) => m.slot === "perk-diag")!.n, {
          itemId: items(p).product
        }),
      /algoritmo/
    );
  });

  it.each([
    [
      "adding a reward",
      (d: ReturnType<typeof draftOf>, p: Program) =>
        d.service.addMilestone("c1", "p1", 1, 50, { itemId: items(p).product })
    ],
    [
      "removing a reward",
      (d: ReturnType<typeof draftOf>) => d.service.removeMilestone("c1", "p1", 1)
    ],
    [
      "moving a threshold",
      (d: ReturnType<typeof draftOf>) => d.service.setMilestoneThreshold("c1", "p1", 1, 70)
    ],
    [
      "changing how often Diamante's reward comes",
      (d: ReturnType<typeof draftOf>) => d.service.setRecurringEvery("c1", "p1", 500)
    ],
    [
      "changing a tier's multiplier",
      (d: ReturnType<typeof draftOf>) =>
        d.service.setTierRules("c1", "p1", "oro", { multiplier: 1.5 })
    ]
  ])("%s", async (_what, call) => {
    await refused(call, /algoritmo/);
  });
});

describe("the old engine's edits are unchanged", () => {
  it("still re-totals with its own guarantees and still lets a reward be added", async () => {
    const program = oldProgram();
    const draft = draftOf(program);
    const premio = program.chosen[0];

    await draft.service
      .swapMilestone("c1", "p1", premio.m.n, { alternative: 0 })
      .catch(() => undefined);
    await draft.service.addMilestone("c1", "p1", 1, 60, { itemId: items(program).product });

    const after = outputOf(draft);

    expect(generatorOf(after)).toBe("v1");
    expect(
      after.guarantees.some(([label]) =>
        label.startsWith("El primer premio llega en la primera visita")
      )
    ).toBe(true);
    expect(after.lad.ms.length).toBe(program.lad.ms.length + 1);
  });
});
