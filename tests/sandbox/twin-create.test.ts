import {
  AutomationEvent,
  OnboardingProgramStatus,
  PrismaClient,
  WalletProviderType,
  WalletSyncStatus,
  type Clinic
} from "@prisma/client";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";

import { ClinicNotFoundError } from "../../src/common/errors/membership.errors";
import { copyConfigurationInto } from "../../src/modules/sandbox/sandbox.copy";
import { SandboxBlockedError } from "../../src/modules/sandbox/sandbox.errors";
import { SandboxService } from "../../src/modules/sandbox/sandbox.service";

/**
 * Task 3: creating the twin and copying a real clinic's configuration into it. Every real clinic
 * here has the slug prefix below; the twins get random five-character slugs, so cleanup finds them
 * through the clinic they point at.
 */
const db = new PrismaClient();
const PREFIX = "sbx-twin";
const SLUG_COLLISION = "q9xk7"; // a five-character slug this file owns, to force one retry

const PROGRAM_OUTPUT = {
  generator: "v2",
  engineVersion: "2.1.0",
  milestones: [{ id: "m1", itemIds: ["botox", "facial"] }]
};
const PROGRAM_ANSWERS = { objective: "retain", agenda: "busy" };

const service = new SandboxService(db);

interface Seeded {
  real: Clinic;
  ownerId: string;
  templateId: string;
}

let counter = 0;

const seedRealClinic = async (label: string): Promise<Seeded> => {
  counter += 1;
  const preset = await db.templatePreset.upsert({
    where: { name: `${PREFIX}-preset` },
    update: {},
    create: { name: `${PREFIX}-preset`, hexBackgroundColor: "#112233" }
  });

  const real = await db.clinic.create({
    data: {
      slug: `${PREFIX}-${label}-${counter}`,
      name: `Centro ${label}`,
      addressLine: "Calle Real 7",
      pincode: "28001",
      contactEmail: "real@centro.example",
      contactPhone: "+34600111222",
      billingName: "Centro SL",
      billingTaxId: "B12345678",
      billingEmail: "facturas@centro.example",
      billingAddressLine: "Calle Fiscal 3",
      billingPostalCode: "28002",
      voonePlan: "pro",
      privacyPolicyVersion: "v1",
      perkValues: { diag: 2500, mejora: 1000 }
    }
  });

  const owner = await db.user.create({
    data: { clinicId: real.id, email: `${real.slug}@owner.example`, role: "OWNER" }
  });

  const template = await db.clinicTemplate.create({
    data: {
      clinicId: real.id,
      presetId: preset.id,
      programName: "Club Centro",
      hexBackgroundColor: "#abcdef",
      logoUrl: "https://cdn.example/own-logo.png",
      logoOnDarkUrl: "https://cdn.example/own-logo-dark.png",
      heroImageUrl: "https://cdn.example/hero.png",
      websiteUrl: "https://centro.example",
      appointmentUrl: "https://centro.example/cita",
      appLinkText: "Reservar",
      appLinkDescription: "Pide tu cita",
      extraButtons: [{ label: "Instagram", url: "https://instagram.example/centro" }],
      pointsLabel: "Puntos",
      tierLabel: "Nivel",
      benefitsText: "Beneficios reales",
      infoText: "Info real",
      tierRewards: [{ tier: "Plata", reward: "10%" }],
      milestoneRewards: { milestoneCount: 5, pointsToNextMilestone: 500 },
      status: "ACTIVE"
    }
  });

  await db.walletClass.create({
    data: {
      clinicTemplateId: template.id,
      provider: WalletProviderType.GOOGLE,
      externalClassId: `${real.slug}-class`,
      status: WalletSyncStatus.SYNCED
    }
  });

  await db.catalogItem.createMany({
    data: [
      {
        clinicId: real.id,
        externalId: "botox",
        name: "Botox",
        priceCents: 25000,
        durationMin: 30,
        categoryId: "INY",
        costPctOverride: 0.3,
        prizeEligible: true,
        classificationSource: "centro",
        position: 0
      },
      {
        clinicId: real.id,
        externalId: "facial",
        name: "Facial",
        priceCents: 6000,
        isProduct: false,
        estimated: true,
        needsReview: true,
        position: 1
      },
      {
        clinicId: real.id,
        externalId: "owner-crema",
        name: "Crema",
        priceCents: 3000,
        isProduct: true,
        position: 2
      }
    ]
  });

  await db.clinicTreatment.createMany({
    data: [
      { clinicId: real.id, name: "Botox", priceEuro: 250, pointsAllotted: 250 },
      { clinicId: real.id, name: "Consulta", priceEuro: null, pointsAllotted: 10 }
    ]
  });

  await db.onboardingProgram.createMany({
    data: [
      {
        clinicId: real.id,
        version: 1,
        status: OnboardingProgramStatus.SUSTITUIDO,
        engineVersion: "1.0.0",
        configVersion: "old",
        answers: { old: true },
        output: { old: true },
        catalogSnapshot: []
      },
      {
        clinicId: real.id,
        version: 4,
        status: OnboardingProgramStatus.ACTIVO,
        engineVersion: "2.1.0",
        configVersion: "cfg-9",
        answers: PROGRAM_ANSWERS,
        output: PROGRAM_OUTPUT,
        catalogSnapshot: [{ id: "botox", name: "Botox", price: 250 }],
        publishedAt: new Date("2026-11-01T10:00:00Z")
      },
      {
        clinicId: real.id,
        version: 5,
        status: OnboardingProgramStatus.BORRADOR,
        engineVersion: "2.1.0",
        configVersion: "cfg-9",
        answers: { draft: true },
        output: { draft: true },
        catalogSnapshot: []
      }
    ]
  });

  await db.bonoPlan.createMany({
    data: [
      { clinicId: real.id, name: "Bono 5", pricePerSessionCents: 3990, totalSessions: 5 },
      {
        clinicId: real.id,
        name: "Bono viejo",
        pricePerSessionCents: 1000,
        totalSessions: 3,
        active: false
      }
    ]
  });

  await db.clinicNotificationSettings.create({
    data: {
      clinicId: real.id,
      notifyOnCredit: "ALWAYS",
      marketingEnabled: false,
      googleReviewUrl: "https://g.page/r/real-review",
      birthdayLastRunDate: "2026-12-06",
      bonoReminderLastRunMonth: "2026-12"
    }
  });

  await db.clinicAutomation.createMany({
    data: [
      {
        clinicId: real.id,
        event: AutomationEvent.BIRTHDAY,
        enabled: true,
        header: "Feliz cumple",
        body: "Hola",
        notify: true
      },
      {
        clinicId: real.id,
        event: AutomationEvent.BONO_INACTIVE,
        enabled: false,
        header: "Bono",
        body: "Tu bono",
        notify: false,
        timing: { inactiveDays: 21 }
      }
    ]
  });

  // Things that must never reach the twin.
  await db.clinicBilling.create({
    data: { clinicId: real.id, status: "ACTIVE", stripeCustomerId: `cus_${real.slug}` }
  });
  await db.billingInvite.create({
    data: {
      clinicId: real.id,
      tokenHash: `hash-${real.slug}`,
      expiresAt: new Date("2027-01-01T00:00:00Z")
    }
  });
  await db.member.create({
    data: {
      clinicId: real.id,
      name: "Socia Real",
      email: `${real.slug}@socia.example`,
      consentMarketing: false,
      consentSource: "test"
    }
  });
  await db.notification.create({
    data: {
      clinicId: real.id,
      type: "BROADCAST",
      header: "Hola",
      body: "Mensaje real",
      notify: true
    }
  });
  await db.changeRequest.create({
    data: {
      clinicId: real.id,
      type: "OTHER",
      title: "Cambio",
      reason: "Porque si",
      createdByEmail: "owner@centro.example",
      createdByRole: "OWNER"
    }
  });

  return { real, ownerId: owner.id, templateId: template.id };
};

/** Removes twins first (their foreign key to the real clinic restricts), then everything real. */
const cleanup = async () => {
  const reals = await db.clinic.findMany({
    where: { OR: [{ slug: { startsWith: PREFIX } }, { slug: SLUG_COLLISION }] },
    select: { id: true }
  });
  const realIds = reals.map((clinic) => clinic.id);
  const twins = await db.clinic.findMany({
    where: { sandboxOfId: { in: realIds } },
    select: { id: true }
  });

  for (const group of [twins.map((t) => t.id), realIds]) {
    const templates = await db.clinicTemplate.findMany({
      where: { clinicId: { in: group } },
      select: { id: true }
    });

    await db.walletClass.deleteMany({
      where: { clinicTemplateId: { in: templates.map((t) => t.id) } }
    });
    await db.clinicTemplate.deleteMany({ where: { clinicId: { in: group } } });
    await db.clinicTreatment.deleteMany({ where: { clinicId: { in: group } } });
    await db.changeRequest.deleteMany({ where: { clinicId: { in: group } } });
    await db.member.deleteMany({ where: { clinicId: { in: group } } });
    await db.user.deleteMany({ where: { clinicId: { in: group } } });
    await db.clinic.deleteMany({ where: { id: { in: group } } });
  }
};

beforeEach(cleanup);
afterEach(cleanup);

afterAll(async () => {
  await cleanup();
  await db.templatePreset.deleteMany({ where: { name: `${PREFIX}-preset` } });
  await db.$disconnect();
});

const twinRows = async (twinId: string) => ({
  users: await db.user.count({ where: { clinicId: twinId } }),
  members: await db.member.count({ where: { clinicId: twinId } }),
  billing: await db.clinicBilling.count({ where: { clinicId: twinId } }),
  invites: await db.billingInvite.count({ where: { clinicId: twinId } }),
  notifications: await db.notification.count({ where: { clinicId: twinId } }),
  auditLogs: await db.notificationAuditLog.count({ where: { clinicId: twinId } }),
  changeRequests: await db.changeRequest.count({ where: { clinicId: twinId } }),
  templateChanges: await db.templateChange.count({ where: { clinicId: twinId } }),
  locations: await db.clinicLocation.count({ where: { clinicId: twinId } }),
  audiences: await db.clinicAudience.count({ where: { clinicId: twinId } }),
  walletClasses: await db.walletClass.count({ where: { clinicTemplate: { clinicId: twinId } } })
});

/** Every row that belongs to a clinic, for a before/after comparison of the real one. */
const snapshotOf = async (clinicId: string) => ({
  clinic: await db.clinic.findUnique({ where: { id: clinicId } }),
  users: await db.user.findMany({ where: { clinicId }, orderBy: { id: "asc" } }),
  template: await db.clinicTemplate.findUnique({ where: { clinicId } }),
  walletClasses: await db.walletClass.findMany({
    where: { clinicTemplate: { clinicId } },
    orderBy: { id: "asc" }
  }),
  catalog: await db.catalogItem.findMany({ where: { clinicId }, orderBy: { id: "asc" } }),
  treatments: await db.clinicTreatment.findMany({ where: { clinicId }, orderBy: { id: "asc" } }),
  programs: await db.onboardingProgram.findMany({ where: { clinicId }, orderBy: { id: "asc" } }),
  bonos: await db.bonoPlan.findMany({ where: { clinicId }, orderBy: { id: "asc" } }),
  settings: await db.clinicNotificationSettings.findUnique({ where: { clinicId } }),
  automations: await db.clinicAutomation.findMany({ where: { clinicId }, orderBy: { id: "asc" } }),
  billing: await db.clinicBilling.findUnique({ where: { clinicId } }),
  invites: await db.billingInvite.findMany({ where: { clinicId }, orderBy: { id: "asc" } }),
  members: await db.member.findMany({ where: { clinicId }, orderBy: { id: "asc" } }),
  notifications: await db.notification.findMany({ where: { clinicId }, orderBy: { id: "asc" } }),
  changeRequests: await db.changeRequest.findMany({ where: { clinicId }, orderBy: { id: "asc" } })
});

describe("SandboxService.ensureTwin", () => {
  it("creates one hidden twin, and the second call returns the same one", async () => {
    const { real } = await seedRealClinic("once");

    const first = await service.ensureTwin(real.id);
    const second = await service.ensureTwin(real.id);

    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.twin).toEqual(first.twin);
    expect(first.twin.slug).toMatch(/^[a-z0-9]{5}$/);
    expect(await db.clinic.count({ where: { sandboxOfId: real.id } })).toBe(1);
  });

  it("builds the twin clinic row: hidden, flagged, renamed, no contact or billing details", async () => {
    const { real } = await seedRealClinic("row");
    const { twin } = await service.ensureTwin(real.id);

    const row = await db.clinic.findUniqueOrThrow({ where: { id: twin.id } });

    expect(row).toMatchObject({
      isActive: false,
      isSandbox: true,
      sandboxOfId: real.id,
      name: "PRUEBA · Centro row",
      addressLine: "Calle Real 7",
      pincode: "28001",
      voonePlan: "starter",
      contactEmail: null,
      contactPhone: null,
      billingName: null,
      billingTaxId: null,
      billingEmail: null,
      billingAddressLine: null,
      billingPostalCode: null,
      notificationsUsedThisMonth: 0,
      privacyPolicyVersion: "v1",
      perkValues: { diag: 2500, mejora: 1000 }
    });
    expect(row.sandboxCopiedFrom).toMatchObject({
      programVersion: 4,
      templateUpdatedAt: expect.any(String),
      copiedAt: expect.any(String)
    });
  });

  it("copies the template with a new id, a PRUEBA programme name and no wallet class", async () => {
    const { real, templateId } = await seedRealClinic("tpl");
    const { twin } = await service.ensureTwin(real.id);

    const realTemplate = await db.clinicTemplate.findUniqueOrThrow({
      where: { id: templateId }
    });
    const copy = await db.clinicTemplate.findUniqueOrThrow({ where: { clinicId: twin.id } });

    expect(copy.id).not.toBe(templateId);
    expect(copy.programName).toBe("PRUEBA · Club Centro");
    expect(copy.status).toBe("PENDING");
    expect(copy).toMatchObject({
      presetId: realTemplate.presetId,
      hexBackgroundColor: "#abcdef",
      logoUrl: "https://cdn.example/own-logo.png",
      logoOnDarkUrl: "https://cdn.example/own-logo-dark.png",
      heroImageUrl: "https://cdn.example/hero.png",
      websiteUrl: "https://centro.example",
      appointmentUrl: "https://centro.example/cita",
      appLinkText: "Reservar",
      appLinkDescription: "Pide tu cita",
      extraButtons: [{ label: "Instagram", url: "https://instagram.example/centro" }],
      pointsLabel: "Puntos",
      tierLabel: "Nivel",
      benefitsText: "Beneficios reales",
      infoText: "Info real",
      tierRewards: [{ tier: "Plata", reward: "10%" }],
      milestoneRewards: { milestoneCount: 5, pointsToNextMilestone: 500 }
    });
    expect(await db.walletClass.count({ where: { clinicTemplateId: copy.id } })).toBe(0);
  });

  it("copies the catalogue with the same external ids and every column, and the legacy treatments", async () => {
    const { real } = await seedRealClinic("cat");
    const { twin } = await service.ensureTwin(real.id);

    const strip = <T extends { id: string; clinicId: string; createdAt: Date; updatedAt: Date }>(
      rows: T[]
    ) => rows.map(({ id: _id, clinicId: _c, createdAt: _a, updatedAt: _u, ...rest }) => rest);
    const catalog = (clinicId: string) =>
      db.catalogItem.findMany({ where: { clinicId }, orderBy: { position: "asc" } });

    const copied = await catalog(twin.id);

    expect(copied.map((row) => row.externalId)).toEqual(["botox", "facial", "owner-crema"]);
    expect(strip(copied)).toEqual(strip(await catalog(real.id)));
    expect(copied.every((row) => row.clinicId === twin.id)).toBe(true);

    const treatments = await db.clinicTreatment.findMany({
      where: { clinicId: twin.id },
      orderBy: { name: "asc" }
    });

    expect(
      treatments.map(({ name, priceEuro, pointsAllotted }) => ({
        name,
        priceEuro,
        pointsAllotted
      }))
    ).toEqual([
      { name: "Botox", priceEuro: 250, pointsAllotted: 250 },
      { name: "Consulta", priceEuro: null, pointsAllotted: 10 }
    ]);
  });

  it("copies only the live programme, as version 1, with the same output, answers and tags", async () => {
    const { real } = await seedRealClinic("prog");
    const { twin } = await service.ensureTwin(real.id);

    const programs = await db.onboardingProgram.findMany({ where: { clinicId: twin.id } });

    expect(programs).toHaveLength(1);
    expect(programs[0]).toMatchObject({
      version: 1,
      status: "ACTIVO",
      engineVersion: "2.1.0",
      configVersion: "cfg-9",
      answers: PROGRAM_ANSWERS,
      output: PROGRAM_OUTPUT,
      catalogSnapshot: [{ id: "botox", name: "Botox", price: 250 }]
    });
    expect(programs[0]?.id).not.toBe(
      (await db.onboardingProgram.findFirstOrThrow({ where: { clinicId: real.id, version: 4 } })).id
    );
  });

  it("copies bono plans, automations and settings, clearing the daily-run markers", async () => {
    const { real } = await seedRealClinic("cfg");
    const { twin } = await service.ensureTwin(real.id);

    const bonos = await db.bonoPlan.findMany({
      where: { clinicId: twin.id },
      orderBy: { name: "asc" }
    });

    expect(
      bonos.map(({ name, pricePerSessionCents, totalSessions, active }) => ({
        name,
        pricePerSessionCents,
        totalSessions,
        active
      }))
    ).toEqual([
      { name: "Bono 5", pricePerSessionCents: 3990, totalSessions: 5, active: true },
      { name: "Bono viejo", pricePerSessionCents: 1000, totalSessions: 3, active: false }
    ]);

    const automations = await db.clinicAutomation.findMany({
      where: { clinicId: twin.id },
      orderBy: { event: "asc" }
    });

    expect(
      automations.map(({ event, enabled, header, body, notify, timing }) => ({
        event,
        enabled,
        header,
        body,
        notify,
        timing
      }))
    ).toEqual([
      {
        event: "BIRTHDAY",
        enabled: true,
        header: "Feliz cumple",
        body: "Hola",
        notify: true,
        timing: null
      },
      {
        event: "BONO_INACTIVE",
        enabled: false,
        header: "Bono",
        body: "Tu bono",
        notify: false,
        timing: { inactiveDays: 21 }
      }
    ]);

    const settings = await db.clinicNotificationSettings.findUniqueOrThrow({
      where: { clinicId: twin.id }
    });

    expect(settings).toMatchObject({
      notifyOnCredit: "ALWAYS",
      marketingEnabled: false,
      googleReviewUrl: "https://g.page/r/real-review",
      birthdayLastRunDate: null,
      bonoReminderLastRunMonth: null
    });
  });

  it("creates nothing else for the twin, and changes nothing about the real clinic", async () => {
    const { real, ownerId } = await seedRealClinic("iso");
    const before = await snapshotOf(real.id);

    const { twin } = await service.ensureTwin(real.id);

    expect(await twinRows(twin.id)).toEqual({
      users: 0,
      members: 0,
      billing: 0,
      invites: 0,
      notifications: 0,
      auditLogs: 0,
      changeRequests: 0,
      templateChanges: 0,
      locations: 0,
      audiences: 0,
      walletClasses: 0
    });

    // The provisioning path would have re-pointed this login at the twin.
    expect((await db.user.findUniqueOrThrow({ where: { id: ownerId } })).clinicId).toBe(real.id);
    expect(await snapshotOf(real.id)).toEqual(before);
  });

  it("two simultaneous calls still produce exactly one twin", async () => {
    const { real } = await seedRealClinic("race");

    const [a, b] = await Promise.all([service.ensureTwin(real.id), service.ensureTwin(real.id)]);

    expect(a.twin.id).toBe(b.twin.id);
    expect([a.created, b.created].filter(Boolean)).toHaveLength(1);
    expect(await db.clinic.count({ where: { sandboxOfId: real.id } })).toBe(1);
    // The loser's rolled-back transaction left no half-copied rows behind.
    expect(await db.clinicTemplate.count({ where: { clinic: { sandboxOfId: real.id } } })).toBe(1);
    expect(await db.onboardingProgram.count({ where: { clinic: { sandboxOfId: real.id } } })).toBe(
      1
    );
  });

  it("picks another slug when the generated one is taken", async () => {
    const { real } = await seedRealClinic("slug");

    await db.clinic.create({
      data: { slug: SLUG_COLLISION, name: "Ocupa", addressLine: "x", pincode: "00000" }
    });

    const slugs = [SLUG_COLLISION, "w8mtp"];
    const seeded = new SandboxService(db, { generateSlug: () => slugs.shift() ?? "zzzzz" });
    const { twin } = await seeded.ensureTwin(real.id);

    expect(twin.slug).toBe("w8mtp");
  });

  it("copies what exists when the real clinic has no live programme and no template", async () => {
    const bare = await db.clinic.create({
      data: {
        slug: `${PREFIX}-bare`,
        name: "Centro vacío",
        addressLine: "Calle Vacía 1",
        pincode: "08001"
      }
    });

    const { twin, created } = await service.ensureTwin(bare.id);

    expect(created).toBe(true);
    expect(await db.clinicTemplate.count({ where: { clinicId: twin.id } })).toBe(0);
    expect(await db.onboardingProgram.count({ where: { clinicId: twin.id } })).toBe(0);
    expect(await db.catalogItem.count({ where: { clinicId: twin.id } })).toBe(0);
    expect(
      (await db.clinic.findUniqueOrThrow({ where: { id: twin.id } })).sandboxCopiedFrom
    ).toMatchObject({ programVersion: null, templateUpdatedAt: null });
    await expect(service.copyStatus(twin.id)).resolves.toEqual({ stale: false });
  });

  it("refuses a clinic that does not exist and a clinic that is itself a twin", async () => {
    const { real } = await seedRealClinic("guard");
    const { twin } = await service.ensureTwin(real.id);

    await expect(service.ensureTwin("00000000-0000-4000-8000-000000000000")).rejects.toBeInstanceOf(
      ClinicNotFoundError
    );
    await expect(service.ensureTwin(twin.id)).rejects.toBeInstanceOf(SandboxBlockedError);
  });
});

describe("copyConfigurationInto on an existing twin", () => {
  it("updates the template in place, and replaces everything else", async () => {
    const { real, templateId } = await seedRealClinic("redo");
    const { twin } = await service.ensureTwin(real.id);

    const twinTemplate = await db.clinicTemplate.findUniqueOrThrow({
      where: { clinicId: twin.id }
    });

    // The twin got its Google class on its first pass, and went ACTIVE.
    await db.clinicTemplate.update({ where: { id: twinTemplate.id }, data: { status: "ACTIVE" } });
    await db.walletClass.create({
      data: {
        clinicTemplateId: twinTemplate.id,
        provider: WalletProviderType.GOOGLE,
        externalClassId: "twin-own-class",
        status: WalletSyncStatus.SYNCED
      }
    });
    // Test-only rows on the twin that a re-copy must drop.
    await db.catalogItem.create({
      data: { clinicId: twin.id, externalId: "stray", name: "Stray", priceCents: 100 }
    });
    await db.bonoPlan.create({
      data: { clinicId: twin.id, name: "Stray", pricePerSessionCents: 1, totalSessions: 1 }
    });
    await db.clinicNotificationSettings.update({
      where: { clinicId: twin.id },
      data: { birthdayLastRunDate: "2026-12-07" }
    });

    // The real clinic moved on.
    await db.catalogItem.deleteMany({ where: { clinicId: real.id, externalId: "facial" } });
    await db.catalogItem.update({
      where: { clinicId_externalId: { clinicId: real.id, externalId: "botox" } },
      data: { priceCents: 29900 }
    });
    await db.clinicAutomation.deleteMany({
      where: { clinicId: real.id, event: AutomationEvent.BIRTHDAY }
    });
    await db.clinicTemplate.update({
      where: { id: templateId },
      data: { programName: "Club Nuevo", benefitsText: "Nuevos" }
    });
    await db.onboardingProgram.updateMany({
      where: { clinicId: real.id, status: "ACTIVO" },
      data: { status: "SUSTITUIDO" }
    });
    await db.onboardingProgram.create({
      data: {
        clinicId: real.id,
        version: 6,
        status: "ACTIVO",
        engineVersion: "2.2.0",
        configVersion: "cfg-10",
        answers: { objective: "grow" },
        output: { generator: "v2", second: true },
        catalogSnapshot: []
      }
    });

    expect(await service.copyStatus(twin.id)).toEqual({ stale: true });

    await db.$transaction((tx) => copyConfigurationInto(tx, real.id, twin.id));

    const after = await db.clinicTemplate.findUniqueOrThrow({ where: { clinicId: twin.id } });

    expect(after.id).toBe(twinTemplate.id);
    expect(after.programName).toBe("PRUEBA · Club Nuevo");
    expect(after.benefitsText).toBe("Nuevos");
    expect(after.status).toBe("ACTIVE");
    expect(await db.walletClass.count({ where: { clinicTemplateId: after.id } })).toBe(1);

    expect(
      (
        await db.catalogItem.findMany({
          where: { clinicId: twin.id },
          orderBy: { position: "asc" }
        })
      ).map((row) => [row.externalId, row.priceCents])
    ).toEqual([
      ["botox", 29900],
      ["owner-crema", 3000]
    ]);
    expect(await db.bonoPlan.count({ where: { clinicId: twin.id, name: "Stray" } })).toBe(0);
    expect(await db.bonoPlan.count({ where: { clinicId: twin.id } })).toBe(2);
    expect(
      (await db.clinicAutomation.findMany({ where: { clinicId: twin.id } })).map((a) => a.event)
    ).toEqual(["BONO_INACTIVE"]);
    expect(
      (await db.clinicNotificationSettings.findUniqueOrThrow({ where: { clinicId: twin.id } }))
        .birthdayLastRunDate
    ).toBeNull();

    const programs = await db.onboardingProgram.findMany({ where: { clinicId: twin.id } });

    expect(programs).toHaveLength(1);
    expect(programs[0]).toMatchObject({
      version: 1,
      status: "ACTIVO",
      engineVersion: "2.2.0",
      output: { generator: "v2", second: true }
    });

    expect(await service.copyStatus(twin.id)).toEqual({ stale: false });
    expect(await db.clinicTemplate.count({ where: { clinicId: twin.id } })).toBe(1);
  });

  it("drops the twin's programme when the real clinic no longer has a live one", async () => {
    const { real } = await seedRealClinic("nolive");
    const { twin } = await service.ensureTwin(real.id);

    await db.onboardingProgram.updateMany({
      where: { clinicId: real.id, status: "ACTIVO" },
      data: { status: "SUSTITUIDO" }
    });

    await db.$transaction((tx) => copyConfigurationInto(tx, real.id, twin.id));

    expect(await db.onboardingProgram.count({ where: { clinicId: twin.id } })).toBe(0);
  });
});

describe("copyConfigurationInto guard", () => {
  it("refuses a target that is not the twin of that real clinic, and deletes nothing", async () => {
    const a = await seedRealClinic("guarda");
    const b = await seedRealClinic("guardb");
    const { twin } = await service.ensureTwin(b.real.id);
    const before = await snapshotOf(a.real.id);

    // A real clinic as the target, then a twin of another clinic.
    await expect(
      db.$transaction((tx) => copyConfigurationInto(tx, b.real.id, a.real.id))
    ).rejects.toBeInstanceOf(SandboxBlockedError);
    await expect(
      db.$transaction((tx) => copyConfigurationInto(tx, a.real.id, twin.id))
    ).rejects.toBeInstanceOf(SandboxBlockedError);

    expect(await snapshotOf(a.real.id)).toEqual(before);
  });
});

describe("SandboxService.copyStatus", () => {
  it("is fresh right after the copy, stale when the real programme or template changes", async () => {
    const { real, templateId } = await seedRealClinic("stale");
    const { twin } = await service.ensureTwin(real.id);

    expect(await service.copyStatus(twin.id)).toEqual({ stale: false });

    await db.clinicTemplate.update({ where: { id: templateId }, data: { infoText: "Cambiado" } });
    expect(await service.copyStatus(twin.id)).toEqual({ stale: true });
  });

  it("is stale when the real clinic publishes a new programme version", async () => {
    const { real } = await seedRealClinic("stalep");
    const { twin } = await service.ensureTwin(real.id);

    await db.onboardingProgram.updateMany({
      where: { clinicId: real.id, status: "ACTIVO" },
      data: { status: "SUSTITUIDO" }
    });
    await db.onboardingProgram.create({
      data: {
        clinicId: real.id,
        version: 7,
        status: "ACTIVO",
        engineVersion: "2.1.0",
        configVersion: "cfg-9",
        answers: {},
        output: {},
        catalogSnapshot: []
      }
    });

    expect(await service.copyStatus(twin.id)).toEqual({ stale: true });
  });

  it("refuses an id that is not a twin", async () => {
    const { real } = await seedRealClinic("nottwin");

    await expect(service.copyStatus(real.id)).rejects.toBeInstanceOf(ClinicNotFoundError);
  });
});
