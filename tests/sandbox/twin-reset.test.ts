import {
  AutomationEvent,
  NotificationDeliveryStatus,
  NotificationStatus,
  NotificationType,
  OnboardingProgramStatus,
  PointsTransactionKind,
  PrismaClient,
  VisitKind,
  WalletProviderType,
  WalletSyncStatus,
  type Clinic,
  type Member
} from "@prisma/client";
import express from "express";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { errorHandler } from "../../src/common/middleware/error-handler";
import { config } from "../../src/config/env";
import { SandboxBlockedError } from "../../src/modules/sandbox/sandbox.errors";
import { SandboxService } from "../../src/modules/sandbox/sandbox.service";
import type { CardRef } from "../../src/wallet/engine/wallet-pass-provider.interface";

/**
 * The route's wallet revoker, replaced for the hard-delete tests: no provider is ever called. The
 * `SandboxService` tests inject their own fake through its constructor instead.
 */
const routeRevoke = vi.hoisted(() => vi.fn<(ref: unknown) => Promise<boolean>>());
const routeRevokerBuilt = vi.hoisted(() => vi.fn());

vi.mock("../../src/modules/sandbox/sandbox.wallet", () => ({
  createRegistryRevoker: () => {
    routeRevokerBuilt();

    return routeRevoke;
  }
}));

// Imported after the mock, so the route is built against it.
import { adminClinicsRouter } from "../../src/routes/v1/admin-clinics.route";

/**
 * Task 4: reset, the data wipe it is built on, and the real clinic's hard delete taking its twin
 * with it. The point of the file is isolation: the real clinic's rows are snapshotted before and
 * after and must be identical, and every wallet revocation must name only the twin's own objects.
 *
 * Every real clinic here has the slug prefix below; the twins get random slugs, so cleanup finds
 * them through the clinic they point at.
 */
const db = new PrismaClient();
const PREFIX = "sbx-reset";
const KEY = config.STAFF_API_KEY ?? "";

interface Seeded {
  real: Clinic;
  realMember: Member;
  realObjectId: string;
  realSerial: string;
}

interface Twinned extends Seeded {
  twin: { id: string; slug: string };
  twinMembers: Member[];
  twinObjectIds: string[];
  twinTemplateId: string;
  twinClassId: string;
}

let counter = 0;

const seedReal = async (label: string): Promise<Seeded> => {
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
      notificationsUsedThisMonth: 4,
      contactEmail: "real@centro.example"
    }
  });

  await db.user.create({
    data: { clinicId: real.id, email: `${real.slug}@owner.example`, role: "OWNER" }
  });

  const template = await db.clinicTemplate.create({
    data: {
      clinicId: real.id,
      presetId: preset.id,
      programName: "Club Centro",
      hexBackgroundColor: "#abcdef",
      pointsLabel: "Puntos",
      tierLabel: "Nivel",
      benefitsText: "Beneficios",
      infoText: "Info",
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
  await db.catalogItem.create({
    data: { clinicId: real.id, externalId: "botox", name: "Botox", priceCents: 25000 }
  });
  await db.clinicTreatment.create({
    data: { clinicId: real.id, name: "Peeling", priceEuro: 60, pointsAllotted: 60 }
  });
  await db.onboardingProgram.create({
    data: {
      clinicId: real.id,
      version: 3,
      status: OnboardingProgramStatus.ACTIVO,
      engineVersion: "2.1.0",
      configVersion: "1",
      answers: { objective: "retain" },
      output: { generator: "v2", milestones: [] },
      catalogSnapshot: [],
      publishedAt: new Date("2026-01-01T00:00:00Z")
    }
  });
  await db.bonoPlan.create({
    data: {
      clinicId: real.id,
      name: "Bono 5",
      pricePerSessionCents: 5000,
      totalSessions: 5,
      active: true
    }
  });
  await db.clinicNotificationSettings.create({ data: { clinicId: real.id } });
  await db.clinicAutomation.create({
    data: {
      clinicId: real.id,
      event: AutomationEvent.BIRTHDAY,
      enabled: true,
      header: "Feliz cumple",
      body: "Hola",
      notify: true
    }
  });
  await db.clinicBilling.create({ data: { clinicId: real.id } });

  // The real clinic's own member data: all of it must survive a twin reset untouched.
  const realMember = await db.member.create({
    data: {
      clinicId: real.id,
      name: "Real Rita",
      phone: "+34600000001",
      code: "RR0001",
      consentMarketing: false,
      consentSource: "staff_entry"
    }
  });
  const realSerial = `voone-member-${realMember.id}`;
  const realObject = await db.walletObject.create({
    data: {
      memberId: realMember.id,
      provider: WalletProviderType.GOOGLE,
      externalObjectId: `${real.slug}-object`,
      status: WalletSyncStatus.SYNCED
    }
  });

  await db.pointsTransaction.create({
    data: {
      memberId: realMember.id,
      clinicId: real.id,
      points: 50,
      kind: PointsTransactionKind.EARN,
      idempotencyKey: `${PREFIX}-real-${counter}-ledger`
    }
  });
  await db.paidVisit.create({
    data: {
      clinicId: real.id,
      memberId: realMember.id,
      kind: VisitKind.PAYMENT,
      amountCents: 5000,
      idempotencyKey: `${PREFIX}-real-${counter}-visit`,
      occurredAt: new Date("2026-02-01T10:00:00Z")
    }
  });
  const realNotification = await db.notification.create({
    data: {
      clinicId: real.id,
      type: NotificationType.BROADCAST,
      header: "Hola",
      body: "Real",
      notify: true,
      status: NotificationStatus.SENT
    }
  });

  await db.notificationDelivery.create({
    data: {
      notificationId: realNotification.id,
      memberId: realMember.id,
      provider: WalletProviderType.GOOGLE,
      status: NotificationDeliveryStatus.SENT
    }
  });
  await db.notificationAuditLog.create({
    data: {
      notificationId: realNotification.id,
      clinicId: real.id,
      action: "send",
      recipientCount: 1
    }
  });
  await db.changeRequest.create({
    data: {
      clinicId: real.id,
      type: "OTHER",
      title: "Real",
      reason: "Real",
      createdByEmail: "o@real.example",
      createdByRole: "OWNER"
    }
  });
  await db.templateChange.create({
    data: {
      clinicId: real.id,
      templateId: template.id,
      changedFields: ["hexBackgroundColor"],
      cardsAtSave: 1
    }
  });
  await db.clinicAudience.create({ data: { clinicId: real.id, name: "Real", criteria: {} } });
  await db.clinicLocation.create({
    data: { clinicId: real.id, name: "Real", latitude: 40.4, longitude: -3.7 }
  });
  await db.applePassCredential.create({
    data: {
      passTypeIdentifier: "pass.test.sbx",
      serialNumber: realSerial,
      authenticationToken: "t"
    }
  });
  await db.passDeviceRegistration.create({
    data: {
      deviceLibraryIdentifier: "device-real",
      passTypeIdentifier: "pass.test.sbx",
      serialNumber: realSerial,
      pushToken: "push"
    }
  });

  return { real, realMember, realObjectId: realObject.id, realSerial };
};

/** A twin for the real clinic, filled with everything a tester could create, no matter how little. */
const seedTwin = async (seeded: Seeded, service: SandboxService): Promise<Twinned> => {
  const { twin } = await service.ensureTwin(seeded.real.id);
  const template = await db.clinicTemplate.findUniqueOrThrow({ where: { clinicId: twin.id } });
  const twinClass = await db.walletClass.create({
    data: {
      clinicTemplateId: template.id,
      provider: WalletProviderType.GOOGLE,
      externalClassId: `${twin.slug}-class`,
      status: WalletSyncStatus.SYNCED
    }
  });

  // The twin has made its Google class: its template is ACTIVE now, and a reset must keep it so.
  await db.clinicTemplate.update({ where: { id: template.id }, data: { status: "ACTIVE" } });

  const program = await db.onboardingProgram.findFirstOrThrow({ where: { clinicId: twin.id } });
  const [a, b] = await Promise.all(
    ["A", "B"].map((n) =>
      db.member.create({
        data: {
          clinicId: twin.id,
          name: `Prueba ${n}`,
          phone: `+3460000010${n === "A" ? 1 : 2}`,
          code: `PA000${n}`,
          consentMarketing: false,
          consentSource: "staff_entry"
        }
      })
    )
  );
  const ids = [a.id, b.id];
  const objects = await Promise.all(
    [a, b].map((member, i) =>
      db.walletObject.create({
        data: {
          memberId: member.id,
          provider: i === 0 ? WalletProviderType.GOOGLE : WalletProviderType.APPLE,
          externalObjectId: `${twin.slug}-object-${i}`,
          status: WalletSyncStatus.SYNCED
        }
      })
    )
  );
  const bono = await db.memberBono.create({
    data: {
      clinicId: twin.id,
      memberId: a.id,
      name: "Bono 5",
      pricePerSessionCents: 5000,
      totalSessions: 5
    }
  });
  const visit = await db.paidVisit.create({
    data: {
      clinicId: twin.id,
      memberId: a.id,
      kind: VisitKind.PAYMENT,
      amountCents: 9000,
      idempotencyKey: `${twin.slug}-visit`,
      occurredAt: new Date("2026-03-01T10:00:00Z"),
      memberBonoId: bono.id
    }
  });

  await db.pointsTransaction.create({
    data: {
      memberId: a.id,
      clinicId: twin.id,
      points: 90,
      kind: PointsTransactionKind.EARN,
      idempotencyKey: `${twin.slug}-ledger`
    }
  });
  await db.memberReward.create({
    data: {
      clinicId: twin.id,
      memberId: a.id,
      programId: program.id,
      kind: "PREMIO",
      sourceKey: "m:1",
      title: "Premio",
      detail: {},
      expiresAt: new Date("2027-01-01T00:00:00Z"),
      redeemedAt: new Date("2026-03-02T00:00:00Z"),
      redeemedVisitId: visit.id
    }
  });
  await db.memberSaving.create({
    data: { clinicId: twin.id, memberId: a.id, kind: "GIFT", cents: 500, sourceKey: "reward:x" }
  });
  await db.referral.create({
    data: { clinicId: twin.id, referrerId: a.id, referredId: b.id }
  });
  await db.passClaim.create({
    data: {
      memberId: b.id,
      tokenHash: `${twin.slug}-claim`,
      expiresAt: new Date("2027-01-01T00:00:00Z")
    }
  });
  await db.memberWalletMessage.create({
    data: { memberId: a.id, header: "h", body: "b", sentAt: new Date() }
  });

  const notification = await db.notification.create({
    data: {
      clinicId: twin.id,
      type: NotificationType.BROADCAST,
      header: "Prueba",
      body: "Prueba",
      notify: true,
      status: NotificationStatus.SENT
    }
  });

  await db.notificationDelivery.create({
    data: {
      notificationId: notification.id,
      memberId: a.id,
      provider: WalletProviderType.GOOGLE,
      status: NotificationDeliveryStatus.SENT
    }
  });
  await db.notificationAuditLog.create({
    data: { notificationId: notification.id, clinicId: twin.id, action: "send", recipientCount: 1 }
  });
  const request = await db.changeRequest.create({
    data: {
      clinicId: twin.id,
      type: "OTHER",
      title: "Prueba",
      reason: "Prueba",
      createdByEmail: "o@real.example",
      createdByRole: "OWNER"
    }
  });

  await db.changeRequestMessage.create({
    data: {
      requestId: request.id,
      authorKind: "CLINIC",
      authorEmail: "o@real.example",
      body: "hola"
    }
  });
  await db.templateChange.create({
    data: {
      clinicId: twin.id,
      templateId: template.id,
      changedFields: ["programName"],
      cardsAtSave: 2
    }
  });
  await db.clinicAudience.create({ data: { clinicId: twin.id, name: "Prueba", criteria: {} } });
  await db.clinicLocation.create({
    data: { clinicId: twin.id, name: "Prueba", latitude: 40.4, longitude: -3.7 }
  });
  await db.clinic.update({ where: { id: twin.id }, data: { notificationsUsedThisMonth: 3 } });

  for (const id of ids) {
    await db.applePassCredential.create({
      data: {
        passTypeIdentifier: "pass.test.sbx",
        serialNumber: `voone-member-${id}`,
        authenticationToken: "t"
      }
    });
    await db.passDeviceRegistration.create({
      data: {
        deviceLibraryIdentifier: "device-twin",
        passTypeIdentifier: "pass.test.sbx",
        serialNumber: `voone-member-${id}`,
        pushToken: "push"
      }
    });
  }

  return {
    ...seeded,
    twin,
    twinMembers: [a, b],
    twinObjectIds: objects.map((o) => o.id),
    twinTemplateId: template.id,
    twinClassId: twinClass.id
  };
};

/** Removes twins first (their foreign key to the real clinic restricts), then everything real. */
const cleanup = async () => {
  const reals = await db.clinic.findMany({
    where: { slug: { startsWith: PREFIX } },
    select: { id: true }
  });
  const realIds = reals.map((clinic) => clinic.id);
  const twins = await db.clinic.findMany({
    where: { sandboxOfId: { in: realIds } },
    select: { id: true }
  });

  for (const group of [twins.map((t) => t.id), realIds]) {
    const members = await db.member.findMany({
      where: { clinicId: { in: group } },
      select: { id: true }
    });
    const serials = members.map((m) => `voone-member-${m.id}`);
    const templates = await db.clinicTemplate.findMany({
      where: { clinicId: { in: group } },
      select: { id: true }
    });

    await db.applePassCredential.deleteMany({ where: { serialNumber: { in: serials } } });
    await db.passDeviceRegistration.deleteMany({ where: { serialNumber: { in: serials } } });
    await db.notificationDelivery.deleteMany({ where: { member: { clinicId: { in: group } } } });
    await db.memberReward.deleteMany({ where: { clinicId: { in: group } } });
    await db.memberSaving.deleteMany({ where: { clinicId: { in: group } } });
    await db.paidVisit.deleteMany({ where: { clinicId: { in: group } } });
    await db.referral.deleteMany({ where: { clinicId: { in: group } } });
    await db.pointsTransaction.deleteMany({ where: { clinicId: { in: group } } });
    await db.walletObject.deleteMany({ where: { member: { clinicId: { in: group } } } });
    await db.member.deleteMany({ where: { clinicId: { in: group } } });
    await db.walletClass.deleteMany({
      where: { clinicTemplateId: { in: templates.map((t) => t.id) } }
    });
    await db.clinicTemplate.deleteMany({ where: { clinicId: { in: group } } });
    await db.clinicTreatment.deleteMany({ where: { clinicId: { in: group } } });
    await db.templateChange.deleteMany({ where: { clinicId: { in: group } } });
    await db.user.deleteMany({ where: { clinicId: { in: group } } });
    await db.clinic.deleteMany({ where: { id: { in: group } } });
  }

  await db.applePassCredential.deleteMany({ where: { passTypeIdentifier: "pass.test.sbx" } });
  await db.passDeviceRegistration.deleteMany({ where: { passTypeIdentifier: "pass.test.sbx" } });
};

beforeEach(async () => {
  await cleanup();
  routeRevoke.mockReset();
  routeRevoke.mockResolvedValue(true);
  routeRevokerBuilt.mockReset();
});
afterEach(cleanup);

afterAll(async () => {
  await cleanup();
  await db.templatePreset.deleteMany({ where: { name: `${PREFIX}-preset` } });
  await db.$disconnect();
});

/** A revoker that records every ref and answers like a provider that is up. */
const fakeRevoker = (behaviour: (ref: CardRef) => Promise<boolean> = async () => true) => {
  const calls: CardRef[] = [];
  const revoke = async (ref: CardRef) => {
    calls.push(ref);

    return behaviour(ref);
  };

  return { calls, revoke };
};

/** Every row that belongs to a clinic, for a before/after comparison of the real one. */
const snapshotOf = async (clinicId: string, serials: string[]) => ({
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
  bonoPlans: await db.bonoPlan.findMany({ where: { clinicId }, orderBy: { id: "asc" } }),
  settings: await db.clinicNotificationSettings.findUnique({ where: { clinicId } }),
  automations: await db.clinicAutomation.findMany({ where: { clinicId }, orderBy: { id: "asc" } }),
  billing: await db.clinicBilling.findUnique({ where: { clinicId } }),
  members: await db.member.findMany({ where: { clinicId }, orderBy: { id: "asc" } }),
  walletObjects: await db.walletObject.findMany({
    where: { member: { clinicId } },
    orderBy: { id: "asc" }
  }),
  ledger: await db.pointsTransaction.findMany({ where: { clinicId }, orderBy: { id: "asc" } }),
  visits: await db.paidVisit.findMany({ where: { clinicId }, orderBy: { id: "asc" } }),
  notifications: await db.notification.findMany({ where: { clinicId }, orderBy: { id: "asc" } }),
  deliveries: await db.notificationDelivery.findMany({
    where: { member: { clinicId } },
    orderBy: { id: "asc" }
  }),
  auditLogs: await db.notificationAuditLog.findMany({
    where: { clinicId },
    orderBy: { id: "asc" }
  }),
  changeRequests: await db.changeRequest.findMany({ where: { clinicId }, orderBy: { id: "asc" } }),
  templateChanges: await db.templateChange.findMany({
    where: { clinicId },
    orderBy: { id: "asc" }
  }),
  audiences: await db.clinicAudience.findMany({ where: { clinicId }, orderBy: { id: "asc" } }),
  locations: await db.clinicLocation.findMany({ where: { clinicId }, orderBy: { id: "asc" } }),
  credentials: await db.applePassCredential.findMany({
    where: { serialNumber: { in: serials } },
    orderBy: { serialNumber: "asc" }
  }),
  registrations: await db.passDeviceRegistration.findMany({
    where: { serialNumber: { in: serials } },
    orderBy: { id: "asc" }
  })
});

/** What is left of the twin's dependants. Everything here must be zero after a wipe. */
const twinDependants = async (t: Twinned) => {
  const serials = t.twinMembers.map((m) => `voone-member-${m.id}`);
  const clinicId = t.twin.id;

  return {
    members: await db.member.count({ where: { clinicId } }),
    walletObjects: await db.walletObject.count({ where: { member: { clinicId } } }),
    passClaims: await db.passClaim.count({ where: { member: { clinicId } } }),
    walletMessages: await db.memberWalletMessage.count({ where: { member: { clinicId } } }),
    deliveries: await db.notificationDelivery.count({ where: { member: { clinicId } } }),
    rewards: await db.memberReward.count({ where: { clinicId } }),
    savings: await db.memberSaving.count({ where: { clinicId } }),
    visits: await db.paidVisit.count({ where: { clinicId } }),
    referrals: await db.referral.count({ where: { clinicId } }),
    ledger: await db.pointsTransaction.count({ where: { clinicId } }),
    bonos: await db.memberBono.count({ where: { clinicId } }),
    notifications: await db.notification.count({ where: { clinicId } }),
    auditLogs: await db.notificationAuditLog.count({ where: { clinicId } }),
    changeRequests: await db.changeRequest.count({ where: { clinicId } }),
    changeRequestMessages: await db.changeRequestMessage.count({
      where: { request: { clinicId } }
    }),
    templateChanges: await db.templateChange.count({ where: { clinicId } }),
    audiences: await db.clinicAudience.count({ where: { clinicId } }),
    locations: await db.clinicLocation.count({ where: { clinicId } }),
    credentials: await db.applePassCredential.count({ where: { serialNumber: { in: serials } } }),
    registrations: await db.passDeviceRegistration.count({
      where: { serialNumber: { in: serials } }
    })
  };
};

const ALL_ZERO = {
  members: 0,
  walletObjects: 0,
  passClaims: 0,
  walletMessages: 0,
  deliveries: 0,
  rewards: 0,
  savings: 0,
  visits: 0,
  referrals: 0,
  ledger: 0,
  bonos: 0,
  notifications: 0,
  auditLogs: 0,
  changeRequests: 0,
  changeRequestMessages: 0,
  templateChanges: 0,
  audiences: 0,
  locations: 0,
  credentials: 0,
  registrations: 0
};

describe("SandboxService.reset", () => {
  it("seeds a twin that has data in every dependent table (the fixture is not vacuous)", async () => {
    const { revoke } = fakeRevoker();
    const t = await seedTwin(
      await seedReal("fixture"),
      new SandboxService(db, { revokeWalletObject: revoke })
    );
    const counts = await twinDependants(t);

    for (const [table, count] of Object.entries(counts)) {
      expect(count, table).toBeGreaterThan(0);
    }
  });

  it("empties every dependent table of the twin and resets its notification counter", async () => {
    const { revoke } = fakeRevoker();
    const service = new SandboxService(db, { revokeWalletObject: revoke });
    const t = await seedTwin(await seedReal("wipe"), service);

    const result = await service.reset(t.real.id);

    expect(result).toEqual({ twin: t.twin });
    expect(await twinDependants(t)).toEqual(ALL_ZERO);
    expect(
      (await db.clinic.findUniqueOrThrow({ where: { id: t.twin.id } })).notificationsUsedThisMonth
    ).toBe(0);
  });

  it("keeps the twin clinic, its template row and its wallet class exactly as they were", async () => {
    const { revoke } = fakeRevoker();
    const service = new SandboxService(db, { revokeWalletObject: revoke });
    const t = await seedTwin(await seedReal("keep"), service);
    const classBefore = await db.walletClass.findUniqueOrThrow({ where: { id: t.twinClassId } });

    await service.reset(t.real.id);

    const twin = await db.clinic.findUniqueOrThrow({ where: { id: t.twin.id } });
    const template = await db.clinicTemplate.findUniqueOrThrow({ where: { clinicId: t.twin.id } });

    expect(twin).toMatchObject({
      isSandbox: true,
      sandboxOfId: t.real.id,
      isActive: false,
      slug: t.twin.slug
    });
    expect(template.id).toBe(t.twinTemplateId);
    // Status survives: the twin's Google class exists and a reset must not pretend it does not.
    expect(template.status).toBe("ACTIVE");
    expect(template.programName).toBe("PRUEBA · Club Centro");
    expect(await db.walletClass.findUniqueOrThrow({ where: { id: t.twinClassId } })).toEqual(
      classBefore
    );
    expect(await db.walletClass.count({ where: { clinicTemplate: { clinicId: t.twin.id } } })).toBe(
      1
    );
  });

  it("re-copies the real clinic's configuration, so the twin is current afterwards", async () => {
    const { revoke } = fakeRevoker();
    const service = new SandboxService(db, { revokeWalletObject: revoke });
    const t = await seedTwin(await seedReal("recopy"), service);

    // The real clinic moves on after the twin was made.
    await db.catalogItem.create({
      data: { clinicId: t.real.id, externalId: "facial", name: "Facial", priceCents: 6000 }
    });
    await db.onboardingProgram.updateMany({
      where: { clinicId: t.real.id },
      data: { version: 4 }
    });
    expect((await service.copyStatus(t.twin.id)).stale).toBe(true);

    await service.reset(t.real.id);

    expect((await service.copyStatus(t.twin.id)).stale).toBe(false);
    expect(
      (await db.catalogItem.findMany({ where: { clinicId: t.twin.id } }))
        .map((i) => i.externalId)
        .sort()
    ).toEqual(["botox", "facial"]);
    expect(await db.onboardingProgram.findMany({ where: { clinicId: t.twin.id } })).toHaveLength(1);
  });

  it("revokes each of the twin's wallet objects once, and only the twin's", async () => {
    const { calls, revoke } = fakeRevoker();
    const service = new SandboxService(db, { revokeWalletObject: revoke });
    const t = await seedTwin(await seedReal("revoke"), service);
    const twinObjects = await db.walletObject.findMany({ where: { id: { in: t.twinObjectIds } } });

    await service.reset(t.real.id);

    expect(calls).toHaveLength(2);
    expect([...calls].sort((x, y) => x.externalId.localeCompare(y.externalId))).toEqual(
      [...twinObjects]
        .sort((x, y) => x.externalObjectId.localeCompare(y.externalObjectId))
        .map((o) => ({
          provider: o.provider,
          externalId: o.externalObjectId,
          memberId: o.memberId
        }))
    );

    const twinMemberIds = new Set(t.twinMembers.map((m) => m.id));

    for (const call of calls) {
      expect(twinMemberIds.has(call.memberId)).toBe(true);
      expect(call.memberId).not.toBe(t.realMember.id);
      expect(call.externalId.startsWith(t.twin.slug)).toBe(true);
    }
  });

  it("logs a failing revoke and finishes the wipe anyway (a throw and an unavailable provider)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    let first = true;
    const { calls, revoke } = fakeRevoker(async () => {
      if (first) {
        first = false;
        throw new Error("google is down");
      }

      return false; // the provider is not configured
    });
    const service = new SandboxService(db, { revokeWalletObject: revoke });
    const t = await seedTwin(await seedReal("failing"), service);

    await expect(service.reset(t.real.id)).resolves.toEqual({ twin: t.twin });

    expect(calls).toHaveLength(2);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(await twinDependants(t)).toEqual(ALL_ZERO);
  });

  it("leaves the real clinic's rows byte-for-byte identical", async () => {
    const { calls, revoke } = fakeRevoker();
    const service = new SandboxService(db, { revokeWalletObject: revoke });
    const t = await seedTwin(await seedReal("iso"), service);
    const other = await seedReal("iso-other");
    const before = await snapshotOf(t.real.id, [t.realSerial]);
    const otherBefore = await snapshotOf(other.real.id, [other.realSerial]);

    // The snapshot is real: it has rows in the tables the wipe could reach by mistake.
    expect(before.members).toHaveLength(1);
    expect(before.credentials).toHaveLength(1);
    expect(before.registrations).toHaveLength(1);
    expect(before.notifications).toHaveLength(1);
    expect(before.changeRequests).toHaveLength(1);
    expect(before.templateChanges).toHaveLength(1);

    await service.reset(t.real.id);
    await service.reset(t.real.id);

    expect(await snapshotOf(t.real.id, [t.realSerial])).toEqual(before);
    expect(await snapshotOf(other.real.id, [other.realSerial])).toEqual(otherBefore);
    expect(
      calls.some((c) => c.memberId === t.realMember.id || c.memberId === other.realMember.id)
    ).toBe(false);
  });

  it("works on a twin that was just created and is empty, and twice in a row", async () => {
    const { calls, revoke } = fakeRevoker();
    const service = new SandboxService(db, { revokeWalletObject: revoke });
    const real = await seedReal("empty");
    const { twin } = await service.ensureTwin(real.real.id);

    const first = await service.reset(real.real.id);
    const second = await service.reset(real.real.id);

    expect(first).toEqual({ twin });
    expect(second).toEqual({ twin });
    expect(calls).toHaveLength(0);
    expect((await service.copyStatus(twin.id)).stale).toBe(false);
    expect(await db.clinic.count({ where: { sandboxOfId: real.real.id } })).toBe(1);
  });

  it("rolls the wipe back whole when the re-copy fails", async () => {
    const { revoke } = fakeRevoker();
    const service = new SandboxService(db, { revokeWalletObject: revoke });
    const t = await seedTwin(await seedReal("atomic"), service);
    const before = await twinDependants(t);

    // `now` is first read by the copy, which runs after the wipe inside the same transaction: a
    // failure there must undo the wipe.
    const failing = new SandboxService(db, {
      revokeWalletObject: revoke,
      now: () => {
        throw new Error("clock failed");
      }
    });

    await expect(failing.reset(t.real.id)).rejects.toThrow("clock failed");
    expect(await twinDependants(t)).toEqual(before);
  });
});

describe("SandboxService.wipeTwinData", () => {
  it("wipes the data and nothing else: no re-copy, the template and class stay", async () => {
    const { revoke } = fakeRevoker();
    const service = new SandboxService(db, { revokeWalletObject: revoke });
    const t = await seedTwin(await seedReal("only"), service);
    const catalogBefore = await db.catalogItem.count({ where: { clinicId: t.twin.id } });

    await service.wipeTwinData(t.twin.id);

    expect(await twinDependants(t)).toEqual(ALL_ZERO);
    expect(await db.catalogItem.count({ where: { clinicId: t.twin.id } })).toBe(catalogBefore);
    expect(await db.walletClass.count({ where: { id: t.twinClassId } })).toBe(1);
  });

  it("refuses a real clinic and deletes nothing, with no provider call", async () => {
    const { calls, revoke } = fakeRevoker();
    const service = new SandboxService(db, { revokeWalletObject: revoke });
    const seeded = await seedReal("refuse");
    const serials = [seeded.realSerial];
    const before = await snapshotOf(seeded.real.id, serials);

    await expect(service.wipeTwinData(seeded.real.id)).rejects.toBeInstanceOf(SandboxBlockedError);
    await expect(
      service.wipeTwinData("00000000-0000-4000-8000-000000000000")
    ).rejects.toBeInstanceOf(SandboxBlockedError);

    expect(calls).toHaveLength(0);
    expect(await snapshotOf(seeded.real.id, serials)).toEqual(before);
  });
});

describe("DELETE /admin/clinics/:id with a twin", () => {
  const app = express();

  app.use("/api/v1", adminClinicsRouter);
  app.use(errorHandler);

  const hardDelete = async (clinicId: string): Promise<number> => {
    const server = app.listen(0);

    try {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      const response = await fetch(`http://127.0.0.1:${port}/api/v1/admin/clinics/${clinicId}`, {
        method: "DELETE",
        headers: { "x-voone-staff-key": KEY }
      });

      return response.status;
    } finally {
      server.close();
    }
  };

  const twinFootprint = async (t: Twinned) => ({
    clinic: await db.clinic.count({ where: { id: t.twin.id } }),
    template: await db.clinicTemplate.count({ where: { clinicId: t.twin.id } }),
    templateById: await db.clinicTemplate.count({ where: { id: t.twinTemplateId } }),
    walletClass: await db.walletClass.count({ where: { id: t.twinClassId } }),
    treatments: await db.clinicTreatment.count({ where: { clinicId: t.twin.id } }),
    catalog: await db.catalogItem.count({ where: { clinicId: t.twin.id } }),
    programs: await db.onboardingProgram.count({ where: { clinicId: t.twin.id } }),
    bonoPlans: await db.bonoPlan.count({ where: { clinicId: t.twin.id } }),
    settings: await db.clinicNotificationSettings.count({ where: { clinicId: t.twin.id } }),
    automations: await db.clinicAutomation.count({ where: { clinicId: t.twin.id } }),
    ...(await twinDependants(t))
  });

  it("removes the twin and all of its data, then the real clinic, and revokes only twin objects", async () => {
    const seeded = await seedReal("del");
    const bystander = await seedReal("del-bystander");
    const t = await seedTwin(seeded, new SandboxService(db));
    const bystanderBefore = await snapshotOf(bystander.real.id, [bystander.realSerial]);
    const twinObjects = await db.walletObject.findMany({ where: { id: { in: t.twinObjectIds } } });

    expect(await hardDelete(t.real.id)).toBe(204);

    expect(await db.clinic.count({ where: { id: { in: [t.real.id, t.twin.id] } } })).toBe(0);
    for (const [table, count] of Object.entries(await twinFootprint(t))) {
      expect(count, table).toBe(0);
    }
    // The real clinic's own members and wallet object are gone with it (the existing delete).
    expect(await db.member.count({ where: { clinicId: t.real.id } })).toBe(0);

    expect(routeRevoke).toHaveBeenCalledTimes(2);

    const refs = routeRevoke.mock.calls.map(([ref]) => ref as CardRef);

    expect(refs.map((ref) => ref.memberId).sort()).toEqual(
      twinObjects.map((o) => o.memberId).sort()
    );
    expect(refs.some((ref) => ref.memberId === t.realMember.id)).toBe(false);
    expect(refs.some((ref) => ref.externalId === `${t.real.slug}-object`)).toBe(false);
    expect(await snapshotOf(bystander.real.id, [bystander.realSerial])).toEqual(bystanderBefore);
  });

  it("still deletes everything when a revoke fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    routeRevoke.mockRejectedValueOnce(new Error("apple is down")).mockResolvedValueOnce(false);

    const t = await seedTwin(await seedReal("delfail"), new SandboxService(db));

    expect(await hardDelete(t.real.id)).toBe(204);

    expect(routeRevoke).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(await db.clinic.count({ where: { id: { in: [t.real.id, t.twin.id] } } })).toBe(0);
    for (const [table, count] of Object.entries(await twinFootprint(t))) {
      expect(count, table).toBe(0);
    }
  });

  it("deletes a clinic with no twin exactly as before, without building a revoker", async () => {
    const seeded = await seedReal("notwin");

    expect(await hardDelete(seeded.real.id)).toBe(204);

    expect(await db.clinic.count({ where: { id: seeded.real.id } })).toBe(0);
    expect(routeRevokerBuilt).not.toHaveBeenCalled();
    expect(routeRevoke).not.toHaveBeenCalled();
  });

  it("still refuses to hard-delete the twin itself", async () => {
    const t = await seedTwin(await seedReal("deltwin"), new SandboxService(db));

    expect(await hardDelete(t.twin.id)).toBe(403);
    expect(await db.clinic.count({ where: { id: t.twin.id } })).toBe(1);
    expect(routeRevoke).not.toHaveBeenCalled();
  });
});
