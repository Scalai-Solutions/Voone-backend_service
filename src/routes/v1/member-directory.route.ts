import { Router, type Response } from "express";
import { z } from "zod";

import {
  ClinicNotFoundError,
  MemberNotFoundError,
  MembershipValidationError
} from "../../common/errors/membership.errors";
import { asyncHandler } from "../../common/middleware/async-handler";
import {
  assertClinicIdInScope,
  assertMemberInCallerClinic,
  scopeOptions,
  type ScopeLookup
} from "../../common/middleware/sandbox-scope";
import { createRequireStaffKey } from "../../common/middleware/staff-key";
import { config } from "../../config/env";
import { memberUpdateSchema } from "../../modules/members/membership.schema";
import type { MemberDirectoryService } from "../../modules/members/member-directory.service";
import {
  parseMemberKind,
  refuseTestFlag,
  type MemberKind
} from "../../modules/members/test-member";
import type { CardRef } from "../../wallet/engine/wallet-pass-provider.interface";

export interface MemberDirectoryRouterDeps {
  directory: MemberDirectoryService;
  /** Resolves a clinic slug (or id) to its id for staff, or null when there is no such clinic. */
  clinicIdForSlug: (slug: string) => Promise<string | null>;
  /**
   * For the sandbox scope check of the routes that name the clinic by ?clinicId= or the member
   * by id. The /clinics/:slug routes are checked by the scope middleware instead.
   */
  scope: ScopeLookup;
  staffKey?: string;
  failClosed?: boolean;
  revokeMemberCard: (ref: CardRef) => Promise<boolean>;
  /** Queues a wallet re-sync; best effort, so an edit never fails over the wallet queue. */
  syncMemberCard: (memberId: string) => void;
  treatmentsFor: (
    clinicId: string
  ) => Promise<Array<{ id: string; name: string; priceEuro: number | null; points: number }>>;
}

/**
 * `clinicId` is REQUIRED, and that is the important decision here.
 *
 * The dashboard currently calls `/v1/members` with no clinic at all. A backend that
 * obliged by returning every member would show each clinic the others' member lists —
 * names and phone numbers of people attending a named aesthetic clinic. The staff key is
 * a single shared secret and cannot identify a clinic, so the caller has to say, and the
 * frontend already uses `?clinicId=` for `/templates/current`.
 */
const listQuery = z.object({
  clinicId: z.string().min(1, "clinicId is required"),
  q: z.string().trim().min(1).max(100).optional(),
  /** A tier label as the list shows it; see MemberDirectoryService.tiers. */
  tier: z.string().trim().min(1).max(100).optional(),
  /** real, test or all (the default); a value it does not know is read as the default. */
  kind: z
    .unknown()
    .optional()
    .transform((value) => parseMemberKind(value, "all")),
  // Bounded so one request cannot ask for a whole database.
  limit: z.coerce.number().int().positive().max(200).default(50),
  offset: z.coerce.number().int().nonnegative().default(0)
});

/** The tiers are counted over real members unless the screen asks for the test ones. */
const tiersQuery = z.object({
  kind: z
    .unknown()
    .optional()
    .transform((value) => parseMemberKind(value, "real"))
});

const clinicQuery = z.object({ clinicId: z.string().min(1, "clinicId is required") });

const parse = <T>(schema: z.ZodType<T>, value: unknown): T => {
  const parsed = schema.safeParse(value);

  if (!parsed.success) {
    throw new MembershipValidationError(
      parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")
    );
  }

  return parsed.data;
};

/**
 * The clinic's real and test member counts, for the screen's real/test switch. Clinic-wide:
 * they ignore the search, the tier and the kind the page is showing.
 */
const setKindCountHeaders = async (
  res: Response,
  directory: MemberDirectoryService,
  clinicId: string
) => {
  const { real, test } = await directory.kindCounts(clinicId);

  res.setHeader("X-Real-Count", String(real));
  res.setHeader("X-Test-Count", String(test));
};

/**
 * One page of members, with the number matching the same filter (kind included) in
 * X-Total-Count, and the clinic's real and test totals in X-Real-Count and X-Test-Count.
 *
 * Headers rather than a wrapped body: the body stays the array every existing caller reads,
 * and a screen that pages by number reads the totals alongside it.
 */
const sendMemberPage = async (
  res: Response,
  directory: MemberDirectoryService,
  options: {
    clinicId: string;
    query?: string;
    tier?: string;
    kind: MemberKind;
    limit: number;
    offset: number;
  }
) => {
  const [members, total] = await Promise.all([
    directory.list(options),
    directory.count({
      clinicId: options.clinicId,
      query: options.query,
      tier: options.tier,
      kind: options.kind
    }),
    setKindCountHeaders(res, directory, options.clinicId)
  ]);

  res.setHeader("X-Total-Count", String(total));
  res.json(members);
};

/**
 * The reads the clinic dashboard already makes and the backend has never served.
 *
 * Until now every one of these 404s, and the frontend's withMockFallback quietly
 * substitutes fabricated members and treatments — so the pages look right and show
 * invented people.
 */
export const createMemberDirectoryRouter = (deps: MemberDirectoryRouterDeps): Router => {
  const router = Router();
  const scope = scopeOptions(deps, config.STAFF_API_KEY);
  const requireStaff = createRequireStaffKey(scope.staffKey);
  const clinicIdInScope = (req: Parameters<typeof assertClinicIdInScope>[0], clinicId: string) =>
    assertClinicIdInScope(
      req,
      clinicId,
      deps.scope,
      scope,
      () => new ClinicNotFoundError(clinicId)
    );

  router.get(
    "/members",
    requireStaff,
    asyncHandler(async (req, res) => {
      const { clinicId, q, tier, kind, limit, offset } = parse(listQuery, req.query);

      await clinicIdInScope(req, clinicId);
      await sendMemberPage(res, deps.directory, { clinicId, query: q, tier, kind, limit, offset });
    })
  );

  /**
   * Registered after /members so the literal path is not shadowed, and GET-only: the
   * points routes own POST on this prefix.
   */
  router.get(
    "/members/:memberId",
    requireStaff,
    asyncHandler(async (req, res) => {
      const { memberId } = req.params;
      const clinic = await deps.scope.clinicOfMember(memberId);

      // An unknown member is the directory's own 404, as before.
      if (clinic) {
        assertMemberInCallerClinic(
          req,
          { id: memberId, clinic },
          scope,
          () => new MemberNotFoundError(memberId)
        );
      }

      res.json(await deps.directory.get(memberId));
    })
  );

  /**
   * The same list, scoped by the clinic's public slug.
   *
   * This is the shape the dashboard actually reaches for. Its Next route handler holds
   * the staff key server-side and derives the clinic from the signed-in session, and the
   * session carries the SLUG — so putting the clinic in the path means a caller cannot
   * omit it, and the handler never has to translate. It also matches the existing
   * POST /clinics/:slug/members used by staff entry.
   *
   * The ?clinicId= variant above stays for callers that already hold an id.
   */
  router.get(
    "/clinics/:slug/members",
    requireStaff,
    asyncHandler(async (req, res) => {
      const clinicId = await deps.clinicIdForSlug(req.params.slug);

      // 404 rather than an empty list: an unknown slug is a different thing from a
      // clinic with no members, and conflating them hides a misconfigured dashboard.
      if (!clinicId) throw new ClinicNotFoundError(req.params.slug);

      const { q, tier, kind, limit, offset } = parse(listQuery.omit({ clinicId: true }), req.query);

      await sendMemberPage(res, deps.directory, { clinicId, query: q, tier, kind, limit, offset });
    })
  );

  /**
   * The tiers the clinic's members are shown under, with a count each, for the members
   * screen's filter. Real members unless ?kind=test (or all) says otherwise. Registered before /:memberId so "tiers" is not read as a member id.
   */
  router.get(
    "/clinics/:slug/members/tiers",
    requireStaff,
    asyncHandler(async (req, res) => {
      const clinicId = await deps.clinicIdForSlug(req.params.slug);

      if (!clinicId) throw new ClinicNotFoundError(req.params.slug);

      const { kind } = parse(tiersQuery, req.query);
      const [tiers] = await Promise.all([
        deps.directory.tiers(clinicId, kind),
        setKindCountHeaders(res, deps.directory, clinicId)
      ]);

      // The members under these tiers, as the list's total would count them.
      res.setHeader("X-Total-Count", String(tiers.reduce((sum, row) => sum + row.count, 0)));
      res.json(tiers);
    })
  );

  /** One member with their full history, scoped by slug so another clinic's member is a 404. */
  router.get(
    "/clinics/:slug/members/:memberId",
    requireStaff,
    asyncHandler(async (req, res) => {
      const clinicId = await deps.clinicIdForSlug(req.params.slug);

      if (!clinicId) throw new ClinicNotFoundError(req.params.slug);

      res.json(await deps.directory.get(req.params.memberId, clinicId));
    })
  );

  router.patch(
    "/clinics/:slug/members/:memberId",
    requireStaff,
    asyncHandler(async (req, res) => {
      const clinicId = await deps.clinicIdForSlug(req.params.slug);

      if (!clinicId) throw new ClinicNotFoundError(req.params.slug);

      refuseTestFlag(req.body);

      const patch = parse(memberUpdateSchema, req.body);

      res.json(
        await deps.directory.update({
          clinicId,
          memberId: req.params.memberId,
          patch,
          syncMemberCard: deps.syncMemberCard
        })
      );
    })
  );

  router.delete(
    "/clinics/:slug/members/:memberId",
    requireStaff,
    asyncHandler(async (req, res) => {
      const clinicId = await deps.clinicIdForSlug(req.params.slug);

      if (!clinicId) throw new ClinicNotFoundError(req.params.slug);

      await deps.directory.delete({
        clinicId,
        memberId: req.params.memberId,
        revokeCard: deps.revokeMemberCard
      });

      res.json({ status: "deleted" });
    })
  );

  router.get(
    "/points/treatments",
    requireStaff,
    asyncHandler(async (req, res) => {
      const { clinicId } = parse(clinicQuery, req.query);

      await clinicIdInScope(req, clinicId);
      res.json(await deps.treatmentsFor(clinicId));
    })
  );

  return router;
};
