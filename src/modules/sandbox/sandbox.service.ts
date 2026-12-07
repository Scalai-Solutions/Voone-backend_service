import { OnboardingProgramStatus, type PrismaClient } from "@prisma/client";

import { ClinicNotFoundError } from "../../common/errors/membership.errors";
import { isUniqueViolation } from "../../common/utils/prisma-errors";
import { generateClinicSlug } from "../../common/utils/short-code";
import { copyConfigurationInto, SANDBOX_NAME_PREFIX, type SandboxCopiedFrom } from "./sandbox.copy";
import { SandboxBlockedError } from "./sandbox.errors";
import { createRegistryRevoker, type RevokeWalletObject } from "./sandbox.wallet";
import { revokeTwinWalletObjects, wipeTwinRows } from "./sandbox.wipe";

/** Same bound the clinic provisioning uses: five in a row is not a collision a retry can fix. */
const SLUG_ATTEMPTS = 5;

/**
 * Wipe and re-copy share one transaction, which on a twin with many members is dozens of deletes.
 * Same budget as the admin hard delete, for the same reason: it is rare and the caller waits.
 */
const RESET_TIMEOUT_MS = 30_000;

export interface SandboxServiceDeps {
  /** Replaced in tests to force a slug collision. */
  generateSlug?: () => string;
  now?: () => Date;
  /**
   * Voids a wallet object at its provider, called for each of the twin's own objects before its
   * members are deleted. Production resolves the provider from the wallet registry; tests inject a
   * fake so no provider is ever called.
   */
  revokeWalletObject?: RevokeWalletObject;
}

export interface SandboxTwin {
  id: string;
  slug: string;
}

/**
 * The "Modo prueba" twin: a private, hidden copy of a real clinic's configuration where staff try
 * the product without touching real members, points or messages.
 *
 * Deliberately not `provisionClinic`: that function upserts an owner `User` and would re-point the
 * real owner's login at the twin. A twin has no users and no members.
 */
export class SandboxService {
  private readonly generateSlug: () => string;
  private readonly now: () => Date;
  private readonly revokeWalletObject: RevokeWalletObject;

  constructor(
    private readonly prisma: PrismaClient,
    deps: SandboxServiceDeps = {}
  ) {
    this.generateSlug = deps.generateSlug ?? generateClinicSlug;
    this.now = deps.now ?? (() => new Date());
    this.revokeWalletObject = deps.revokeWalletObject ?? createRegistryRevoker(prisma);
  }

  /**
   * The real clinic's twin, created and filled on first use.
   *
   * Two calls at the same moment still give one twin: the unique `sandboxOfId` decides, the loser's
   * transaction rolls back whole, and it returns the winner's twin with `created: false`.
   */
  async ensureTwin(realClinicId: string): Promise<{ twin: SandboxTwin; created: boolean }> {
    const existing = await this.findTwin(realClinicId);

    if (existing) {
      return { twin: existing, created: false };
    }

    const real = await this.prisma.clinic.findUnique({ where: { id: realClinicId } });

    if (!real) {
      throw new ClinicNotFoundError(realClinicId);
    }

    // A twin of a twin would have no meaning, and the unique key would let it exist.
    if (real.isSandbox) {
      throw new SandboxBlockedError();
    }

    let slug = this.generateSlug();

    for (let attempt = 1; attempt <= SLUG_ATTEMPTS; attempt += 1) {
      try {
        const twin = await this.createTwin(real, slug);

        return { twin, created: true };
      } catch (error) {
        if (!isUniqueViolation(error)) {
          throw error;
        }

        // Settled by the index: either another call made the twin first (return it), or the slug
        // was taken (try another). A unique violation with no usable detail is checked the same
        // way, because the twin lookup is what tells the two apart.
        const winner = await this.findTwin(realClinicId);

        if (winner) {
          return { twin: winner, created: false };
        }

        if (attempt === SLUG_ATTEMPTS) {
          throw error;
        }

        slug = this.generateSlug();
      }
    }

    // Unreachable: the final attempt either returns or throws.
    throw new SandboxBlockedError();
  }

  /**
   * Back to a fresh copy: wipes the twin's data and copies the real clinic's configuration in
   * again. The twin keeps its `Clinic` row, its `ClinicTemplate` row (updated in place, so its
   * Google class survives) and its `WalletClass` rows.
   *
   * Works on an empty twin and any number of times in a row. The wipe and the re-copy are one
   * transaction, so a failed copy undoes the wipe's database deletes. The wallet providers are
   * called first and outside it, and that cannot be undone: a revoked pass stays revoked (and the
   * provider's own revoke also drops that member's `WalletObject` row), so after a failed copy the
   * twin may have lost its test passes while keeping its other data. Running the reset again
   * finishes it. A provider that fails is logged and does not stop the reset.
   *
   * A real clinic with no twin yet gets one (already fresh), as entering test mode would.
   */
  async reset(realClinicId: string): Promise<{ twin: SandboxTwin }> {
    const { twin, created } = await this.ensureTwin(realClinicId);

    if (created) {
      return { twin };
    }

    await revokeTwinWalletObjects(this.prisma, twin.id, this.revokeWalletObject);

    await this.prisma.$transaction(
      async (tx) => {
        // Two resets of one twin (a double click, two tabs) take turns: the second waits here and
        // then wipes and copies again, instead of interleaving its deletes with the first's
        // inserts. Held until this transaction ends. hashtext maps the id to the lock's int key.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${twin.id}))`;
        await wipeTwinRows(tx, twin.id);
        await copyConfigurationInto(tx, realClinicId, twin.id, this.now());
      },
      { timeout: RESET_TIMEOUT_MS }
    );

    return { twin };
  }

  /**
   * Only the data wipe, with no re-copy: the twin's members and everything hanging off them,
   * notifications, change requests and the rest, its wallet objects revoked first. Refuses
   * (SandboxBlockedError) anything that is not a twin.
   */
  async wipeTwinData(twinId: string): Promise<void> {
    await revokeTwinWalletObjects(this.prisma, twinId, this.revokeWalletObject);
    await this.prisma.$transaction((tx) => wipeTwinRows(tx, twinId), {
      timeout: RESET_TIMEOUT_MS
    });
  }

  /**
   * Whether the real clinic has changed since the twin was copied: its live programme is another
   * version, or its template was saved since. A template save that changes nothing visible (the
   * wallet sync marking it ACTIVE) also counts, which only ever errs towards offering a reset.
   */
  async copyStatus(twinId: string): Promise<{ stale: boolean }> {
    const twin = await this.prisma.clinic.findUnique({
      where: { id: twinId },
      select: { isSandbox: true, sandboxOfId: true, sandboxCopiedFrom: true }
    });

    if (!twin?.isSandbox || !twin.sandboxOfId) {
      throw new ClinicNotFoundError(twinId);
    }

    const [live, template] = await Promise.all([
      this.prisma.onboardingProgram.findFirst({
        where: { clinicId: twin.sandboxOfId, status: OnboardingProgramStatus.ACTIVO },
        orderBy: { version: "desc" },
        select: { version: true }
      }),
      this.prisma.clinicTemplate.findUnique({
        where: { clinicId: twin.sandboxOfId },
        select: { updatedAt: true }
      })
    ]);

    const copied = twin.sandboxCopiedFrom as Partial<SandboxCopiedFrom> | null;

    // Never copied (no marker): treat as stale rather than guess.
    if (!copied) {
      return { stale: true };
    }

    return {
      stale:
        (copied.programVersion ?? null) !== (live?.version ?? null) ||
        (copied.templateUpdatedAt ?? null) !== (template?.updatedAt.toISOString() ?? null)
    };
  }

  /** The real clinic's twin, or null when it has none. Read-only: never creates one. */
  findTwin(realClinicId: string): Promise<SandboxTwin | null> {
    return this.prisma.clinic.findUnique({
      where: { sandboxOfId: realClinicId },
      select: { id: true, slug: true }
    });
  }

  /** The twin row and its copied configuration, in one transaction: both or neither. */
  private createTwin(
    real: { id: string; name: string; addressLine: string; pincode: string },
    slug: string
  ): Promise<SandboxTwin> {
    return this.prisma.$transaction(
      async (tx) => {
        const twin = await tx.clinic.create({
          data: {
            slug,
            name: `${SANDBOX_NAME_PREFIX}${real.name}`,
            addressLine: real.addressLine,
            pincode: real.pincode,
            // Hidden: out of the notification dispatcher and every active-clinic figure.
            isActive: false,
            isSandbox: true,
            sandboxOfId: real.id
            // contactEmail, contactPhone and every billing* column stay null on purpose: change
            // request mail and pass emails fall back to them.
          },
          select: { id: true, slug: true }
        });

        await copyConfigurationInto(tx, real.id, twin.id, this.now());

        return twin;
      },
      { timeout: 15_000 }
    );
  }
}
