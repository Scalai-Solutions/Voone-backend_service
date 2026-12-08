import { Prisma, PrismaClient } from "@prisma/client";
import { afterAll, afterEach, describe, expect, it } from "vitest";

const db = new PrismaClient();
const PREFIX = "sbx-schema";

const clinic = (slug: string, extra: Partial<Prisma.ClinicUncheckedCreateInput> = {}) =>
  db.clinic.create({
    data: {
      slug: `${PREFIX}-${slug}`,
      name: `Centro ${slug}`,
      addressLine: "Calle Prueba 1",
      pincode: "08001",
      ...extra
    }
  });

afterEach(async () => {
  // Twins first: sandboxOfId restricts deleting the clinic they point at.
  await db.clinic.deleteMany({ where: { slug: { startsWith: PREFIX }, isSandbox: true } });
  await db.clinic.deleteMany({ where: { slug: { startsWith: PREFIX } } });
});

afterAll(async () => {
  await db.$disconnect();
});

describe("Clinic sandbox columns", () => {
  it("a clinic is not a sandbox by default and has no twin or copy marker", async () => {
    const real = await clinic("default");

    expect(real.isSandbox).toBe(false);
    expect(real.sandboxOfId).toBeNull();
    expect(real.sandboxCopiedFrom).toBeNull();
  });

  it("a real clinic has at most one twin", async () => {
    const real = await clinic("real");

    await clinic("twin-1", { isSandbox: true, sandboxOfId: real.id });

    await expect(clinic("twin-2", { isSandbox: true, sandboxOfId: real.id })).rejects.toMatchObject(
      { code: "P2002" }
    );
  });

  it("refuses to delete a clinic that still has a twin", async () => {
    const real = await clinic("restrict");

    await clinic("restrict-twin", { isSandbox: true, sandboxOfId: real.id });

    await expect(db.clinic.delete({ where: { id: real.id } })).rejects.toMatchObject({
      code: "P2003"
    });
  });

  it("stores what the twin was copied from", async () => {
    const real = await clinic("copied");
    const copiedFrom = { programVersion: 3, templateUpdatedAt: "2026-12-07T10:00:00.000Z" };
    const twin = await clinic("copied-twin", {
      isSandbox: true,
      sandboxOfId: real.id,
      sandboxCopiedFrom: copiedFrom
    });

    expect(twin.sandboxCopiedFrom).toEqual(copiedFrom);
  });
});
