import { z } from "zod";

import { bonusPointsSchema, startAtSessionSchema } from "../bonos/bono.schema";
import { ANSWER_LIMITS, CATEGORIES } from "./engine.config";

/**
 * What the onboarding and runtime routes accept.
 *
 * Messages are Spanish and written for the screen that shows them: a centre mistyping a price
 * reads "El precio tiene que ser un número", not a path into a JSON body. Bounds are generous
 * where a real centre would never reach them and exist to refuse a megabyte of junk, not to
 * second-guess a price list.
 */

const CATEGORY_CODES = Object.keys(CATEGORIES) as [string, ...string[]];

export const answersSchema = z.object({
  // Null or absent means "use your own estimate", which is the common case.
  ticket: z.enum(["t1", "t2", "t3", "t4"]).nullable().optional(),
  freq: z.enum(["f1", "f2", "f3", "f4", "f5"]).nullable().optional(),
  // The centre's own exact figures. They win over the buckets above. Null or absent means "use
  // the recommended value". The ranges are the founders': outside them a figure is almost
  // certainly a typo, and a typo here rebuilds the whole programme around it.
  ticketValue: z
    .number({ message: "El ticket medio tiene que ser un número" })
    .int("El ticket medio tiene que ser un número entero de euros")
    .min(ANSWER_LIMITS.ticket.min, "El ticket medio tiene que estar entre 10 y 1.000 €")
    .max(ANSWER_LIMITS.ticket.max, "El ticket medio tiene que estar entre 10 y 1.000 €")
    .nullable()
    .optional(),
  visitsValue: z
    .number({ message: "Las visitas al año tienen que ser un número" })
    .min(ANSWER_LIMITS.visits.min, "Las visitas al año tienen que estar entre 0,5 y 26")
    .max(ANSWER_LIMITS.visits.max, "Las visitas al año tienen que estar entre 0,5 y 26")
    // One decimal is all anyone can mean, and it keeps the stored answer reproducible.
    .transform((value) => Math.round(value * 10) / 10)
    .nullable()
    .optional(),
  objective: z.enum(["equilibrado", "mas_visitas", "mas_gasto", "mas_clientes_nuevos"], {
    message: "Elige un objetivo"
  }),
  investment: z.enum(["conservador", "equilibrado", "generoso"], {
    message: "Elige cuánto quieres devolver"
  }),
  occupancy: z.enum(["o1", "o2", "o3", "o4"], { message: "Indica la ocupación de la agenda" }),
  // The sixth question. Sizes an internal projection that is not ported, so it changes nothing
  // about the programme, but it is stored with the answers and must be well formed.
  members: z.enum(["m1", "m2", "m3", "m4"]).optional()
});

/**
 * The body of "make a draft" and "preview": the answers, and optionally which generator builds it
 * and where the first Bronce milestone sits (the new generator only; 1 or 1.25 visits). Staff
 * choose them while onboarding a clinic. They are options, not answers: `splitDraftBody` keeps them
 * out of the answers that are stored, so a redraft replays the answers and never an option.
 */
export const draftBodySchema = answersSchema.extend({
  generator: z.enum(["v1", "v2"], { message: "El generador tiene que ser v1 o v2" }).optional(),
  firstMilestoneVisits: z
    .union([z.literal(1), z.literal(1.25)], {
      message: "El primer premio puede estar a 1 o a 1,25 visitas"
    })
    .optional()
});

export const splitDraftBody = (body: z.infer<typeof draftBodySchema>) => {
  const { generator, firstMilestoneVisits, ...answers } = body;

  return { answers, options: { generator, firstMilestoneVisits } };
};

const catalogItemShape = {
  externalId: z.string().trim().min(1).max(64).optional(),
  name: z.string().trim().min(1, "Falta el nombre").max(120, "El nombre es demasiado largo"),
  priceEuro: z
    .number({ message: "El precio tiene que ser un número" })
    .min(0, "El precio no puede ser negativo")
    .max(100_000, "El precio es demasiado alto"),
  durationMin: z.number().int().min(0).max(1440).nullable().optional(),
  isProduct: z.boolean().optional(),
  categoryId: z
    .string()
    .refine((value) => CATEGORY_CODES.includes(value), { message: "Categoría desconocida" })
    .nullable()
    .optional(),
  costPctOverride: z
    .number()
    .min(0, "El coste es un porcentaje entre 0 y 1")
    .max(1, "El coste es un porcentaje entre 0 y 1")
    .nullable()
    .optional(),
  estimated: z.boolean().optional(),
  prize: z.boolean().nullable().optional()
};

export const catalogItemSchema = z.object(catalogItemShape);

/** A whole catalogue. Ids that repeat are refused: the engine breaks every tie on them. */
export const catalogReplaceSchema = z.object({
  items: z
    .array(catalogItemSchema)
    .max(300, "El catálogo admite como máximo 300 filas")
    .superRefine((items, ctx) => {
      const seen = new Set<string>();

      items.forEach((item, index) => {
        if (!item.externalId) return;

        if (seen.has(item.externalId)) {
          ctx.addIssue({
            code: "custom",
            path: [index, "externalId"],
            message: `El identificador ${item.externalId} está repetido`
          });
        }

        seen.add(item.externalId);
      });
    })
});

export const catalogPatchSchema = z
  .object(catalogItemShape)
  .partial()
  .refine((patch) => Object.keys(patch).length > 0, { message: "No hay nada que cambiar" });

export const csvImportSchema = z.object({
  csv: z.string().min(1, "El archivo está vacío").max(400_000, "El archivo es demasiado grande")
});

const lineSchema = z.object({
  /** The catalogue item's name, when picked: shown in the member's history. */
  name: z.string().trim().min(1).max(120).optional(),
  category: z
    .string()
    .refine((value) => CATEGORY_CODES.includes(value), { message: "Categoría desconocida" })
    .optional(),
  amountEuro: z
    .number({ message: "El importe tiene que ser un número" })
    .min(0, "El importe no puede ser negativo")
    .max(100_000, "El importe es demasiado alto"),
  /**
   * Set on a cosmetics line bought at the tier discount: what that product costs at list price,
   * before the discount. It is what the member's savings are worked out from, and its presence is
   * what marks the line as a discounted product.
   */
  discountedListPriceEuro: z
    .number({ message: "El precio de lista tiene que ser un número" })
    .positive("El precio de lista tiene que ser mayor que cero")
    .max(100_000, "El precio de lista es demasiado alto")
    .optional()
});

/** The multipliers reception's slider offers; it flags its flat extra so a x2 can ignore it. */
const boostMultiplierSchema = z.union([z.literal(2), z.literal(3), z.literal(5), z.literal(10)]);

const key = z.string().trim().min(8, "La clave de la operación es demasiado corta").max(80);

/**
 * A visit, as reception records it.
 *
 * Only a staff-typed visit is accepted: `source` is not a field here at all. The data model
 * reserves a QR scan and an integration, but until one of them exists nothing may claim to be
 * one, and the only way to guarantee that is to give the caller no way to say so.
 */
export const visitSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("PAYMENT"),
    lines: z.array(lineSchema).min(1, "Añade al menos un importe").max(50),
    discountedProducts: z.number().int().min(0).max(20).optional(),
    bonusPoints: bonusPointsSchema.optional(),
    boostMultiplier: boostMultiplierSchema.optional(),
    idempotencyKey: key
  }),
  z
    .object({
      kind: z.literal("BONO_SESSION"),
      /** The plan to start, or the member's active bono from it. */
      planId: z.string().trim().min(1).max(64).optional(),
      /** The member's bono directly, e.g. one started at another till. */
      memberBonoId: z.string().trim().min(1).max(64).optional(),
      /** Legacy free-text package: recorded with no bono to track. */
      package: z
        .object({
          name: z.string().trim().min(1).max(120).optional(),
          priceEuro: z.number().positive("El bono tiene que tener un precio"),
          sessions: z.number().int().min(1, "El bono tiene al menos una sesión").max(100)
        })
        .optional(),
      /** For a client who already did sessions elsewhere before tracking started here. */
      startAtSession: startAtSessionSchema.optional(),
      bonusPoints: bonusPointsSchema.optional(),
      boostMultiplier: boostMultiplierSchema.optional(),
      idempotencyKey: key
    })
    .refine((body) => Boolean(body.planId || body.memberBonoId || body.package), {
      message: "Indica el bono: elige un plan o un bono del cliente, o su precio y sesiones."
    })
]);

export const redeemSchema = z.object({
  // Optional: a reward can be redeemed with or without a visit (see checkRedemption).
  visitId: z.string().min(1).optional(),
  surpriseItem: z.string().min(1).max(64).optional()
});

/** Taking back a visit recorded by mistake. The reason is optional and only kept on the row. */
export const voidVisitSchema = z.object({
  reason: z.string().trim().max(200).optional()
});

/** Both optional: an absent figure means "the default for this programme". */
export const calculatorSchema = z.object({
  clients: z.number({ message: "Los clientes tienen que ser un número" }).optional(),
  ticket: z.number({ message: "El ticket medio tiene que ser un número" }).optional()
});

/**
 * What each kind of perk is worth to a member, in euros, for the savings total. A key left out keeps
 * its value; null or 0 clears it. The double-points perk is not among them: it is points, not money.
 */
const perkValueEuro = z
  .number({ message: "El valor tiene que ser un número" })
  .min(0, "El valor no puede ser negativo")
  .max(10_000, "El valor es demasiado alto")
  .nullable()
  .optional();

export const perkValuesSchema = z
  .object({ diag: perkValueEuro, mejora: perkValueEuro, sorpresa: perkValueEuro })
  .strict();

/**
 * A text the centre writes for a reward. Trimmed, never empty, no control characters (a pasted
 * newline or NUL would break the single-line pass and wallet fields that carry it), and capped at
 * the 120 characters the pass accepts for a reward title.
 */
// eslint-disable-next-line no-control-regex
const NO_CONTROL = /^[^\u0000-\u001f\u007f-\u009f]*$/;

const text = (max: number, what: string) =>
  z
    .string({ message: `${what}: tiene que ser un texto` })
    .trim()
    .min(1, `${what}: no puede estar vacío`)
    .max(max, `${what}: máximo ${max} caracteres`)
    .regex(NO_CONTROL, `${what}: contiene caracteres no permitidos`);

/**
 * Characters that show nothing or change how the text around them reads: zero-width and
 * direction marks (U+200B-200F), bidi embeddings and overrides (U+202A-202E, U+2066-2069), the
 * word joiner (U+2060) and the byte-order mark (U+FEFF). A line a member reads on her pass could
 * otherwise say one thing and display another, or look blank.
 */
const INVISIBLE = /[\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/;

/** The most lines and characters a tier's free text may have: what a pass line holds (120). */
export const MAX_TIER_BENEFITS = 10;
export const MAX_TIER_BENEFIT_TEXT = 120;

/**
 * The free-text lines of a tier, written by the centre. Same character rules as any text a member
 * reads on her pass: trimmed, never empty, no control or invisible characters.
 */
export const tierBenefitsSchema = z.object({
  benefits: z
    .array(
      text(MAX_TIER_BENEFIT_TEXT, "El beneficio").refine((value) => !INVISIBLE.test(value), {
        message: "El beneficio: contiene caracteres no permitidos"
      })
    )
    .max(MAX_TIER_BENEFITS, `Máximo ${MAX_TIER_BENEFITS} beneficios por nivel`)
});

const milestoneNumber = z
  .number({ message: "milestone: indica un número de hito válido" })
  .int("milestone: indica un número de hito válido")
  .min(1, "milestone: indica un número de hito válido");

/** The most a free-text reward may be priced at, in euros: a typo guard, as for any price. */
export const MAX_FREE_REWARD_EURO = 10_000;

/**
 * What a milestone's reward becomes: one of the engine's two alternatives, any catalogue item by
 * its id (a treatment or a product: which one it is follows from the item), double points, a
 * surprise, or a free text with its price.
 */
const itemChoice = z.object({ itemId: z.string().trim().min(1).max(64) });

const freeChoice = z.object({
  kind: z.literal("libre"),
  name: text(120, "El premio"),
  priceEuro: z
    .number({ message: "El precio del premio: tiene que ser un número" })
    .positive("El precio del premio: tiene que ser mayor que 0")
    .max(MAX_FREE_REWARD_EURO, `El precio del premio: máximo ${MAX_FREE_REWARD_EURO} €`)
    .refine(
      (euro) => Math.abs(Math.round(euro * 100) - euro * 100) < 1e-6,
      "El precio del premio: como mucho dos decimales"
    )
});

const specialChoice = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("doble") }),
  z.object({ kind: z.literal("sorpresa") }),
  freeChoice
]);

export const swapSchema = z.union([
  z.object({ alternative: z.number().int().min(0).max(1) }),
  itemChoice,
  specialChoice
]);

/**
 * A tier's real rules (see tier-rules.ts). Anything left out stays as it is. The multiplier runs
 * from ×1 to ×3 in tenths, the discount from 0 to 50 whole percent, and the birthday gift is a
 * catalogue item, a free text with its price, or null for no gift.
 */
export const tierRulesSchema = z
  .object({
    multiplier: z
      .number({ message: "El multiplicador: tiene que ser un número" })
      .min(1, "El multiplicador: como mínimo ×1")
      .max(3, "El multiplicador: como mucho ×3")
      .refine(
        (mult) => Math.abs(Math.round(mult * 10) - mult * 10) < 1e-6,
        "El multiplicador: como mucho un decimal"
      )
      .optional(),
    discountPercent: z
      .number({ message: "El descuento: tiene que ser un número" })
      .int("El descuento: tiene que ser un porcentaje entero")
      .min(0, "El descuento: como mínimo 0%")
      .max(50, "El descuento: como mucho 50%")
      .optional(),
    birthday: z.union([itemChoice, freeChoice]).nullable().optional(),
    /** The tier's whole free-text list; when sent, it replaces every text-only line (tier-rules.ts). */
    freeText: tierBenefitsSchema.shape.benefits.optional()
  })
  .refine(
    (body) =>
      body.multiplier !== undefined ||
      body.discountPercent !== undefined ||
      body.birthday !== undefined ||
      body.freeText !== undefined,
    "No hay nada que cambiar"
  );

/** What the reward after Diamante becomes: the panel's choices (it has no engine alternatives). */
export const recurringSchema = z.union([itemChoice, specialChoice]);

/** The spend, in whole euros paid, at which a row is reached. The programme sets the real limits. */
const realSpend = z
  .number({ message: "El gasto: tiene que ser un número" })
  .int("El gasto: tiene que ser un número entero de euros")
  .min(1, "El gasto: tiene que ser mayor que 0")
  .max(1_000_000, "El gasto: demasiado alto");

export const thresholdSchema = z.object({ realSpend });

/** A reward added to a tier band (1 Bronce to 4 Platino), at a spend, as one of the panel's choices. */
export const addMilestoneSchema = z.object({
  band: z
    .number({ message: "band: indica un nivel válido" })
    .int("band: indica un nivel válido")
    .min(1, "band: indica un nivel válido")
    .max(4, "band: indica un nivel válido"),
  realSpend,
  choice: z.union([itemChoice, specialChoice])
});

/** Texts editable on a draft. Anything omitted is left as it is. */
export const textsSchema = z
  .object({
    referral: z
      .array(
        z.object({
          index: z.number().int("index: tiene que ser un número entero").min(0).max(99),
          name: text(120, "El nombre del premio por referido")
        })
      )
      .max(50)
      .optional(),
    perks: z
      .array(
        z
          .object({
            milestone: milestoneNumber,
            name: text(120, "El nombre de la ventaja").optional(),
            desc: text(200, "La descripción de la ventaja").optional()
          })
          .refine((perk) => perk.name !== undefined || perk.desc !== undefined, {
            message: "Indica el nombre o la descripción de la ventaja"
          })
      )
      .max(50)
      .optional(),
    rewards: z
      .array(
        z.object({
          milestone: milestoneNumber,
          label: text(120, "El título del premio").nullable()
        })
      )
      .max(50)
      .optional(),
    recurring: z
      .object({ label: text(120, "El título del premio recurrente").nullable() })
      .optional()
  })
  .refine(
    (body) =>
      Boolean(body.referral?.length || body.perks?.length || body.rewards?.length) ||
      body.recurring !== undefined,
    { message: "No hay nada que cambiar" }
  );

/** The longest an overridden line may be: the longest line a card carries (TIER_BENEFIT_LINE_MAX). */
export const MAX_OVERRIDE_TEXT = 120;

/**
 * Display-only changes to the lines the engine generates for a tier. Each entry replaces that
 * line's override as a whole: a `null` or absent `text` clears the edit, a `null`, `false` or
 * absent `hidden` shows the line, and an entry with neither clears the override. The text has the
 * limits of a line the centre adds itself (trimmed, no control or invisible characters), up to 120 so a generated line can be reworded at its own length.
 */
export const benefitOverridesSchema = z.object({
  overrides: z
    .array(
      z.object({
        key: z
          .string({ message: "key: indica el beneficio" })
          .trim()
          .min(1, "key: indica el beneficio")
          .max(64, "key: indica el beneficio"),
        text: text(MAX_OVERRIDE_TEXT, "El texto del beneficio")
          .refine((value) => !INVISIBLE.test(value), {
            message: "El texto del beneficio: contiene caracteres no permitidos"
          })
          .nullish(),
        hidden: z.boolean({ message: "hidden: tiene que ser verdadero o falso" }).nullish()
      })
    )
    .min(1, "No hay nada que cambiar")
    .max(20, "Demasiados cambios a la vez")
});

export type VisitBody = z.infer<typeof visitSchema>;
