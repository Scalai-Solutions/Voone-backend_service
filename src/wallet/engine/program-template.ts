import { cardButtonSchema } from "./loyalty-card";
import type { ClinicTemplateWithRelations } from "../../modules/templates/templates.repository";
import type { ProgramTemplate } from "./wallet-pass-provider.interface";

/** The part of a clinic template a provider's class is built from. */
export type TemplateForProgram = Pick<
  ClinicTemplateWithRelations,
  | "id"
  | "programName"
  | "hexBackgroundColor"
  | "logoUrl"
  | "logoOnDarkUrl"
  | "heroImageUrl"
  | "websiteUrl"
  | "appointmentUrl"
  | "appLinkText"
  | "appLinkDescription"
  | "pointsLabel"
  | "tierLabel"
  | "benefitsText"
  | "infoText"
> & {
  /** The stored JSON list of further buttons; absent on older fixtures. */
  extraButtons?: unknown;
  /** `onboardingPrograms` is the clinic's live programme, if any: at most one row, id only. */
  clinic: ClinicContact & {
    name: string;
    slug?: string | null;
    onboardingPrograms?: Array<unknown>;
  };
};

type ClinicContact = { contactPhone?: string | null; contactEmail?: string | null };

/** The stored extra buttons, keeping only the well-formed ones so a bad row cannot break a sync. */
export const extraButtonsOf = (value: unknown) =>
  (Array.isArray(value) ? value : []).flatMap((item) => {
    const parsed = cardButtonSchema.safeParse(item);

    return parsed.success ? [parsed.data] : [];
  });

/**
 * The centre's phone and email as tappable buttons: every wallet renders a button as a link, so
 * tel: and mailto: work on both without provider code. Kept as `call` and `message` rather than
 * appended to the clinic's own buttons, because the pass puts them after the messages.
 */
export const contactOf = (clinic: ClinicContact) => {
  const digits = clinic.contactPhone?.replace(/[^\d+]/g, "");
  const call = digits ? { label: "Llamar al centro", url: `tel:${digits}` } : undefined;
  const message = clinic.contactEmail
    ? { label: "Escribir al centro", url: `mailto:${clinic.contactEmail}` }
    : undefined;

  return {
    ...(call && cardButtonSchema.safeParse(call).success ? { call } : {}),
    ...(message && cardButtonSchema.safeParse(message).success ? { message } : {})
  };
};

/**
 * The link to the clinic's rewards catalogue, which is its public club page. Undefined unless the
 * clinic has a live programme, a slug and a base URL: that page answers 404 for any other clinic,
 * and a broken link on a card is worse than none.
 */
export const catalogueUrlFor = (
  baseUrl: string | undefined,
  slug: string | null | undefined,
  hasLiveProgramme: boolean
): string | undefined => {
  const base = baseUrl?.trim().replace(/\/+$/, "");

  return hasLiveProgramme && base && slug ? `${base}/club/${encodeURIComponent(slug)}` : undefined;
};

/** A clinic template as the provider-neutral programme the wallets provision and refresh. */
export const programTemplateFor = (
  template: TemplateForProgram,
  /** The public site's origin, for the catalogue link. Without it the card simply has none. */
  clubBaseUrl?: string
): ProgramTemplate => ({
  templateId: template.id,
  clinicName: template.clinic.name,
  tierBenefitsFromProgramme: (template.clinic.onboardingPrograms?.length ?? 0) > 0,
  template: {
    programName: template.programName,
    backgroundColor: template.hexBackgroundColor,
    logoUrl: template.logoUrl ?? undefined,
    logoOnDarkUrl: template.logoOnDarkUrl ?? undefined,
    heroImageUrl: template.heroImageUrl ?? undefined,
    websiteUrl: template.websiteUrl ?? undefined,
    appointmentUrl: template.appointmentUrl ?? undefined,
    appLinkText: template.appLinkText ?? undefined,
    appLinkDescription: template.appLinkDescription ?? undefined,
    extraButtons: extraButtonsOf(template.extraButtons),
    contact: contactOf(template.clinic),
    catalogueUrl: catalogueUrlFor(
      clubBaseUrl,
      template.clinic.slug,
      (template.clinic.onboardingPrograms?.length ?? 0) > 0
    ),
    pointsLabel: template.pointsLabel,
    tierLabel: template.tierLabel,
    benefitsText: template.benefitsText,
    infoText: template.infoText
  }
});
