import type { BillingStatus } from "@prisma/client";

/** How long a clinic keeps working after a payment first fails, or after its billing start date. */
export const GRACE_DAYS = 14;

const DAY = 24 * 60 * 60 * 1000;

export interface BillingSnapshot {
  status: BillingStatus;
  currentPeriodEnd: Date | null;
  pastDueSince: Date | null;
  billingStartsAt: Date | null;
}

export type BillingBanner =
  | { kind: "none" }
  | { kind: "payment_failed"; accessUntil: Date }
  /** `accessUntil` is present while a deadline still runs, absent once access has stopped. */
  | { kind: "payment_required"; accessUntil?: Date };

export interface BillingAccess {
  allowed: boolean;
  banner: BillingBanner;
}

export interface AccessContext {
  /** Whether the clinic already has a published (ACTIVO) programme. */
  hasLiveProgramme: boolean;
}

const OK: BillingAccess = { allowed: true, banner: { kind: "none" } };
const BLOCKED: BillingAccess = { allowed: false, banner: { kind: "payment_required" } };

const plusGrace = (from: Date) => new Date(from.getTime() + GRACE_DAYS * DAY);

/**
 * The one rule that decides whether a clinic may sign up members and record visits. Pure:
 * everything else asks it and nothing else decides.
 *
 * Order matters. A clinic that has paid is fine whatever else is on its row. A clinic that was
 * live before billing existed is untouched until an admin gives it a start date; without that,
 * the first deploy would switch off every live clinic. The grace runs from the first failed
 * charge, or from the start date, and a past-due row whose start was never recorded is given the
 * benefit of the doubt, because cutting a clinic off by mistake in front of its clients is worse
 * than a few extra days.
 */
export const billingAccess = (
  billing: BillingSnapshot | null,
  now: Date,
  { hasLiveProgramme }: AccessContext
): BillingAccess => {
  if (billing?.status === "ACTIVE") return OK;

  if (billing?.status === "PAST_DUE") {
    const since = billing.pastDueSince ?? billing.currentPeriodEnd ?? now;
    const accessUntil = plusGrace(since);

    if (billing.pastDueSince === null || now < accessUntil) {
      return { allowed: true, banner: { kind: "payment_failed", accessUntil } };
    }

    return BLOCKED;
  }

  if (billing?.status === "CANCELED") return BLOCKED;

  // NONE, or no row at all.
  const startsAt = billing?.billingStartsAt ?? null;

  if (startsAt) {
    if (now < startsAt) return OK;

    const accessUntil = plusGrace(startsAt);

    return now < accessUntil
      ? { allowed: true, banner: { kind: "payment_required", accessUntil } }
      : BLOCKED;
  }

  return hasLiveProgramme ? OK : BLOCKED;
};

/**
 * Whether a draft may become a clinic's first live programme. Payment unlocks this; it does not
 * publish by itself, so the team still reviews the programme. A clinic that already has a live
 * programme is only replacing it, and an admin-set start date counts as a decision to bill later.
 */
export const canPublishFirstProgramme = (
  billing: BillingSnapshot | null,
  { hasLiveProgramme }: AccessContext
): boolean =>
  hasLiveProgramme || billing?.status === "ACTIVE" || (billing?.billingStartsAt ?? null) !== null;
