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
 *   npx tsx scripts/wipe-sandbox-twins.ts --apply --confirm-database <user@host:port/name>
 *   ... --clinic <twinId> [--clinic <twinId> ...]    # only these twins
 *   ... --allow-unrevoked                            # wipe even when a wallet pass could not be voided
 *
 * Every run prints the database user, host and name it is connected to (never the password). --apply
 * refuses to start unless --confirm-database repeats that exact `user@host:port/name`, so the target is
 * named by the operator and not inherited from whatever DATABASE_URL (or .env) happened to be set.
 *
 * A twin whose wallet passes could not all be voided at the provider (no credentials on this
 * machine, a provider error) is NOT wiped: its rows are the only record of those passes, so a
 * retry from a machine with credentials still can. --allow-unrevoked wipes it anyway, leaving the
 * orphan passes behind. Any failed or skipped twin sets a non-zero exit code.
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
  /** `host:port/name` the operator names; `apply` refuses unless it equals the connected one. */
  confirmDatabase?: string;
  /** Wipe a twin even when some of its wallet passes could not be voided. Default false. */
  allowUnrevoked?: boolean;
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
  /** 1 when any twin failed or was skipped, else 0. What the CLI exits with. */
  exitCode: number;
}

/**
 * `user@host:port/name` of a connection string, never the password. The user is part of the name:
 * on Supabase's session pooler the project reference is in the user, so two projects share a host.
 */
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

  const user = url.username ? `${decodeURIComponent(url.username)}@` : "";

  return `${user}${host}${port}/${decodeURIComponent(url.pathname.replace(/^\//, ""))}`;
};

/** A connection string in an error message may carry the password. */
const scrub = (text: string): string => text.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<url>");

/** Name, Prisma error code when there is one, and the message with connection strings removed. */
export const describeError = (error: unknown): string => {
  if (!(error instanceof Error)) return scrub(String(error));

  const code = (error as { code?: unknown }).code;
  const message = scrub(error.message).replace(/\s+/g, " ").trim().slice(0, 300);

  return `${error.name}${typeof code === "string" ? ` ${code}` : ""}: ${message}`;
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
  const allowUnrevoked = options.allowUnrevoked ?? false;

  // Named before anything is read, let alone wiped. Throws when it cannot be named.
  const database = describeDatabase(options.databaseUrl ?? process.env.DATABASE_URL);

  log(`Connected to database: ${database}`);

  // The hard gate, before any query: a write run must name the database it means to write to.
  if (apply && options.confirmDatabase !== database) {
    throw new Error(
      `Refusing to wipe: --apply needs --confirm-database "${database}" (the database this run is ` +
        `connected to). ${
          options.confirmDatabase === undefined
            ? "No --confirm-database was given."
            : `Got "${options.confirmDatabase}".`
        } Nothing was changed.`
    );
  }

  const twins = await db.clinic.findMany({
    where: {
      isSandbox: true,
      ...(options.clinicIds ? { id: { in: options.clinicIds } } : {})
    },
    select: { id: true, name: true },
    orderBy: { createdAt: "asc" }
  });

  log(`${twins.length} sandbox twin clinic(s) found.`);

  if (options.clinicIds) {
    const found = new Set(twins.map((twin) => twin.id));
    const ignored = options.clinicIds.filter((id) => !found.has(id));

    if (ignored.length > 0) log(`ignored, not a sandbox twin: ${ignored.join(", ")}`);
  }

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

    return { apply, found: twins.length, wiped: 0, failed: 0, exitCode: 0 };
  }

  let wiped = 0;
  let failed = 0;

  for (const twin of twins) {
    // `revokeTwinWalletObjects` logs and swallows a provider that says no or throws, so the count
    // is kept here, in the function it calls.
    let unrevoked = 0;
    const counting: RevokeWalletObject = async (ref) => {
      try {
        const revoked = await revoke(ref);

        if (!revoked) unrevoked += 1;

        return revoked;
      } catch (error) {
        unrevoked += 1;
        throw error;
      }
    };

    try {
      await revokeTwinWalletObjects(db, twin.id, counting);

      if (unrevoked > 0 && !allowUnrevoked) {
        failed += 1;
        log(
          `Skipped ${twin.id} "${twin.name}": ${unrevoked} wallet pass(es) could not be voided at the ` +
            `provider, so its rows are kept (a retry from a machine with wallet credentials can still ` +
            `void them). Pass --allow-unrevoked to wipe it anyway.`
        );
        continue;
      }

      if (unrevoked > 0) {
        log(`Warning: ${twin.id} has ${unrevoked} wallet pass(es) left alive at the provider.`);
      }

      await db.$transaction((tx: Prisma.TransactionClient) => wipeTwinRows(tx, twin.id), {
        timeout: WIPE_TIMEOUT_MS
      });
      wiped += 1;
      log(`Wiped ${twin.id} "${twin.name}".`);
    } catch (error) {
      failed += 1;
      log(`Failed ${twin.id} "${twin.name}": ${describeError(error)}`);
    }
  }

  log(`${wiped} twin(s) wiped, ${failed} failed.`);

  return { apply, found: twins.length, wiped, failed, exitCode: failed > 0 ? 1 : 0 };
};

export interface ParsedArguments {
  apply: boolean;
  allowUnrevoked: boolean;
  confirmDatabase?: string;
  clinicIds?: string[];
}

/** Throws on anything unknown, so a typo never runs as a different command. */
export const parseArguments = (argv: string[]): ParsedArguments => {
  let apply = false;
  let allowUnrevoked = false;
  let confirmDatabase: string | undefined;
  const clinicIds: string[] = [];
  const valueOf = (index: number, flag: string): string => {
    const value = argv[index];

    if (!value || value.startsWith("--")) throw new Error(`${flag} needs a value.`);

    return value;
  };

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];

    if (argument === "--apply") {
      apply = true;
    } else if (argument === "--allow-unrevoked") {
      allowUnrevoked = true;
    } else if (argument === "--clinic") {
      clinicIds.push(valueOf((index += 1), "--clinic"));
    } else if (argument === "--confirm-database") {
      confirmDatabase = valueOf((index += 1), "--confirm-database");
    } else {
      throw new Error(`Unknown argument: ${argument}`);
    }
  }

  return {
    apply,
    allowUnrevoked,
    ...(confirmDatabase !== undefined ? { confirmDatabase } : {}),
    ...(clinicIds.length > 0 ? { clinicIds } : {})
  };
};

const main = async (): Promise<void> => {
  const result = await runWipeSandboxTwins(parseArguments(process.argv.slice(2)));

  process.exitCode = result.exitCode;
};

// Only when run as a script, so importing `runWipeSandboxTwins` (the test does) starts nothing.
if (/wipe-sandbox-twins\.[cm]?[jt]s$/.test(process.argv[1] ?? "")) {
  main()
    .catch((error: unknown) => {
      console.error("Wiping the sandbox twins failed:", describeError(error));
      process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
}
