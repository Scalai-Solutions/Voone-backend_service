import { OnboardingProgramStatus, type PrismaClient } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { CatalogRepository } from "../../src/modules/onboarding/catalog.repository";
import { toEngineCatalog } from "../../src/modules/onboarding/catalog.repository";
import { manualRefusal, run } from "../../src/modules/onboarding/engine";
import type { Answers, CatalogItem, Program } from "../../src/modules/onboarding/engine.types";
import { isEngineError } from "../../src/modules/onboarding/engine.types";
import { OnboardingService } from "../../src/modules/onboarding/onboarding.service";
import { placeMembersOnProgram } from "../../src/modules/onboarding/runtime/placement";
import { runTierAlgorithm } from "../../src/modules/onboarding/tier-generator";
import { refreshClinicCards } from "../../src/modules/wallet-refresh/clinic-card-refresh";
import sapphira from "./reference/sapphira.catalogo.json";

// Placing members and refreshing cards reach the database and the wallets: here they only need to be
// seen to be asked for.
vi.mock("../../src/modules/onboarding/runtime/placement", () => ({
  placeMembersOnProgram: vi.fn(async () => undefined)
}));
vi.mock("../../src/modules/wallet-refresh/clinic-card-refresh", () => ({
  refreshClinicCards: vi.fn(async () => 0)
}));

/**
 * Publishing a draft. The existing rule does the work: any blocking review note refuses it. What
 * these pin is that a new-generator programme is refused while a step is undecided, that its notes
 * clear exactly as the steps are chosen, and that publishing an old-engine draft is unchanged.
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

interface Row {
  id: string;
  clinicId: string;
  status: OnboardingProgramStatus;
  output: Program;
  answers: Answers;
  updatedAt: Date;
  publishedAt?: Date;
}

/** An in-memory table of one clinic's programmes, with just the operations publish and edits use. */
const database = (initial: Row[]) => {
  const table = initial;
  const matches = (row: Row, where: Record<string, unknown>) =>
    Object.entries(where).every(
      ([key, value]) => (row as unknown as Record<string, unknown>)[key] === value
    );
  const onboardingProgram = {
    findFirst: async (args: { where: Record<string, unknown> }) =>
      table.find((row) => matches(row, args.where)) ?? null,
    updateMany: async (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
      const hit = table.filter((row) => matches(row, args.where));

      hit.forEach((row) => Object.assign(row, args.data));

      return { count: hit.length };
    },
    update: async (args: { where: { id: string }; data: Record<string, unknown> }) => {
      const row = table.find((r) => r.id === args.where.id)!;

      return Object.assign(row, args.data);
    }
  };
  const prisma = {
    $transaction: async (fn: (tx: { onboardingProgram: typeof onboardingProgram }) => unknown) =>
      fn({ onboardingProgram }),
    onboardingProgram
  } as unknown as PrismaClient;

  return { prisma, table };
};

const programs = () => {
  const fresh = runTierAlgorithm(toEngineCatalog(rows as never), ANSWERS);
  const old = run(toEngineCatalog(rows as never), ANSWERS);

  if (isEngineError(fresh) || isEngineError(old)) throw new Error("the catalogue should generate");

  return { fresh, old };
};

const rowOf = (id: string, status: OnboardingProgramStatus, output: Program): Row => ({
  id,
  clinicId: "c1",
  status,
  output,
  answers: ANSWERS,
  updatedAt: new Date(0)
});

const treatment = (program: Program) =>
  program.catalog.find((i) => manualRefusal(i) === null && i.cat !== "COS")!.id;

beforeEach(() => {
  vi.mocked(placeMembersOnProgram).mockClear();
  vi.mocked(refreshClinicCards).mockClear();
});

describe("publishing a new-generator draft", () => {
  it("is refused while a step is undecided, and the refusal names each one", async () => {
    const { fresh } = programs();
    const db = database([rowOf("d1", OnboardingProgramStatus.BORRADOR, fresh)]);
    const service = new OnboardingService(db.prisma, catalogue);

    const attempt = service.publish("c1", "d1");

    await expect(attempt).rejects.toThrow(/Elige el regalo de Platino, hito 1/);
    await expect(service.publish("c1", "d1")).rejects.toThrow(/Diamante, premio recurrente/);
    expect(db.table[0].status).toBe(OnboardingProgramStatus.BORRADOR);
    expect(placeMembersOnProgram).not.toHaveBeenCalled();
  });

  it("is refused until the very last step is chosen, then goes live", async () => {
    const { fresh } = programs();
    // The live programme is the new generator's too: replacing the other engine's is a migration,
    // which publishing refuses.
    const db = database([
      rowOf("live", OnboardingProgramStatus.ACTIVO, structuredClone(fresh)),
      rowOf("d1", OnboardingProgramStatus.BORRADOR, fresh)
    ]);
    const service = new OnboardingService(db.prisma, catalogue);
    const item = treatment(fresh);
    const undecided = fresh.lad.ms.filter((m) => m.slot === "pending");

    expect(undecided.length).toBeGreaterThan(0);

    for (const m of undecided) await service.swapMilestone("c1", "d1", m.n, { itemId: item });

    // Every reward is chosen; Diamante's recurring one is still left, and alone blocks.
    await expect(service.publish("c1", "d1")).rejects.toThrow(/Diamante, premio recurrente/);
    await expect(service.publish("c1", "d1")).rejects.not.toThrow(/Platino/);

    await service.swapRecurringReward("c1", "d1", { itemId: item });

    const published = await service.publish("c1", "d1");

    expect(published.status).toBe(OnboardingProgramStatus.ACTIVO);
    expect(db.table.find((r) => r.id === "live")!.status).toBe(OnboardingProgramStatus.SUSTITUIDO);
    expect(placeMembersOnProgram).toHaveBeenCalledTimes(1);
    expect(placeMembersOnProgram).toHaveBeenCalledWith(db.prisma, "c1");
    expect(refreshClinicCards).toHaveBeenCalledWith("c1");
  });

  it("publishes as a clinic's first programme without placing anyone, as before", async () => {
    const { fresh } = programs();
    const db = database([rowOf("d1", OnboardingProgramStatus.BORRADOR, fresh)]);
    const service = new OnboardingService(db.prisma, catalogue);
    const item = treatment(fresh);

    for (const m of fresh.lad.ms.filter((x) => x.slot === "pending")) {
      await service.swapMilestone("c1", "d1", m.n, { itemId: item });
    }
    await service.swapRecurringReward("c1", "d1", { itemId: item });
    await service.publish("c1", "d1");

    expect(placeMembersOnProgram).not.toHaveBeenCalled();
    expect(refreshClinicCards).toHaveBeenCalledWith("c1");
  });
});

describe("publishing an old-engine draft", () => {
  it("is unchanged: nothing is pending, so it goes live and replaces the live one", async () => {
    const { old } = programs();
    const db = database([
      rowOf("live", OnboardingProgramStatus.ACTIVO, old),
      rowOf("d1", OnboardingProgramStatus.BORRADOR, structuredClone(old))
    ]);
    const published = await new OnboardingService(db.prisma, catalogue).publish("c1", "d1");

    expect(published.status).toBe(OnboardingProgramStatus.ACTIVO);
    expect(db.table.find((r) => r.id === "live")!.status).toBe(OnboardingProgramStatus.SUSTITUIDO);
    expect(placeMembersOnProgram).toHaveBeenCalledTimes(1);
  });
});
