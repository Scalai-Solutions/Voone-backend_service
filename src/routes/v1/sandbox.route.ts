import { Router, type Request } from "express";

import { asyncHandler } from "../../common/middleware/async-handler";
import { createRequireStaffKeyInProduction } from "../../common/middleware/staff-key";
import { config } from "../../config/env";
import { sandboxAvailableFor, type SandboxSettings } from "../../modules/sandbox/sandbox.config";
import {
  SandboxBlockedError,
  SandboxDisabledError,
  SandboxForbiddenError,
  SandboxNotFoundError
} from "../../modules/sandbox/sandbox.errors";
import type { SandboxService, SandboxTwin } from "../../modules/sandbox/sandbox.service";

export interface SandboxRouterDeps {
  service: Pick<SandboxService, "ensureTwin" | "findTwin" | "copyStatus" | "reset">;
  /** The staff resolver, which finds a twin too: the handler refuses it. */
  findClinic: (slug: string) => Promise<{ id: string; isSandbox: boolean }>;
  /** Read per request, so the flag is a runtime setting; tests control it. */
  settings: () => SandboxSettings;
  staffKey?: string;
  /** Overrides "production refuses when no staff key is set". For tests. */
  failClosed?: boolean;
}

/** Switching test mode on, off and back to a fresh copy is for the people who run the centre. */
const requireOwnerOrManager = (req: Request): void => {
  const role = req.get("x-voone-role")?.trim().toUpperCase() ?? "";

  if (role !== "OWNER" && role !== "MANAGER") throw new SandboxForbiddenError();
};

/**
 * "Modo prueba" from the dashboard: where the switch stands, entering (which makes the twin on
 * first use) and resetting it to a fresh copy. Called by the dashboard's server with the staff
 * key, the REAL clinic's slug and the session's role in `x-voone-role`; the scope middleware in
 * front has already checked `x-voone-clinic-id` against that clinic and refused a sandbox
 * session. A twin's slug is refused again here, so the routes stay safe if they are ever mounted
 * without it.
 */
export const createSandboxRouter = (deps: SandboxRouterDeps): Router => {
  const router = Router();
  const requireStaff = createRequireStaffKeyInProduction(
    "staffKey" in deps ? deps.staffKey : config.STAFF_API_KEY,
    deps.failClosed ?? process.env.NODE_ENV === "production"
  );

  /** The real clinic behind the slug, once the role and the switch have both said yes. */
  const realClinic = async (slug: string): Promise<{ id: string; available: boolean }> => {
    const clinic = await deps.findClinic(slug);

    if (clinic.isSandbox) throw new SandboxBlockedError();

    return { id: clinic.id, available: sandboxAvailableFor(deps.settings(), clinic.id) };
  };

  const availableClinic = async (slug: string): Promise<string> => {
    const clinic = await realClinic(slug);

    if (!clinic.available) throw new SandboxDisabledError();

    return clinic.id;
  };

  const serialize = (twin: SandboxTwin) => ({ id: twin.id, slug: twin.slug });

  router.get(
    "/clinics/:slug/sandbox",
    requireStaff,
    asyncHandler(async (req, res) => {
      requireOwnerOrManager(req);

      const clinic = await realClinic(req.params.slug);

      // Unavailable never says whether a twin exists. Read-only: nothing here makes one.
      if (!clinic.available) {
        res.json({ available: false, exists: false, stale: false });

        return;
      }

      const twin = await deps.service.findTwin(clinic.id);

      if (!twin) {
        res.json({ available: true, exists: false, stale: false });

        return;
      }

      const { stale } = await deps.service.copyStatus(twin.id);

      res.json({ available: true, exists: true, stale, twin: serialize(twin) });
    })
  );

  router.post(
    "/clinics/:slug/sandbox/enter",
    requireStaff,
    asyncHandler(async (req, res) => {
      requireOwnerOrManager(req);

      const clinicId = await availableClinic(req.params.slug);
      const { twin, created } = await deps.service.ensureTwin(clinicId);

      res.json({ twin: serialize(twin), created });
    })
  );

  router.post(
    "/clinics/:slug/sandbox/reset",
    requireStaff,
    asyncHandler(async (req, res) => {
      requireOwnerOrManager(req);

      const clinicId = await availableClinic(req.params.slug);

      // Reset is for a twin someone entered. The service would make one (already fresh), but
      // over HTTP that would hide a caller that skipped the switch.
      if (!(await deps.service.findTwin(clinicId))) throw new SandboxNotFoundError();

      const { twin } = await deps.service.reset(clinicId);

      res.json({ twin: serialize(twin) });
    })
  );

  return router;
};
