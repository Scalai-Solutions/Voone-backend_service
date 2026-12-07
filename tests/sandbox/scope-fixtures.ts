import type { Clinic, PrismaClient } from "@prisma/client";

/**
 * Rows for the sandbox scope tests: a real clinic, its twin (inactive, as Task 3 creates it), an
 * ACTIVE twin of a second real clinic (so a test can prove the isSandbox reject holds on its own,
 * not through isActive), and a draft real clinic (inactive, not a sandbox). Every clinic has a
 * card template, so a public 404 cannot be blamed on a missing one.
 *
 * Each test file passes its own slug prefix: files run in parallel on one database.
 */
export interface ScopeClinics {
  real: Clinic;
  twin: Clinic;
  real2: Clinic;
  activeTwin: Clinic;
  draft: Clinic;
}

export const seedScopeClinics = async (db: PrismaClient, prefix: string): Promise<ScopeClinics> => {
  const preset = await db.templatePreset.findFirstOrThrow();
  const make = async (
    suffix: string,
    extra: { isActive?: boolean; isSandbox?: boolean; sandboxOfId?: string } = {}
  ): Promise<Clinic> => {
    const clinic = await db.clinic.create({
      data: {
        slug: `${prefix}-${suffix}`,
        name: `Centro ${prefix} ${suffix}`,
        addressLine: "Calle Prueba 1",
        pincode: "08001",
        isActive: extra.isActive ?? true,
        isSandbox: extra.isSandbox ?? false,
        sandboxOfId: extra.sandboxOfId ?? null
      }
    });

    await db.clinicTemplate.create({
      data: {
        clinicId: clinic.id,
        presetId: preset.id,
        programName: `Club ${suffix}`,
        hexBackgroundColor: "#30221f",
        pointsLabel: "Puntos",
        tierLabel: "Nivel",
        benefitsText: "Ventajas.",
        infoText: "Presenta tu pase."
      }
    });

    return clinic;
  };

  const real = await make("real");
  const twin = await make("twin", { isActive: false, isSandbox: true, sandboxOfId: real.id });
  const real2 = await make("real2");
  const activeTwin = await make("twin2", { isSandbox: true, sandboxOfId: real2.id });
  const draft = await make("draft", { isActive: false });

  return { real, twin, real2, activeTwin, draft };
};

/** Removes every row this prefix created, twins before the clinics they point at. */
export const cleanScopeClinics = async (db: PrismaClient, prefix: string): Promise<void> => {
  const clinics = await db.clinic.findMany({
    where: { slug: { startsWith: `${prefix}-` } },
    select: { id: true, isSandbox: true }
  });
  const ids = clinics.map((clinic) => clinic.id);

  if (ids.length === 0) return;

  const where = { clinicId: { in: ids } };

  await db.pointsTransaction.deleteMany({ where });
  await db.member.deleteMany({ where });
  await db.clinicTreatment.deleteMany({ where });
  await db.bonoPlan.deleteMany({ where });
  await db.clinicTemplate.deleteMany({ where });
  await db.clinic.deleteMany({ where: { id: { in: ids }, isSandbox: true } });
  await db.clinic.deleteMany({ where: { id: { in: ids } } });
};
