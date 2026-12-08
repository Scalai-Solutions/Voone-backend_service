import type { Clinic, ClinicTemplate, PrismaClient } from "@prisma/client";

import { ClinicNotFoundError } from "../../common/errors/membership.errors";
import { clinicSlugSchema } from "../members/membership.schema";
import { z } from "zod";

export type ClinicWithTemplate = Clinic & { template: ClinicTemplate | null };

/** Appearance and copy the public sign-up page renders itself with. */
export interface PublicClinicTemplate {
  programName: string;
  hexBackgroundColor: string;
  logoUrl: string | null;
  heroImageUrl: string | null;
  pointsLabel: string;
  tierLabel: string;
  benefitsText: string;
  infoText: string;
}

export interface PublicClinic {
  slug: string;
  name: string;
  privacyPolicyVersion: string;
  template: PublicClinicTemplate;
}

const clinicPublicKeySchema = z.union([z.string().uuid(), clinicSlugSchema]);

/** Which column a key addresses: new posters carry the UUID, older links the slug. */
const clinicWhere = (key: string): { id: string } | { slug: string } | null => {
  const parsed = clinicPublicKeySchema.safeParse(key);

  if (!parsed.success) return null;

  return parsed.data.includes("-") && z.string().uuid().safeParse(parsed.data).success
    ? { id: parsed.data }
    : { slug: parsed.data };
};

const findClinicByKey = async (
  db: PrismaClient,
  key: string
): Promise<ClinicWithTemplate | null> => {
  const where = clinicWhere(key);

  // Validating first keeps junk out of the query entirely.
  if (!where) return null;

  return db.clinic.findUnique({ where, include: { template: true } });
};

/**
 * Resolves the public key from a QR poster, or throws a 404. PUBLIC callers only: the sign-up
 * page, the club page and the public sign-up itself.
 *
 * New QR posters carry the opaque clinic UUID, while older links may still carry the
 * human slug. A malformed key, an unseeded key, an inactive clinic and a sandbox twin are all
 * the same 404: the response must not confirm that a clinic ever existed, and a twin is never
 * public, even if something marks it active.
 *
 * The template is included rather than fetched separately because every caller needs it —
 * the page for its branding, the sign-up for the privacy notice version.
 */
export const findClinicBySlug = async (
  db: PrismaClient,
  publicKey: string
): Promise<ClinicWithTemplate> => {
  const clinic = await findClinicByKey(db, publicKey);

  if (!clinic || !clinic.isActive || clinic.isSandbox) {
    throw new ClinicNotFoundError(publicKey);
  }

  return clinic;
};

/**
 * The staff routes' resolver: the same keys and the same 404, except that a sandbox twin
 * resolves whether or not it is active (a twin is inactive by design, so the public resolver
 * and the dispatcher never see it). A real clinic that is inactive is still refused.
 *
 * Resolving a twin here is safe only because the sandbox scope middleware runs first and has
 * already refused any request that is not a sandbox session of that twin.
 */
export const findClinicForStaff = async (
  db: PrismaClient,
  key: string
): Promise<ClinicWithTemplate> => {
  const clinic = await findClinicByKey(db, key);

  if (!clinic || (!clinic.isActive && !clinic.isSandbox)) {
    throw new ClinicNotFoundError(key);
  }

  return clinic;
};

/** What the scope check needs about the clinic a key addresses, or null for an unknown key. */
export const findClinicScope = async (
  db: PrismaClient,
  key: string
): Promise<{ id: string; isActive: boolean; isSandbox: boolean } | null> => {
  const where = clinicWhere(key);

  if (!where) return null;

  return db.clinic.findUnique({
    where,
    select: { id: true, isActive: true, isSandbox: true }
  });
};

/**
 * Projects field by field rather than spreading, so a column added later — a billing
 * reference, an owner's email — cannot leak into a public response by default.
 *
 * Takes the template separately so the caller has to prove it exists: a clinic with no
 * template cannot render a branded page, and an unbranded one is worse than an honest 404.
 * Template status is deliberately ignored — it tracks wallet provisioning, not whether the
 * clinic may take sign-ups.
 */
export const toPublicClinic = (clinic: Clinic, template: ClinicTemplate): PublicClinic => ({
  slug: clinic.slug,
  name: clinic.name,
  privacyPolicyVersion: clinic.privacyPolicyVersion,
  template: {
    programName: template.programName,
    hexBackgroundColor: template.hexBackgroundColor,
    logoUrl: template.logoUrl,
    heroImageUrl: template.heroImageUrl,
    pointsLabel: template.pointsLabel,
    tierLabel: template.tierLabel,
    benefitsText: template.benefitsText,
    infoText: template.infoText
  }
});
