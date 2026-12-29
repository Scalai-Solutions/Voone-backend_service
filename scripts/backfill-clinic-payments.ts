/**
 * Stores the paid Stripe invoices a clinic made before Voone started recording them as
 * `ClinicPayment` rows. From now on the webhook records each payment as it happens; this brings the
 * past in. Only READS from Stripe (`listPaidInvoices`); the only writes are to the Voone database.
 *
 * For every clinic with a Stripe customer, sandbox clinics left out, it lists the customer's paid
 * invoices (amount paid above zero) and, with --apply, upserts each one by its Stripe invoice id, so
 * an invoice the webhook already stored is not duplicated and a second run adds nothing.
 *
 *   npx tsx scripts/backfill-clinic-payments.ts           # dry run: prints what it WOULD add
 *   npx tsx scripts/backfill-clinic-payments.ts --apply --confirm-database <user@host:port/name>
 *   ... --clinic <clinicId> [--clinic <clinicId> ...]     # only these clinics
 *
 * Every run prints the database user, host and name it is connected to (never the password). --apply
 * refuses to start unless --confirm-database repeats that exact `user@host:port/name`, so the target
 * is named by the operator and not inherited from whatever DATABASE_URL (or .env) happened to be set.
 * It needs the Stripe settings the API itself needs (STRIPE_SECRET_KEY and the rest) and exits
 * non-zero, writing nothing, when billing is not configured. A clinic whose invoices cannot be listed
 * is reported by id and skipped, the others still run, and the exit code is non-zero.
 */

import "dotenv/config";

import type { PrismaClient } from "@prisma/client";

import { prisma } from "../src/infrastructure/database/prisma-client";
import type { BillingGateway } from "../src/modules/billing/billing.gateway";
import { recordClinicPayment } from "../src/modules/billing/clinic-payment";
import { describeDatabase, describeError } from "./wipe-sandbox-twins";

export interface BackfillClinicPaymentsDeps {
  prisma: PrismaClient;
  gateway: Pick<BillingGateway, "listPaidInvoices">;
  /** False: a dry run that writes nothing and logs what it would add. */
  apply: boolean;
  log: (line: string) => void;
  /** `user@host:port/name` the operator names; `apply` refuses unless it equals the connected one. */
  confirmDatabase?: string;
  /** For the "connected to" line. Default `process.env.DATABASE_URL`. */
  databaseUrl?: string;
  /** Only these clinics (still only those with a customer that are not sandbox). Default: all. */
  clinicIds?: string[];
}

export interface BackfillClinicPaymentsResult {
  /** Clinics whose invoices were looked up, including those that failed. */
  clinics: number;
  /** Paid invoices found at Stripe. */
  invoices: number;
  /** Rows that did not exist before. In a dry run, how many would be created. */
  created: number;
  /** Clinics whose invoices could not be listed or stored. */
  failed: number;
  /** 1 when any clinic failed, else 0. What the CLI exits with. */
  exitCode: number;
}

/** A Stripe error can quote part of a key; the connection-string scrub is in `describeError`. */
const describeFailure = (error: unknown): string =>
  describeError(error).replace(/\b[rs]k_(?:test|live)_\w+/gi, "<key>");

export const backfillClinicPayments = async (
  deps: BackfillClinicPaymentsDeps
): Promise<BackfillClinicPaymentsResult> => {
  const { prisma: db, gateway, apply, log } = deps;

  // Named before anything is read, let alone written. Throws when it cannot be named.
  const database = describeDatabase(deps.databaseUrl ?? process.env.DATABASE_URL);

  log(`Connected to database: ${database}`);

  // The hard gate, before any query or Stripe call: a write run must name its database.
  if (apply && deps.confirmDatabase !== database) {
    throw new Error(
      `Refusing to backfill: --apply needs --confirm-database "${database}" (the database this run ` +
        `is connected to). ${
          deps.confirmDatabase === undefined
            ? "No --confirm-database was given."
            : `Got "${deps.confirmDatabase}".`
        } Nothing was changed.`
    );
  }

  const billings = await db.clinicBilling.findMany({
    where: {
      stripeCustomerId: { not: null },
      clinic: { isSandbox: false },
      ...(deps.clinicIds ? { clinicId: { in: deps.clinicIds } } : {})
    },
    select: { clinicId: true, stripeCustomerId: true, clinic: { select: { name: true } } },
    orderBy: { createdAt: "asc" }
  });

  log(`${billings.length} clinic(s) with a Stripe customer (sandbox clinics left out).`);

  let invoices = 0;
  let created = 0;
  let failed = 0;

  for (const billing of billings) {
    const label = `${billing.clinicId} "${billing.clinic.name}"`;

    try {
      const paid = await gateway.listPaidInvoices(billing.stripeCustomerId as string);
      const known = await db.clinicPayment.findMany({
        where: { stripeInvoiceId: { in: paid.map((invoice) => invoice.invoiceId) } },
        select: { stripeInvoiceId: true }
      });
      const knownIds = new Set(known.map((row) => row.stripeInvoiceId));
      const fresh = paid.filter((invoice) => !knownIds.has(invoice.invoiceId));

      invoices += paid.length;

      for (const invoice of fresh) {
        log(
          `  ${label}: ${apply ? "adding" : "would add"} ${invoice.invoiceId}` +
            ` ${invoice.number ?? "(no number)"} ${(invoice.amountPaidCents / 100).toFixed(2)} ` +
            `${invoice.currency.toUpperCase()} paid ${invoice.paidAt.toISOString()}`
        );

        if (apply) await recordClinicPayment(db, billing.clinicId, invoice);

        created += 1;
      }

      // An invoice already stored still goes through the upsert, which fills fields it left empty.
      if (apply) {
        for (const invoice of paid.filter((item) => knownIds.has(item.invoiceId))) {
          await recordClinicPayment(db, billing.clinicId, invoice);
        }
      }

      log(`  ${label}: ${paid.length} paid invoice(s), ${fresh.length} new.`);
    } catch (error) {
      failed += 1;
      log(`Failed ${label}: ${describeFailure(error)}`);
    }
  }

  log(
    apply
      ? `${created} payment(s) added from ${invoices} paid invoice(s), ${failed} clinic(s) failed.`
      : `Dry run: nothing was written. ${created} payment(s) would be added from ${invoices} ` +
          `paid invoice(s), ${failed} clinic(s) failed. Re-run with --apply to store them.`
  );

  return { clinics: billings.length, invoices, created, failed, exitCode: failed > 0 ? 1 : 0 };
};

export interface ParsedArguments {
  apply: boolean;
  confirmDatabase?: string;
  clinicIds?: string[];
}

/** Throws on anything unknown, so a typo never runs as a different command. */
export const parseArguments = (argv: string[]): ParsedArguments => {
  let apply = false;
  let confirmDatabase: string | undefined;
  const clinicIds: string[] = [];

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];

    if (argument === "--apply") {
      apply = true;
    } else if (argument === "--confirm-database" || argument === "--clinic") {
      const value = argv[(index += 1)];

      if (!value || value.startsWith("--")) throw new Error(`${argument} needs a value.`);

      if (argument === "--clinic") clinicIds.push(value);
      else confirmDatabase = value;
    } else {
      throw new Error(`Unknown argument: ${argument}`);
    }
  }

  return {
    apply,
    ...(confirmDatabase !== undefined ? { confirmDatabase } : {}),
    ...(clinicIds.length > 0 ? { clinicIds } : {})
  };
};

const main = async (): Promise<void> => {
  const args = parseArguments(process.argv.slice(2));

  // Loaded here, not at the top, so importing this file (the test does) reads no Stripe settings.
  const { config } = await import("../src/config/env");
  const { billingSettings } = await import("../src/modules/billing/billing.config");
  const { StripeGateway } = await import("../src/modules/billing/stripe.gateway");
  const settings = billingSettings(config);

  if (!settings) {
    throw new Error(
      "Billing is not configured: set STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, " +
        "STRIPE_PRICE_MONTHLY, STRIPE_PRICE_YEARLY and STRIPE_TAX_RATE_ES_21. Nothing was changed."
    );
  }

  const result = await backfillClinicPayments({
    prisma,
    gateway: new StripeGateway(settings),
    apply: args.apply,
    log: (line) => console.log(line),
    ...(args.confirmDatabase !== undefined ? { confirmDatabase: args.confirmDatabase } : {}),
    ...(args.clinicIds ? { clinicIds: args.clinicIds } : {})
  });

  process.exitCode = result.exitCode;
};

// Only when run as a script, so importing `backfillClinicPayments` (the test does) starts nothing.
if (/backfill-clinic-payments\.[cm]?[jt]s$/.test(process.argv[1] ?? "")) {
  main()
    .catch((error: unknown) => {
      console.error("Backfilling clinic payments failed:", describeFailure(error));
      process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
}
