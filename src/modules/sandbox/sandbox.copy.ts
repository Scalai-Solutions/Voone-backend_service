import { OnboardingProgramStatus, Prisma, TemplateStatus } from "@prisma/client";

import { SandboxBlockedError } from "./sandbox.errors";

/** Put in front of the clinic name and the programme name so a test pass is never mistaken for a real one. */
export const SANDBOX_NAME_PREFIX = "PRUEBA · ";

/**
 * What a twin was last copied from, stored in `Clinic.sandboxCopiedFrom`. `copyStatus` compares it
 * with the real clinic today: a different live programme version or template `updatedAt` means the
 * real clinic has moved on and the twin shows an old copy.
 *
 * Null when the real clinic had no live programme or no template at the time of the copy.
 */
export interface SandboxCopiedFrom {
  programVersion: number | null;
  templateUpdatedAt: string | null;
  copiedAt: string;
}

/** A nullable JSON column in, the value Prisma wants for a write out (null needs its own marker). */
const nullableJson = (
  value: Prisma.JsonValue | null
): Prisma.InputJsonValue | typeof Prisma.JsonNull =>
  value === null ? Prisma.JsonNull : (value as Prisma.InputJsonValue);

/**
 * Copies a real clinic's configuration into its twin, inside the caller's transaction.
 *
 * Used twice: by `ensureTwin` on a brand-new twin, and by reset (Task 4) on an existing one, so it
 * must work on both. On an existing twin:
 *
 * - the `ClinicTemplate` row is UPDATED IN PLACE (same id, same `status`), so the twin's Google
 *   class, whose id contains the template id, survives a reset instead of a new one being minted
 *   each time;
 * - the catalogue, legacy treatments, programme, bono plans, notification settings and automations
 *   are deleted and recreated.
 *
 * The caller must already have removed the twin's per-member data (members, rewards, bonos, visits
 * and the rest): a `MemberReward` restricts deleting the programme it points at.
 *
 * Copied: template, catalogue, legacy treatments, the live (`ACTIVO`) programme only, bono plans,
 * notification settings (daily-run markers cleared), automations, and the clinic's `name`,
 * `addressLine`, `pincode`, `perkValues` and `privacyPolicyVersion`.
 *
 * NEVER copied: `WalletClass` (a twin gets its own Google class on its first pass), `ClinicBilling`,
 * `BillingInvite`, `User`, `Member` and everything per member, `Notification`, `NotificationAuditLog`,
 * `ChangeRequest`, `TemplateChange`, locations, audiences, and the contact and billing columns.
 *
 * A real clinic with no template or no live programme is not an error: whatever exists is copied.
 * With no live programme the twin has none (any earlier one is removed). With no template the twin's
 * template, if it has one, is left as it is.
 *
 * Refuses (SandboxBlockedError) unless `twinId` is a sandbox whose `sandboxOfId` is `realClinicId`:
 * this function deletes data, and a wrong id must never reach a real clinic.
 */
export const copyConfigurationInto = async (
  tx: Prisma.TransactionClient,
  realClinicId: string,
  twinId: string,
  now: Date = new Date()
): Promise<SandboxCopiedFrom> => {
  const twin = await tx.clinic.findUnique({
    where: { id: twinId },
    select: { isSandbox: true, sandboxOfId: true }
  });

  if (!twin || !twin.isSandbox || twin.sandboxOfId !== realClinicId) {
    throw new SandboxBlockedError();
  }

  const real = await tx.clinic.findUniqueOrThrow({ where: { id: realClinicId } });

  const [template, catalog, treatments, livePrograms, bonoPlans, settings, automations] =
    await Promise.all([
      tx.clinicTemplate.findUnique({ where: { clinicId: realClinicId } }),
      tx.catalogItem.findMany({
        where: { clinicId: realClinicId },
        orderBy: [{ position: "asc" }, { externalId: "asc" }]
      }),
      tx.clinicTreatment.findMany({
        where: { clinicId: realClinicId },
        orderBy: { createdAt: "asc" }
      }),
      tx.onboardingProgram.findMany({
        where: { clinicId: realClinicId, status: OnboardingProgramStatus.ACTIVO },
        orderBy: { version: "desc" },
        take: 1
      }),
      tx.bonoPlan.findMany({ where: { clinicId: realClinicId }, orderBy: { createdAt: "asc" } }),
      tx.clinicNotificationSettings.findUnique({ where: { clinicId: realClinicId } }),
      tx.clinicAutomation.findMany({ where: { clinicId: realClinicId } })
    ]);
  const live = livePrograms[0] ?? null;

  // Clinic columns.
  await tx.clinic.update({
    where: { id: twinId },
    data: {
      name: `${SANDBOX_NAME_PREFIX}${real.name}`,
      addressLine: real.addressLine,
      pincode: real.pincode,
      privacyPolicyVersion: real.privacyPolicyVersion,
      perkValues: nullableJson(real.perkValues)
    }
  });

  // Template: update in place when the twin has one (its Google class hangs off the row).
  if (template) {
    const design = {
      presetId: template.presetId,
      programName: `${SANDBOX_NAME_PREFIX}${template.programName}`,
      hexBackgroundColor: template.hexBackgroundColor,
      logoUrl: template.logoUrl,
      logoOnDarkUrl: template.logoOnDarkUrl,
      heroImageUrl: template.heroImageUrl,
      websiteUrl: template.websiteUrl,
      appointmentUrl: template.appointmentUrl,
      appLinkText: template.appLinkText,
      appLinkDescription: template.appLinkDescription,
      extraButtons: template.extraButtons as Prisma.InputJsonValue,
      pointsLabel: template.pointsLabel,
      tierLabel: template.tierLabel,
      benefitsText: template.benefitsText,
      infoText: template.infoText,
      tierRewards: template.tierRewards as Prisma.InputJsonValue,
      milestoneRewards: template.milestoneRewards as Prisma.InputJsonValue
    };

    // `status` is left alone on update. A new twin template is PENDING because it has no Google
    // class yet, which is true; once the twin has made its class, that state must survive a reset.
    await tx.clinicTemplate.upsert({
      where: { clinicId: twinId },
      update: design,
      create: { clinicId: twinId, status: TemplateStatus.PENDING, ...design }
    });
  }

  // Everything below is replaced wholesale.
  await tx.clinicAutomation.deleteMany({ where: { clinicId: twinId } });
  await tx.clinicNotificationSettings.deleteMany({ where: { clinicId: twinId } });
  await tx.bonoPlan.deleteMany({ where: { clinicId: twinId } });
  await tx.onboardingProgram.deleteMany({ where: { clinicId: twinId } });
  await tx.catalogItem.deleteMany({ where: { clinicId: twinId } });
  await tx.clinicTreatment.deleteMany({ where: { clinicId: twinId } });

  // A direct copy rather than `PrismaCatalogRepository.replaceForClinic`: that method opens its own
  // transaction (it cannot join this one), and it takes euros and drops the classification columns,
  // so it would not give an identical catalogue. The `externalId`s are kept: the programme refers
  // to items by them.
  await tx.catalogItem.createMany({
    data: catalog.map((row) => ({
      clinicId: twinId,
      externalId: row.externalId,
      name: row.name,
      priceCents: row.priceCents,
      durationMin: row.durationMin,
      isProduct: row.isProduct,
      categoryId: row.categoryId,
      costPctOverride: row.costPctOverride,
      prizeEligible: row.prizeEligible,
      estimated: row.estimated,
      classificationSource: row.classificationSource,
      needsReview: row.needsReview,
      position: row.position
    }))
  });

  await tx.clinicTreatment.createMany({
    data: treatments.map((row) => ({
      clinicId: twinId,
      name: row.name,
      priceEuro: row.priceEuro,
      pointsAllotted: row.pointsAllotted
    }))
  });

  if (live) {
    // Version 1: the twin has no history. `output` is copied whole, generator tag included.
    await tx.onboardingProgram.create({
      data: {
        clinicId: twinId,
        version: 1,
        status: OnboardingProgramStatus.ACTIVO,
        engineVersion: live.engineVersion,
        configVersion: live.configVersion,
        answers: live.answers as Prisma.InputJsonValue,
        output: live.output as Prisma.InputJsonValue,
        catalogSnapshot: live.catalogSnapshot as Prisma.InputJsonValue,
        publishedAt: live.publishedAt
      }
    });
  }

  await tx.bonoPlan.createMany({
    data: bonoPlans.map((row) => ({
      clinicId: twinId,
      name: row.name,
      pricePerSessionCents: row.pricePerSessionCents,
      totalSessions: row.totalSessions,
      active: row.active
    }))
  });

  if (settings) {
    await tx.clinicNotificationSettings.create({
      data: {
        clinicId: twinId,
        notifyOnCredit: settings.notifyOnCredit,
        marketingEnabled: settings.marketingEnabled,
        googleReviewUrl: settings.googleReviewUrl,
        referralRewardText: settings.referralRewardText,
        birthdayEnabled: settings.birthdayEnabled,
        birthdayHeader: settings.birthdayHeader,
        birthdayBody: settings.birthdayBody,
        birthdayNotify: settings.birthdayNotify,
        bonoReminderEnabled: settings.bonoReminderEnabled,
        bonoReminderHeader: settings.bonoReminderHeader,
        bonoReminderBody: settings.bonoReminderBody,
        bonoReminderNotify: settings.bonoReminderNotify,
        // The review request's rating page goes with its copy: a copy holding {feedback_link}
        // without the page on would send a message with an empty link. Switched on as of the
        // copy, so the twin's catch-up starts from its own visits.
        ratingPageEnabled: settings.ratingPageEnabled,
        ratingEveryVisits: settings.ratingEveryVisits,
        googleFormUrl: settings.googleFormUrl,
        ratingPageEnabledAt: settings.ratingPageEnabled ? new Date() : null,
        // The daily-run markers stay null: they record when a real run last sent, and a twin has
        // never run.
        birthdayLastRunDate: null,
        bonoReminderLastRunMonth: null
      }
    });
  }

  await tx.clinicAutomation.createMany({
    data: automations.map((row) => ({
      clinicId: twinId,
      event: row.event,
      enabled: row.enabled,
      header: row.header,
      body: row.body,
      notify: row.notify,
      timing: nullableJson(row.timing)
    }))
  });

  const copiedFrom: SandboxCopiedFrom = {
    programVersion: live?.version ?? null,
    templateUpdatedAt: template?.updatedAt.toISOString() ?? null,
    copiedAt: now.toISOString()
  };

  await tx.clinic.update({
    where: { id: twinId },
    data: { sandboxCopiedFrom: copiedFrom as unknown as Prisma.InputJsonValue }
  });

  return copiedFrom;
};
