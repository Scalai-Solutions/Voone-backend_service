import type { Prisma } from "@prisma/client";

import { deleteClinicMemberData } from "../clinics/clinic-deletion";
import { SandboxBlockedError } from "./sandbox.errors";
import type { RevokeWalletObject } from "./sandbox.wallet";

/** Apple serials are `voone-member-<memberId>` (see `PrismaLoyaltyCardAssembler`). No foreign key. */
const appleSerialOf = (memberId: string): string => `voone-member-${memberId}`;

/** Well under Postgres's bind-parameter limit, however many members a twin ends up with. */
const SERIAL_CHUNK = 1_000;

/**
 * Every wipe and revoke starts here. They delete data and call wallet providers, so a wrong id,
 * above all a real clinic's, must stop before anything happens.
 */
const assertIsTwin = async (db: Prisma.TransactionClient, twinId: string): Promise<void> => {
  const twin = await db.clinic.findUnique({
    where: { id: twinId },
    select: { isSandbox: true, sandboxOfId: true }
  });

  if (!twin?.isSandbox || !twin.sandboxOfId) {
    throw new SandboxBlockedError();
  }
};

/**
 * Phase one of a wipe: void each of the twin's wallet objects at its provider. Runs before (and
 * outside) the database transaction, because it is network work and because it must see the
 * objects before they are deleted.
 *
 * Reads only the twin's own wallet objects, so no ref can name a real clinic's. A provider that
 * fails or is not configured is logged and skipped: a test pass left alive at a provider is an
 * orphan the tester can live with, a reset or a clinic delete that cannot finish is not.
 */
export const revokeTwinWalletObjects = async (
  db: Prisma.TransactionClient,
  twinId: string,
  revoke: RevokeWalletObject
): Promise<void> => {
  await assertIsTwin(db, twinId);

  const objects = await db.walletObject.findMany({
    where: { member: { clinicId: twinId } },
    select: { memberId: true, provider: true, externalObjectId: true }
  });

  for (const object of objects) {
    try {
      const revoked = await revoke({
        provider: object.provider,
        externalId: object.externalObjectId,
        memberId: object.memberId
      });

      if (!revoked) {
        console.warn("[sandbox] wallet provider unavailable while wiping a test pass", {
          memberId: object.memberId,
          provider: object.provider
        });
      }
    } catch (error) {
      console.warn("[sandbox] wallet provider failed while wiping a test pass", {
        memberId: object.memberId,
        provider: object.provider,
        error: error instanceof Error ? error.message : String(error)
      });
    }
  }
};

/**
 * Phase two: delete every row that depends on the twin, inside the caller's transaction. The
 * `Clinic` row, its `ClinicTemplate` and its `WalletClass` rows are left alone (a reset keeps them
 * so the twin's Google class survives; the real clinic's hard delete removes them afterwards).
 *
 * The existing hard delete's member steps come from the shared list. This adds what a clinic
 * delete only removes by cascade, which a reset has no clinic delete to trigger, plus the tables
 * that have no foreign key at all:
 *
 * - Apple credentials and device registrations, keyed by the members' serials. Deleted before the
 *   members, while the serials can still be derived from them.
 * - member bonos, notifications and their audit log, change requests and their thread, template
 *   change history, saved audiences and locations (a tester can create the last two);
 * - the monthly notification counter, which nothing else ever resets.
 */
export const wipeTwinRows = async (tx: Prisma.TransactionClient, twinId: string): Promise<void> => {
  await assertIsTwin(tx, twinId);

  const members = await tx.member.findMany({ where: { clinicId: twinId }, select: { id: true } });
  const serials = members.map((member) => appleSerialOf(member.id));

  for (let start = 0; start < serials.length; start += SERIAL_CHUNK) {
    const chunk = serials.slice(start, start + SERIAL_CHUNK);

    await tx.applePassCredential.deleteMany({ where: { serialNumber: { in: chunk } } });
    await tx.passDeviceRegistration.deleteMany({ where: { serialNumber: { in: chunk } } });
  }

  await deleteClinicMemberData(tx, twinId);

  // Cascade on Member, but deleted explicitly so this list is the whole story. After the visits,
  // which point at them.
  await tx.memberBono.deleteMany({ where: { clinicId: twinId } });
  await tx.notificationAuditLog.deleteMany({ where: { clinicId: twinId } });
  await tx.notification.deleteMany({ where: { clinicId: twinId } });
  await tx.changeRequestMessage.deleteMany({ where: { request: { clinicId: twinId } } });
  await tx.changeRequest.deleteMany({ where: { clinicId: twinId } });
  // Plain clinicId, no foreign key: nothing would ever clean these up.
  await tx.templateChange.deleteMany({ where: { clinicId: twinId } });
  await tx.clinicAudience.deleteMany({ where: { clinicId: twinId } });
  await tx.clinicLocation.deleteMany({ where: { clinicId: twinId } });
  await tx.clinic.update({ where: { id: twinId }, data: { notificationsUsedThisMonth: 0 } });
};
