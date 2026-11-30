import { Router } from "express";
import type { ZodType } from "zod";

import {
  ClinicNotFoundError,
  MembershipValidationError
} from "../../common/errors/membership.errors";
import { asyncHandler } from "../../common/middleware/async-handler";
import { createRequireStaffKey } from "../../common/middleware/staff-key";
import { config } from "../../config/env";
import { calcDefaults, simulate5y, validateCalcInput } from "../../modules/onboarding/calculator";
import { parseCatalogCsv } from "../../modules/onboarding/catalog-csv";
import {
  toEngineCatalog,
  type CatalogRepository
} from "../../modules/onboarding/catalog.repository";
import { compareFiveYears } from "../../modules/onboarding/comparison";
import { classify, isGiftable } from "../../modules/onboarding/engine";
import { TIERS } from "../../modules/onboarding/engine.config";
import type { CategoryCode, Program, TierCode } from "../../modules/onboarding/engine.types";
import {
  draftBodySchema,
  splitDraftBody,
  catalogPatchSchema,
  catalogReplaceSchema,
  csvImportSchema,
  perkValuesSchema,
  redeemSchema,
  calculatorSchema,
  swapSchema,
  recurringSchema,
  thresholdSchema,
  addMilestoneSchema,
  textsSchema,
  benefitOverridesSchema,
  tierRulesSchema,
  tierBenefitsSchema,
  visitSchema,
  voidVisitSchema
} from "../../modules/onboarding/onboarding.schema";
import {
  OnboardingError,
  type OnboardingService
} from "../../modules/onboarding/onboarding.service";
import { presentProgram } from "../../modules/onboarding/presentation";
import type { RewardService } from "../../modules/onboarding/runtime/reward.service";
import type { VisitService } from "../../modules/onboarding/runtime/visit.service";

export interface OnboardingRouterDeps {
  onboarding: OnboardingService;
  catalog: CatalogRepository;
  /** Absent when the wallet subsystem is not configured: visits credit points through it. */
  visits?: VisitService;
  rewards?: RewardService;
  /** Resolves a poster slug to a clinic, or throws the 404 the rest of the API uses. */
  findClinic: (slug: string) => Promise<{ id: string }>;
  clinicExists: (clinicId: string) => Promise<boolean>;
}

/**
 * Onboarding a centre, and what happens once its programme is live.
 *
 * Two audiences behind one staff key, as in the dashboard routes. The staff key proves a
 * request came from the Voone app, not that the caller is an administrator; the frontend's
 * route handlers check the role before calling.
 *
 *  - /admin/clinics/:clinicId/onboarding/*  Voone's own view while onboarding a centre: the
 *    catalogue, the six answers, the draft programme, publishing. These answers include the
 *    internal figures, because Voone needs the cost of a programme to judge it.
 *  - /clinics/:slug/*  What a centre's own staff do day to day: record a visit, see and
 *    redeem a member's rewards. These never carry a cost, because the guide is explicit that
 *    costs are internal.
 */
export const createOnboardingRouter = (deps: OnboardingRouterDeps): Router => {
  const router = Router();
  const requireStaff = createRequireStaffKey(config.STAFF_API_KEY);

  const parse = <T>(schema: ZodType<T>, body: unknown): T => {
    const parsed = schema.safeParse(body);

    if (!parsed.success) {
      throw new MembershipValidationError(
        parsed.error.issues
          .map((issue) =>
            issue.path.length ? `${issue.path.join(".")}: ${issue.message}` : issue.message
          )
          .join("; ")
      );
    }

    return parsed.data;
  };

  /** 404 for a clinic that does not exist, before anything else is said about it. */
  const clinicOr404 = async (clinicId: string): Promise<string> => {
    if (!(await deps.clinicExists(clinicId))) throw new ClinicNotFoundError(clinicId);

    return clinicId;
  };

  const requireVisits = (): VisitService => {
    if (!deps.visits) {
      throw new OnboardingError("Registrar visitas no está disponible en este entorno.", 503);
    }

    return deps.visits;
  };

  const requireRewards = (): RewardService => {
    if (!deps.rewards) {
      throw new OnboardingError("Los premios no están disponibles en este entorno.", 503);
    }

    return deps.rewards;
  };

  /**
   * A programme as the admin screen reads it: the centre-safe presentation, plus the
   * internal block Voone needs and a centre must never see.
   */
  const forAdmin = (row: {
    id: string;
    version: number;
    status: string;
    engineVersion: string;
    configVersion: string;
    publishedAt: Date | null;
    output: unknown;
    answers: unknown;
  }) => {
    const output = row.output as Program;

    return {
      id: row.id,
      version: row.version,
      status: row.status,
      engineVersion: row.engineVersion,
      configVersion: row.configVersion,
      publishedAt: row.publishedAt,
      // What the centre answered, so the screens can pre-fill when it comes back to a draft.
      answers: row.answers,
      program: presentProgram(output, { forAdmin: true }),
      internal: {
        costPct: output.costPct,
        guarantees: output.guarantees.map(([text, held]) => ({ text, held }))
      }
    };
  };

  /* -------------------------------------------------------------------------- catalogue */

  /**
   * The catalogue as the review screen needs it: each row with the category the engine
   * would give it and where that came from, so the centre can see why a row is filed where
   * it is and correct the ones it cannot classify. `giftable` says whether the admin may give the row
   * as a reward by hand, so the swap dropdown can filter without repeating the rule.
   */
  const catalogView = async (clinicId: string) => {
    const rows = await deps.catalog.listForClinic(clinicId);
    const classified = new Map(classify(toEngineCatalog(rows)).map((c) => [c.id, c]));

    return rows.map((row) => {
      const c = classified.get(row.externalId);

      return {
        externalId: row.externalId,
        name: row.name,
        priceEuro: row.priceCents / 100,
        durationMin: row.durationMin,
        isProduct: row.isProduct,
        categoryId: row.categoryId,
        costPctOverride: row.costPctOverride,
        estimated: row.estimated,
        // The centre's Y/N answer; null when it never gave one.
        prize: row.prizeEligible,
        position: row.position,
        category: c?.cat ?? null,
        classifiedBy: c?.src ?? null,
        needsReview: Boolean(c?.review),
        // Whether the admin may hand-pick this row as a reward: the same function the item
        // swap uses, so the dropdown never offers what the swap would refuse.
        giftable: c ? isGiftable(c) : false
      };
    });
  };

  router.get(
    "/admin/clinics/:clinicId/onboarding/catalog",
    requireStaff,
    asyncHandler(async (req, res) => {
      res.json({ items: await catalogView(await clinicOr404(req.params.clinicId)) });
    })
  );

  router.put(
    "/admin/clinics/:clinicId/onboarding/catalog",
    requireStaff,
    asyncHandler(async (req, res) => {
      const clinicId = await clinicOr404(req.params.clinicId);
      const body = parse(catalogReplaceSchema, req.body);

      await deps.catalog.replaceForClinic(
        clinicId,
        body.items.map((i) => ({ ...i, categoryId: i.categoryId ?? null }))
      );

      res.json({ items: await catalogView(clinicId) });
    })
  );

  router.patch(
    "/admin/clinics/:clinicId/onboarding/catalog/:externalId",
    requireStaff,
    asyncHandler(async (req, res) => {
      const clinicId = await clinicOr404(req.params.clinicId);
      const patch = parse(catalogPatchSchema, req.body);
      const updated = await deps.catalog.updateItem(clinicId, req.params.externalId, patch);

      if (!updated) throw new OnboardingError("No existe esa fila del catálogo.", 404);

      res.json({ items: await catalogView(clinicId) });
    })
  );

  /**
   * Replaces the catalogue from a CSV the centre uploaded.
   *
   * Replaces rather than merges, because a catalogue is a complete statement of what the
   * centre sells. Bad rows are skipped and returned with their line and reason: one typo
   * must cost one row, not the import.
   */
  router.post(
    "/admin/clinics/:clinicId/onboarding/catalog/import",
    requireStaff,
    asyncHandler(async (req, res) => {
      const clinicId = await clinicOr404(req.params.clinicId);
      const { csv } = parse(csvImportSchema, req.body);
      const result = parseCatalogCsv(csv);

      if (!result.items.length) {
        throw new OnboardingError(
          "No se ha podido leer ninguna fila. Cada línea necesita al menos nombre y precio, separados por punto y coma.",
          422
        );
      }

      if (result.items.length > 300) {
        throw new OnboardingError("El catálogo admite como máximo 300 filas.", 422);
      }

      await deps.catalog.replaceForClinic(clinicId, result.items);

      res.json({
        imported: result.items.length,
        skipped: result.skipped,
        notes: result.notes,
        items: await catalogView(clinicId)
      });
    })
  );

  /* ---------------------------------------------------------------- programme, step by step */

  router.get(
    "/admin/clinics/:clinicId/onboarding/estimates",
    requireStaff,
    asyncHandler(async (req, res) => {
      res.json(await deps.onboarding.estimatesFor(await clinicOr404(req.params.clinicId)));
    })
  );

  router.get(
    "/admin/clinics/:clinicId/onboarding/programs",
    requireStaff,
    asyncHandler(async (req, res) => {
      res.json({
        programs: await deps.onboarding.listPrograms(await clinicOr404(req.params.clinicId))
      });
    })
  );

  router.post(
    "/admin/clinics/:clinicId/onboarding/programs",
    requireStaff,
    asyncHandler(async (req, res) => {
      const clinicId = await clinicOr404(req.params.clinicId);
      const { answers, options } = splitDraftBody(parse(draftBodySchema, req.body));
      const draft = await deps.onboarding.createDraft(clinicId, answers, options);

      res.status(201).json(forAdmin(draft));
    })
  );

  /**
   * A new draft from the live programme's answers and today's catalogue: how a change to the
   * Prize (Y/N) answers reaches a clinic that is already live. Only a draft; publishing is separate.
   */
  router.post(
    "/admin/clinics/:clinicId/onboarding/programs/redraft",
    requireStaff,
    asyncHandler(async (req, res) => {
      const draft = await deps.onboarding.redraftFromLive(await clinicOr404(req.params.clinicId));

      res.status(201).json(forAdmin(draft));
    })
  );

  /**
   * The live preview: the programme these answers WOULD produce, stored nowhere.
   *
   * Declared before the :programId routes, because "preview" would otherwise be read as a
   * programme id.
   */
  router.post(
    "/admin/clinics/:clinicId/onboarding/preview",
    requireStaff,
    asyncHandler(async (req, res) => {
      const clinicId = await clinicOr404(req.params.clinicId);
      const { answers, options } = splitDraftBody(parse(draftBodySchema, req.body));
      const program = await deps.onboarding.preview(clinicId, answers, options);

      res.json({
        program: presentProgram(program, { forAdmin: true }),
        internal: {
          costPct: program.costPct,
          guarantees: program.guarantees.map(([text, held]) => ({ text, held }))
        }
      });
    })
  );

  router.get(
    "/admin/clinics/:clinicId/onboarding/programs/:programId",
    requireStaff,
    asyncHandler(async (req, res) => {
      const clinicId = await clinicOr404(req.params.clinicId);

      res.json(forAdmin(await deps.onboarding.getProgram(clinicId, req.params.programId)));
    })
  );

  router.post(
    "/admin/clinics/:clinicId/onboarding/programs/:programId/publish",
    requireStaff,
    asyncHandler(async (req, res) => {
      const clinicId = await clinicOr404(req.params.clinicId);

      res.json(forAdmin(await deps.onboarding.publish(clinicId, req.params.programId)));
    })
  );

  /**
   * Five years of what a programme costs and brings in, for a number of clients and a ticket.
   *
   * Computed here rather than in the browser because it needs what every reward costs the
   * centre, and those figures never leave the server. Only yearly totals come back. It reads the
   * stored programme and never changes it: the calculator's ticket only changes how much the
   * simulated clients spend, not a single threshold or reward.
   */
  router.post(
    "/admin/clinics/:clinicId/onboarding/programs/:programId/calculator",
    requireStaff,
    asyncHandler(async (req, res) => {
      const clinicId = await clinicOr404(req.params.clinicId);
      const body = parse(calculatorSchema, req.body ?? {});
      const row = await deps.onboarding.getProgram(clinicId, req.params.programId);
      const program = row.output as unknown as Program;
      const answers = row.answers as unknown as { members?: string };
      const defaults = calcDefaults(program, answers.members);
      const input = {
        clients: body.clients ?? defaults.clients,
        ticket: body.ticket ?? defaults.ticket
      };
      const problem = validateCalcInput(input);

      if (problem) throw new OnboardingError(problem, 422);

      res.json(simulate5y(program, input, defaults));
    })
  );

  /**
   * The programme's five-year result against the engine's own recommendation for the same answers
   * and catalogue, so the admin sees what her edits did to the money. Admin only, yearly totals
   * only (no gift's cost or value), any programme status, no body. It reads and never writes.
   */
  router.post(
    "/admin/clinics/:clinicId/onboarding/programs/:programId/comparison",
    requireStaff,
    asyncHandler(async (req, res) => {
      const clinicId = await clinicOr404(req.params.clinicId);
      const row = await deps.onboarding.getProgram(clinicId, req.params.programId);

      res.json(compareFiveYears(row));
    })
  );

  router.patch(
    "/admin/clinics/:clinicId/onboarding/programs/:programId/milestones/:milestone",
    requireStaff,
    asyncHandler(async (req, res) => {
      const clinicId = await clinicOr404(req.params.clinicId);
      const choice = parse(swapSchema, req.body);
      const milestone = Number(req.params.milestone);

      if (!Number.isInteger(milestone) || milestone < 1) {
        throw new MembershipValidationError("milestone: indica un número de hito válido");
      }

      res.json(
        forAdmin(
          await deps.onboarding.swapMilestone(clinicId, req.params.programId, milestone, choice)
        )
      );
    })
  );

  router.patch(
    "/admin/clinics/:clinicId/onboarding/programs/:programId/recurring",
    requireStaff,
    asyncHandler(async (req, res) => {
      const clinicId = await clinicOr404(req.params.clinicId);
      const choice = parse(recurringSchema, req.body);

      res.json(
        forAdmin(await deps.onboarding.swapRecurringReward(clinicId, req.params.programId, choice))
      );
    })
  );

  router.post(
    "/admin/clinics/:clinicId/onboarding/programs/:programId/milestones",
    requireStaff,
    asyncHandler(async (req, res) => {
      const clinicId = await clinicOr404(req.params.clinicId);
      const { band, realSpend, choice } = parse(addMilestoneSchema, req.body);

      res.json(
        forAdmin(
          await deps.onboarding.addMilestone(
            clinicId,
            req.params.programId,
            band,
            realSpend,
            choice
          )
        )
      );
    })
  );

  router.delete(
    "/admin/clinics/:clinicId/onboarding/programs/:programId/milestones/:milestone",
    requireStaff,
    asyncHandler(async (req, res) => {
      const clinicId = await clinicOr404(req.params.clinicId);
      const milestone = Number(req.params.milestone);

      if (!Number.isInteger(milestone) || milestone < 1) {
        throw new MembershipValidationError("milestone: indica un número de hito válido");
      }

      res.json(
        forAdmin(await deps.onboarding.removeMilestone(clinicId, req.params.programId, milestone))
      );
    })
  );

  router.put(
    "/admin/clinics/:clinicId/onboarding/programs/:programId/milestones/:milestone/threshold",
    requireStaff,
    asyncHandler(async (req, res) => {
      const clinicId = await clinicOr404(req.params.clinicId);
      const { realSpend } = parse(thresholdSchema, req.body);
      const milestone = Number(req.params.milestone);

      if (!Number.isInteger(milestone) || milestone < 1) {
        throw new MembershipValidationError("milestone: indica un número de hito válido");
      }

      res.json(
        forAdmin(
          await deps.onboarding.setMilestoneThreshold(
            clinicId,
            req.params.programId,
            milestone,
            realSpend
          )
        )
      );
    })
  );

  router.put(
    "/admin/clinics/:clinicId/onboarding/programs/:programId/recurring/every",
    requireStaff,
    asyncHandler(async (req, res) => {
      const clinicId = await clinicOr404(req.params.clinicId);
      const { realSpend } = parse(thresholdSchema, req.body);

      res.json(
        forAdmin(await deps.onboarding.setRecurringEvery(clinicId, req.params.programId, realSpend))
      );
    })
  );

  router.put(
    "/admin/clinics/:clinicId/onboarding/programs/:programId/tiers/:tier/benefits",
    requireStaff,
    asyncHandler(async (req, res) => {
      const clinicId = await clinicOr404(req.params.clinicId);
      const { benefits } = parse(tierBenefitsSchema, req.body);
      const tier = req.params.tier as TierCode;

      if (!TIERS.includes(tier)) {
        throw new MembershipValidationError("tier: indica un nivel válido");
      }

      res.json(
        forAdmin(
          await deps.onboarding.setTierBenefits(clinicId, req.params.programId, tier, benefits)
        )
      );
    })
  );

  /**
   * Sets a tier's REAL rules on a DRAFT: `{ multiplier?, discountPercent?, birthday? }` (see
   * tierRulesSchema). Unlike benefit-overrides, these change what visits apply and what the pass and
   * the birthday message say. Answers 200 with the same body as `GET /programs/:programId`; 409 when
   * the programme is not a draft, changed under the editor, or the change is refused.
   */
  router.put(
    "/admin/clinics/:clinicId/onboarding/programs/:programId/tiers/:tier/rules",
    requireStaff,
    asyncHandler(async (req, res) => {
      const clinicId = await clinicOr404(req.params.clinicId);
      const rules = parse(tierRulesSchema, req.body);
      const tier = req.params.tier as TierCode;

      if (!TIERS.includes(tier)) {
        throw new MembershipValidationError("tier: indica un nivel válido");
      }

      res.json(
        forAdmin(await deps.onboarding.setTierRules(clinicId, req.params.programId, tier, rules))
      );
    })
  );

  /**
   * Changes the words of, or hides, the lines the engine generates for a tier, on a DRAFT:
   * `{ overrides: [{ key, text?, hidden? }] }` (see benefitOverridesSchema). The keys are the
   * `benefitLines[].key` of the presented tier. Display only: the real multiplier, discount and
   * gift are untouched. Answers 200 with the same body as `GET /programs/:programId`; 409 when the
   * programme is not a draft or changed under the editor; 422 for invalid text or a key the tier
   * does not have (nothing is stored).
   */
  router.put(
    "/admin/clinics/:clinicId/onboarding/programs/:programId/tiers/:tier/benefit-overrides",
    requireStaff,
    asyncHandler(async (req, res) => {
      const clinicId = await clinicOr404(req.params.clinicId);
      const { overrides } = parse(benefitOverridesSchema, req.body);
      const tier = req.params.tier as TierCode;

      if (!TIERS.includes(tier)) {
        throw new MembershipValidationError("tier: indica un nivel válido");
      }

      res.json(
        forAdmin(
          await deps.onboarding.setBenefitOverrides(clinicId, req.params.programId, tier, overrides)
        )
      );
    })
  );

  /**
   * Clones a programme into a new draft, copying its output verbatim: the benefits the centre
   * wrote, swapped rewards and edited texts all survive. `POST /programs` (createDraft) stays for
   * "change the answers", because it re-runs the engine and starts from the generated programme.
   *
   * 201 with the same body as `GET /programs/:programId`; 409 when a draft already exists; 404
   * when the programme belongs to another clinic or does not exist.
   */
  router.post(
    "/admin/clinics/:clinicId/onboarding/programs/:programId/draft",
    requireStaff,
    asyncHandler(async (req, res) => {
      const clinicId = await clinicOr404(req.params.clinicId);

      res
        .status(201)
        .json(forAdmin(await deps.onboarding.cloneDraft(clinicId, req.params.programId)));
    })
  );

  /**
   * Edits the texts of a DRAFT: `{ referral?, perks?, rewards?, recurring? }` (see textsSchema).
   * Answers 200 with the same body as `GET /programs/:programId`, 409 when the programme is not
   * a draft or changed under the editor, 422 for invalid text or an unknown index or milestone.
   *
   * A reward's title is copied into MemberReward.title when it is issued, so an edit made here
   * only affects rewards issued after the draft is published; rewards members already hold keep
   * the title they were issued with.
   */
  router.patch(
    "/admin/clinics/:clinicId/onboarding/programs/:programId/texts",
    requireStaff,
    asyncHandler(async (req, res) => {
      const clinicId = await clinicOr404(req.params.clinicId);
      const edits = parse(textsSchema, req.body);

      res.json(forAdmin(await deps.onboarding.setTexts(clinicId, req.params.programId, edits)));
    })
  );

  /** What the centre says each perk is worth to a member, which the savings total counts. */
  router.get(
    "/admin/clinics/:clinicId/onboarding/perk-values",
    requireStaff,
    asyncHandler(async (req, res) => {
      res.json(await deps.onboarding.perkValues(await clinicOr404(req.params.clinicId)));
    })
  );

  router.put(
    "/admin/clinics/:clinicId/onboarding/perk-values",
    requireStaff,
    asyncHandler(async (req, res) => {
      const edits = parse(perkValuesSchema, req.body);

      res.json(await deps.onboarding.setPerkValues(await clinicOr404(req.params.clinicId), edits));
    })
  );

  /** Whether the clinic marks prizes, and whether its live programme predates the current answers. */
  router.get(
    "/admin/clinics/:clinicId/onboarding/prize-status",
    requireStaff,
    asyncHandler(async (req, res) => {
      res.json(await deps.onboarding.prizeStatus(await clinicOr404(req.params.clinicId)));
    })
  );

  router.get(
    "/admin/clinics/:clinicId/onboarding/recalibration",
    requireStaff,
    asyncHandler(async (req, res) => {
      res.json(await deps.onboarding.recalibrationFor(await clinicOr404(req.params.clinicId)));
    })
  );

  /* ----------------------------------------------------------------- a centre's own staff */

  /**
   * The centre's own catalogue for the visit form and the reward picker: name, price, category
   * and whether the row may be a reward. The review view carries a per-item cost override,
   * which a centre's staff must never see.
   */
  router.get(
    "/clinics/:slug/catalog",
    requireStaff,
    asyncHandler(async (req, res) => {
      const clinic = await deps.findClinic(req.params.slug);

      res.json({
        items: (await catalogView(clinic.id)).map((item) => ({
          externalId: item.externalId,
          name: item.name,
          priceEuro: item.priceEuro,
          category: item.category,
          isProduct: item.isProduct,
          giftable: item.giftable
        }))
      });
    })
  );

  /** The live programme as the centre sees it. No costs, by construction. */
  router.get(
    "/clinics/:slug/program",
    requireStaff,
    asyncHandler(async (req, res) => {
      const clinic = await deps.findClinic(req.params.slug);
      const live = await deps.onboarding.active(clinic.id);

      if (!live) throw new OnboardingError("El centro todavía no tiene un programa activo.", 404);

      res.json({
        version: live.version,
        publishedAt: live.publishedAt,
        program: presentProgram(live.output as unknown as Program)
      });
    })
  );

  router.post(
    "/clinics/:slug/members/:memberId/visits",
    requireStaff,
    asyncHandler(async (req, res) => {
      const clinic = await deps.findClinic(req.params.slug);
      const body = parse(visitSchema, req.body);

      const outcome = await requireVisits().record({
        clinicId: clinic.id,
        memberId: req.params.memberId,
        kind: body.kind,
        ...(body.kind === "PAYMENT"
          ? {
              lines: body.lines.map((l) => ({
                name: l.name,
                amountEuro: l.amountEuro,
                category: l.category as CategoryCode | undefined,
                discountedListPriceEuro: l.discountedListPriceEuro
              })),
              discountedProducts: body.discountedProducts
            }
          : {
              ...(body.planId ? { planId: body.planId } : {}),
              ...(body.memberBonoId ? { memberBonoId: body.memberBonoId } : {}),
              ...(body.package ? { package: body.package } : {}),
              ...(body.startAtSession !== undefined ? { startAtSession: body.startAtSession } : {})
            }),
        ...(body.bonusPoints !== undefined ? { bonusPoints: body.bonusPoints } : {}),
        ...(body.boostMultiplier !== undefined ? { boostMultiplier: body.boostMultiplier } : {}),
        idempotencyKey: body.idempotencyKey
      });

      // 200 for a retry as well as a first call, as the points routes do: a caller that
      // retries is not doing anything wrong and should not see an error.
      res.status(200).json(outcome);
    })
  );

  /**
   * Takes back a visit recorded by mistake (see VisitService.voidVisit for what is undone and when
   * it is refused). 200 for a retry as well as a first call, like recording one.
   */
  router.post(
    "/clinics/:slug/visits/:visitId/void",
    requireStaff,
    asyncHandler(async (req, res) => {
      const clinic = await deps.findClinic(req.params.slug);
      const body = parse(voidVisitSchema, req.body ?? {});
      const actor = req.header("x-actor")?.trim().slice(0, 254);

      res.status(200).json(
        await requireVisits().voidVisit({
          clinicId: clinic.id,
          visitId: req.params.visitId,
          ...(body.reason ? { reason: body.reason } : {}),
          ...(actor ? { voidedBy: actor } : {})
        })
      );
    })
  );

  router.get(
    "/clinics/:slug/members/:memberId/rewards",
    requireStaff,
    asyncHandler(async (req, res) => {
      const clinic = await deps.findClinic(req.params.slug);

      const rewards = requireRewards();

      // `doublePoints` comes from the code that decides the doubling at the visit, so what the
      // screen previews is what the credit will do.
      res.json({
        rewards: await rewards.listForMember(clinic.id, req.params.memberId),
        doublePoints: await rewards.doublePoints(clinic.id, req.params.memberId)
      });
    })
  );

  router.post(
    "/clinics/:slug/members/:memberId/rewards/:rewardId/redeem",
    requireStaff,
    asyncHandler(async (req, res) => {
      const clinic = await deps.findClinic(req.params.slug);
      const body = parse(redeemSchema, req.body);

      res.json(
        await requireRewards().redeem({
          clinicId: clinic.id,
          memberId: req.params.memberId,
          rewardId: req.params.rewardId,
          visitId: body.visitId,
          surpriseItem: body.surpriseItem
        })
      );
    })
  );

  return router;
};
