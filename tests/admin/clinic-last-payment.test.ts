import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import { prisma } from "../../src/infrastructure/database/prisma-client";
import { call, createClinicWithLogo, db, removeClinic } from "./admin-clinics.harness";

const created: string[] = [];
let invoiceSeq = 0;

const makeClinic = async (): Promise<{ id: string; slug: string }> => {
  const clinic = await createClinicWithLogo("https://clinica.example/logo.png");

  created.push(clinic.id);

  return clinic;
};

const addPayment = (clinicId: string, paidAt: string, amountPaidCents: number) =>
  db.clinicPayment.create({
    data: {
      clinicId,
      stripeInvoiceId: `in_last_${process.pid}_${Date.now()}_${(invoiceSeq += 1)}`,
      amountPaidCents,
      taxCents: Math.round(amountPaidCents - amountPaidCents / 1.21),
      currency: "eur",
      paidAt: new Date(paidAt)
    }
  });

afterEach(async () => {
  vi.restoreAllMocks();
  while (created.length > 0) await removeClinic(created.pop() as string);
});

afterAll(async () => {
  await db.$disconnect();
});

describe("clinics carry their last payment", () => {
  it("list returns each clinic's newest payment", async () => {
    const clinic = await makeClinic();

    await addPayment(clinic.id, "2026-10-01T10:00:00.000Z", 12100);
    await addPayment(clinic.id, "2026-12-01T10:00:00.000Z", 24200);
    await addPayment(clinic.id, "2026-11-01T10:00:00.000Z", 18150);

    const reply = await call("GET", `/admin/clinics?q=${encodeURIComponent(clinic.slug)}`);

    expect(reply.status).toBe(200);
    expect(reply.body).toHaveLength(1);
    expect(reply.body[0].lastPayment).toEqual({
      paidAt: "2026-12-01T10:00:00.000Z",
      amountCents: 24200,
      currency: "eur"
    });
  });

  it("a clinic with no payments has lastPayment null", async () => {
    const clinic = await makeClinic();
    const reply = await call("GET", `/admin/clinics?q=${encodeURIComponent(clinic.slug)}`);

    expect(reply.status).toBe(200);
    expect(reply.body[0].lastPayment).toBeNull();
  });

  it("the list loads payments with one query", async () => {
    const clinics = [await makeClinic(), await makeClinic(), await makeClinic()];

    await addPayment(clinics[0].id, "2026-12-01T10:00:00.000Z", 12100);
    await addPayment(clinics[1].id, "2026-12-02T10:00:00.000Z", 6050);

    const spy = vi.spyOn(prisma.clinicPayment, "findMany");
    const reply = await call("GET", `/admin/clinics?q=logo-${process.pid}-&limit=3`);

    expect(reply.status).toBe(200);

    const mine = clinics.map((c) => reply.body.find((item: { id: string }) => item.id === c.id));

    expect(mine.every(Boolean)).toBe(true);
    expect(reply.body).toHaveLength(3);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(mine[0].lastPayment.amountCents).toBe(12100);
    expect(mine[1].lastPayment.amountCents).toBe(6050);
    expect(mine[2].lastPayment).toBeNull();
  });

  it("detail returns lastPayment", async () => {
    const clinic = await makeClinic();

    await addPayment(clinic.id, "2026-11-05T08:30:00.000Z", 9999);

    const reply = await call("GET", `/admin/clinics/${clinic.id}`);

    expect(reply.status).toBe(200);
    expect(reply.body.lastPayment).toEqual({
      paidAt: "2026-11-05T08:30:00.000Z",
      amountCents: 9999,
      currency: "eur"
    });
  });
});
