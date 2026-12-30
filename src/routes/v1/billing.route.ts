import { Router, type Request } from "express";
import { z } from "zod";

import { asyncHandler } from "../../common/middleware/async-handler";
import { createFixedWindowLimiter } from "../../common/middleware/rate-limit";
import { createRequireStaffKeyInProduction } from "../../common/middleware/staff-key";
import { config } from "../../config/env";
import {
  BillingForbiddenError,
  BillingNotConfiguredError
} from "../../modules/billing/billing.errors";
import type { PrismaBillingGuard } from "../../modules/billing/billing.guard";
import type { BillingService } from "../../modules/billing/billing.service";

export interface BillingRouterDeps {
  /** Null when billing is off: routes that need Stripe answer 503, the dashboard status says "fine". */
  service: BillingService | null;
  guard: PrismaBillingGuard;
  findClinic: (slug: string) => Promise<{ id: string }>;
  clinicExists: (clinicId: string) => Promise<boolean>;
  /**
   * Throws SANDBOX_ACTION_BLOCKED for a sandbox twin. Required, not optional, so a router built
   * without it fails to compile instead of letting a twin reach Stripe.
   */
  assertNotSandbox: (clinicId: string) => Promise<void>;
  staffKey?: string;
  /** Overrides "production refuses when no staff key is set". For tests. */
  failClosed?: boolean;
  /** Checkout requests per payment link per ten minutes. */
  inviteRateLimit?: number;
  /** Attempts per link per 10 minutes on the public prices route. Defaults to 60. */
  priceRateLimit?: number;
}

const roleHeader = (req: Request, name: string): string =>
  req.get(name)?.trim().toUpperCase() ?? "";

/** Writes for Voone's own admins. The frontend checks the session first; this is the second lock. */
const requireAdmin = (req: Request): void => {
  if (roleHeader(req, "x-actor-role") !== "VOONE_ADMIN") throw new BillingForbiddenError();
};

/** The customer portal can change the card and cancel, so it is for the clinic's owner only. */
const requireOwner = (req: Request): void => {
  if (roleHeader(req, "x-voone-role") !== "OWNER") {
    throw new BillingForbiddenError(
      "Solo la persona propietaria del centro puede gestionar la facturación."
    );
  }
};

const intervalSchema = z
  .enum(["month", "year"])
  .default("month")
  .transform((value) => (value === "year" ? ("YEAR" as const) : ("MONTH" as const)));

/** What the status routes say when billing is off: nothing is due and nothing is enforced. */
const BILLING_OFF = {
  enabled: false,
  status: "NONE",
  interval: null,
  currentPeriodEnd: null,
  billingStartsAt: null,
  allowed: true,
  banner: { kind: "none" }
} as const;

const inviteBody = z.object({ includesOnboarding: z.boolean().default(false) });
const priceCents = z.number().int().min(100).max(1_000_000).nullable().optional();
/** `null` clears a field back to the standard price; a missing key leaves it alone. */
const pricesBody = z
  .object({ monthlyCents: priceCents, yearlyCents: priceCents })
  .refine((body) => body.monthlyCents !== undefined || body.yearlyCents !== undefined);
const startBody = z.object({ billingStartsAt: z.string().datetime().nullable() });

/**
 * Billing's HTTP surface, except the Stripe webhook (see stripe-webhook.route.ts, which needs the
 * raw body). Three audiences: Voone admins (payment links, start dates), a clinic's owner (status,
 * portal) and, with a payment link as its only credential, the person paying.
 */
export const createBillingRouter = (deps: BillingRouterDeps): Router => {
  const router = Router();
  const requireStaff = createRequireStaffKeyInProduction(
    "staffKey" in deps ? deps.staffKey : config.STAFF_API_KEY,
    deps.failClosed ?? process.env.NODE_ENV === "production"
  );
  const inviteLimiter = createFixedWindowLimiter({
    // Per link, not per address: behind the frontend every visitor arrives from the same server
    // address, so a per-address bucket would be shared by every clinic.
    limit: deps.inviteRateLimit ?? 10,
    windowMs: 10 * 60 * 1000,
    key: (req) => req.params.token
  });

  // Its own bucket: the payment page reads prices on every visit, and a visitor who has used up the
  // checkout attempts must still see the amounts. Looser, since it only reads two numbers.
  const priceLimiter = createFixedWindowLimiter({
    limit: deps.priceRateLimit ?? 60,
    windowMs: 10 * 60 * 1000,
    key: (req) => req.params.token
  });

  const serviceOrThrow = (): BillingService => {
    if (!deps.service) throw new BillingNotConfiguredError();

    return deps.service;
  };

  router.post(
    "/admin/clinics/:clinicId/billing/invites",
    requireStaff,
    asyncHandler(async (req, res) => {
      requireAdmin(req);

      const service = serviceOrThrow();
      const body = inviteBody.safeParse(req.body ?? {});

      if (!body.success) {
        res.status(422).json({ code: "INVALID_BODY", message: "Datos no válidos." });

        return;
      }

      if (!(await deps.clinicExists(req.params.clinicId))) {
        res.status(404).json({ code: "CLINIC_NOT_FOUND", message: "Not found" });

        return;
      }

      // A payment link is for a real centre to pay Voone; a twin has nothing to pay for.
      await deps.assertNotSandbox(req.params.clinicId);

      res.status(201).json(await service.createInvite(req.params.clinicId, body.data));
    })
  );

  // By clinic id and not by slug, because the slug routes 404 a clinic that is not active yet and
  // the whole point is to take payment before it is.
  router.get(
    "/admin/clinics/:clinicId/billing",
    requireStaff,
    asyncHandler(async (req, res) => {
      requireAdmin(req);

      if (!(await deps.clinicExists(req.params.clinicId))) {
        res.status(404).json({ code: "CLINIC_NOT_FOUND", message: "Not found" });

        return;
      }

      if (!deps.service) {
        res.json(BILLING_OFF);

        return;
      }

      const [status, view] = await Promise.all([
        deps.service.statusFor(req.params.clinicId),
        deps.service.adminView(req.params.clinicId)
      ]);

      res.json({ enabled: true, ...status, ...view });
    })
  );

  router.patch(
    "/admin/clinics/:clinicId/billing/prices",
    requireStaff,
    asyncHandler(async (req, res) => {
      requireAdmin(req);

      const service = serviceOrThrow();
      const body = pricesBody.safeParse(req.body);

      if (!body.success) {
        res.status(422).json({ code: "INVALID_BODY", message: "Los precios no son válidos." });

        return;
      }

      // Before the service: it does not check the clinic, and a missing one would fail on the
      // foreign key as a 500.
      if (!(await deps.clinicExists(req.params.clinicId))) {
        res.status(404).json({ code: "CLINIC_NOT_FOUND", message: "Not found" });

        return;
      }

      await deps.assertNotSandbox(req.params.clinicId);

      res.json(await service.setCustomPrices(req.params.clinicId, body.data));
    })
  );

  router.post(
    "/admin/clinics/:clinicId/billing/prices/apply",
    requireStaff,
    asyncHandler(async (req, res) => {
      requireAdmin(req);

      const service = serviceOrThrow();

      if (!(await deps.clinicExists(req.params.clinicId))) {
        res.status(404).json({ code: "CLINIC_NOT_FOUND", message: "Not found" });

        return;
      }

      // This changes a live Stripe subscription: never for a twin.
      await deps.assertNotSandbox(req.params.clinicId);

      await service.applyPriceToSubscription(req.params.clinicId);

      res.json({ ok: true });
    })
  );

  router.patch(
    "/admin/clinics/:clinicId/billing",
    requireStaff,
    asyncHandler(async (req, res) => {
      requireAdmin(req);

      const service = serviceOrThrow();
      const body = startBody.safeParse(req.body);

      if (!body.success) {
        res.status(422).json({ code: "INVALID_BODY", message: "La fecha no es válida." });

        return;
      }

      if (!(await deps.clinicExists(req.params.clinicId))) {
        res.status(404).json({ code: "CLINIC_NOT_FOUND", message: "Not found" });

        return;
      }

      await deps.assertNotSandbox(req.params.clinicId);

      await service.setBillingStartsAt(
        req.params.clinicId,
        body.data.billingStartsAt ? new Date(body.data.billingStartsAt) : null
      );

      res.json({ ok: true });
    })
  );

  // Public: the link is the credential. It returns only a Stripe URL and nothing about the clinic.
  router.get(
    "/billing/invites/:token",
    inviteLimiter,
    asyncHandler(async (req, res) => {
      const service = serviceOrThrow();
      const interval = intervalSchema.safeParse(req.query.interval);

      if (!interval.success) {
        res.status(422).json({ code: "INVALID_INTERVAL", message: "Periodicidad no válida." });

        return;
      }

      res.json(await service.checkoutForInvite(req.params.token, interval.data));
    })
  );

  // Public, same credential as the checkout route but its own, looser limiter. Base amounts in
  // cents, before IVA, and nothing else about the clinic.
  router.get(
    "/billing/invites/:token/prices",
    priceLimiter,
    asyncHandler(async (req, res) => {
      res.json(await serviceOrThrow().invitePrices(req.params.token));
    })
  );

  router.get(
    "/clinics/:slug/billing",
    requireStaff,
    asyncHandler(async (req, res) => {
      const clinic = await deps.findClinic(req.params.slug);

      // Off means nothing is enforced, so there is nothing to show.
      if (!deps.service) {
        res.json(BILLING_OFF);

        return;
      }

      res.json({ enabled: true, ...(await deps.service.statusFor(clinic.id)) });
    })
  );

  router.post(
    "/clinics/:slug/billing/portal",
    requireStaff,
    asyncHandler(async (req, res) => {
      requireOwner(req);

      const service = serviceOrThrow();
      const clinic = await deps.findClinic(req.params.slug);

      // The portal changes the card and cancels at Stripe: never for a twin.
      await deps.assertNotSandbox(clinic.id);

      res.json(await service.portalFor(clinic.id));
    })
  );

  return router;
};
