import { AutomationEvent } from "@prisma/client";
import { z } from "zod";

import { memberSexSchema } from "../members/membership.schema";
import { reviewRatingPage } from "./automations/catalog";
import { MANUAL_VARIABLES, unknownVariables } from "./template";

const RATING_EVERY_VISITS = reviewRatingPage().everyVisits;
const RATING_EVERY_VISITS_MESSAGE = `Elige un número de visitas entre ${RATING_EVERY_VISITS.min} y ${RATING_EVERY_VISITS.max}`;

const httpsUrl = z
  .string()
  .url()
  .refine((value) => value.startsWith("https://"), {
    message: "URL must use https"
  });

/** Refuses a {variable} a hand-written message cannot fill in, so a typo never reaches a phone. */
const usesOnlyManualVariables = (text: string): boolean =>
  unknownVariables(text, MANUAL_VARIABLES).length === 0;

const VARIABLE_MESSAGE = "Solo puedes usar la variable {first_name} en un mensaje manual.";

export const notificationMessageSchema = z.object({
  header: z
    .string()
    .trim()
    .min(1)
    .max(60)
    .refine(usesOnlyManualVariables, { message: VARIABLE_MESSAGE }),
  body: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .refine(usesOnlyManualVariables, { message: VARIABLE_MESSAGE }),
  actionUrl: httpsUrl.optional(),
  notify: z.boolean(),
  scheduledAt: z.coerce.date().optional()
});

const age = z.number().int().min(0).max(120);

export const notificationSegmentSchema = z
  .object({
    tier: z.string().trim().min(1).max(80).optional(),
    inactiveDays: z.number().int().positive().max(3650).optional(),
    lastVisitBefore: z.coerce.date().optional(),
    categoryNotVisited: z.string().trim().min(1).max(120).optional(),
    /** The auto-created segment: members holding a bono with sessions left. */
    activeBono: z.boolean().optional(),
    /** As the member declared it at sign-up. */
    sex: memberSexSchema.optional(),
    /** Inclusive, in whole years on today's Madrid date. Members with no birth data never match. */
    ageMin: age.optional(),
    ageMax: age.optional(),
    /** 1-12. Members with only a birth year never match. */
    birthMonth: z.number().int().min(1).max(12).optional(),
    /** Signed up on or after this date. */
    joinedAfter: z.coerce.date().optional(),
    /**
     * Only the clinic's test members: a way to try a message without reaching a client. Needs no
     * slot of the clinic's broadcast limit, never counts towards its monthly sends, and is 0 in
     * any member figure (a test member is never counted).
     */
    testOnly: z.boolean().optional()
  })
  .refine(
    (segment) =>
      segment.ageMin === undefined ||
      segment.ageMax === undefined ||
      segment.ageMin <= segment.ageMax,
    { message: "La edad mínima no puede ser mayor que la máxima", path: ["ageMax"] }
  );

export const segmentNotificationSchema = notificationMessageSchema.extend({
  segment: notificationSegmentSchema
});

/** A saved audience (the Audiencias tab): a name plus the same criteria a segment send accepts. */
export const audienceCreateSchema = z.object({
  name: z.string().trim().min(1).max(80),
  criteria: notificationSegmentSchema
});

export const notificationListQuerySchema = z.object({
  status: z.string().trim().min(1).optional(),
  type: z.string().trim().min(1).optional(),
  cursor: z.string().trim().min(1).optional()
});

/** The Opiniones list's paging: the id of the last row already shown. */
export const reviewFeedbackListQuerySchema = z.object({
  cursor: z.string().uuid().optional()
});

const automationPatchSchema = z
  .object({
    enabled: z.boolean(),
    header: z.string().trim().min(1).max(60),
    body: z.string().trim().min(1).max(500),
    notify: z.boolean(),
    /** Per-event thresholds; which keys an event accepts, and their ranges, come from the catalog. */
    timing: z
      .object({
        inactiveDays: z.number().int(),
        minVisits: z.number().int(),
        activeDays: z.number().int()
      })
      .partial()
      .strict()
  })
  .partial()
  .strict();

/**
 * A partial update: every field is optional, so a screen sends only what it changed and can
 * never overwrite what it does not know about. Per-event copy lives under `automations`.
 */
export const notificationSettingsPatchSchema = z
  .object({
    notifyOnCredit: z.enum(["NEVER", "MILESTONE_AND_TIER", "ALWAYS"]),
    marketingEnabled: z.boolean(),
    googleReviewUrl: httpsUrl.max(500).nullable(),
    /** The opt-in rating page of the review request; its rules are checked on save. */
    ratingPageEnabled: z.boolean(),
    ratingEveryVisits: z
      .number()
      .int()
      .min(RATING_EVERY_VISITS.min, RATING_EVERY_VISITS_MESSAGE)
      .max(RATING_EVERY_VISITS.max, RATING_EVERY_VISITS_MESSAGE),
    googleFormUrl: httpsUrl.max(500).nullable(),
    automations: z.partialRecord(z.enum(AutomationEvent), automationPatchSchema)
  })
  .partial()
  .strict();

/** The full-object body older clients PUT (before the automation catalog). */
export const legacyNotificationSettingsSchema = z.object({
  notifyOnCredit: z.enum(["NEVER", "MILESTONE_AND_TIER", "ALWAYS"]),
  marketingEnabled: z.boolean(),
  birthdayEnabled: z.boolean(),
  birthdayHeader: z.string().trim().min(1).max(60),
  birthdayBody: z.string().trim().min(1).max(500),
  birthdayNotify: z.boolean(),
  bonoReminderEnabled: z.boolean(),
  bonoReminderHeader: z.string().trim().min(1).max(60),
  bonoReminderBody: z.string().trim().min(1).max(500),
  bonoReminderNotify: z.boolean()
});

export const legacySettingsToPatch = (
  input: z.infer<typeof legacyNotificationSettingsSchema>
): NotificationSettingsPatch => ({
  notifyOnCredit: input.notifyOnCredit,
  marketingEnabled: input.marketingEnabled,
  automations: {
    BIRTHDAY: {
      enabled: input.birthdayEnabled,
      header: input.birthdayHeader,
      body: input.birthdayBody,
      notify: input.birthdayNotify
    },
    BONO_INACTIVE: {
      enabled: input.bonoReminderEnabled,
      header: input.bonoReminderHeader,
      body: input.bonoReminderBody,
      notify: input.bonoReminderNotify
    }
  }
});

export const clinicLocationSchema = z.object({
  name: z.string().trim().min(1).max(120),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180)
});

export const clinicLocationsSchema = z.object({
  locations: z.array(clinicLocationSchema).max(10)
});

export type NotificationMessageInput = z.infer<typeof notificationMessageSchema>;
export type SegmentNotificationInput = z.infer<typeof segmentNotificationSchema>;
export type NotificationSegmentInput = z.infer<typeof notificationSegmentSchema>;
export type AudienceCreateInput = z.infer<typeof audienceCreateSchema>;
export type NotificationSettingsPatch = z.infer<typeof notificationSettingsPatchSchema>;
export type ClinicLocationInput = z.infer<typeof clinicLocationSchema>;
