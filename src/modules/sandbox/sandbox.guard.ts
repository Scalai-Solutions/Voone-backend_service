import type { PrismaClient } from "@prisma/client";

import { SandboxBlockedError } from "./sandbox.errors";

/** A Prisma client or a transaction client: the guard only reads `Clinic`. */
type ClinicReader = Pick<PrismaClient, "clinic">;

/**
 * Whether the clinic is a sandbox twin. A clinic that does not exist is not a sandbox: whether
 * it is missing is for the caller's own 404, not for this guard.
 */
export const isSandboxClinic = async (prisma: ClinicReader, clinicId: string): Promise<boolean> => {
  const clinic = await prisma.clinic.findUnique({
    where: { id: clinicId },
    select: { isSandbox: true }
  });

  return clinic?.isSandbox === true;
};

/**
 * Refuses an action that must never leave a sandbox (mail, payment, tickets to Voone): 403
 * SANDBOX_ACTION_BLOCKED. Called at the top of each handler that would send or create something
 * outside the clinic, so every refusal is explicit and individually testable. A missing clinic
 * passes: its 404 belongs to the handler.
 */
export const assertNotSandbox = async (prisma: ClinicReader, clinicId: string): Promise<void> => {
  if (await isSandboxClinic(prisma, clinicId)) throw new SandboxBlockedError();
};
