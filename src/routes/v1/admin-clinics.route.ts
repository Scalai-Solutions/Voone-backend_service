import { Router, type Request } from "express";
import {
  OnboardingProgramStatus,
  Prisma,
  WalletProviderType,
  WalletSyncStatus
} from "@prisma/client";
import { z } from "zod";

import { MembershipValidationError } from "../../common/errors/membership.errors";
import { asyncHandler } from "../../common/middleware/async-handler";
import {
  assertClinicInScope,
  prismaScopeLookup,
  SANDBOX_HEADER,
  scopeOptions
} from "../../common/middleware/sandbox-scope";
import { createRequireStaffKey } from "../../common/middleware/staff-key";
import { SandboxBlockedError } from "../../modules/sandbox/sandbox.errors";
import { createRegistryRevoker } from "../../modules/sandbox/sandbox.wallet";
import { revokeTwinWalletObjects, wipeTwinRows } from "../../modules/sandbox/sandbox.wipe";
import {
  deleteClinicAndShell,
  deleteClinicMemberData
} from "../../modules/clinics/clinic-deletion";
import { config } from "../../config/env";
import { prisma } from "../../infrastructure/database/prisma-client";
import {
  CONTACT_PHONE_PATTERN,
  provisionClinicSchema
} from "../../modules/clinics/clinic-provisioning.schema";
import {
  createPasswordSetupLink,
  hashPassword,
  passwordSetupUrl,
  sendPasswordSetupEmail,
  verifyPassword
} from "../../modules/clinics/onboarding-credentials.service";
import {
  provisionClinic,
  toProvisionedSummary
} from "../../modules/clinics/clinic-provisioning.service";
import { programmeCentreIds, toPoints } from "../../modules/onboarding/runtime/points-unit";
import { tierLabelFor } from "../../modules/members/member-tier";
import {
  REAL_MEMBER,
  memberKindWhere,
  parseMemberKind,
  type MemberKind
} from "../../modules/members/test-member";
import { hasOwnLogo, usesBorrowedImages } from "../../modules/templates/own-logo";
import { refreshClinicCards } from "../../modules/wallet-refresh/clinic-card-refresh";
import {
  applePassTypeIdentifier,
  appleUpdatesRegisteredFor
} from "../../wallet/apple-updates-registered";
import { PrismaPassDeviceRepository } from "../../wallet/prisma-pass-device.repository";

export const adminClinicsRouter = Router();

const emptyWalletStatus = {
  google: "not_added",
  apple: "not_added"
} as const;

const walletProviderKey = (provider: WalletProviderType): keyof typeof emptyWalletStatus =>
  provider === WalletProviderType.GOOGLE ? "google" : "apple";

const providerStatus = (status: WalletSyncStatus) =>
  status === WalletSyncStatus.SYNCED
    ? "added"
    : status === WalletSyncStatus.FAILED
      ? "failed"
      : "not_added";

const toWalletStatus = (
  walletClasses: Array<{ provider: WalletProviderType; status: WalletSyncStatus }>
) =>
  walletClasses.reduce(
    (statuses, walletClass) => ({
      ...statuses,
      [walletProviderKey(walletClass.provider)]: providerStatus(walletClass.status)
    }),
    emptyWalletStatus
  );

const planQuota = (plan: string): number => {
  if (plan === "pro") return 30;
  if (plan === "medium") return 15;
  return 8;
};

const pointsRateFor = (milestoneRewards: unknown): number => {
  if (typeof milestoneRewards !== "object" || milestoneRewards === null) return 10;

  const rewards = milestoneRewards as { priceAmount?: unknown; pointsAwarded?: unknown };
  const priceAmount = typeof rewards.priceAmount === "number" ? rewards.priceAmount : 10;
  const pointsAwarded = typeof rewards.pointsAwarded === "number" ? rewards.pointsAwarded : 100;

  return priceAmount > 0 && pointsAwarded >= 0 ? pointsAwarded / priceAmount : 10;
};

/**
 * What a new password has to be (founders' E2E item 33). The same three rules are shown on the
 * password pages and checked live there, so the page never accepts what this refuses.
 */
export const newPasswordSchema = z
  .string()
  .min(8, "La contraseña debe tener al menos 8 caracteres")
  .max(128)
  .regex(/[A-Z]/, "La contraseña debe incluir una letra mayúscula")
  .regex(/[0-9]/, "La contraseña debe incluir un número");

const passwordSetupSchema = z
  .object({
    password: newPasswordSchema,
    confirmPassword: z.string().min(1, "Confirma tu contraseña")
  })
  .refine((value) => value.password === value.confirmPassword, {
    path: ["confirmPassword"],
    message: "Las contraseñas no coinciden"
  });

/**
 * For the routes that change a USER, not a clinic (the password change, the token password
 * setup). A twin has no users, so whoever such a request names is a real person, and a request
 * from a "Modo prueba" session must not touch them. Refused on the header's mere presence, any
 * value including empty (the safe direction), before anything is read or written. The frontend
 * refuses first; this is the backend's own lock.
 */
const refuseSandboxRequest = (req: Request): void => {
  if (req.header(SANDBOX_HEADER) !== undefined) throw new SandboxBlockedError();
};

const passwordChangeSchema = z
  .object({
    currentPassword: z.string().min(1, "Indica tu contraseña actual"),
    newPassword: newPasswordSchema,
    confirmPassword: z.string().min(1, "Confirma tu contraseña")
  })
  .refine((value) => value.newPassword === value.confirmPassword, {
    path: ["confirmPassword"],
    message: "Las contraseñas no coinciden"
  });

/**
 * The centre's own details and billing information, editable from Settings › Información del
 * centro. `name`, `addressLine` and `pincode` have existed since the centre was created and
 * cannot be emptied; the billing fields are optional, and an empty string clears one (null in
 * the database). `voonePlan` and `isActive` are handled by the same PATCH route separately and
 * are not part of this schema.
 */
const clinicDetailsSchema = z.object({
  name: z.string().trim().min(1, "El nombre del centro no puede quedar vacío.").optional(),
  addressLine: z
    .string()
    .trim()
    .min(1, "La dirección del centro no puede quedar vacía.")
    .optional(),
  pincode: z
    .string()
    .trim()
    .min(1, "El código postal del centro no puede quedar vacío.")
    .optional(),
  billingName: z.string().optional(),
  billingTaxId: z.string().optional(),
  billingEmail: z
    .union([z.literal(""), z.string().trim().email("El email de facturación no es válido.")])
    .optional(),
  billingAddressLine: z.string().optional(),
  billingPostalCode: z.string().optional(),
  contactPhone: z
    .union([
      z.literal(""),
      z.string().trim().regex(CONTACT_PHONE_PATTERN, "El teléfono del centro no es válido.")
    ])
    .optional(),
  contactEmail: z
    .union([z.literal(""), z.string().trim().email("El email del centro no es válido.")])
    .optional()
});

/** A billing field's new value: `undefined` leaves it untouched, an empty string clears it to null. */
const billingPatch = (value: string | undefined): string | null | undefined =>
  value === undefined ? undefined : value.trim() || null;

type AdminClinicSummaryUser = {
  id: string;
  name?: string | null;
  email: string;
  role: string;
  permissions: string[];
  hasPassword?: boolean;
  passwordHash?: string | null;
  onboardingPasswordGeneratedAt?: Date | null;
  onboardingCredentialsSentAt?: Date | null;
  passwordSetupTokens?: Array<{ id: string; expiresAt: Date }>;
};

type AdminClinicSummaryInput = Omit<
  Awaited<ReturnType<typeof listAdminClinics>>[number],
  "users"
> & {
  users: AdminClinicSummaryUser[];
};

const hasLiveProgram = (clinic: AdminClinicSummaryInput): boolean =>
  "onboardingPrograms" in clinic &&
  Array.isArray(clinic.onboardingPrograms) &&
  clinic.onboardingPrograms.some((program) => program.status === OnboardingProgramStatus.ACTIVO);

const treatmentSummaryFor = (clinic: AdminClinicSummaryInput) => {
  if (
    "catalogItems" in clinic &&
    Array.isArray(clinic.catalogItems) &&
    clinic.catalogItems.length > 0
  ) {
    const pointsRate = pointsRateFor(clinic.template?.milestoneRewards);

    return clinic.catalogItems
      .filter((item) => !item.isProduct)
      .map((item) => ({
        id: item.id,
        name: item.name,
        priceEuro: Math.round(item.priceCents / 100),
        points: Math.max(1, Math.round((item.priceCents / 100) * pointsRate))
      }));
  }

  return clinic.treatments.map((treatment) => ({
    id: treatment.id,
    name: treatment.name,
    priceEuro: treatment.priceEuro,
    points: treatment.pointsAllotted
  }));
};

type AdminClinicLastPayment = { paidAt: string; amountCents: number; currency: string };

/**
 * The newest ClinicPayment of each given clinic, in ONE query (distinct on clinicId, newest first),
 * keyed by clinic id. Clinics with no payment (sandbox twins included) are simply absent.
 */
const loadLastPayments = async (
  clinicIds: string[]
): Promise<Map<string, AdminClinicLastPayment>> => {
  if (clinicIds.length === 0) return new Map();

  const payments = await prisma.clinicPayment.findMany({
    where: { clinicId: { in: clinicIds } },
    orderBy: [{ clinicId: "asc" }, { paidAt: "desc" }],
    distinct: ["clinicId"],
    select: { clinicId: true, paidAt: true, amountPaidCents: true, currency: true }
  });

  return new Map(
    payments.map((payment) => [
      payment.clinicId,
      {
        paidAt: payment.paidAt.toISOString(),
        amountCents: payment.amountPaidCents,
        currency: payment.currency
      }
    ])
  );
};

const lastPaymentFor = async (clinicId: string): Promise<AdminClinicLastPayment | null> =>
  (await loadLastPayments([clinicId])).get(clinicId) ?? null;

const toAdminClinicSummary = (
  clinic: AdminClinicSummaryInput,
  lastPayment: AdminClinicLastPayment | null = null
) => ({
  id: clinic.id,
  slug: clinic.slug,
  name: clinic.name,
  addressLine: clinic.addressLine,
  pincode: clinic.pincode,
  isActive: clinic.isActive,
  privacyPolicyVersion: clinic.privacyPolicyVersion,
  voonePlan: clinic.voonePlan,
  // Billing details for invoicing the centre, straight from the Clinic row; null when unset.
  billingName: clinic.billingName ?? null,
  billingTaxId: clinic.billingTaxId ?? null,
  billingEmail: clinic.billingEmail ?? null,
  billingAddressLine: clinic.billingAddressLine ?? null,
  billingPostalCode: clinic.billingPostalCode ?? null,
  contactPhone: clinic.contactPhone ?? null,
  contactEmail: clinic.contactEmail ?? null,
  notificationsMonthlyQuota: clinic.notificationsMonthlyQuota,
  notificationsUsedThisMonth: clinic.notificationsUsedThisMonth,
  notificationsRemainingThisMonth: Math.max(
    0,
    clinic.notificationsMonthlyQuota - clinic.notificationsUsedThisMonth
  ),
  status: clinic.isActive && clinic.template && hasLiveProgram(clinic) ? "active" : "setup",
  members: clinic._count.members,
  templates: clinic.template ? 1 : 0,
  // True when the card shows no logo of the centre's own (none, the Voone default or a
  // borrowed image) or still carries a borrowed hero or dark-logo image, so staff can find
  // the clinics that still need one. A centre with no card has no logo either.
  // Newest paid invoice (IVA included), or null when the centre has never paid.
  lastPayment,
  usesDefaultLogo: clinic.template
    ? !hasOwnLogo(clinic.template, config.VOONE_DEFAULT_LOGO_URL) ||
      usesBorrowedImages(clinic.template)
    : true,
  treatments: treatmentSummaryFor(clinic),
  users: clinic.users.map((user) => ({
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    permissions: user.permissions,
    hasPassword: Boolean(user.passwordHash)
  })),
  onboardingCredentials: (() => {
    const owner = clinic.users.find((user) => user.role === "OWNER") ?? clinic.users[0];
    const setupToken = owner?.passwordSetupTokens?.[0];

    return owner
      ? {
          email: owner.email,
          setupUrl: setupToken ? passwordSetupUrl(setupToken.id) : null,
          setupTokenExpiresAt: setupToken?.expiresAt ?? null,
          generatedAt: owner.onboardingPasswordGeneratedAt,
          sentAt: owner.onboardingCredentialsSentAt,
          hasPassword: Boolean(owner.passwordHash)
        }
      : null;
  })(),
  template: clinic.template
    ? {
        id: clinic.template.id,
        programName: clinic.template.programName,
        presetId: clinic.template.presetId,
        hexBackgroundColor: clinic.template.hexBackgroundColor,
        logoUrl: clinic.template.logoUrl,
        heroImageUrl: clinic.template.heroImageUrl,
        websiteUrl: clinic.template.websiteUrl,
        appointmentUrl: clinic.template.appointmentUrl,
        appLinkText: clinic.template.appLinkText,
        appLinkDescription: clinic.template.appLinkDescription,
        pointsLabel: clinic.template.pointsLabel,
        tierLabel: clinic.template.tierLabel,
        benefitsText: clinic.template.benefitsText,
        infoText: clinic.template.infoText,
        tierRewards: clinic.template.tierRewards,
        milestoneRewards: clinic.template.milestoneRewards,
        status: clinic.template.status,
        walletStatus: toWalletStatus(clinic.template.walletClasses)
      }
    : null
});

const toAdminMemberSummary = (
  member: Awaited<ReturnType<typeof listAdminMembers>>[number],
  programmeCentres: ReadonlySet<string>,
  appleUpdatesRegistered: boolean | null
) => ({
  id: member.id,
  name: member.name,
  identity: member.phone ?? member.email ?? member.id,
  isTest: member.isTest,
  templateId: member.clinic.template?.id ?? "",
  templateName: member.clinic.template?.programName ?? member.clinic.name,
  // Points as the member and the dashboard see them: a programme centre keeps euros.
  points: programmeCentres.has(member.clinicId)
    ? toPoints(member.pointsBalance)
    : member.pointsBalance,
  moneySpent: 0,
  lastVisitedAt: null,
  tier: tierLabelFor(
    member.tier,
    member.clinic.template?.tierRewards,
    programmeCentres.has(member.clinicId)
  ),
  walletStatus: member.walletObjects.reduce(
    (statuses, walletObject) => ({
      ...statuses,
      [walletProviderKey(walletObject.provider)]:
        walletObject.status === WalletSyncStatus.SYNCED ? "added" : "failed"
    }),
    emptyWalletStatus
  ),
  // Whether a phone is registered to receive this member's Apple card updates; null when
  // there is no SYNCED Apple card or Apple is unavailable. Additive to walletStatus.
  appleUpdatesRegistered,
  history: []
});

const adminClinicsQuerySchema = z.object({
  q: z.string().trim().max(100).optional(),
  status: z.enum(["active", "setup"]).optional(),
  plan: z.enum(["starter", "medium", "pro"]).optional(),
  limit: z.coerce.number().int().positive().max(100).default(10),
  offset: z.coerce.number().int().nonnegative().default(0)
});

type AdminClinicsQuery = z.infer<typeof adminClinicsQuerySchema>;

const adminClinicsWhere = (query: AdminClinicsQuery): Prisma.ClinicWhereInput => {
  // A sandbox twin is never a centre in Voone's own list, whatever the filters.
  const clauses: Prisma.ClinicWhereInput[] = [{ isSandbox: false }];

  if (query.q) {
    clauses.push({
      OR: [
        { name: { contains: query.q, mode: "insensitive" } },
        { slug: { contains: query.q, mode: "insensitive" } },
        { addressLine: { contains: query.q, mode: "insensitive" } },
        { pincode: { contains: query.q, mode: "insensitive" } },
        { voonePlan: { contains: query.q, mode: "insensitive" } },
        { users: { some: { email: { contains: query.q, mode: "insensitive" } } } }
      ]
    });
  }

  if (query.plan) clauses.push({ voonePlan: query.plan });

  if (query.status === "active") {
    clauses.push({
      isActive: true,
      template: { isNot: null },
      onboardingPrograms: { some: { status: OnboardingProgramStatus.ACTIVO } }
    });
  }

  if (query.status === "setup") {
    clauses.push({
      OR: [
        { isActive: false },
        { template: null },
        { onboardingPrograms: { none: { status: OnboardingProgramStatus.ACTIVO } } }
      ]
    });
  }

  return { AND: clauses };
};

const listAdminClinics = (query: AdminClinicsQuery = { limit: 10, offset: 0 }) =>
  prisma.clinic.findMany({
    where: adminClinicsWhere(query),
    take: query.limit,
    skip: query.offset,
    include: {
      users: {
        orderBy: { createdAt: "asc" },
        include: {
          passwordSetupTokens: {
            where: { usedAt: null, expiresAt: { gt: new Date() } },
            orderBy: { createdAt: "desc" },
            take: 1
          }
        }
      },
      treatments: { orderBy: { createdAt: "asc" } },
      catalogItems: { orderBy: [{ position: "asc" }, { externalId: "asc" }] },
      template: { include: { walletClasses: true } },
      onboardingPrograms: {
        where: { status: OnboardingProgramStatus.ACTIVO },
        select: { id: true, status: true },
        take: 1
      },
      _count: { select: { members: { where: { erasedAt: null, ...REAL_MEMBER } } } }
    },
    orderBy: { createdAt: "desc" }
  });

const getAdminClinic = (clinicId: string) =>
  prisma.clinic.findUnique({
    where: { id: clinicId },
    include: {
      users: {
        orderBy: { createdAt: "asc" },
        include: {
          passwordSetupTokens: {
            where: { usedAt: null, expiresAt: { gt: new Date() } },
            orderBy: { createdAt: "desc" },
            take: 1
          }
        }
      },
      treatments: { orderBy: { createdAt: "asc" } },
      catalogItems: { orderBy: [{ position: "asc" }, { externalId: "asc" }] },
      template: { include: { walletClasses: true } },
      onboardingPrograms: {
        where: { status: OnboardingProgramStatus.ACTIVO },
        select: { id: true, status: true },
        take: 1
      },
      _count: { select: { members: { where: { erasedAt: null, ...REAL_MEMBER } } } }
    }
  });

const listAdminClinicsWithoutSetupTokens = (query: AdminClinicsQuery = { limit: 10, offset: 0 }) =>
  prisma.clinic.findMany({
    where: adminClinicsWhere(query),
    take: query.limit,
    skip: query.offset,
    include: {
      users: { orderBy: { createdAt: "asc" } },
      treatments: { orderBy: { createdAt: "asc" } },
      catalogItems: { orderBy: [{ position: "asc" }, { externalId: "asc" }] },
      template: { include: { walletClasses: true } },
      onboardingPrograms: {
        where: { status: OnboardingProgramStatus.ACTIVO },
        select: { id: true, status: true },
        take: 1
      },
      _count: { select: { members: { where: { erasedAt: null, ...REAL_MEMBER } } } }
    },
    orderBy: { createdAt: "desc" }
  });

const getAdminClinicWithoutSetupTokens = (clinicId: string) =>
  prisma.clinic.findUnique({
    where: { id: clinicId },
    include: {
      users: { orderBy: { createdAt: "asc" } },
      treatments: { orderBy: { createdAt: "asc" } },
      catalogItems: { orderBy: [{ position: "asc" }, { externalId: "asc" }] },
      template: { include: { walletClasses: true } },
      onboardingPrograms: {
        where: { status: OnboardingProgramStatus.ACTIVO },
        select: { id: true, status: true },
        take: 1
      },
      _count: { select: { members: { where: { erasedAt: null, ...REAL_MEMBER } } } }
    }
  });

const listAdminClinicsSafe = async (query: AdminClinicsQuery) => {
  try {
    return await listAdminClinics(query);
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error as { code?: string }).code === "P2021"
    ) {
      console.warn(
        "[admin] PasswordSetupToken table is missing; returning clinic details without setup links. Run the password setup migration."
      );

      return listAdminClinicsWithoutSetupTokens(query);
    }

    throw error;
  }
};

const getAdminClinicSafe = async (clinicId: string) => {
  try {
    return await getAdminClinic(clinicId);
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error as { code?: string }).code === "P2021"
    ) {
      console.warn(
        "[admin] PasswordSetupToken table is missing; returning clinic details without setup links. Run the password setup migration."
      );

      return getAdminClinicWithoutSetupTokens(clinicId);
    }

    throw error;
  }
};

/**
 * Test members are listed, tagged with isTest, so the admin sees who is a test account; `kind`
 * narrows the list to the real or the test ones. Their counts stay out of every figure.
 */
const listAdminMembers = (kind: MemberKind = "all") =>
  prisma.member.findMany({
    where: { erasedAt: null, clinic: { isSandbox: false }, ...memberKindWhere(kind) },
    include: {
      clinic: { include: { template: true } },
      walletObjects: true
    },
    orderBy: { createdAt: "desc" }
  });

adminClinicsRouter.get(
  "/admin/clinics",
  createRequireStaffKey(config.STAFF_API_KEY),
  asyncHandler(async (req, res) => {
    const parsed = adminClinicsQuerySchema.safeParse(req.query);

    if (!parsed.success) {
      throw new MembershipValidationError(
        parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")
      );
    }

    const clinics = await listAdminClinicsSafe(parsed.data);

    const lastPayments = await loadLastPayments(clinics.map((clinic) => clinic.id));

    res.json(
      clinics.map((clinic) => toAdminClinicSummary(clinic, lastPayments.get(clinic.id) ?? null))
    );
  })
);

adminClinicsRouter.post(
  "/auth/password",
  createRequireStaffKey(config.STAFF_API_KEY),
  asyncHandler(async (req, res) => {
    refuseSandboxRequest(req);

    const parsed = passwordChangeSchema.safeParse(req.body);

    if (!parsed.success) {
      const details = parsed.error.issues
        .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
        .join("; ");

      throw new MembershipValidationError(details);
    }

    const userId = req.header("x-voone-user-id") ?? "";

    if (!userId) {
      res.status(401).json({ message: "Authenticated user is required" });
      return;
    }

    const user = await prisma.user.findUnique({ where: { id: userId } });

    if (!user || !verifyPassword(parsed.data.currentPassword, user.passwordHash)) {
      res.status(401).json({ message: "La contraseña actual no es correcta" });
      return;
    }

    await prisma.user.update({
      where: { id: user.id },
      data: { passwordHash: hashPassword(parsed.data.newPassword) }
    });

    res.json({ status: "ok" });
  })
);

adminClinicsRouter.post(
  "/auth/credentials",
  createRequireStaffKey(config.STAFF_API_KEY),
  asyncHandler(async (req, res) => {
    const identifier =
      typeof req.body?.identifier === "string" ? req.body.identifier.trim().toLowerCase() : "";
    const password = typeof req.body?.password === "string" ? req.body.password : "";

    if (!identifier || !password) {
      res.status(401).json({ message: "Invalid credentials" });
      return;
    }

    const user = await prisma.user.findUnique({
      where: { email: identifier },
      include: { clinic: true }
    });

    if (!user || !verifyPassword(password, user.passwordHash)) {
      res.status(401).json({ message: "Invalid credentials" });
      return;
    }

    res.json({
      id: user.id,
      name: user.name ?? user.email,
      email: user.email,
      role: user.role.toLowerCase(),
      permissions: user.permissions,
      clinicId: user.clinicId ?? "",
      clinicSlug: user.clinic?.slug ?? ""
    });
  })
);

adminClinicsRouter.post(
  "/admin/clinics/:clinicId/credentials/share",
  createRequireStaffKey(config.STAFF_API_KEY),
  asyncHandler(async (req, res) => {
    const clinic = await prisma.clinic.findUnique({
      where: { id: req.params.clinicId },
      include: { users: { orderBy: { createdAt: "asc" } } }
    });

    if (!clinic) {
      res.status(404).json({ message: "Clinic not found" });
      return;
    }

    // Before the setup token is written and before any mail: a twin's owner is never contacted.
    if (clinic.isSandbox) throw new SandboxBlockedError();

    const owner = clinic.users.find((user) => user.role === "OWNER") ?? clinic.users[0];

    if (!owner) {
      res.status(422).json({ message: "Clinic has no owner email to share credentials with" });
      return;
    }

    const setupLink = await createPasswordSetupLink(prisma, owner.id);
    let sentAt: Date | null = null;
    let emailSent = false;

    try {
      await sendPasswordSetupEmail({
        to: owner.email,
        clinicName: clinic.name,
        setupUrl: setupLink.url
      });
      sentAt = new Date();
      emailSent = true;
    } catch (error) {
      console.error("[admin] password setup email could not be sent:", error);
    }

    const updated = await prisma.user.update({
      where: { id: owner.id },
      data: {
        onboardingPasswordGeneratedAt: new Date(),
        ...(sentAt ? { onboardingCredentialsSentAt: sentAt } : {})
      }
    });

    res.json({
      email: updated.email,
      setupUrl: setupLink.url,
      setupTokenExpiresAt: setupLink.expiresAt,
      generatedAt: updated.onboardingPasswordGeneratedAt,
      sentAt: updated.onboardingCredentialsSentAt,
      hasPassword: Boolean(updated.passwordHash),
      emailSent
    });
  })
);

adminClinicsRouter.get(
  "/auth/password-setup/:token",
  asyncHandler(async (req, res) => {
    const setupToken = await prisma.passwordSetupToken.findFirst({
      where: { id: req.params.token, usedAt: null, expiresAt: { gt: new Date() } },
      include: { user: { include: { clinic: true } } }
    });

    if (!setupToken) {
      res.status(404).json({
        code: "PASSWORD_SETUP_LINK_INVALID",
        message: "Este enlace no es válido o ha caducado. Pide uno nuevo al equipo de Voone."
      });
      return;
    }

    res.json({
      email: setupToken.user.email,
      clinicName: setupToken.user.clinic?.name ?? "Voone",
      expiresAt: setupToken.expiresAt,
      hasPassword: Boolean(setupToken.user.passwordHash)
    });
  })
);

adminClinicsRouter.post(
  "/auth/password-setup/:token",
  asyncHandler(async (req, res) => {
    refuseSandboxRequest(req);

    const parsed = passwordSetupSchema.safeParse(req.body);

    if (!parsed.success) {
      const details = parsed.error.issues
        .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
        .join("; ");

      throw new MembershipValidationError(details);
    }

    const setupToken = await prisma.passwordSetupToken.findFirst({
      where: { id: req.params.token, usedAt: null, expiresAt: { gt: new Date() } }
    });

    if (!setupToken) {
      res.status(404).json({
        code: "PASSWORD_SETUP_LINK_INVALID",
        message: "Este enlace no es válido o ha caducado. Pide uno nuevo al equipo de Voone."
      });
      return;
    }

    const now = new Date();

    await prisma.$transaction([
      prisma.user.update({
        where: { id: setupToken.userId },
        data: { passwordHash: hashPassword(parsed.data.password) }
      }),
      prisma.passwordSetupToken.update({
        where: { id: setupToken.id },
        data: { usedAt: now }
      }),
      prisma.passwordSetupToken.updateMany({
        where: { userId: setupToken.userId, usedAt: null },
        data: { usedAt: now }
      })
    ]);

    res.json({ status: "ok" });
  })
);

/**
 * What a draft centre needs before it can go live: the card, a live programme, a logo of its
 * own, and no image borrowed from another client. Shared by every route that can set
 * `isActive` to true, so none of them is a way around it.
 *
 * A card without the centre's own logo goes out under Voone's or, worse, another client's
 * branding, and members add it to their phones the day the centre goes live.
 */
const assertCanActivate = (clinic: AdminClinicSummaryInput): void => {
  const missing = [
    !clinic.template ? "la tarjeta" : null,
    !hasLiveProgram(clinic) ? "un programa activo" : null
  ].filter((item): item is string => item !== null);

  if (missing.length > 0) {
    throw new MembershipValidationError(`Falta ${missing.join(" y ")} para activar el centro.`);
  }

  if (clinic.template && !hasOwnLogo(clinic.template, config.VOONE_DEFAULT_LOGO_URL)) {
    throw new MembershipValidationError("Añade el logo propio del centro antes de activarlo.");
  }

  if (clinic.template && usesBorrowedImages(clinic.template)) {
    throw new MembershipValidationError(
      "Quita la imagen de ejemplo de la tarjeta o sustitúyela por la del centro antes de activarlo."
    );
  }
};

class HiddenClinic extends Error {}

const isSandboxClinic = async (clinicId: string): Promise<boolean> =>
  (await prismaScopeLookup(prisma).clinicById(clinicId))?.isSandbox ?? false;

/**
 * The sandbox scope check for the by-id admin routes, which serve two callers. A Voone admin
 * (`x-actor-role: voone_admin`, set by the admin portal's proxy) may look at any clinic,
 * a twin included, with no sandbox header: admins cannot enter a sandbox, so their requests
 * never carry one. Anyone else is a clinic's own session (Settings › Información del centro)
 * and follows the same rules as every clinic route: false means "answer as for an unknown
 * clinic", and a session that does not match the clinic is refused with a 403.
 */
const visibleToCaller = async (req: Request, clinicId: string): Promise<boolean> => {
  if (req.header("x-actor-role") === "voone_admin") return true;

  const clinic = await prismaScopeLookup(prisma).clinicById(clinicId);

  if (!clinic) return true;

  try {
    assertClinicInScope(
      req,
      clinic,
      scopeOptions({}, config.STAFF_API_KEY),
      () => new HiddenClinic()
    );

    return true;
  } catch (error) {
    if (error instanceof HiddenClinic) return false;

    throw error;
  }
};

adminClinicsRouter.patch(
  "/admin/clinics/:clinicId",
  createRequireStaffKey(config.STAFF_API_KEY),
  asyncHandler(async (req, res) => {
    const clinic = await prisma.clinic.findUnique({ where: { id: req.params.clinicId } });

    if (!clinic || !(await visibleToCaller(req, clinic.id))) {
      res.status(404).json({ message: "Clinic not found" });
      return;
    }

    // This route serves two callers: the centre's own self-service save (Settings › Información
    // del centro) and the Voone admin portal. The plan (and the notification quota it sets) and
    // the active flag are the admin's alone, so they only take effect when the admin portal's
    // proxy marks the request with `x-actor-role: voone_admin`; centre-info and billing fields
    // work either way. The header is not authentication: like the staff key it travels with, it
    // is only as trustworthy as the Next.js server that sets it, and the owner's proxy handler
    // never sends it. It exists so a missing whitelist on that side cannot be turned into a plan
    // or quota change (defence in depth). Fields sent without it are ignored and reported back
    // in `ignoredFields` rather than rejected, so a client bug is visible but never loses the
    // centre-info save that came with it.
    const isVooneAdmin = req.header("x-actor-role") === "voone_admin";
    const requestedPlan = typeof req.body?.voonePlan === "string" ? req.body.voonePlan : undefined;
    const requestedActive = typeof req.body?.isActive === "boolean" ? req.body.isActive : undefined;
    const voonePlan = isVooneAdmin ? requestedPlan : undefined;
    const isActive = isVooneAdmin ? requestedActive : undefined;

    // A twin is never live: code that checks only isActive (the dispatcher, automations, billing)
    // would treat it as a real centre. Refused whole, so no field sent alongside is saved.
    if (clinic.isSandbox && isActive === true) throw new SandboxBlockedError();
    const ignoredFields = isVooneAdmin
      ? []
      : [
          ...(req.body?.voonePlan !== undefined ? ["voonePlan"] : []),
          ...(req.body?.isActive !== undefined ? ["isActive"] : [])
        ];

    // The centre's own details and billing information, from Settings › Información del centro.
    // Unknown keys (voonePlan, isActive) are stripped by the schema and handled above.
    // A twin accepts a billing field as null too (a centre-info form may send them all, empty):
    // null clears, which is harmless there. A real clinic's body is parsed exactly as before.
    const detailsBody =
      clinic.isSandbox && req.body && typeof req.body === "object"
        ? Object.fromEntries(
            Object.entries(req.body as Record<string, unknown>).filter(
              ([key, value]) => !(key.startsWith("billing") && value === null)
            )
          )
        : (req.body ?? {});
    const details = clinicDetailsSchema.safeParse(detailsBody);

    if (!details.success) {
      throw new MembershipValidationError(
        details.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")
      );
    }

    // Billing details are what Voone invoices and what Stripe would receive; a twin has none.
    // Setting a NON-EMPTY value that differs from the current one is refused, whole, like the
    // activation above. Empty (a clear), absent and unchanged values pass, so a centre-info form
    // that always sends every field still saves on a twin. Covers both callers of this handler.
    if (
      clinic.isSandbox &&
      (
        [
          [details.data.billingName, clinic.billingName],
          [details.data.billingTaxId, clinic.billingTaxId],
          [details.data.billingEmail, clinic.billingEmail],
          [details.data.billingAddressLine, clinic.billingAddressLine],
          [details.data.billingPostalCode, clinic.billingPostalCode]
        ] as const
      ).some(([sent, current]) => {
        const value = billingPatch(sent);

        return value !== undefined && value !== null && value !== current;
      })
    ) {
      throw new SandboxBlockedError();
    }

    // Turning a draft on is an activation like POST .../activate, so it meets the same checks.
    // Turning a centre off, or setting a flag it already has, stays unrestricted.
    if (isActive === true && !clinic.isActive) {
      const detailed = await getAdminClinicSafe(clinic.id);

      if (detailed) assertCanActivate(detailed);
    }

    const notificationsMonthlyQuota = voonePlan ? planQuota(voonePlan) : undefined;
    const billingName = billingPatch(details.data.billingName);
    const billingTaxId = billingPatch(details.data.billingTaxId);
    const billingEmail = billingPatch(details.data.billingEmail);
    const billingAddressLine = billingPatch(details.data.billingAddressLine);
    const billingPostalCode = billingPatch(details.data.billingPostalCode);
    const contactPhone = billingPatch(details.data.contactPhone);
    const contactEmail = billingPatch(details.data.contactEmail);

    await prisma.clinic.update({
      where: { id: clinic.id },
      data: {
        ...(isActive !== undefined ? { isActive } : {}),
        ...(voonePlan ? { voonePlan, notificationsMonthlyQuota } : {}),
        ...(details.data.name !== undefined ? { name: details.data.name } : {}),
        ...(details.data.addressLine !== undefined
          ? { addressLine: details.data.addressLine }
          : {}),
        ...(details.data.pincode !== undefined ? { pincode: details.data.pincode } : {}),
        ...(billingName !== undefined ? { billingName } : {}),
        ...(billingTaxId !== undefined ? { billingTaxId } : {}),
        ...(billingEmail !== undefined ? { billingEmail } : {}),
        ...(billingAddressLine !== undefined ? { billingAddressLine } : {}),
        ...(billingPostalCode !== undefined ? { billingPostalCode } : {}),
        ...(contactPhone !== undefined ? { contactPhone } : {}),
        ...(contactEmail !== undefined ? { contactEmail } : {})
      }
    });

    // The clinic's name is on every card (Google's issuer, Apple's organization and description),
    // so a rename has to reach the cards members already hold, like a design change does. Not
    // awaited: a clinic with thousands of members must not hold the save.
    // The contact buttons are on every card too.
    if (
      (details.data.name !== undefined && details.data.name !== clinic.name) ||
      (contactPhone !== undefined && contactPhone !== clinic.contactPhone) ||
      (contactEmail !== undefined && contactEmail !== clinic.contactEmail)
    ) {
      void refreshClinicCards(clinic.id).catch(() => undefined);
    }

    const updated = await getAdminClinicSafe(clinic.id);

    res.json({
      ...(updated
        ? toAdminClinicSummary(updated, await lastPaymentFor(updated.id))
        : { status: "ok" }),
      ...(ignoredFields.length > 0 ? { ignoredFields } : {})
    });
  })
);

/**
 * Takes a draft centre live. The one moment onboarding ends: it needs the card and a live
 * programme, and from here the public sign-up page answers and the centre can operate.
 * Idempotent: activating an active centre is a no-op.
 */
adminClinicsRouter.post(
  "/admin/clinics/:clinicId/activate",
  createRequireStaffKey(config.STAFF_API_KEY),
  asyncHandler(async (req, res) => {
    const clinic = await getAdminClinicSafe(req.params.clinicId);

    if (!clinic) {
      res.status(404).json({ message: "Clinic not found" });
      return;
    }

    // A twin is never activated, even if something already marked it active.
    if (await isSandboxClinic(clinic.id)) throw new SandboxBlockedError();

    // Activating a centre that is already live is a no-op, whatever its card holds now.
    if (!clinic.isActive) {
      assertCanActivate(clinic);
      await prisma.clinic.update({ where: { id: clinic.id }, data: { isActive: true } });
    }

    const updated = await getAdminClinicSafe(clinic.id);

    res.json(
      updated ? toAdminClinicSummary(updated, await lastPaymentFor(updated.id)) : { status: "ok" }
    );
  })
);

adminClinicsRouter.delete(
  "/admin/clinics/:clinicId",
  createRequireStaffKey(config.STAFF_API_KEY),
  asyncHandler(async (req, res) => {
    const clinic = await prisma.clinic.findUnique({ where: { id: req.params.clinicId } });

    if (!clinic) {
      res.status(404).json({ message: "Clinic not found" });
      return;
    }

    // A twin goes only with its real clinic (below) or through the sandbox reset, never on its own.
    if (clinic.isSandbox) throw new SandboxBlockedError();

    // A real clinic may have a "Modo prueba" twin. It restricts this delete (Clinic.sandboxOfId), so
    // it goes first, whole: its wallet objects are revoked, its data wiped, then its own shell.
    const twin = await prisma.clinic.findUnique({
      where: { sandboxOfId: clinic.id },
      select: { id: true }
    });

    if (twin) {
      await revokeTwinWalletObjects(prisma, twin.id, createRegistryRevoker(prisma));
    }

    /**
     * Every table holding a non-cascading foreign key to Member or Clinic must be cleared
     * here, newest dependants first, or Postgres rejects the member/clinic delete with a
     * foreign key violation (P2003) and the admin panel sees a 500. The loyalty engine
     * tables (points ledger, visits, rewards, referrals) and notification deliveries were
     * added after this handler was written and are the reason deletes of any clinic with
     * real activity failed. The list itself lives in `clinic-deletion.ts`, shared with the
     * sandbox twin's wipe.
     *
     * The timeout is raised above Prisma's 5s default because these are fourteen
     * sequential round trips over tables a real clinic has filled — members, ledgers,
     * visits, rewards — and at ~600ms each the default is reached around the eighth
     * query, whereupon Prisma abandons the transaction mid-list (P2028) and the clinic
     * is left undeleted. Half a minute is minutes, not seconds, of deletes away from
     * being a problem worth a different design (bulk deletes); an admin removing a
     * centre is rare and is waiting on this one request either way.
     */
    await prisma.$transaction(
      async (tx) => {
        if (twin) {
          await wipeTwinRows(tx, twin.id);
          await deleteClinicAndShell(tx, twin.id);
        }

        await deleteClinicMemberData(tx, clinic.id);
        await deleteClinicAndShell(tx, clinic.id);
      },
      // The twin's deletes come on top of the clinic's own.
      { timeout: twin ? 60_000 : 30_000 }
    );

    res.status(204).send();
  })
);

adminClinicsRouter.get(
  "/admin/clinics/:clinicId",
  createRequireStaffKey(config.STAFF_API_KEY),
  asyncHandler(async (req, res) => {
    const clinic = await getAdminClinicSafe(req.params.clinicId);

    if (!clinic || !(await visibleToCaller(req, req.params.clinicId))) {
      res.status(404).json({ message: "Clinic not found" });
      return;
    }

    res.json(toAdminClinicSummary(clinic, await lastPaymentFor(clinic.id)));
  })
);

adminClinicsRouter.get(
  "/admin/members",
  createRequireStaffKey(config.STAFF_API_KEY),
  asyncHandler(async (req, res) => {
    const members = await listAdminMembers(parseMemberKind(req.query.kind, "all"));

    const programmeCentres = await programmeCentreIds(
      prisma,
      members.map((member) => member.clinicId)
    );

    const appleUpdates = await appleUpdatesRegisteredFor(
      new PrismaPassDeviceRepository(prisma),
      applePassTypeIdentifier(),
      members
    );

    res.json(
      members.map((member) =>
        toAdminMemberSummary(member, programmeCentres, appleUpdates.get(member.id) ?? null)
      )
    );
  })
);

/**
 * Onboards a clinic.
 *
 * Gated by the staff key, which proves a request came from the Voone app rather than the
 * open internet. It does NOT prove the caller is an administrator: that check lives in the
 * frontend's route handler, which requires a voone_admin session before calling this.
 *
 * Worth being explicit that this is the same key the dashboard uses for ordinary member
 * entry, so anything holding it can create a clinic. Separating an admin credential from a
 * staff one is the next step; a second key is only worth adding once there is a second
 * kind of holder.
 */
adminClinicsRouter.post(
  "/admin/clinics",
  createRequireStaffKey(config.STAFF_API_KEY),
  asyncHandler(async (req, res) => {
    const parsed = provisionClinicSchema.safeParse(req.body);

    if (!parsed.success) {
      const details = parsed.error.issues
        .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
        .join("; ");

      throw new MembershipValidationError(details);
    }

    const provisioned = await provisionClinic(prisma, parsed.data);
    const summary = toProvisionedSummary(provisioned);

    if (parsed.data.ownerEmail) {
      const owner = await prisma.user.findUnique({ where: { email: parsed.data.ownerEmail } });

      if (owner) {
        const setupLink = await createPasswordSetupLink(prisma, owner.id);
        await prisma.user.update({
          where: { id: owner.id },
          data: { onboardingPasswordGeneratedAt: new Date() }
        });

        res.status(201).json({
          ...summary,
          onboardingCredentials: {
            email: owner.email,
            setupUrl: setupLink.url,
            setupTokenExpiresAt: setupLink.expiresAt,
            hasPassword: Boolean(owner.passwordHash)
          }
        });
        return;
      }
    }

    res.status(201).json(summary);
  })
);
