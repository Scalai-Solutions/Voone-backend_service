import { OnboardingProgramStatus, type PrismaClient } from "@prisma/client";
import { describe, expect, it } from "vitest";

import type { CatalogRepository } from "../../src/modules/onboarding/catalog.repository";
import { toEngineCatalog } from "../../src/modules/onboarding/catalog.repository";
import { compareFiveYears } from "../../src/modules/onboarding/comparison";
import { ENGINE_VERSION } from "../../src/modules/onboarding/engine.config";
import { run } from "../../src/modules/onboarding/engine";
import type { Answers, CatalogItem, Program } from "../../src/modules/onboarding/engine.types";
import { isEngineError } from "../../src/modules/onboarding/engine.types";
import { generatorOf, type Generator } from "../../src/modules/onboarding/generator";
import { OnboardingService } from "../../src/modules/onboarding/onboarding.service";
import { runTierAlgorithm } from "../../src/modules/onboarding/tier-generator";
import sapphira from "./reference/sapphira.catalogo.json";

/**
 * How a programme gets its generator when a draft is made, previewed, redrafted or cloned. The
 * rule that matters most: a stored programme keeps the engine that made it, whatever the setting.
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

interface Stored {
  data: Record<string, unknown>;
}

/** A database that keeps what is created, and a live programme if one is given. */
const database = (live?: Record<string, unknown>) => {
  const created: Stored[] = [];
  const tx = {
    onboardingProgram: {
      findFirst: async () => null,
      create: async (args: Stored) => (created.push(args), args.data)
    }
  };
  const prisma = {
    $transaction: async (fn: (t: typeof tx) => unknown) => fn(tx),
    onboardingProgram: {
      findFirst: async (args: { where: { status?: string } }) =>
        args.where.status === OnboardingProgramStatus.ACTIVO ? (live ?? null) : null
    }
  } as unknown as PrismaClient;

  return { prisma, created };
};

const serviceFor = (setting: Generator, live?: Record<string, unknown>) => {
  const db = database(live);

  return {
    service: new OnboardingService(db.prisma, catalogue, () => setting),
    created: db.created
  };
};

const outputOf = (stored: Stored): Program => stored.data.output as Program;

const oldProgram = (): Program => {
  const result = run(toEngineCatalog(rows as never), ANSWERS);

  if (isEngineError(result)) throw new Error(result.error);

  return result;
};

describe("createDraft: the old engine stays the default", () => {
  it("makes exactly the programme the old engine makes, tagged as it always was", async () => {
    const { service, created } = serviceFor("v1");

    await service.createDraft("clinic-1", ANSWERS);

    const [stored] = created;
    const { recommended, ...output } = outputOf(stored);

    expect(stored.data.engineVersion).toBe(ENGINE_VERSION);
    expect(output).toEqual(oldProgram());
    expect(recommended).toEqual(oldProgram());
    expect(output.algorithm).toBeUndefined();
  });

  it("uses the new generator only when asked, or when the setting says so", async () => {
    const asked = serviceFor("v1");
    const configured = serviceFor("v2");

    await asked.service.createDraft("clinic-1", ANSWERS, { generator: "v2" });
    await configured.service.createDraft("clinic-1", ANSWERS);

    for (const { created } of [asked, configured]) {
      expect(generatorOf(outputOf(created[0]))).toBe("v2");
      expect(created[0].data.engineVersion).toBe(outputOf(created[0]).engineVersion);
    }
  });

  it("lets a call ask for the old engine even when the setting is the new one", async () => {
    const { service, created } = serviceFor("v2");

    await service.createDraft("clinic-1", ANSWERS, { generator: "v1" });

    expect(generatorOf(outputOf(created[0]))).toBe("v1");
  });
});

describe("createDraft: the first milestone", () => {
  it("is 1.25 visits unless the onboarding says 1, and is stored on the programme", async () => {
    const standard = serviceFor("v2");
    const earlier = serviceFor("v2");

    await standard.service.createDraft("clinic-1", ANSWERS);
    await earlier.service.createDraft("clinic-1", ANSWERS, { firstMilestoneVisits: 1 });

    expect(outputOf(standard.created[0]).algorithm?.firstMilestoneVisits).toBe(1.25);
    expect(outputOf(earlier.created[0]).algorithm?.firstMilestoneVisits).toBe(1);
    expect(outputOf(earlier.created[0]).lad.ms[0].th).toBe(80);
  });
});

describe("preview", () => {
  it("generates with the chosen generator and stores nothing", async () => {
    const { service, created } = serviceFor("v1");

    expect(generatorOf(await service.preview("clinic-1", ANSWERS))).toBe("v1");
    expect(generatorOf(await service.preview("clinic-1", ANSWERS, { generator: "v2" }))).toBe("v2");
    expect(created).toHaveLength(0);
  });
});

describe("redraftFromLive: a programme keeps the engine that made it", () => {
  const live = (output: Record<string, unknown>) => ({
    answers: ANSWERS,
    output,
    status: OnboardingProgramStatus.ACTIVO
  });

  it("redrafts an old-engine programme with the old engine, even when the setting is the new one", async () => {
    const { service, created } = serviceFor("v2", live({ ...oldProgram() }));

    await service.redraftFromLive("clinic-1");

    expect(generatorOf(outputOf(created[0]))).toBe("v1");
  });

  it("redrafts a programme with no tag at all as the old engine", async () => {
    const untagged: Partial<Program> = { ...oldProgram() };

    delete untagged.engineVersion;
    const { service, created } = serviceFor("v2", live(untagged));

    await service.redraftFromLive("clinic-1");

    expect(generatorOf(outputOf(created[0]))).toBe("v1");
  });

  it("redrafts a new-generator programme with the new one and the same first milestone", async () => {
    const standing = runTierAlgorithm(toEngineCatalog(rows as never), ANSWERS, {
      firstMilestoneVisits: 1
    });

    if (isEngineError(standing)) throw new Error(standing.error);

    const { service, created } = serviceFor("v1", live({ ...standing }));

    await service.redraftFromLive("clinic-1");

    expect(generatorOf(outputOf(created[0]))).toBe("v2");
    expect(outputOf(created[0]).algorithm?.firstMilestoneVisits).toBe(1);
  });
});

describe("cloneDraft", () => {
  it("copies a new-generator programme whole, algorithm block included", async () => {
    const source = runTierAlgorithm(toEngineCatalog(rows as never), ANSWERS, {
      firstMilestoneVisits: 1
    });

    if (isEngineError(source)) throw new Error(source.error);

    const created: Stored[] = [];
    const tx = {
      onboardingProgram: {
        findFirst: async (args: { where: { id?: string; status?: string }; orderBy?: unknown }) =>
          args.where.id
            ? {
                id: "p1",
                clinicId: "clinic-1",
                engineVersion: source.engineVersion,
                configVersion: source.configVersion,
                answers: ANSWERS,
                output: source,
                catalogSnapshot: []
              }
            : args.orderBy
              ? { version: 2 }
              : null,
        create: async (args: Stored) => (created.push(args), args.data)
      }
    };
    const prisma = {
      $transaction: async (fn: (t: typeof tx) => unknown) => fn(tx)
    } as unknown as PrismaClient;

    await new OnboardingService(prisma, catalogue).cloneDraft("clinic-1", "p1");

    expect(outputOf(created[0]).algorithm).toEqual(source.algorithm);
    expect(created[0].data.engineVersion).toBe(source.engineVersion);
  });
});

describe("compareFiveYears replays the generator that made the programme", () => {
  const stored = (program: Program) => ({
    output: program,
    answers: ANSWERS,
    catalogSnapshot: toEngineCatalog(rows as never),
    engineVersion: program.engineVersion,
    configVersion: program.configVersion
  });

  it("does not compare a new-generator programme with the old engine's plan, nor with one still undecided", () => {
    const program = runTierAlgorithm(toEngineCatalog(rows as never), ANSWERS);

    if (isEngineError(program)) throw new Error(program.error);

    // No stored baseline, so it is replayed: with the new generator (never the old engine, which
    // would show a spurious difference), and that replay still has steps nobody has chosen.
    const comparison = compareFiveYears(stored(program));

    expect(comparison.delta).toBeNull();
    expect(comparison.reason).toMatch(/no gift chosen/);
    expect(comparison.reason).not.toMatch(/made with engine/);
  });

  it("is unchanged for an old-engine programme", () => {
    const comparison = compareFiveYears(stored(oldProgram()));

    expect(comparison.delta).toBe(0);
  });
});
