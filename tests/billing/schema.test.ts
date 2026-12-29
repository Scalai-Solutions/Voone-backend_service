import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * The billing tables as the migration made them: one row per clinic, and an event id that can be
 * stored only once, which is what makes a redelivered webhook a no-op.
 */
const db = new PrismaClient();
const SLUG = "billing-schema-a";
const SLUG_B = "billing-schema-b";

const clean = async () => {
  await db.stripeEvent.deleteMany({ where: { id: { startsWith: "evt_schema_" } } });
  await db.clinic.deleteMany({ where: { slug: { in: [SLUG, SLUG_B] } } });
};

describe("billing tables", () => {
  beforeAll(clean);
  afterAll(async () => {
    await clean();
    await db.$disconnect();
  });

  it("allows one billing row per clinic and starts it as NONE", async () => {
    const clinic = await db.clinic.create({
      data: { name: "Billing A", slug: SLUG, addressLine: "Calle 1", pincode: "28001" }
    });
    const row = await db.clinicBilling.create({ data: { clinicId: clinic.id } });

    expect(row.status).toBe("NONE");
    await expect(db.clinicBilling.create({ data: { clinicId: clinic.id } })).rejects.toMatchObject({
      code: "P2002"
    });
  });

  it("stores a Stripe event id only once", async () => {
    await db.stripeEvent.create({ data: { id: "evt_schema_1", type: "invoice.paid" } });

    await expect(
      db.stripeEvent.create({ data: { id: "evt_schema_1", type: "invoice.paid" } })
    ).rejects.toMatchObject({ code: "P2002" });
  });

  it("removes billing rows and invites with their clinic", async () => {
    const clinic = await db.clinic.findUniqueOrThrow({ where: { slug: SLUG } });

    await db.billingInvite.create({
      data: { clinicId: clinic.id, tokenHash: "hash-schema-1", expiresAt: new Date() }
    });
    await db.clinic.delete({ where: { id: clinic.id } });

    expect(await db.clinicBilling.count({ where: { clinicId: clinic.id } })).toBe(0);
    expect(await db.billingInvite.count({ where: { clinicId: clinic.id } })).toBe(0);
  });

  it("custom amounts default to null", async () => {
    const clinic = await db.clinic.create({
      data: { name: "Billing B", slug: SLUG_B, addressLine: "Calle 2", pincode: "28002" }
    });
    const row = await db.clinicBilling.create({ data: { clinicId: clinic.id } });

    expect(row.customMonthlyCents).toBeNull();
    expect(row.customYearlyCents).toBeNull();
  });

  it("a ClinicPayment is unique by stripeInvoiceId", async () => {
    const clinic = await db.clinic.findUniqueOrThrow({ where: { slug: SLUG_B } });
    const data = {
      clinicId: clinic.id,
      stripeInvoiceId: "in_schema_1",
      amountPaidCents: 12100,
      taxCents: 2100,
      paidAt: new Date()
    };

    const payment = await db.clinicPayment.create({ data });
    expect(payment.currency).toBe("eur");
    await expect(db.clinicPayment.create({ data })).rejects.toMatchObject({ code: "P2002" });
  });

  it("deleting a clinic deletes its payments", async () => {
    const clinic = await db.clinic.findUniqueOrThrow({ where: { slug: SLUG_B } });

    await db.clinic.delete({ where: { id: clinic.id } });

    expect(await db.clinicPayment.count({ where: { clinicId: clinic.id } })).toBe(0);
  });
});
