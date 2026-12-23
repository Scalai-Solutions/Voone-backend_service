import { AutomationEvent, NotificationType } from "@prisma/client";

/** Clinic-level values an automation can depend on; stored on ClinicNotificationSettings. */
export type ClinicVariableKey = "googleReviewUrl";

export type TemplateVariable =
  | "first_name"
  | "clinic_name"
  | "google_maps_link"
  | "referral_reward"
  | "birthday_gift"
  | "new_tier"
  | "benefits_summary"
  | "feedback_link"
  | "reward_name"
  | "expiry_date"
  | "days_left";

/** The member's own link to the rating page; filled per send, only while the page is on. */
export const FEEDBACK_LINK_VARIABLE = "feedback_link" satisfies TemplateVariable;

/**
 * The opt-in rating page of the review request. Kept apart from the event's `variables`,
 * `timing` and `defaults` on purpose: those are what every clinic reads today (the frontend
 * renders them, and a clinic with no saved row sends `defaults` live), so the page adds to them
 * only for a clinic that switches it on.
 */
export interface RatingPageDefinition {
  /** The body a clinic switches to with the page on; the header stays the clinic's own. */
  body: string;
  /** Variables the copy may use only while the page is on. */
  variables: readonly TemplateVariable[];
  /** "Ask after every this-many visits" (ClinicNotificationSettings.ratingEveryVisits). */
  everyVisits: { label: string; unit: string; min: number; max: number; default: number };
}

/** A timing threshold a clinic can tune per automation. */
export type TimingKey = "inactiveDays" | "minVisits" | "activeDays" | "daysBefore";

export interface TimingField {
  key: TimingKey;
  /** Shown to clinic staff next to the input. */
  label: string;
  /** Shown after the number ("días", "visitas"). */
  unit: string;
  min: number;
  max: number;
  default: number;
}

export type AutomationTiming = Partial<Record<TimingKey, number>>;

export interface AutomationDefinition {
  event: AutomationEvent;
  /** The Notification.type rows of this automation are stored under. */
  notificationType: NotificationType;
  /** Shown to clinic staff. */
  label: string;
  description: string;
  /** Variables the copy may use; any other {name} is rejected on save. */
  variables: readonly TemplateVariable[];
  /** Marketing sends need the clinic's marketing switch; service messages do not. */
  marketing: boolean;
  /** Clinic settings that must be filled in before the automation can be switched on. */
  requires?: ClinicVariableKey;
  /** Thresholds the clinic may change; the trigger reads the resolved values. */
  timing?: readonly TimingField[];
  /** Default copy and switch for a clinic that has never edited this automation. */
  defaults: { enabled: boolean; header: string; body: string; notify: boolean };
  /** REVIEW_REQUEST only: the opt-in rating page (see RatingPageDefinition). */
  ratingPage?: RatingPageDefinition;
}

/**
 * The single source of truth for automated messages. Defaults, validation, the settings API,
 * the dispatcher registry's lookups and the frontend cards all derive from this list, so a new
 * event is one entry here plus (for a scheduled one) one trigger file.
 */
export const AUTOMATION_CATALOG: readonly AutomationDefinition[] = [
  {
    event: AutomationEvent.BIRTHDAY,
    notificationType: NotificationType.BIRTHDAY,
    label: "Cumpleaños",
    description: "Felicita a tus clientes el día de su cumpleaños con el regalo de su nivel.",
    variables: ["first_name", "clinic_name", "birthday_gift"],
    marketing: true,
    defaults: {
      enabled: true,
      header: "¡Feliz cumpleaños!",
      body: "¡Feliz cumpleaños, {first_name}! Tu regalo de cumpleaños en {clinic_name}: {birthday_gift}. Esperamos verte pronto.",
      notify: true
    }
  },
  {
    event: AutomationEvent.BONO_INACTIVE,
    notificationType: NotificationType.BONO_REMINDER,
    label: "Recordatorio de bonos",
    description: "Avisa a quien lleva un tiempo sin usar las sesiones de su bono.",
    variables: ["first_name", "clinic_name"],
    marketing: false,
    timing: [
      {
        key: "inactiveDays",
        label: "Avisar tras estos días sin usar el bono",
        unit: "días",
        min: 7,
        max: 365,
        default: 30
      }
    ],
    defaults: {
      enabled: true,
      header: "¡No olvides tu tratamiento! 💆‍♀️",
      body: "Hola {first_name}, hace un mes que no usas las sesiones de tu bono en {clinic_name}. Recuerda que la constancia es la clave para obtener los mejores resultados. ¡Reserva tu próxima sesión hoy!",
      notify: true
    }
  },
  {
    event: AutomationEvent.REVIEW_REQUEST,
    notificationType: NotificationType.REVIEW_REQUEST,
    label: "Reseña en Google",
    description: "Pide una valoración en Google a partir de la visita que elijas.",
    variables: ["first_name", "clinic_name", "google_maps_link"],
    marketing: true,
    requires: "googleReviewUrl",
    timing: [
      {
        key: "minVisits",
        label: "Pedir la reseña a partir de la visita nº",
        unit: "visitas",
        min: 1,
        max: 20,
        default: 2
      }
    ],
    defaults: {
      enabled: false,
      header: "¿Qué tal tu experiencia en {clinic_name}? ⭐",
      body: "¡Hola {first_name}! Gracias por confiar de nuevo en nosotros. Tu opinión es fundamental para seguir mejorando. ¿Nos dejarías una valoración de 5 estrellas en Google? {google_maps_link}",
      notify: true
    },
    ratingPage: {
      body: "¡Hola {first_name}! Gracias por confiar en nosotros. Nos encantaría conocer tu opinión sobre tu última visita. Solo te llevará unos segundos {feedback_link}",
      variables: [FEEDBACK_LINK_VARIABLE],
      everyVisits: {
        label: "Enviar cada",
        unit: "visitas",
        min: 1,
        max: 20,
        default: 3
      }
    }
  },
  {
    event: AutomationEvent.REFERRAL_PROMO,
    notificationType: NotificationType.REFERRAL_PROMO,
    label: "Programa de referidos",
    description:
      "Cada mes, recuerda a tus clientes activos que pueden compartir su código y el premio que ganarán.",
    timing: [
      {
        key: "activeDays",
        label: "Cliente activo si ha venido o sumado puntos en los últimos",
        unit: "días",
        min: 7,
        max: 365,
        default: 90
      }
    ],
    // Filled per member from the live programme: the reward their next referral earns.
    variables: ["first_name", "clinic_name", "referral_reward"],
    marketing: true,
    defaults: {
      enabled: false,
      header: "¡Comparte la experiencia y gana! 🎁",
      body: "¡Hola {first_name}! Recuerda que por cada amigo o familiar que venga de tu parte, ambos recibiréis {referral_reward}. ¡Comparte tu código de referido desde la app y empieza a sumar ventajas!",
      notify: true
    }
  },
  {
    event: AutomationEvent.TIER_UPGRADE,
    notificationType: NotificationType.TIER,
    label: "Subida de nivel",
    description: "Celebra al instante cuando un cliente sube de nivel.",
    variables: ["first_name", "clinic_name", "new_tier", "benefits_summary"],
    marketing: false,
    defaults: {
      enabled: true,
      header: "¡Enhorabuena! Has subido al nivel {new_tier} 🏆",
      body: "¡Felicidades, {first_name}! Has alcanzado el nivel {new_tier}. A partir de hoy disfrutas de ventajas exclusivas como: {benefits_summary}. ¡Gracias por confiar en nosotros!",
      notify: true
    }
  },
  {
    event: AutomationEvent.REWARD_EXPIRING,
    notificationType: NotificationType.REWARD_EXPIRING,
    label: "Premio a punto de caducar",
    description:
      "Avisa a quien tiene un premio sin canjear unos días antes de que caduque, para que venga a por él.",
    // Filled per member from their soonest-expiring unredeemed reward.
    variables: ["first_name", "clinic_name", "reward_name", "expiry_date", "days_left"],
    // About the member's own reward, like the bono reminder: not marketing.
    marketing: false,
    timing: [
      {
        key: "daysBefore",
        label: "Avisar estos días antes de que caduque el premio",
        unit: "días",
        min: 1,
        max: 60,
        default: 7
      }
    ],
    // Off until a clinic switches it on: shipping it must not start messaging every clinic's
    // members on the next daily run.
    defaults: {
      enabled: false,
      header: "¡Tu premio está a punto de caducar! ⏳",
      body: "Hola {first_name}, tu premio «{reward_name}» en {clinic_name} caduca el {expiry_date}. ¡Reserva tu cita y canjéalo antes de que se pierda!",
      notify: true
    }
  }
];

const BY_EVENT = new Map(AUTOMATION_CATALOG.map((definition) => [definition.event, definition]));

export const automationDefinition = (event: AutomationEvent): AutomationDefinition => {
  const definition = BY_EVENT.get(event);

  if (!definition) throw new Error(`Unknown automation event ${event}`);

  return definition;
};

/** The variables an event's copy may use: its own, plus the rating page's while that is on. */
export const allowedVariables = (
  definition: AutomationDefinition,
  ratingPageEnabled: boolean
): readonly TemplateVariable[] =>
  ratingPageEnabled && definition.ratingPage
    ? [...definition.variables, ...definition.ratingPage.variables]
    : definition.variables;

/** The review request's rating page, which the catalog always declares. */
export const reviewRatingPage = (): RatingPageDefinition => {
  const page = automationDefinition(AutomationEvent.REVIEW_REQUEST).ratingPage;

  if (!page) throw new Error("REVIEW_REQUEST has no rating page");

  return page;
};

/** Notification types written by automations, for reporting. */
export const AUTOMATION_NOTIFICATION_TYPES: readonly NotificationType[] = AUTOMATION_CATALOG.map(
  (definition) => definition.notificationType
);

/** A stored threshold is used only if it is a whole number inside the field's range. */
export const isValidTiming = (field: TimingField, value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= field.min && value <= field.max;

/**
 * The definition's thresholds: the clinic's stored value per field, or the default when it is
 * missing or out of range. Always has every key the definition declares and no other.
 */
export const resolveTiming = (
  definition: AutomationDefinition,
  stored: unknown
): AutomationTiming => {
  const raw =
    stored !== null && typeof stored === "object" && !Array.isArray(stored)
      ? (stored as Record<string, unknown>)
      : {};

  return Object.fromEntries(
    (definition.timing ?? []).map((field) => {
      const value = raw[field.key];

      return [field.key, isValidTiming(field, value) ? value : field.default];
    })
  );
};

/** One resolved threshold. A key the event does not declare is a programming error. */
export const timingValue = (
  event: AutomationEvent,
  timing: AutomationTiming,
  key: TimingKey
): number => {
  const field = automationDefinition(event).timing?.find((candidate) => candidate.key === key);

  if (!field) throw new Error(`Automation ${event} has no timing field ${key}`);

  return timing[key] ?? field.default;
};
