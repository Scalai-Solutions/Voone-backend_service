import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { backfillClinicPayments, parseArguments } from "../../scripts/backfill-clinic-payments";
import { recordClinicPayment } from "../../src/modules/billing/clinic-payment";
import type { PaidInvoice } from "../../src/modules/billing/billing.types";
import { FakeGateway } from "./fake-gateway";

const db = new PrismaClient();
const PREFIX = "backfill-payments";
// The password is fake: the run must name the database without ever printing it.
const DATABASE_URL = "postgresql://weekend:hunter2@localhost:5432/voone?schema=public";
const DATABASE = "weekend@localhost:5432/voone";

const T0 = new Date("2026-11-10T10:00:00.000Z");
const at = (days: number) => new Date(T0.getTime() + days * 86_400_000);

let gateway: FakeGateway;
let lines: string[];
let clinicA: string;
let clinicB: string;
/** Other test files keep billing clinics in the same database: the run is limited to this file's. */
let mine: string[];

const invoice = (
  id: string,
  over: Partial<PaidInvoice> = {}
): PaidInvoice & {
  subscriptionId: string | null;
} => ({
  invoiceId: id,
  number: `VOO-${id}`,
  amountPaidCents: 5929,
  taxCents: 1029,
  currency: "eur",
  paidAt: at(0),
  periodStart: at(0),
  periodEnd: at(30),
  hostedInvoiceUrl: `https://invoice.stripe.test/${id}`,
  subscriptionId: "sub_1",
  ...over
});

const clean = async () => {
  await db.clinic.deleteMany({ where: { slug: { startsWith: PREFIX } } });
};

const makeClinic = async (suffix: string, customerId: string | null, isSandbox = false) => {
  const clinic = await db.clinic.create({
    data: {
      name: `Backfill ${suffix}`,
      slug: `${PREFIX}-${suffix}`,
      addressLine: "Calle 1",
      pincode: "28001",
      isSandbox
    }
  });

  await db.clinicBilling.create({
    data: { clinicId: clinic.id, stripeCustomerId: customerId, status: "ACTIVE" }
  });

  return clinic.id;
};

const run = (over: { apply?: boolean; confirmDatabase?: string } = {}) =>
  backfillClinicPayments({
    prisma: db,
    gateway,
    apply: false,
    log: (line) => lines.push(line),
    databaseUrl: DATABASE_URL,
    clinicIds: mine,
    ...over
  });

const stored = () =>
  db.clinicPayment.findMany({
    where: { clinic: { slug: { startsWith: PREFIX } } },
    orderBy: { stripeInvoiceId: "asc" }
  });

beforeAll(clean);
afterAll(async () => {
  await clean();
  await db.$disconnect();
});

beforeEach(async () => {
  await clean();
  clinicA = await makeClinic("a", `cus_${PREFIX}_a`);
  clinicB = await makeClinic("b", `cus_${PREFIX}_b`);
  mine = [clinicA, clinicB];
  gateway = new FakeGateway();
  lines = [];
  gateway.paidInvoices.set(`cus_${PREFIX}_a`, [
    invoice(`in_${PREFIX}_1`),
    invoice(`in_${PREFIX}_2`, { paidAt: at(30), periodStart: at(30), periodEnd: at(60) })
  ]);
  gateway.paidInvoices.set(`cus_${PREFIX}_b`, [invoice(`in_${PREFIX}_3`)]);
});

describe("backfillClinicPayments", () => {
  it("dry run writes nothing", async () => {
    const result = await run();

    expect(await stored()).toHaveLength(0);
    expect(result).toMatchObject({ clinics: 2, invoices: 3, created: 3, failed: 0, exitCode: 0 });
    expect(lines.join("\n")).toContain(`in_${PREFIX}_1`);
    expect(lines.join("\n")).toMatch(/dry run/i);
  });

  it("apply stores every paid invoice", async () => {
    const result = await run({ apply: true, confirmDatabase: DATABASE });

    expect(result).toMatchObject({ clinics: 2, invoices: 3, created: 3, failed: 0, exitCode: 0 });

    const rows = await stored();

    expect(rows.map((row) => [row.stripeInvoiceId, row.clinicId])).toEqual([
      [`in_${PREFIX}_1`, clinicA],
      [`in_${PREFIX}_2`, clinicA],
      [`in_${PREFIX}_3`, clinicB]
    ]);
    expect(rows[0]).toMatchObject({
      invoiceNumber: `VOO-in_${PREFIX}_1`,
      amountPaidCents: 5929,
      taxCents: 1029,
      currency: "eur",
      paidAt: at(0)
    });
  });

  it("running twice does not duplicate", async () => {
    await run({ apply: true, confirmDatabase: DATABASE });

    const second = await run({ apply: true, confirmDatabase: DATABASE });

    expect(await stored()).toHaveLength(3);
    expect(second).toMatchObject({ invoices: 3, created: 0, exitCode: 0 });
  });

  it("an invoice already stored by the webhook is not duplicated", async () => {
    await recordClinicPayment(db, clinicA, invoice(`in_${PREFIX}_1`));

    const dry = await run();
    const result = await run({ apply: true, confirmDatabase: DATABASE });

    expect(dry.created).toBe(2);
    expect(result).toMatchObject({ invoices: 3, created: 2 });
    expect(await stored()).toHaveLength(3);
  });

  it("clinics without a Stripe customer are skipped", async () => {
    mine.push(await makeClinic("none", null));

    const result = await run({ apply: true, confirmDatabase: DATABASE });

    expect(result.clinics).toBe(2);
    expect(gateway.listedInvoiceFor.sort()).toEqual([`cus_${PREFIX}_a`, `cus_${PREFIX}_b`]);
  });

  it("sandbox clinics are skipped even with a Stripe customer", async () => {
    mine.push(await makeClinic("twin", `cus_${PREFIX}_twin`, true));
    gateway.paidInvoices.set(`cus_${PREFIX}_twin`, [invoice(`in_${PREFIX}_twin`)]);

    const result = await run({ apply: true, confirmDatabase: DATABASE });

    expect(result.clinics).toBe(2);
    expect(gateway.listedInvoiceFor).not.toContain(`cus_${PREFIX}_twin`);
    expect((await stored()).map((row) => row.stripeInvoiceId)).not.toContain(`in_${PREFIX}_twin`);
  });

  it("a clinic whose listing throws does not stop the others and sets a non-zero exit code", async () => {
    const flaky = {
      listPaidInvoices: async (customerId: string) => {
        if (customerId === `cus_${PREFIX}_a`) {
          throw new Error(
            "Invalid API Key provided: sk_live_abcdefgh1234 at https://api.stripe.com/x"
          );
        }

        return gateway.listPaidInvoices(customerId);
      }
    };

    const result = await backfillClinicPayments({
      prisma: db,
      gateway: flaky,
      apply: true,
      confirmDatabase: DATABASE,
      databaseUrl: DATABASE_URL,
      clinicIds: mine,
      log: (line) => lines.push(line)
    });

    expect(result).toMatchObject({ clinics: 2, invoices: 1, created: 1, failed: 1, exitCode: 1 });
    expect((await stored()).map((row) => row.stripeInvoiceId)).toEqual([`in_${PREFIX}_3`]);

    const output = lines.join("\n");

    expect(output).toContain(clinicA);
    expect(output).not.toContain("sk_live_abcdefgh1234");
    expect(output).not.toContain("https://api.stripe.com");
  });

  it("apply without a matching --confirm-database refuses before touching anything", async () => {
    const untouchable = new Proxy({} as PrismaClient, {
      get: () => {
        throw new Error("the database was touched");
      }
    });

    for (const confirmDatabase of [
      undefined,
      "weekend@localhost:5432/other",
      "localhost:5432/voone"
    ]) {
      lines = [];

      await expect(
        backfillClinicPayments({
          prisma: untouchable,
          gateway,
          apply: true,
          ...(confirmDatabase !== undefined ? { confirmDatabase } : {}),
          databaseUrl: DATABASE_URL,
          log: (line) => lines.push(line)
        })
      ).rejects.toThrow(/--confirm-database "weekend@localhost:5432\/voone"/);

      expect(lines).toEqual([`Connected to database: ${DATABASE}`]);
    }

    expect(gateway.listedInvoiceFor).toEqual([]);
    expect(await stored()).toHaveLength(0);
  });

  it("names the database it is connected to and never prints the password", async () => {
    await run({ apply: true, confirmDatabase: DATABASE });

    expect(lines[0]).toBe(`Connected to database: ${DATABASE}`);
    expect(lines.join("\n")).not.toContain("hunter2");
  });
});

describe("parseArguments", () => {
  it("defaults to a dry run and rejects anything unknown", () => {
    expect(parseArguments([])).toEqual({ apply: false });
    expect(
      parseArguments(["--apply", "--confirm-database", "u@h:5432/d", "--clinic", "c1"])
    ).toEqual({
      apply: true,
      confirmDatabase: "u@h:5432/d",
      clinicIds: ["c1"]
    });
    expect(() => parseArguments(["--aply"])).toThrow(/Unknown argument/);
    expect(() => parseArguments(["--confirm-database"])).toThrow(/needs a value/);
  });
});
