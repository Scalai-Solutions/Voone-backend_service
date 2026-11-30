import { OnboardingProgramStatus, type PrismaClient } from "@prisma/client";

import type { CatalogRepository } from "../../src/modules/onboarding/catalog.repository";
import { toEngineCatalog } from "../../src/modules/onboarding/catalog.repository";
import { manualRefusal, run } from "../../src/modules/onboarding/engine";
import type { Answers, CatalogItem, Program } from "../../src/modules/onboarding/engine.types";
import { isEngineError } from "../../src/modules/onboarding/engine.types";
import { runTierAlgorithm } from "../../src/modules/onboarding/tier-generator";
import sapphira from "./reference/sapphira.catalogo.json";

/** Shared fakes for tests of how drafts move through their lifecycle, without a database. */

export const ANSWERS: Answers = {
  ticket: null,
  freq: null,
  ticketValue: 80,
  visitsValue: 7.4,
  objective: "equilibrado",
  investment: "equilibrado",
  occupancy: "o2",
  members: "m3"
};

export const rows = (sapphira as CatalogItem[]).map((item) => ({
  externalId: item.id,
  name: item.name,
  priceCents: Math.round(item.price * 100),
  isProduct: Boolean(item.product),
  categoryId: null,
  costPctOverride: item.costPct ?? null,
  estimated: Boolean(item.estimated),
  prizeEligible: null
}));

export const catalogue = { listForClinic: async () => rows } as unknown as CatalogRepository;

export interface Row {
  id: string;
  clinicId: string;
  status: OnboardingProgramStatus;
  output: Program;
  answers: Answers;
  updatedAt: Date;
  publishedAt?: Date;
}

export const rowOf = (id: string, status: OnboardingProgramStatus, output: Program): Row => ({
  id,
  clinicId: "c1",
  status,
  output,
  answers: ANSWERS,
  updatedAt: new Date(0)
});

/** An in-memory table of programmes with just the operations the service uses, and a record of creates. */
export const database = (initial: Row[]) => {
  const table = initial;
  const created: Array<{ data: Record<string, unknown> }> = [];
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
    update: async (args: { where: { id: string }; data: Record<string, unknown> }) =>
      Object.assign(
        table.find((r) => r.id === args.where.id)!,
        args.data
      ),
    create: async (args: { data: Record<string, unknown> }) => (created.push(args), args.data)
  };
  const prisma = {
    $transaction: async (fn: (tx: { onboardingProgram: typeof onboardingProgram }) => unknown) =>
      fn({ onboardingProgram }),
    onboardingProgram
  } as unknown as PrismaClient;

  return { prisma, table, created };
};

export const newProgram = (): Program => {
  const result = runTierAlgorithm(toEngineCatalog(rows as never), ANSWERS);

  if (isEngineError(result)) throw new Error(result.error);

  return result;
};

export const oldProgram = (): Program => {
  const result = run(toEngineCatalog(rows as never), ANSWERS);

  if (isEngineError(result)) throw new Error(result.error);

  return result;
};

export const treatmentId = (program: Program): string =>
  program.catalog.find((i) => manualRefusal(i) === null && i.cat !== "COS")!.id;
