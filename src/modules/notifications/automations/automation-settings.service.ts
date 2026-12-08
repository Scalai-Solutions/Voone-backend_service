import {
  AutomationEvent,
  Prisma,
  type ClinicAutomation,
  type ClinicNotificationSettings,
  ClinicNotifyOnCredit,
  type PrismaClient
} from "@prisma/client";

import { config } from "../../../config/env";
import { CARD_MESSAGE_MAX_LENGTH } from "../../../wallet/engine/card-message";
import { feedbackLink, newFeedbackToken } from "../../review-feedback/review-feedback";
import { NotificationValidationError } from "../notification.errors";
import type { NotificationSettingsPatch } from "../notifications.schema";
import { renderTemplate, templateVariables, unknownVariables } from "../template";
import {
  AUTOMATION_CATALOG,
  FEEDBACK_LINK_VARIABLE,
  allowedVariables,
  automationDefinition,
  isValidTiming,
  resolveTiming,
  type AutomationDefinition,
  type AutomationTiming
} from "./catalog";

/**
 * What a new clinic starts with. In code, not the column default, so changing it needs no
 * migration; the schema's @default only covers rows created outside these services.
 */
export const NEW_CLINIC_SETTINGS = { notifyOnCredit: ClinicNotifyOnCredit.ALWAYS };

export interface AutomationSetting {
  enabled: boolean;
  header: string;
  body: string;
  notify: boolean;
  /** Resolved thresholds: every field the catalog declares for the event, never missing. */
  timing: AutomationTiming;
}

export type AutomationSettingsMap = Record<AutomationEvent, AutomationSetting>;

export interface ClinicNotificationSettingsView {
  notifyOnCredit: ClinicNotificationSettings["notifyOnCredit"];
  marketingEnabled: boolean;
  googleReviewUrl: string | null;
  /** Review requests link to the rating page instead of straight to Google. Off by default. */
  ratingPageEnabled: boolean;
  /** With the rating page on, ask after every this-many visits until the member rates. */
  ratingEveryVisits: number;
  /** The clinic's own form that 1-3 star ratings are sent on to. */
  googleFormUrl: string | null;
  automations: AutomationSettingsMap;
  /** Flat birthday and bonoReminder fields, kept so a client from before the automation catalog
   *  still reads and renders the settings. New clients use `automations`. */
  birthdayEnabled: boolean;
  birthdayHeader: string;
  birthdayBody: string;
  birthdayNotify: boolean;
  bonoReminderEnabled: boolean;
  bonoReminderHeader: string;
  bonoReminderBody: string;
  bonoReminderNotify: boolean;
}

/** Stored rows over the catalog defaults: a clinic that never edited an event reads its defaults. */
export const resolveAutomations = (
  /** `timing` may be left out of a select that only needs the switch and copy. */
  rows: ReadonlyArray<
    Pick<ClinicAutomation, "event" | "enabled" | "header" | "body" | "notify"> &
      Partial<Pick<ClinicAutomation, "timing">>
  >
): AutomationSettingsMap => {
  const stored = new Map(rows.map((row) => [row.event, row]));

  return Object.fromEntries(
    AUTOMATION_CATALOG.map((definition) => {
      const row = stored.get(definition.event);

      return [
        definition.event,
        row
          ? {
              enabled: row.enabled,
              header: row.header,
              body: row.body,
              notify: row.notify,
              timing: resolveTiming(definition, row.timing)
            }
          : { ...definition.defaults, timing: resolveTiming(definition, null) }
      ];
    })
  ) as AutomationSettingsMap;
};

export const toSettingsView = (
  settings: ClinicNotificationSettings,
  rows: ReadonlyArray<ClinicAutomation>
): ClinicNotificationSettingsView => {
  const automations = resolveAutomations(rows);

  return {
    notifyOnCredit: settings.notifyOnCredit,
    marketingEnabled: settings.marketingEnabled,
    googleReviewUrl: settings.googleReviewUrl,
    ratingPageEnabled: settings.ratingPageEnabled,
    ratingEveryVisits: settings.ratingEveryVisits,
    googleFormUrl: settings.googleFormUrl,
    automations,
    birthdayEnabled: automations.BIRTHDAY.enabled,
    birthdayHeader: automations.BIRTHDAY.header,
    birthdayBody: automations.BIRTHDAY.body,
    birthdayNotify: automations.BIRTHDAY.notify,
    bonoReminderEnabled: automations.BONO_INACTIVE.enabled,
    bonoReminderHeader: automations.BONO_INACTIVE.header,
    bonoReminderBody: automations.BONO_INACTIVE.body,
    bonoReminderNotify: automations.BONO_INACTIVE.notify
  };
};

/** Reads and writes a clinic's notification settings and automation copy. */
export class AutomationSettingsService {
  constructor(private readonly prisma: PrismaClient) {}

  async get(clinicId: string): Promise<ClinicNotificationSettingsView> {
    const [settings, rows] = await Promise.all([
      this.settingsRow(clinicId),
      this.prisma.clinicAutomation.findMany({ where: { clinicId } })
    ]);

    return toSettingsView(settings, rows);
  }

  /**
   * Applies a partial update. Only the fields sent change, so a screen that does not know a
   * field can never overwrite it. Rejects copy that uses a {variable} the event does not
   * provide, and refuses to switch an event on while the clinic setting it needs is empty.
   */
  async patch(
    clinicId: string,
    patch: NotificationSettingsPatch
  ): Promise<ClinicNotificationSettingsView> {
    const current = await this.get(clinicId);
    const { automations, ...clinicFields } = patch;
    const merged = { ...current, ...stripUndefined(clinicFields) };

    for (const [event, change] of Object.entries(automations ?? {})) {
      const definition = automationDefinition(event as AutomationEvent);
      const { timing, ...copy } = change ?? {};
      const previous = current.automations[definition.event];
      const next = {
        ...previous,
        ...stripUndefined(copy),
        timing: { ...previous.timing, ...checkedTiming(definition, timing ?? {}) }
      };

      // `merged` already holds this patch's clinic fields, so switching the rating page on and
      // using its {feedback_link} in the same request is accepted.
      const allowed = allowedVariables(definition, merged.ratingPageEnabled);

      for (const field of ["header", "body"] as const) {
        const unknown = unknownVariables(next[field], allowed);

        if (unknown.length > 0) {
          throw new NotificationValidationError(
            `${definition.label}: variable no disponible: ${unknown.map((name) => `{${name}}`).join(", ")}`
          );
        }
      }

      merged.automations = { ...merged.automations, [definition.event]: next };
    }

    // Checked against the merged result so clearing a link while its event is on is refused too.
    for (const definition of AUTOMATION_CATALOG) {
      if (
        definition.requires &&
        merged.automations[definition.event].enabled &&
        !merged[definition.requires]
      ) {
        throw new NotificationValidationError(
          `${definition.label}: completa ${definition.requires === "googleReviewUrl" ? "el enlace de reseñas de Google" : "la recompensa por referido"} para activarla`
        );
      }
    }

    // Only a save that touches the rating page or the review copy is held to its rules, so an
    // unrelated save (the marketing switch, another event's copy) is never refused over them.
    if (touchesRatingPage(patch)) await this.checkRatingPage(clinicId, merged);

    const switchedOn = merged.ratingPageEnabled && !current.ratingPageEnabled;
    const clinicWrites = {
      ...stripUndefined(clinicFields),
      ...(switchedOn ? { ratingPageEnabledAt: new Date() } : {})
    };

    await this.prisma.$transaction([
      this.prisma.clinicNotificationSettings.upsert({
        where: { clinicId },
        create: { clinicId, ...NEW_CLINIC_SETTINGS, ...clinicWrites },
        update: clinicWrites
      }),
      ...Object.keys(automations ?? {}).map((event) => {
        const value = merged.automations[event as AutomationEvent];

        const row = {
          ...value,
          timing:
            Object.keys(value.timing).length > 0
              ? (value.timing as Prisma.InputJsonObject)
              : Prisma.DbNull
        };

        return this.prisma.clinicAutomation.upsert({
          where: { clinicId_event: { clinicId, event: event as AutomationEvent } },
          create: { clinicId, event: event as AutomationEvent, ...row },
          update: row
        });
      })
    ]);

    return this.get(clinicId);
  }

  /**
   * The rating page's rules, checked on the merged result like `requires`, so no order of
   * partial saves can leave a clinic sending a message without its link. A clinic that never
   * switches the page on never meets them: until now {feedback_link} was refused, so no saved
   * copy holds it.
   */
  private async checkRatingPage(
    clinicId: string,
    merged: ClinicNotificationSettingsView
  ): Promise<void> {
    const { label } = automationDefinition(AutomationEvent.REVIEW_REQUEST);
    const review = merged.automations.REVIEW_REQUEST;
    const inBody = templateVariables(review.body).includes(FEEDBACK_LINK_VARIABLE);
    const inHeader = templateVariables(review.header).includes(FEEDBACK_LINK_VARIABLE);

    if (!merged.ratingPageEnabled) {
      if (inBody || inHeader) {
        throw new NotificationValidationError(
          `${label}: {${FEEDBACK_LINK_VARIABLE}} solo funciona con la página de valoración activada`
        );
      }

      return;
    }

    if (!merged.googleFormUrl) {
      throw new NotificationValidationError(
        `${label}: completa el enlace del formulario para usar la página de valoración`
      );
    }
    if (!inBody) {
      throw new NotificationValidationError(
        `${label}: el mensaje debe incluir {${FEEDBACK_LINK_VARIABLE}} para enviar la página de valoración`
      );
    }

    const clinic = await this.prisma.clinic.findUnique({
      where: { id: clinicId },
      select: { name: true }
    });
    const overflow = appleOverflow(review, {
      first_name: SAMPLE_FIRST_NAME,
      clinic_name: clinic?.name ?? "",
      google_maps_link: merged.googleReviewUrl ?? "",
      [FEEDBACK_LINK_VARIABLE]: feedbackLink(config.FRONTEND_URL, newFeedbackToken())
    });

    if (overflow > 0) {
      throw new NotificationValidationError(
        `${label}: acorta el mensaje unos ${overflow} caracteres para que el enlace se vea entero en Apple Wallet`
      );
    }
  }

  private settingsRow(clinicId: string) {
    return this.prisma.clinicNotificationSettings.upsert({
      where: { clinicId },
      create: { clinicId, ...NEW_CLINIC_SETTINGS },
      update: {}
    });
  }
}

/**
 * Whether a save changes anything the rating page's rules look at. The Google link is one: the
 * copy can carry it, so a longer link can push the rating link past Apple's cap.
 */
const touchesRatingPage = (patch: NotificationSettingsPatch): boolean =>
  patch.ratingPageEnabled !== undefined ||
  patch.googleReviewUrl !== undefined ||
  patch.ratingEveryVisits !== undefined ||
  patch.googleFormUrl !== undefined ||
  patch.automations?.REVIEW_REQUEST !== undefined;

/**
 * A first name longer than nearly any (only the first word of the name is used), to measure the
 * message before anyone receives it.
 */
const SAMPLE_FIRST_NAME = "x".repeat(15);

/** The longest date Apple's card line can start with. */
const SAMPLE_CARD_DATE = "30 sep";

/**
 * How many characters the longest likely Apple line ("<date> · <header>: <body>", see
 * wallet/engine/card-message.ts) runs past the card's cap. The rating link ends the body, so a
 * cut there would leave an iPhone customer without it.
 */
const appleOverflow = (
  copy: { header: string; body: string },
  values: Record<string, string>
): number =>
  `${SAMPLE_CARD_DATE} · ${renderTemplate(copy.header, values)}: ${renderTemplate(copy.body, values)}`
    .length - CARD_MESSAGE_MAX_LENGTH;

/** The sent thresholds, refused if the event does not have the field or the value is out of range. */
const checkedTiming = (
  definition: AutomationDefinition,
  timing: Partial<Record<string, number>>
): AutomationTiming => {
  const checked: AutomationTiming = {};

  for (const [key, value] of Object.entries(timing)) {
    if (value === undefined) continue;

    const field = definition.timing?.find((candidate) => candidate.key === key);

    if (!field) {
      throw new NotificationValidationError(`${definition.label}: no admite el plazo ${key}`);
    }
    if (!isValidTiming(field, value)) {
      throw new NotificationValidationError(
        `${definition.label}: «${field.label}» debe ser un número entero entre ${field.min} y ${field.max}`
      );
    }

    checked[field.key] = value;
  }

  return checked;
};

const stripUndefined = <T extends object>(value: T): Partial<T> =>
  Object.fromEntries(
    Object.entries(value).filter(([, entry]) => entry !== undefined)
  ) as Partial<T>;
