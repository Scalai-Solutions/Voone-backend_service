import { guardMemberCreation } from "../billing/guard-member-creation";
import type { BillingGuard } from "../billing/billing.guard";
import type { Clinic, Member, PrismaClient } from "@prisma/client";
import type { z } from "zod";

import { TestMemberContactError } from "../../common/errors/membership.errors";
import { isUniqueViolation } from "../../common/utils/prisma-errors";
import { withMemberCode } from "./member-code";
import { madridYear } from "./member-since";
import type { MembershipSignupInput, signupSourceSchema } from "./membership.schema";
import { baseTierCodeForClinic } from "../points/prisma-points-ledger.repository";
import { NORMALIZER_VERSION } from "./phone-es";

/**
 * How a member reached the programme. Stated by the caller rather than defaulted: the
 * column is a provenance record, and a default would quietly attribute a staff entry to
 * the public form.
 */
export type SignupSource = z.infer<typeof signupSourceSchema>;

export interface SignUpResult {
  /** False when the number was already a member. Not exposed — see the route. */
  created: boolean;
  /**
   * The new member, and null when the number already existed.
   *
   * Null is load-bearing rather than a convenience: it is what stops the route minting
   * a pass claim for someone else's member. Typing a stranger's number must not hand
   * over their card.
   */
  memberId: string | null;
}

/**
 * Refuses a sign-up that gives a test member's phone or email. Counting it as a re-scan would
 * leave a real person without a card, and creating them would give two people one contact.
 */
const refuseTestMemberContact = async (
  db: PrismaClient,
  clinicId: string,
  contact: { phone: string; email?: string }
): Promise<void> => {
  const tester = await db.member.findFirst({
    where: {
      clinicId,
      isTest: true,
      erasedAt: null,
      OR: [{ phone: contact.phone }, ...(contact.email ? [{ email: contact.email }] : [])]
    },
    select: { id: true }
  });

  if (tester) throw new TestMemberContactError();
};

/**
 * Registers a member of a clinic, idempotently.
 *
 * Inserts first and recovers from the conflict, rather than reading then writing. A
 * read-then-write is a time-of-check race: two reception-desk taps 40ms apart both see
 * "not found" and both insert. The unique index is the synchronization primitive here,
 * so no transaction is needed.
 */
export const signUpMember = async (
  db: PrismaClient,
  clinic: Clinic,
  input: MembershipSignupInput,
  source: SignupSource,
  now: Date = new Date(),
  billingGuard?: BillingGuard
): Promise<SignUpResult> => {
  let created: Member | null;

  await refuseTestMemberContact(db, clinic.id, input);

  // A clinic whose payment is not in order signs up no NEW members. Someone who is already a member
  // and scans again is recognised as before: that is a counter, not a new person.
  await guardMemberCreation(billingGuard, clinic.id, async () => {
    const known = await db.member.findUnique({
      where: { clinicId_phone: { clinicId: clinic.id, phone: input.phone } },
      select: { id: true }
    });

    return known !== null;
  });

  try {
    created = await insertMember(db, clinic, input, source, now);
  } catch (error) {
    if (!isUniqueViolation(error, ["clinicId", "phone"])) {
      throw error;
    }

    // Again, because the row that blocked the insert may be a test member created since the first
    // check. Outside the try below, which would swallow the refusal.
    await refuseTestMemberContact(db, clinic.id, input);

    try {
      // Addressed by the composite unique key directly, so this is one round trip and
      // cannot race with itself. Only the counters move: rewriting the name here would
      // let anyone who knows a phone number rename a real member, and that name is what
      // appears on the pass they show at reception.
      await db.member.update({
        where: { clinicId_phone: { clinicId: clinic.id, phone: input.phone } },
        // Only the counters move. Demographics are deliberately not rewritten here for
        // the same reason the name is not: a re-scan must not let anyone who knows a
        // phone number change what a real member said about themselves.
        data: { signupCount: { increment: 1 }, lastSignupAt: now }
      });
    } catch {
      // The row that blocked the insert is already gone — a concurrent erasure. Rethrow
      // the original conflict rather than retrying: a loop here would be an unbounded
      // spin under adversarial load on an unauthenticated endpoint.
      throw error;
    }

    return { created: false, memberId: null };
  }

  return { created: true, memberId: created.id };
};

/**
 * Inserts the member.
 *
 * A conflict on the phone number is deliberately NOT handled here: that one means a
 * re-scan at reception, which is an ordinary event handled by signUpMember. Only the
 * generated code is retried, inside withMemberCode.
 */
const insertMember = async (
  db: PrismaClient,
  clinic: Clinic,
  input: MembershipSignupInput,
  source: SignupSource,
  now: Date
): Promise<Member> => {
  const baseTier = await baseTierCodeForClinic(db, clinic.id);

  return withMemberCode((code) =>
    db.member.create({
      data: {
        clinicId: clinic.id,
        name: input.name,
        email: input.email,
        phone: input.phone,
        phoneRaw: input.phoneRaw,
        phoneRegionAssumed: input.phoneRegionAssumed,
        birthDate: input.birthDate,
        birthYear: input.birthYear,
        sex: input.sex,
        code,
        normalizerVersion: NORMALIZER_VERSION,
        memberSince: madridYear(now),
        tier: baseTier,
        consentMarketing: input.consentMarketing,
        consentMarketingAt: input.consentMarketing ? now : null,
        consentSource: source,
        // Snapshot, not a reference: the evidence is which notice the member was shown,
        // and a foreign key to an editable row would destroy it.
        privacyPolicyVersion: clinic.privacyPolicyVersion,
        privacyAcceptedAt: input.acceptedPrivacy ? now : null,
        lastSignupAt: now
      }
    })
  );
};
