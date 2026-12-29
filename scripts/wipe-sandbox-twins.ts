/**
 * Empties every "Modo prueba" twin clinic (`Clinic.isSandbox`), step one of retiring the twin now
 * that test members (`Member.isTest`) replace it.
 *
 * Each twin is wiped through the sandbox module's own entry point (`revokeTwinWalletObjects`, then
 * `wipeTwinRows` in one transaction), the same two calls a "Reset" makes, so its test passes are
 * voided at the wallet providers and its members and everything hanging off them are deleted. The
 * twin's `Clinic` row, template and wallet classes stay (a later change drops the column and the
 * module). Only clinics with `isSandbox: true` are ever touched: a real clinic is never wiped, even
 * when named with --clinic.
 *
 * Safe to repeat: wiping an already empty twin deletes nothing.
 *
 *   npx tsx scripts/wipe-sandbox-twins.ts                    # list the twins, change nothing
 *   npx tsx scripts/wipe-sandbox-twins.ts --apply            # wipe them
 *   npx tsx scripts/wipe-sandbox-twins.ts --apply --clinic <twinId> [--clinic <twinId> ...]
 *
 * With --apply it first prints the database host and name it is connected to (never the password).
 */

import "dotenv/config";

import type { Prisma, PrismaClient } from "@prisma/client";

import { prisma } from "../src/infrastructure/database/prisma-client";
import { revokeTwinWalletObjects, wipeTwinRows } from "../src/modules/sandbox/sandbox.wipe";
import {
  createRegistryRevoker,
  type RevokeWalletObject
} from "../src/modules/sandbox/sandbox.wallet";

/** A wipe holds one transaction over every table a twin filled; the reset route allows the same. */
const WIPE_TIMEOUT_MS = 60_000;

export interface WipeSandboxTwinsOptions {
  /** Default false: a dry run that lists the twins and writes nothing. */
  apply?: boolean;
  /** Where each line goes. Default `console.log`. */
  log?: (line: string) => void;
  /** Restrict to these clinic ids (still only those that are twins). Default: every twin. */
  clinicIds?: string[];
  db?: PrismaClient;
  revoke?: RevokeWalletObject;
  /** For the "connected to" line. Default `process.env.DATABASE_URL`. */
  databaseUrl?: string;
}

export interface WipeSandboxTwinsResult {
  apply: boolean;
  found: number;
  wiped: number;
  failed: number;
}

/** `host:port/name` of a connection string, never the user or password. */
export const describeDatabase = (rawUrl: string | undefined): string => {
  if (!rawUrl) throw new Error("DATABASE_URL is not set.");

  let url: URL;

  try {
    url = new URL(rawUrl);
  } catch {
    // Not printed: the string may carry the password.
    throw new Error("DATABASE_URL could not be parsed, so the database cannot be named.");
  }

  const host = url.hostname || "(unix socket)";
  const port = url.port ? `:${url.port}` : "";

  return `${host}${port}/${decodeURIComponent(url.pathname.replace(/^\//, ""))}`;
};

const latest = (...dates: Array<Date | null | undefined>): Date | null =>
  dates.reduce<Date | null>(
    (newest, date) => (date && (!newest || date > newest) ? date : newest),
    null
  );

export const runWipeSandboxTwins = async (
  options: WipeSandboxTwinsOptions = {}
): Promise<WipeSandboxTwinsResult> => {
  const apply = options.apply ?? false;
  const log = options.log ?? ((line: string) => console.log(line));
  const db = options.db ?? prisma;
  const revoke = options.revoke ?? createRegistryRevoker(db);

  // Named before anything is read, let alone wiped. Throws when it cannot be named.
  const database = describeDatabase(options.databaseUrl ?? process.env.DATABASE_URL);

  log(`Connected to database: ${database}`);

  const twins = await db.clinic.findMany({
    where: {
      isSandbox: true,
      ...(options.clinicIds ? { id: { in: options.clinicIds } } : {})
    },
    select: { id: true, name: true },
    orderBy: { createdAt: "asc" }
  });

  log(`${twins.length} sandbox twin clinic(s) found.`);

  for (const twin of twins) {
    const where = { clinicId: twin.id };
    const [members, newestMember, newestPoints, newestNotification] = await Promise.all([
      db.member.count({ where }),
      db.member.aggregate({ where, _max: { createdAt: true } }),
      db.pointsTransaction.aggregate({ where, _max: { createdAt: true } }),
      db.notification.aggregate({ where, _max: { createdAt: true } })
    ]);
    const activity = latest(
      newestMember._max.createdAt,
      newestPoints._max.createdAt,
      newestNotification._max.createdAt
    );

    log(
      `  ${twin.id}  "${twin.name}"  members: ${members}  last activity: ${
        activity ? activity.toISOString() : "none"
      }`
    );
  }

  if (!apply) {
    log("Dry run: nothing was wiped. Re-run with --apply to wipe these twins.");

    return { apply, found: twins.length, wiped: 0, failed: 0 };
  }

  let wiped = 0;
  let failed = 0;

  for (const twin of twins) {
    try {
      await revokeTwinWalletObjects(db, twin.id, revoke);
      await db.$transaction((tx: Prisma.TransactionClient) => wipeTwinRows(tx, twin.id), {
        timeout: WIPE_TIMEOUT_MS
      });
      wiped += 1;
      log(`Wiped ${twin.id} "${twin.name}".`);
    } catch (error) {
      failed += 1;
      log(
        `Failed ${twin.id} "${twin.name}": ${error instanceof Error ? error.name : String(error)}`
      );
    }
  }

  log(`${wiped} twin(s) wiped, ${failed} failed.`);

  return { apply, found: twins.length, wiped, failed };
};

const parseArguments = (argv: string[]): { apply: boolean; clinicIds?: string[] } => {
  let apply = false;
  const clinicIds: string[] = [];

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];

    if (argument === "--apply") {
      apply = true;
    } else if (argument === "--clinic") {
      const id = argv[(index += 1)];

      if (!id || id.startsWith("--")) throw new Error("--clinic needs a clinic id.");

      clinicIds.push(id);
    } else {
      throw new Error(`Unknown argument: ${argument}`);
    }
  }

  return { apply, ...(clinicIds.length > 0 ? { clinicIds } : {}) };
};

const main = async (): Promise<void> => {
  const result = await runWipeSandboxTwins(parseArguments(process.argv.slice(2)));

  if (result.failed > 0) process.exitCode = 1;
};

// Only when run as a script, so importing `runWipeSandboxTwins` (the test does) starts nothing.
if (/wipe-sandbox-twins\.[cm]?[jt]s$/.test(process.argv[1] ?? "")) {
  main()
    .catch((error: unknown) => {
      console.error(
        "Wiping the sandbox twins failed:",
        error instanceof Error ? error.message : error
      );
      process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
}
