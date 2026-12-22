import { Router } from "express";
import { z } from "zod";

import {
  ClinicNotFoundError,
  MembershipValidationError
} from "../../common/errors/membership.errors";
import { asyncHandler } from "../../common/middleware/async-handler";
import {
  assertClinicIdInScope,
  scopeOptions,
  type ScopeLookup
} from "../../common/middleware/sandbox-scope";
import { createRequireStaffKey } from "../../common/middleware/staff-key";
import { config } from "../../config/env";
import type { DashboardService } from "../../modules/dashboard/dashboard.service";
import type { PlatformMetricsService } from "../../modules/dashboard/platform-metrics.service";

export interface DashboardRouterDeps {
  dashboard: DashboardService;
  /** Every clinic's figures together, for the admin metrics panel. */
  platformMetrics?: Pick<PlatformMetricsService, "metrics">;
  /** For the sandbox scope check of /dashboard/overview?clinicId= (see sandbox-scope.ts). */
  scope: Pick<ScopeLookup, "clinicById">;
  staffKey?: string;
  failClosed?: boolean;
}

const clinicQuery = z.object({ clinicId: z.string().min(1, "clinicId is required") });

/**
 * Two audiences behind one staff key, which is worth being explicit about.
 *
 * /dashboard/overview is a CLINIC's own numbers and is scoped by clinicId for the same
 * reason the member list is: the staff key is a single shared secret and cannot identify
 * a clinic, so a caller that does not say would otherwise see someone else's figures.
 *
 * /admin/* is Voone's own view across every clinic. The staff key proves the request came
 * from the Voone app, not that the caller is an administrator — that check lives in the
 * frontend's route handler, which requires a voone_admin session before calling. Same
 * arrangement as the existing /admin/clinics routes.
 */
export const createDashboardRouter = (deps: DashboardRouterDeps): Router => {
  const router = Router();
  const scope = scopeOptions(deps, config.STAFF_API_KEY);
  const requireStaff = createRequireStaffKey(scope.staffKey);

  router.get(
    "/dashboard/overview",
    requireStaff,
    asyncHandler(async (req, res) => {
      const parsed = clinicQuery.safeParse(req.query);

      if (!parsed.success) {
        throw new MembershipValidationError(
          parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")
        );
      }

      const { clinicId } = parsed.data;

      await assertClinicIdInScope(
        req,
        clinicId,
        deps.scope,
        scope,
        () => new ClinicNotFoundError(clinicId)
      );

      res.json(await deps.dashboard.clinicOverview(clinicId));
    })
  );

  router.get(
    "/admin/overview",
    requireStaff,
    asyncHandler(async (_req, res) => {
      res.json(await deps.dashboard.platformOverview());
    })
  );

  router.get(
    "/admin/metrics",
    requireStaff,
    asyncHandler(async (_req, res) => {
      if (!deps.platformMetrics) {
        res.status(404).json({ code: "NOT_FOUND", message: "Not found" });
        return;
      }

      res.setHeader("Cache-Control", "no-store");
      res.json(await deps.platformMetrics.metrics());
    })
  );

  router.get(
    "/admin/wallet",
    requireStaff,
    asyncHandler(async (_req, res) => {
      res.json(await deps.dashboard.walletInfrastructure());
    })
  );

  return router;
};
