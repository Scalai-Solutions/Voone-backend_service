import type { BillingStatus } from "@prisma/client";
import { describe, expect, it } from "vitest";

import {
  GRACE_DAYS,
  billingAccess,
  canPublishFirstProgramme,
  type BillingSnapshot
} from "../../src/modules/billing/billing-access";

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-12-10T12:00:00.000Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const ahead = (ms: number) => new Date(NOW.getTime() + ms);

const snap = (over: Partial<BillingSnapshot> & { status: BillingStatus }): BillingSnapshot => ({
  currentPeriodEnd: null,
  pastDueSince: null,
  billingStartsAt: null,
  ...over
});

const LIVE = { established: true };
const NONE_LIVE = { established: false };

describe("billingAccess", () => {
  it("allows a paid clinic with no banner", () => {
    expect(billingAccess(snap({ status: "ACTIVE" }), NOW, NONE_LIVE)).toEqual({
      allowed: true,
      banner: { kind: "none" }
    });
  });

  it("allows a past-due clinic inside the grace and says when access stops", () => {
    const since = ago(GRACE_DAYS * DAY - 60_000);
    const result = billingAccess(snap({ status: "PAST_DUE", pastDueSince: since }), NOW, LIVE);

    expect(result.allowed).toBe(true);
    expect(result.banner).toEqual({
      kind: "payment_failed",
      accessUntil: new Date(since.getTime() + GRACE_DAYS * DAY)
    });
  });

  it("refuses a past-due clinic once the grace has run out", () => {
    const result = billingAccess(
      snap({ status: "PAST_DUE", pastDueSince: ago(GRACE_DAYS * DAY) }),
      NOW,
      LIVE
    );

    expect(result).toEqual({ allowed: false, banner: { kind: "payment_required" } });
  });

  it("counts the grace from the paid-up date when the start of trouble was not recorded", () => {
    const recent = billingAccess(
      snap({ status: "PAST_DUE", currentPeriodEnd: ago(2 * DAY) }),
      NOW,
      LIVE
    );
    const old = billingAccess(
      snap({ status: "PAST_DUE", currentPeriodEnd: ago(20 * DAY) }),
      NOW,
      LIVE
    );

    expect(recent.allowed).toBe(true);
    expect(recent.banner.kind).toBe("payment_failed");
    expect(old).toEqual({ allowed: false, banner: { kind: "payment_required" } });
  });

  it("never cuts off a past-due clinic with no date at all to count from", () => {
    const result = billingAccess(snap({ status: "PAST_DUE" }), NOW, LIVE);

    expect(result.allowed).toBe(true);
    expect(result.banner.kind).toBe("payment_failed");
  });

  it("refuses a cancelled clinic, even one that is live", () => {
    expect(billingAccess(snap({ status: "CANCELED" }), NOW, LIVE)).toEqual({
      allowed: false,
      banner: { kind: "payment_required" }
    });
  });

  describe("a clinic that was live before billing existed", () => {
    it("is untouched with no billing row at all", () => {
      expect(billingAccess(null, NOW, LIVE)).toEqual({ allowed: true, banner: { kind: "none" } });
    });

    it("is untouched with a NONE row and no start date", () => {
      expect(billingAccess(snap({ status: "NONE" }), NOW, LIVE)).toEqual({
        allowed: true,
        banner: { kind: "none" }
      });
    });

    it("is allowed with no banner before its start date", () => {
      const result = billingAccess(
        snap({ status: "NONE", billingStartsAt: ahead(5 * DAY) }),
        NOW,
        LIVE
      );

      expect(result).toEqual({ allowed: true, banner: { kind: "none" } });
    });

    it("is allowed with a deadline inside the grace after its start date", () => {
      const start = ago(3 * DAY);
      const result = billingAccess(snap({ status: "NONE", billingStartsAt: start }), NOW, LIVE);

      expect(result).toEqual({
        allowed: true,
        banner: {
          kind: "payment_required",
          accessUntil: new Date(start.getTime() + GRACE_DAYS * DAY)
        }
      });
    });

    it("is refused once the grace after its start date has run out", () => {
      const result = billingAccess(
        snap({ status: "NONE", billingStartsAt: ago(GRACE_DAYS * DAY) }),
        NOW,
        LIVE
      );

      expect(result).toEqual({ allowed: false, banner: { kind: "payment_required" } });
    });

    it("is allowed again as soon as it pays", () => {
      const result = billingAccess(
        snap({ status: "ACTIVE", billingStartsAt: ago(30 * DAY) }),
        NOW,
        LIVE
      );

      expect(result).toEqual({ allowed: true, banner: { kind: "none" } });
    });
  });

  it("refuses a clinic with no billing and no live programme", () => {
    expect(billingAccess(null, NOW, NONE_LIVE)).toEqual({
      allowed: false,
      banner: { kind: "payment_required" }
    });
  });
});

describe("canPublishFirstProgramme", () => {
  it("lets a clinic that already has a live programme publish a new version", () => {
    expect(canPublishFirstProgramme(null, LIVE)).toBe(true);
  });

  it("lets a paid clinic publish", () => {
    expect(canPublishFirstProgramme(snap({ status: "ACTIVE" }), NONE_LIVE)).toBe(true);
  });

  it("lets a clinic with a billing start date publish, whatever the date", () => {
    const past = snap({ status: "NONE", billingStartsAt: ago(40 * DAY) });
    const future = snap({ status: "NONE", billingStartsAt: ahead(40 * DAY) });

    expect(canPublishFirstProgramme(past, NONE_LIVE)).toBe(true);
    expect(canPublishFirstProgramme(future, NONE_LIVE)).toBe(true);
  });

  it.each(["NONE", "PAST_DUE", "CANCELED"] as const)(
    "refuses a new clinic that is %s",
    (status) => {
      expect(canPublishFirstProgramme(snap({ status }), NONE_LIVE)).toBe(false);
    }
  );

  it("refuses a clinic with no billing row and no live programme", () => {
    expect(canPublishFirstProgramme(null, NONE_LIVE)).toBe(false);
  });
});
