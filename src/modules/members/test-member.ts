import type { Prisma } from "@prisma/client";

import { TestFlagNotAllowedError } from "../../common/errors/membership.errors";

/**
 * Shared filters for test members (Member.isTest): members of the real clinic who behave like
 * any other member but never count in a clinic or platform figure and never change real data.
 *
 * Every aggregate over members or their activity spreads one of these into its where clause,
 * so the rule lives in one place and a new query cannot quietly forget it.
 */

/** Spread into a Member where clause. */
export const REAL_MEMBER = { isTest: false } as const;

/** Spread into the where clause of any per-member table (visits, rewards, ledger rows). */
export const REAL_VISIT_MEMBER = { member: { isTest: false } } as const;

export type MemberKind = "all" | "real" | "test";

const MEMBER_KINDS: readonly MemberKind[] = ["all", "real", "test"];

/** A query-string value as a kind; anything else, including an array, is the fallback. */
export const parseMemberKind = (value: unknown, fallback: MemberKind): MemberKind =>
  MEMBER_KINDS.find((kind) => kind === value) ?? fallback;

export const memberKindWhere = (kind: MemberKind): Prisma.MemberWhereInput => {
  if (kind === "real") return { isTest: false };
  if (kind === "test") return { isTest: true };

  return {};
};

/**
 * A notification counts unless every delivery went to a test member. One with no deliveries
 * (not yet fanned out) counts, and so does one that reached any real member.
 */
export const NOT_TEST_ONLY_NOTIFICATION: Prisma.NotificationWhereInput = {
  NOT: { deliveries: { some: {}, every: { member: { isTest: true } } } }
};

/** A referral pays and counts only when neither side is a test member. */
export const REFERRAL_BOTH_REAL: Prisma.ReferralWhereInput = {
  referrer: { isTest: false },
  referred: { isTest: false }
};

/**
 * A referral between two members of the same kind: both test or both real. Test members refer
 * each other and are rewarded as any member is, but never reward or count for a real member, so
 * a figure for a member of one kind counts only the pairs of that kind.
 */
export const referralOfKind = (isTest: boolean): Prisma.ReferralWhereInput => ({
  referrer: { isTest },
  referred: { isTest }
});

/**
 * Refuses a request body that carries `isTest`, whatever its value. The flag is set once, by the
 * staff add; a sign-up or an edit that names it is refused rather than quietly stripped.
 */
export const refuseTestFlag = (body: unknown): void => {
  if (typeof body === "object" && body !== null && "isTest" in body) {
    throw new TestFlagNotAllowedError();
  }
};
