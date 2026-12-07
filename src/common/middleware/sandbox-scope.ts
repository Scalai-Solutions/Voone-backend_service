import type { PrismaClient } from "@prisma/client";
import type { Request, RequestHandler } from "express";

import { ClinicNotFoundError } from "../errors/membership.errors";
import { ClinicScopeMismatchError } from "../errors/sandbox.errors";
import { findClinicScope } from "../../modules/clinics/clinic.service";
import { isStaffRequest } from "./staff-key";

/**
 * The fail-closed scope check of "Modo prueba" (design guards 1 and 2).
 *
 * A clinic's sandbox twin is a private copy staff play with. The worst failure is a write to
 * the real clinic while the banner says "prueba", or the reverse. The dashboard's Next layer
 * sets two headers from the signed session only, on every staff call:
 *
 * - `x-voone-clinic-id`: the clinic the session is acting as (the twin's id in test mode);
 * - `x-voone-sandbox: 1`: only in a sandbox session.
 *
 * The rules, for any request addressing a clinic:
 *
 * 1. A request that is not staff (see isStaffCaller) never sees a twin: 404, the same answer as
 *    an unknown clinic.
 * 2. `x-voone-clinic-id`, when sent, must be the addressed clinic's id.
 * 3. `x-voone-sandbox: 1` is sent if and only if the addressed clinic is a sandbox. Any other
 *    value of the header is refused rather than guessed at.
 * 4. A twin also requires `x-voone-clinic-id`: no caller predates the twin, so nothing needs the
 *    leniency below, and the sandbox header alone must not open every twin.
 *
 * A staff request with NEITHER header to a REAL clinic passes: the frontend that sends them
 * ships later, and every existing caller must keep working until then.
 */
export const CLINIC_HEADER = "x-voone-clinic-id";
export const SANDBOX_HEADER = "x-voone-sandbox";

export interface ScopedClinic {
  id: string;
  isSandbox: boolean;
}

export interface SandboxScopeOptions {
  /** The staff key. Undefined when not configured. */
  staffKey: string | undefined;
  /**
   * Production with no staff key: nobody counts as staff, so every twin is hidden. Defaults to
   * NODE_ENV === "production" where a router builds its options.
   */
  failClosed: boolean;
}

/** The options a router uses when its deps do not inject them (tests do). */
export const scopeOptions = (
  deps: { staffKey?: string; failClosed?: boolean },
  configuredKey: string | undefined
): SandboxScopeOptions => ({
  staffKey: "staffKey" in deps ? deps.staffKey : configuredKey,
  failClosed: deps.failClosed ?? process.env.NODE_ENV === "production"
});

const header = (req: Request, name: string): string | undefined => {
  const value = req.header(name)?.trim();

  return value ? value : undefined;
};

/**
 * Whether a request counts as staff for the sandbox rules.
 *
 * - Key configured: it carries the key (isStaffRequest). Nothing else qualifies.
 * - No key, production (failClosed): nobody. Every twin is a 404; real clinics are untouched,
 *   since their routes keep their own (permissive or 503) staff guards.
 * - No key outside production (local development, CI): a request that carries a scope header
 *   says it comes from the dashboard, and is taken at its word, like every other staff guard
 *   there takes it. A bare request, which is what a public page sends, is still not staff and
 *   never sees a twin.
 */
export const isStaffCaller = (req: Request, options: SandboxScopeOptions): boolean => {
  if (options.staffKey) return isStaffRequest(req, options.staffKey);
  if (options.failClosed) return false;

  return Boolean(header(req, CLINIC_HEADER) || header(req, SANDBOX_HEADER));
};

/**
 * Applies the rules above to one resolved clinic. Throws `notFound()` to hide a twin from a
 * non-staff caller, and ClinicScopeMismatchError (403) for a staff request whose session does
 * not match.
 */
export const assertClinicInScope = (
  req: Request,
  clinic: ScopedClinic,
  options: SandboxScopeOptions,
  notFound: () => Error
): void => {
  if (clinic.isSandbox && !isStaffCaller(req, options)) throw notFound();

  const sessionClinic = header(req, CLINIC_HEADER);
  const sandbox = header(req, SANDBOX_HEADER);

  if (sandbox !== undefined && sandbox !== "1") throw new ClinicScopeMismatchError();
  if (sessionClinic !== undefined && sessionClinic !== clinic.id) {
    throw new ClinicScopeMismatchError();
  }
  if ((sandbox === "1") !== clinic.isSandbox) throw new ClinicScopeMismatchError();
  if (clinic.isSandbox && sessionClinic === undefined) throw new ClinicScopeMismatchError();
};

/**
 * The same check for routes that name the clinic by id outside the path (?clinicId=, a header,
 * a member row). An unknown clinic is checked as a real one, so a header mismatch or a sandbox
 * claim is still refused, and the route then answers as it always did.
 */
export const assertClinicIdInScope = async (
  req: Request,
  clinicId: string,
  lookup: Pick<ScopeLookup, "clinicById">,
  options: SandboxScopeOptions,
  notFound: () => Error
): Promise<void> => {
  const clinic = (await lookup.clinicById(clinicId)) ?? { id: clinicId, isSandbox: false };

  assertClinicInScope(req, clinic, options, notFound);
};

/**
 * For the routes that act on a member named only by id (points movements, the member read):
 * the member's clinic must be the caller's. Without it, a staff caller holding any member id
 * could move another clinic's points, which is the hole design guard 2 closes.
 */
export const assertMemberInCallerClinic = (
  req: Request,
  member: { id: string; clinic: ScopedClinic },
  options: SandboxScopeOptions,
  notFound: () => Error
): void => assertClinicInScope(req, member.clinic, options, notFound);

export interface ScopeLookup {
  /** The clinic by id, or null when there is none. */
  clinicById: (clinicId: string) => Promise<ScopedClinic | null>;
  /** The clinic of a member, or null when the member does not exist or is erased. */
  clinicOfMember: (memberId: string) => Promise<ScopedClinic | null>;
}

export const prismaScopeLookup = (db: PrismaClient): ScopeLookup => ({
  clinicById: (clinicId) =>
    db.clinic.findUnique({ where: { id: clinicId }, select: { id: true, isSandbox: true } }),
  clinicOfMember: async (memberId) => {
    const member = await db.member.findUnique({
      where: { id: memberId },
      select: { erasedAt: true, clinic: { select: { id: true, isSandbox: true } } }
    });

    return member && !member.erasedAt ? member.clinic : null;
  }
});

/**
 * The middleware for every `/clinics/:slug/*` route (`:slug` may be a slug or a UUID; the
 * routers that name it `:clinicId` are reached through the same mount). Mounted once in
 * routes/v1/index.ts ahead of every router, so no clinic route can be added without it.
 *
 * An unknown or malformed key goes on to the route, which answers it exactly as before. Every
 * clinic the key resolves to, an inactive real one included, is checked: with no scope headers,
 * or its own, an inactive clinic passes and the route answers it as before (a 404 on the staff
 * routes); with a sandbox session's or another clinic's headers it is refused. A hidden twin gets
 * the route's own ClinicNotFoundError, so the answer is byte for byte the one an unknown clinic
 * gets.
 */
export const createSandboxScope = (
  options: { db: PrismaClient } & Partial<SandboxScopeOptions>
): RequestHandler => {
  const resolved: SandboxScopeOptions = {
    staffKey: options.staffKey,
    failClosed: options.failClosed ?? process.env.NODE_ENV === "production"
  };

  return (req, _res, next) => {
    const key = req.params.slug ?? "";

    findClinicScope(options.db, key)
      .then((clinic) => {
        // Every resolved clinic, active or not: a sandbox session (or another clinic's) is
        // refused at an inactive real clinic too, rather than left to the route's 404.
        if (clinic) {
          assertClinicInScope(req, clinic, resolved, () => new ClinicNotFoundError(key));
        }

        next();
      })
      .catch(next);
  };
};

/**
 * Case-insensitive, as Express's own routing is: `/Admin/Clinics/<id>` reaches the same routes.
 * OWN_TWIN_PATH is the only admin path a sandbox session may use (its own twin's by-id routes);
 * CLINIC_SEGMENT finds a clinic named ANYWHERE in an admin path (`/admin/notifications/clinics/
 * <id>` as well as `/admin/clinics/<id>/...`), so a router under another prefix is covered too.
 */
const OWN_TWIN_PATH = /^\/clinics\/[^/]+/i;
const CLINIC_SEGMENT = /\/clinics\/([^/]+)/gi;

/** The decoded value, or null for a malformed escape. `+` is a space in a query string. */
const decodeOrNull = (raw: string, plusIsSpace = false): string | null => {
  try {
    return decodeURIComponent(plusIsSpace ? raw.replace(/\+/g, " ") : raw);
  } catch {
    return null;
  }
};

/** `clinicId`, `clinicId[]`, `clinicId[0]`: every spelling the query parser reads as one. */
const CLINIC_ID_KEY = /^clinicid(\[[^\]]*\])?$/i;

/**
 * Whether a `clinicId` in the RAW query string fails to decode. The parsed `req.query` cannot
 * tell: the query parser keeps a malformed escape as its literal text (`?clinicId=%zz` arrives
 * as "%zz"), which no clinic matches, so the request would pass as if it named an unknown one.
 */
const malformedClinicIdQuery = (req: Request): boolean => {
  const at = req.originalUrl.indexOf("?");

  if (at === -1) return false;

  return req.originalUrl
    .slice(at + 1)
    .split("&")
    .some((pair) => {
      const eq = pair.indexOf("=");
      const rawKey = eq === -1 ? pair : pair.slice(0, eq);
      const rawValue = eq === -1 ? "" : pair.slice(eq + 1);
      const key = decodeOrNull(rawKey, true);

      // A key that does not decode is refused when it could be a clinicId at all.
      if (key === null) return /^clinicid/i.test(rawKey);

      return CLINIC_ID_KEY.test(key) && decodeOrNull(rawValue, true) === null;
    });
};

/**
 * Every clinic id an admin request names: path segments and `?clinicId=` (one or many). Null
 * when any of them is malformed: a clinic the check cannot name is refused, never skipped, so
 * the answer does not rest on Express rejecting the same escape later.
 */
const clinicIdsNamed = (req: Request): string[] | null => {
  const ids: string[] = [];

  for (const match of req.path.matchAll(CLINIC_SEGMENT)) {
    const id = decodeOrNull(match[1]);

    if (id === null) return null;
    ids.push(id);
  }

  if (malformedClinicIdQuery(req)) return null;

  const query = req.query.clinicId;

  for (const value of Array.isArray(query) ? query : [query]) {
    if (typeof value === "string" && value.trim()) ids.push(value.trim());
  }

  return ids;
};

/**
 * The same rules for the Voone admin routes, mounted on `/admin`: the `/clinics/:slug` mount above
 * never sees them, and several act on a clinic named by id (`DELETE /admin/clinics/:clinicId`,
 * activate, the onboarding catalogue and programme editors, credentials, the automation report,
 * the change-request inbox's `?clinicId=`). Without this, a request carrying a sandbox session's
 * headers could delete or rewrite the real clinic.
 *
 * - A request carrying `x-voone-sandbox` reaches only its own twin, on `/admin/clinics/<twin
 *   id>/*` (Settings › Información del centro). Every other admin route refuses it: the admin
 *   portal never sends that header, since admins cannot enter a sandbox, so its role does not
 *   open anything to such a request.
 * - Any other caller follows the clinic rules for EVERY clinic the admin request names, in its
 *   path or in `?clinicId=`, unless it is the admin portal (`x-actor-role: voone_admin`), which
 *   may look at any clinic, a twin included, as before. So a real clinic's session cannot reach
 *   its twin through an admin route either.
 *
 * An unknown clinic goes on to the route, which answers it as before, except for a sandbox
 * request, which has no business with any clinic but its own twin. A clinic named with a
 * malformed escape (in the path or in `?clinicId=`) is refused for EVERY caller, the admin portal
 * included, before anything else: the check fails closed rather than relying on the route.
 */
export const createAdminSandboxScope = (
  options: { lookup: Pick<ScopeLookup, "clinicById"> } & Partial<SandboxScopeOptions>
): RequestHandler => {
  const resolved: SandboxScopeOptions = {
    staffKey: options.staffKey,
    failClosed: options.failClosed ?? process.env.NODE_ENV === "production"
  };

  return (req, _res, next) => {
    const ids = clinicIdsNamed(req);

    // First, for every caller, the admin portal included: see clinicIdsNamed.
    if (ids === null) {
      next(new ClinicScopeMismatchError());

      return;
    }

    const sandbox = req.header(SANDBOX_HEADER) !== undefined;

    if (sandbox && !OWN_TWIN_PATH.test(req.path)) {
      next(new ClinicScopeMismatchError());

      return;
    }

    if (!sandbox && req.header("x-actor-role") === "voone_admin") {
      next();

      return;
    }

    if (ids.length === 0) {
      next(sandbox ? new ClinicScopeMismatchError() : undefined);

      return;
    }

    Promise.all(ids.map((id) => options.lookup.clinicById(id).then((clinic) => ({ id, clinic }))))
      .then((found) => {
        for (const { id, clinic } of found) {
          if (!clinic) {
            if (sandbox) throw new ClinicScopeMismatchError();
          } else {
            assertClinicInScope(req, clinic, resolved, () => new ClinicNotFoundError(id));
          }
        }

        next();
      })
      .catch(next);
  };
};
