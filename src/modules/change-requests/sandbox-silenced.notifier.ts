import type { PrismaClient } from "@prisma/client";

import { isSandboxClinic } from "../sandbox/sandbox.guard";
import type { ChangeRequestNotifier } from "./notifier";

/**
 * A ticket of a sandbox twin is told to nobody: not to Voone's support address, not to the clinic's
 * owners or billing address (those are the REAL clinic's people, copied or typed into test mode).
 * Wraps the real notifier, so every hook (create, reply, reopen, status) is covered in one place
 * and a hook added later has to go through here. A real clinic's call is passed straight on.
 */
export class SandboxSilencedNotifier implements ChangeRequestNotifier {
  constructor(
    private readonly prisma: Pick<PrismaClient, "clinic">,
    private readonly inner: ChangeRequestNotifier
  ) {}

  onCreated: ChangeRequestNotifier["onCreated"] = async (request) => {
    if (await isSandboxClinic(this.prisma, request.clinicId)) return;

    await this.inner.onCreated(request);
  };

  onOwnerReply: ChangeRequestNotifier["onOwnerReply"] = async (request, message, reopenedFrom) => {
    if (await isSandboxClinic(this.prisma, request.clinicId)) return;

    await this.inner.onOwnerReply(request, message, reopenedFrom);
  };

  onAdminReply: ChangeRequestNotifier["onAdminReply"] = async (request, message) => {
    if (await isSandboxClinic(this.prisma, request.clinicId)) return;

    await this.inner.onAdminReply(request, message);
  };

  onStatusChanged: ChangeRequestNotifier["onStatusChanged"] = async (
    request,
    previous,
    changedBy
  ) => {
    if (await isSandboxClinic(this.prisma, request.clinicId)) return;

    await this.inner.onStatusChanged(request, previous, changedBy);
  };
}
