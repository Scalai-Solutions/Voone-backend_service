import { BillingStatus, Prisma, PrismaClient } from "@prisma/client";
import { afterAll, describe, expect, it } from "vitest";

import { PlatformMetricsService } from "../../src/modules/dashboard/platform-metrics.service";

/**
 * Revenue spans every real clinic in the database, and other test files write to it while this
 * one runs. Each test therefore reads the figures inside a repeatable-read transaction, writes
 * its own clinics and payments, reads again with the same clock, and compares the two readings.
 * The transaction is rolled back.
 */
const db = new PrismaClient();
const TAG = `rev-${process.pid}`;

type Client = Prisma.TransactionClient;

class Rollback extends Error {}

let seq = 0;

const makeClinic = (c: Client, isSandbox = false) => {
  seq += 1;

  return c.clinic.create({
    data: {
      slug: `${TAG}-${seq}`,
      name: `${TAG}-${seq}`,
      addressLine: "Calle Uno 1",
      pincode: "28001",
      isSandbox
    }
  });
};

const pay = (
  c: Client,
  clinicId: string,
  paidAt: string,
  amountPaidCents: number,
  taxCents: number
) => {
  seq += 1;

  return c.clinicPayment.create({
    data: {
      clinicId,
      stripeInvoiceId: `in_${TAG}_${seq}`,
      amountPaidCents,
      taxCents,
      currency: "eur",
      paidAt: new Date(paidAt)
    }
  });
};

const read = (c: Client, now: string) =>
  new PlatformMetricsService(c as unknown as PrismaClient, () => new Date(now)).metrics();

/** Runs `body` in a snapshot transaction that is always rolled back. */
const inSnapshot = async (body: (c: Client) => Promise<void>): Promise<void> => {
  await db
    .$transaction(
      async (c) => {
        await body(c);
        throw new Rollback();
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 60_000 }
    )
    .catch((error: unknown) => {
      if (!(error instanceof Rollback)) throw error;
    });
};

const MID_DECEMBER = "2026-12-15T12:00:00.000Z";
const MID_JANUARY = "2027-01-15T12:00:00.000Z";

afterAll(async () => {
  await db.$disconnect();
});

describe("platform revenue", () => {
  it("revenue sums payments net of IVA, total and this month", async () => {
    await inSnapshot(async (c) => {
      const before = await read(c, MID_DECEMBER);
      const clinic = await makeClinic(c);
      const other = await makeClinic(c);

      // Net: 10000 + 5000 + 20000 = 35000 in total; December holds the first two.
      await pay(c, clinic.id, "2026-12-03T10:00:00.000Z", 12100, 2100);
      await pay(c, clinic.id, "2026-12-10T10:00:00.000Z", 6050, 1050);
      await pay(c, other.id, "2026-11-10T10:00:00.000Z", 24200, 4200);

      const after = await read(c, MID_DECEMBER);

      expect(after.revenue.collectedTotalCents - before.revenue.collectedTotalCents).toBe(35_000);
      expect(after.revenue.collectedThisMonthCents - before.revenue.collectedThisMonthCents).toBe(
        15_000
      );
      expect(after.revenue.payingClinics - before.revenue.payingClinics).toBe(2);
    });
  });

  it("a payment on 31 Dec 23:30 Madrid time counts in December", async () => {
    await inSnapshot(async (c) => {
      const decBefore = await read(c, MID_DECEMBER);
      const janBefore = await read(c, MID_JANUARY);
      const clinic = await makeClinic(c);

      // Madrid is UTC+1 in winter: 22:30Z is 23:30 on 31 December, 23:00Z is midnight on 1 January.
      await pay(c, clinic.id, "2026-12-31T22:30:00.000Z", 12100, 2100);
      await pay(c, clinic.id, "2026-12-31T23:00:00.000Z", 6050, 1050);
      // The start of December, Madrid time: 23:00Z on 30 November is in, a minute earlier is out.
      await pay(c, clinic.id, "2026-11-30T23:00:00.000Z", 3025, 525);
      await pay(c, clinic.id, "2026-11-30T22:59:00.000Z", 1210, 210);

      const decAfter = await read(c, MID_DECEMBER);
      const janAfter = await read(c, MID_JANUARY);

      expect(
        decAfter.revenue.collectedThisMonthCents - decBefore.revenue.collectedThisMonthCents
      ).toBe(10_000 + 2_500);
      expect(
        janAfter.revenue.collectedThisMonthCents - janBefore.revenue.collectedThisMonthCents
      ).toBe(5_000);
    });
  });

  it("sandbox clinics' payments are excluded", async () => {
    await inSnapshot(async (c) => {
      const before = await read(c, MID_DECEMBER);
      const sandbox = await makeClinic(c, true);

      await pay(c, sandbox.id, "2026-12-03T10:00:00.000Z", 12100, 2100);
      await c.clinicBilling.create({
        data: { clinicId: sandbox.id, status: BillingStatus.PAST_DUE }
      });

      const after = await read(c, MID_DECEMBER);

      expect(after.revenue).toBeDefined();
      expect(after.revenue).toEqual(before.revenue);
      expect(after.clinicsBreakdown.some((row) => row.id === sandbox.id)).toBe(false);
    });
  });

  it("pastDueClinics counts PAST_DUE real clinics", async () => {
    await inSnapshot(async (c) => {
      const before = await read(c, MID_DECEMBER);
      const late = await makeClinic(c);
      const alsoLate = await makeClinic(c);
      const fine = await makeClinic(c);

      await c.clinicBilling.create({ data: { clinicId: late.id, status: BillingStatus.PAST_DUE } });
      await c.clinicBilling.create({
        data: { clinicId: alsoLate.id, status: BillingStatus.PAST_DUE }
      });
      await c.clinicBilling.create({ data: { clinicId: fine.id, status: BillingStatus.ACTIVE } });

      const after = await read(c, MID_DECEMBER);

      expect(after.revenue.pastDueClinics - before.revenue.pastDueClinics).toBe(2);
    });
  });

  it("breakdown rows carry lastPaymentAt and collectedTotalCents", async () => {
    await inSnapshot(async (c) => {
      const paid = await makeClinic(c);
      const unpaid = await makeClinic(c);

      await pay(c, paid.id, "2026-10-03T10:00:00.000Z", 12100, 2100);
      await pay(c, paid.id, "2026-12-05T08:30:00.000Z", 6050, 1050);
      await pay(c, paid.id, "2026-11-20T10:00:00.000Z", 12100, 2100);

      const { clinicsBreakdown } = await read(c, MID_DECEMBER);
      const paidRow = clinicsBreakdown.find((row) => row.id === paid.id);
      const unpaidRow = clinicsBreakdown.find((row) => row.id === unpaid.id);

      expect(paidRow).toMatchObject({
        lastPaymentAt: "2026-12-05T08:30:00.000Z",
        collectedTotalCents: 25_000
      });
      expect(unpaidRow).toMatchObject({ lastPaymentAt: null, collectedTotalCents: 0 });
    });
  });
});
