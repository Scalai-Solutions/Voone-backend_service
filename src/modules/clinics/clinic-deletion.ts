import type { Prisma } from "@prisma/client";

/**
 * The hand-written delete list of a clinic, shared by the admin hard delete and the sandbox twin's
 * wipe so there is one list to keep complete.
 *
 * Every table holding a non-cascading foreign key to Member or Clinic must be cleared here, newest
 * dependants first, or Postgres rejects the delete with a foreign key violation (P2003). The two
 * halves are separate because a sandbox reset needs the first and never the second: the twin's
 * `Clinic` row, its template and its wallet classes stay.
 */

/**
 * Steps that never touch the `Clinic` row: everything a clinic's members own, then the members.
 * Safe to run on its own as a data wipe.
 */
export const deleteClinicMemberData = async (
  tx: Prisma.TransactionClient,
  clinicId: string
): Promise<void> => {
  // Restrict on Member, so it must go before the members themselves.
  await tx.notificationDelivery.deleteMany({ where: { member: { clinicId } } });
  // Rewards reference PaidVisit (redeemedVisitId) and OnboardingProgram, so they go first.
  await tx.memberReward.deleteMany({ where: { clinicId } });
  await tx.memberSaving.deleteMany({ where: { clinicId } });
  // Cascades on Clinic and Member and points at PaidVisit; deleted explicitly so this list is
  // the whole story.
  await tx.reviewFeedback.deleteMany({ where: { clinicId } });
  await tx.paidVisit.deleteMany({ where: { clinicId } });
  await tx.referral.deleteMany({ where: { clinicId } });
  await tx.pointsTransaction.deleteMany({ where: { clinicId } });
  // Cascades on Member, but deleted explicitly so this list is the whole story.
  await tx.passClaim.deleteMany({ where: { member: { clinicId } } });
  await tx.walletObject.deleteMany({ where: { member: { clinicId } } });
  await tx.member.deleteMany({ where: { clinicId } });
};

/**
 * The rest of the list, ending with the clinic itself: the wallet classes, template, legacy
 * treatments and users that restrict the clinic's delete. Everything else (catalogue, programmes,
 * bono plans, notifications, settings, automations and so on) follows the clinic by cascade.
 */
export const deleteClinicAndShell = async (
  tx: Prisma.TransactionClient,
  clinicId: string
): Promise<void> => {
  await tx.walletClass.deleteMany({ where: { clinicTemplate: { clinicId } } });
  await tx.clinicTemplate.deleteMany({ where: { clinicId } });
  await tx.clinicTreatment.deleteMany({ where: { clinicId } });
  await tx.user.deleteMany({ where: { clinicId } });
  await tx.clinic.delete({ where: { id: clinicId } });
};
