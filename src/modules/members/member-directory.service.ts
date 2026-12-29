import {
  OnboardingProgramStatus,
  WalletProviderType,
  WalletSyncStatus,
  type Prisma,
  type PrismaClient
} from "@prisma/client";

import {
  MemberKindMismatchError,
  MemberNotFoundError,
  MemberPhoneTakenError
} from "../../common/errors/membership.errors";
import type { MemberUpdateInput } from "./membership.schema";
import { toPoints } from "../onboarding/runtime/points-unit";
import { listTreatments } from "../treatments/treatment-catalogue.service";
import type { CardRef } from "../../wallet/engine/wallet-pass-provider.interface";
import { tierLabelFor } from "./member-tier";
import { memberKindWhere, referralOfKind, type MemberKind } from "./test-member";
import { isDoublePointsPerk } from "../onboarding/runtime/rules";
import { VOID_REASON } from "../onboarding/runtime/visit-reason";
import { activeProgramView } from "../onboarding/runtime/program-tier.port";
import {
  appleUpdatesRegisteredFor,
  applePassTypeIdentifier
} from "../../wallet/apple-updates-registered";
import { PrismaPassDeviceRepository } from "../../wallet/prisma-pass-device.repository";

/** Mirrors the dashboard's own union. "unavailable" means the provider is not configured. */
export type ProviderStatus = "added" | "not_added" | "unavailable" | "failed";

export interface MemberSummary {
  id: string;
  name: string;
  /**
   * The five-character number printed on the member's card.
   *
   * Null for members who signed up before Member.code existed and have not been
   * backfilled. See scripts/backfill-member-codes.ts.
   */
  code: string | null;
  /** Phone if we have one, otherwise email. What reception uses to recognise someone. */
  identity: string;
  /** Carried separately from identity, which collapses to one of the two. */
  email: string | null;
  /** Canonical E.164, so the edit form prefills what is stored rather than a guess. */
  phone: string | null;
  /** ISO date (YYYY-MM-DD) when captured by the current sign-up form. */
  birthDate: string | null;
  /** Fallback for older sign-ups that only captured a year. */
  birthYear: number | null;
  sex: string | null;
  /** True for a test member: shown to the clinic with a tag, never counted in any figure. */
  isTest: boolean;
  templateId: string;
  templateName: string;
  points: number;
  moneySpent: number;
  lastVisitedAt: string | null;
  tier: string;
  walletStatus: Record<"apple" | "google", ProviderStatus>;
  /**
   * Whether a phone is registered to be told when this member's Apple card changes.
   *
   *  - true: at least one device is registered.
   *  - false: none is, but the card was downloaded or a phone registered before, so it is
   *    on a phone that will not be updated (typically Automatic Updates turned off).
   *  - null: unknown. No SYNCED Apple card, Apple unavailable here (not configured, or
   *    the pass type unreadable), or no evidence the card was ever installed. Existing
   *    members read null until they next download the pass or register a phone.
   *
   * Additive: walletStatus.apple is unchanged.
   */
  appleUpdatesRegistered: boolean | null;
  history: Array<{
    id: string;
    label: string;
    points: number;
    date: string;
    /** The visit this row records, for a row the dashboard may offer to void. */
    visitId?: string;
    /** True on the row that took a voided visit's progress back: that visit is no longer valid. */
    voided?: boolean;
  }>;
  /**
   * Their recommendations, on the detail view of a member of a clinic with a live programme.
   * Absent everywhere else: a clinic with no programme has no referral rewards to count.
   */
  referral?: ReferralSummary;
}

/** How many people a member has recommended, and where that stands on the clinic's ladder. */
export interface ReferralSummary {
  /** People who signed up with the member's code. */
  referred: number;
  /** Of those, the ones whose first treatment payment has counted. Only these earn rewards. */
  counted: number;
  /** Every step of the clinic's ladder, with whether the member has reached it. */
  steps: Array<{ n: number; title: string; reached: boolean }>;
  /** The next step still to reach, and how many more counted referrals it needs. */
  next: { n: number; title: string; remaining: number } | null;
}

export interface ListMembersOptions {
  clinicId: string;
  /** Matches name, phone or email. */
  query?: string;
  /**
   * The tier label the list shows (see tierLabelFor), so filtering by the clinic's base tier
   * also finds the members who hold no tier yet and are shown under it.
   */
  tier?: string;
  /** Real members, test members, or both. Both when absent. */
  kind?: MemberKind;
  limit: number;
  offset: number;
}

export interface DeleteMemberOptions {
  clinicId: string;
  memberId: string;
  revokeCard: (ref: CardRef) => Promise<boolean>;
}

/**
 * How many ledger rows a member summary carries.
 *
 * The list shows a few recent movements per member; the detail view shows the same field
 * with more. Bounded either way — a member with years of visits must not turn one list
 * request into thousands of rows.
 */
const LIST_HISTORY = 3;
const DETAIL_HISTORY = 50;

type SpendingStats = { moneySpent: number; lastVisitedAt: string | null };

/** A visit that earned no points (medicine), with what was paid so staff see it counted. */
export const zeroPointVisitLabel = (reason: string | null, paidCents: number): string => {
  const paid =
    paidCents > 0
      ? ` · ${(paidCents / 100).toLocaleString("es-ES", { style: "currency", currency: "EUR" })}`
      : "";

  return `${reason ?? "Visita de pago"}${paid} (no suma puntos)`;
};

const splitTreatmentNames = (reason: string | null): string[] =>
  reason
    ? reason
        .split(" + ")
        .map((name) => name.trim().toLowerCase())
        .filter(Boolean)
    : [];

const statusFor = (
  row: { status: WalletSyncStatus } | undefined,
  configured: boolean
): ProviderStatus => {
  // "unavailable" is about US, not the member: the provider is not configured, so no
  // member could have a card with it. Reporting "not_added" would invite staff to keep
  // asking a member to add one.
  if (!configured) return "unavailable";
  if (!row) return "not_added";
  if (row.status === WalletSyncStatus.FAILED) return "failed";
  if (row.status === WalletSyncStatus.SYNCED) return "added";

  // PENDING: issued but not yet confirmed with the provider.
  return "not_added";
};

export class MemberDirectoryService {
  constructor(
    private readonly prisma: PrismaClient,
    /** Which providers the registry actually accepted, so "unavailable" is truthful. */
    private readonly configured: () => Set<WalletProviderType>,
    /** The certificate's pass type, or null when Apple is unusable. Injectable for tests. */
    private readonly applePassType: () => string | null = applePassTypeIdentifier
  ) {}

  async list(options: ListMembersOptions): Promise<MemberSummary[]> {
    const members = await this.prisma.member.findMany({
      where: await this.listWhere(options),
      orderBy: { createdAt: "desc" },
      take: options.limit,
      skip: options.offset,
      select: this.selection(LIST_HISTORY)
    });

    // The registrations lookup and the spending stats are independent reads.
    const [summaries, appleUpdates] = await Promise.all([
      this.withSpendingStats(
        members.map((member) => this.toSummary(member, null)),
        options.clinicId
      ),
      this.appleUpdates(members)
    ]);

    return this.withAppleUpdates(summaries, appleUpdates);
  }

  /**
   * How many members match, for the same clinic and search as list(), so a paged screen can
   * say "page 2 of 7" and show the clinic's total without loading every row.
   */
  async count(options: Omit<ListMembersOptions, "limit" | "offset">): Promise<number> {
    return this.prisma.member.count({ where: await this.listWhere(options) });
  }

  /**
   * How many real and how many test members the clinic has, whatever the search, tier or kind
   * a screen is showing, so it can label its real/test switch. Erased members are neither.
   */
  async kindCounts(clinicId: string): Promise<{ real: number; test: number }> {
    const [real, test] = await Promise.all([
      this.prisma.member.count({ where: { clinicId, erasedAt: null, ...memberKindWhere("real") } }),
      this.prisma.member.count({ where: { clinicId, erasedAt: null, ...memberKindWhere("test") } })
    ]);

    return { real, test };
  }

  /**
   * Every tier label the clinic's members are shown under, with how many hold each, for the
   * members screen's filter. Read from the members themselves rather than the template, so a
   * tier a member still holds after the ladder was renamed stays findable.
   *
   * Real members only unless a kind says otherwise: the tiers are a figure about the clinic's
   * members, and a test member is not one.
   */
  async tiers(
    clinicId: string,
    kind: MemberKind = "real"
  ): Promise<Array<{ tier: string; count: number }>> {
    const [groups, fallback] = await Promise.all([
      this.prisma.member.groupBy({
        by: ["tier"],
        where: { clinicId, erasedAt: null, ...memberKindWhere(kind) },
        _count: { _all: true }
      }),
      this.fallbackTier(clinicId)
    ]);
    const counts = new Map<string, number>();

    for (const group of groups) {
      const label = group.tier || fallback;

      counts.set(label, (counts.get(label) ?? 0) + group._count._all);
    }

    return [...counts]
      .map(([tier, count]) => ({ tier, count }))
      .sort((a, b) => b.count - a.count || a.tier.localeCompare(b.tier, "es"));
  }

  /** What a member of this clinic with no stored tier is shown as; the same rule as toSummary. */
  private async fallbackTier(clinicId: string): Promise<string> {
    const clinic = await this.prisma.clinic.findUnique({
      where: { id: clinicId },
      select: {
        template: { select: { tierRewards: true } },
        onboardingPrograms: {
          where: { status: OnboardingProgramStatus.ACTIVO },
          take: 1,
          select: { id: true }
        }
      }
    });

    return tierLabelFor(
      null,
      clinic?.template?.tierRewards,
      (clinic?.onboardingPrograms.length ?? 0) > 0
    );
  }

  /** The filter list() and count() share, so the total always matches the rows paged through. */
  private async listWhere(
    options: Pick<ListMembersOptions, "clinicId" | "query" | "tier" | "kind">
  ): Promise<Prisma.MemberWhereInput> {
    const search = this.searchWhere(options);

    if (!options.tier) return search;

    // A member with no stored tier is listed under the clinic's base tier, so that filter
    // must find them too, or the count under a tier would disagree with the rows shown.
    const fallback = await this.fallbackTier(options.clinicId);
    const tier: Prisma.MemberWhereInput =
      options.tier === fallback
        ? { OR: [{ tier: options.tier }, { tier: null }, { tier: "" }] }
        : { tier: options.tier };

    return { AND: [search, tier] };
  }

  private searchWhere(
    options: Pick<ListMembersOptions, "clinicId" | "query" | "kind">
  ): Prisma.MemberWhereInput {
    const q = options.query?.trim();

    return {
      clinicId: options.clinicId,
      // An erased member is not a member. The row survives only to keep the ledger's
      // foreign keys intact.
      erasedAt: null,
      ...memberKindWhere(options.kind ?? "all"),
      ...(q
        ? {
            OR: [
              { name: { contains: q, mode: "insensitive" as const } },
              // The number on the member's card. Matched exactly rather than by
              // substring, and case-insensitively because the code is printed
              // uppercase and nobody types it that way: five characters are short
              // enough that `contains` would make "K7M2Q" match on fragments of
              // unrelated codes, which is the opposite of what a reception desk needs.
              { code: { equals: q, mode: "insensitive" as const } },
              { phone: { contains: q } },
              { email: { contains: q, mode: "insensitive" as const } }
            ]
          }
        : {})
    };
  }

  /** With a clinicId, a member of another clinic is not found, as if it did not exist. */
  async get(memberId: string, clinicId?: string): Promise<MemberSummary> {
    const member = await this.prisma.member.findUnique({
      where: { id: memberId },
      select: this.selection(DETAIL_HISTORY)
    });

    if (!member || member.erasedAt || (clinicId && member.clinicId !== clinicId)) {
      throw new MemberNotFoundError(memberId);
    }

    const [summaries, appleUpdates] = await Promise.all([
      this.withSpendingStats([this.toSummary(member, null)], member.clinicId),
      this.appleUpdates([member])
    ]);

    const [summary] = this.withAppleUpdates(summaries, appleUpdates);
    const referral = await this.referralSummary(member.id, member.clinicId, member.isTest);

    return referral ? { ...summary, referral } : summary;
  }

  private async referralSummary(
    memberId: string,
    clinicId: string,
    isTest: boolean
  ): Promise<ReferralSummary | null> {
    const active = await activeProgramView(this.prisma, clinicId);

    if (!active) return null;

    // A member's own figures cover the referrals of their own kind: a real member sees none of a
    // test member's, and a test member sees their test-to-test ones.
    const ofKind = referralOfKind(isTest);
    const [referred, counted] = await Promise.all([
      this.prisma.referral.count({ where: { referrerId: memberId, ...ofKind } }),
      this.prisma.referral.count({
        where: { referrerId: memberId, countedAt: { not: null }, ...ofKind }
      })
    ]);
    const steps = active.view.referral.map((step) => ({
      n: step.n,
      title: step.title,
      reached: counted >= step.n
    }));
    const next = steps.find((step) => !step.reached);

    return {
      referred,
      counted,
      steps,
      next: next ? { n: next.n, title: next.title, remaining: next.n - counted } : null
    };
  }

  /**
   * Edit a member's own details: name, phone, email, date of birth, sex. Each field is
   * absent-means-unchanged; the pipelines (name cleaning, phone normalisation, the 16-plus
   * gate) are the sign-up ones, so the two surfaces cannot drift.
   *
   * A phone that another member of the clinic already holds is a 409, not a silent second
   * row: the phone is the identity. When the name or phone changes, the wallet pass is
   * re-synced — the card carries both.
   */
  async update(options: {
    clinicId: string;
    memberId: string;
    patch: MemberUpdateInput;
    syncMemberCard: (memberId: string) => void;
  }): Promise<MemberSummary> {
    const member = await this.prisma.member.findFirst({
      where: { id: options.memberId, clinicId: options.clinicId, erasedAt: null },
      select: { id: true, isTest: true }
    });

    if (!member) throw new MemberNotFoundError(options.memberId);

    const patch = options.patch;

    if (patch.phone) {
      const clash = await this.prisma.member.findFirst({
        where: {
          clinicId: options.clinicId,
          phone: patch.phone.e164,
          id: { not: member.id },
          erasedAt: null
        },
        select: { id: true }
      });

      if (clash) throw new MemberPhoneTakenError();
    }

    // An email held by a live member of the other kind would make that person's next sign-up a
    // TEST_MEMBER_CONTACT refusal, or a staff add of either kind a mismatch.
    if (patch.email) {
      const otherKind = await this.prisma.member.findFirst({
        where: {
          clinicId: options.clinicId,
          email: patch.email,
          isTest: !member.isTest,
          erasedAt: null
        },
        select: { id: true }
      });

      if (otherKind) throw new MemberKindMismatchError(member.isTest);
    }

    await this.prisma.member.update({
      where: { id: member.id },
      data: {
        ...(patch.name !== undefined && { name: patch.name }),
        ...(patch.phone !== undefined && {
          phone: patch.phone?.e164 ?? null,
          phoneRaw: patch.phone?.raw ?? null,
          phoneRegionAssumed: patch.phone?.regionAssumed ?? false
        }),
        ...(patch.email !== undefined && { email: patch.email ?? null }),
        ...(patch.birthDate !== undefined && {
          birthDate: patch.birthDate ?? null,
          // The same fallback the sign-up writes, so the dashboard's age column keeps
          // working for a member whose date was cleared or replaced.
          birthYear: patch.birthDate ? patch.birthDate.getUTCFullYear() : null
        }),
        ...(patch.sex !== undefined && { sex: patch.sex ?? null })
      }
    });

    // The pass carries the name, and the phone is what reception reads out. A change to
    // either must reach the wallet or the card stops matching what the desk sees.
    if (patch.name !== undefined || patch.phone !== undefined) {
      options.syncMemberCard(member.id);
    }

    return this.get(member.id);
  }

  async delete(options: DeleteMemberOptions): Promise<void> {
    const member = await this.prisma.member.findFirst({
      where: { id: options.memberId, clinicId: options.clinicId, erasedAt: null },
      select: {
        id: true,
        walletObjects: { select: { provider: true, externalObjectId: true } }
      }
    });

    if (!member) {
      throw new MemberNotFoundError(options.memberId);
    }

    for (const object of member.walletObjects) {
      const revoked = await options.revokeCard({
        provider: object.provider,
        externalId: object.externalObjectId,
        memberId: member.id
      });

      if (!revoked) {
        console.warn("[members] wallet provider unavailable during member deletion", {
          memberId: member.id,
          provider: object.provider
        });
      }
    }

    const now = new Date();

    // The member's bonos go too: they hold treatment names, which is exactly the data
    // erasure must remove. The visits that consumed them survive with amounts only.
    const [, , , , , updated] = await this.prisma.$transaction([
      this.prisma.memberBono.deleteMany({ where: { memberId: member.id } }),
      // The member row is overwritten, not deleted, so this table's cascade never fires.
      this.prisma.memberWalletMessage.deleteMany({ where: { memberId: member.id } }),
      // Their ratings and where they went next, from the review request's rating page.
      this.prisma.reviewFeedback.deleteMany({ where: { memberId: member.id } }),
      this.prisma.passClaim.deleteMany({ where: { memberId: member.id } }),
      this.prisma.walletObject.deleteMany({ where: { memberId: member.id } }),
      this.prisma.member.updateMany({
        where: { id: member.id, clinicId: options.clinicId, erasedAt: null },
        data: {
          erasedAt: now,
          name: "Miembro eliminado",
          phone: null,
          email: null,
          code: null,
          pointsBalance: 0,
          lifetimePoints: 0,
          tier: null,
          phoneRaw: null,
          phoneRegionAssumed: false,
          memberSince: null,
          birthYear: null,
          birthDate: null,
          sex: null,
          consentMarketing: false,
          consentMarketingAt: null,
          privacyPolicyVersion: null,
          signupCount: 0,
          lastSignupAt: now
        }
      })
    ]);

    if (updated.count === 0) {
      throw new MemberNotFoundError(options.memberId);
    }
  }

  private selection(historyTake: number) {
    return {
      id: true,
      name: true,
      code: true,
      phone: true,
      email: true,
      birthDate: true,
      birthYear: true,
      sex: true,
      isTest: true,
      clinicId: true,
      pointsBalance: true,
      tier: true,
      erasedAt: true,
      clinic: {
        select: {
          template: { select: { id: true, programName: true, tierRewards: true } },
          // Whether a programme is live, for the label of a member with no tier.
          onboardingPrograms: {
            where: { status: OnboardingProgramStatus.ACTIVO },
            take: 1,
            select: { id: true }
          }
        }
      },
      walletObjects: { select: { provider: true, status: true, externalObjectId: true } },
      pointsLedger: {
        orderBy: { createdAt: "desc" as const },
        take: historyTake,
        select: {
          id: true,
          points: true,
          kind: true,
          reason: true,
          sourceRef: true,
          createdAt: true
        }
      },
      // A visit that earned nothing (medicine) has no ledger row, so the history reads it here.
      paidVisits: {
        where: { progressAwarded: 0, voidedAt: null },
        orderBy: { occurredAt: "desc" as const },
        take: historyTake,
        select: { id: true, reason: true, paidCents: true, occurredAt: true }
      },
      // Programme rewards are redeemed outside the ledger, so the history reads them here.
      rewards: {
        where: { redeemedAt: { not: null } },
        orderBy: { redeemedAt: "desc" as const },
        take: historyTake,
        select: { id: true, kind: true, title: true, detail: true, redeemedAt: true }
      }
    };
  }

  private withAppleUpdates(
    summaries: MemberSummary[],
    appleUpdates: Map<string, boolean | null>
  ): MemberSummary[] {
    return summaries.map((summary) => ({
      ...summary,
      appleUpdatesRegistered: appleUpdates.get(summary.id) ?? null
    }));
  }

  /** At most two lookups for every member given; null for all when Apple is unavailable. */
  private appleUpdates(
    members: Array<{
      id: string;
      walletObjects: Array<{
        provider: WalletProviderType;
        status: WalletSyncStatus;
        externalObjectId: string;
      }>;
    }>
  ): Promise<Map<string, boolean | null>> {
    const passType = this.configured().has(WalletProviderType.APPLE) ? this.applePassType() : null;

    return appleUpdatesRegisteredFor(
      new PrismaPassDeviceRepository(this.prisma),
      passType,
      members
    );
  }

  private toSummary(
    member: {
      id: string;
      name: string;
      code: string | null;
      phone: string | null;
      email: string | null;
      birthDate: Date | null;
      birthYear: number | null;
      sex: string | null;
      isTest: boolean;
      clinicId: string;
      pointsBalance: number;
      tier: string | null;
      clinic: {
        template: { id: string; programName: string; tierRewards: unknown } | null;
        onboardingPrograms?: Array<{ id: string }>;
      };
      walletObjects: Array<{ provider: WalletProviderType; status: WalletSyncStatus }>;
      pointsLedger: Array<{
        id: string;
        points: number;
        kind: string;
        reason: string | null;
        /** For a visit's credit, the visit's id. */
        sourceRef?: string | null;
        createdAt: Date;
      }>;
      rewards: Array<{
        id: string;
        kind: string;
        title: string;
        detail: unknown;
        redeemedAt: Date | null;
      }>;
      /** Visits that earned no points; absent where the caller did not select them. */
      paidVisits?: Array<{
        id: string;
        reason: string | null;
        paidCents: number;
        occurredAt: Date;
      }>;
    },
    appleUpdatesRegistered: boolean | null
  ): MemberSummary {
    const configured = this.configured();
    const apple = member.walletObjects.find((w) => w.provider === WalletProviderType.APPLE);
    const google = member.walletObjects.find((w) => w.provider === WalletProviderType.GOOGLE);

    return {
      id: member.id,
      name: member.name,
      phone: member.phone,
      // The number on the member's card, which is what reception asks for out loud.
      // Null for anyone the backfill has not reached — rendered as absent rather than
      // substituted, because an identifier that is sometimes a different kind of thing
      // is worse than one that is sometimes missing.
      code: member.code,
      identity: member.phone ?? member.email ?? "",
      email: member.email,
      birthDate: member.birthDate?.toISOString().slice(0, 10) ?? null,
      birthYear: member.birthYear,
      sex: member.sex,
      isTest: member.isTest,
      // A clinic with no template yet is a real state — it is provisioned before its card
      // is designed — so this reports empty rather than refusing to list the member.
      templateId: member.clinic.template?.id ?? "",
      templateName: member.clinic.template?.programName ?? "",
      points: member.pointsBalance,
      moneySpent: 0,
      lastVisitedAt: null,
      tier: tierLabelFor(
        member.tier,
        member.clinic.template?.tierRewards,
        (member.clinic.onboardingPrograms?.length ?? 0) > 0
      ),
      walletStatus: {
        apple: statusFor(apple, configured.has(WalletProviderType.APPLE)),
        google: statusFor(google, configured.has(WalletProviderType.GOOGLE))
      },
      appleUpdatesRegistered,
      history: [
        ...member.pointsLedger.map((row) => ({
          id: row.id,
          // reason is staff-authored and optional; the kind is the honest fallback and is
          // never a treatment name.
          label: row.reason ?? row.kind,
          points: row.points,
          at: row.createdAt,
          // A visit's credit points back at the visit, which reception may void.
          ...(row.kind === "EARN" && row.sourceRef ? { visitId: row.sourceRef } : {}),
          // The correction written when a visit is voided points at the same visit.
          ...(row.kind === "ADJUSTMENT" && row.sourceRef && row.reason === VOID_REASON
            ? { visitId: row.sourceRef, voided: true }
            : {})
        })),
        ...(member.paidVisits ?? []).map((visit) => ({
          id: visit.id,
          label: zeroPointVisitLabel(visit.reason, visit.paidCents),
          points: 0,
          at: visit.occurredAt,
          visitId: visit.id
        })),
        // A double-points perk is spent by the next visit, not handed over, so it is not a
        // redemption (the dashboard and the card make the same distinction).
        ...member.rewards
          .filter((reward) => !isDoublePointsPerk(reward.kind, reward.detail))
          .map((reward) => ({
            id: reward.id,
            label: `Recompensa canjeada: ${reward.title}`,
            points: 0,
            at: reward.redeemedAt ?? new Date(0)
          }))
      ]
        .sort((a, b) => b.at.getTime() - a.at.getTime())
        .map(({ at, ...row }) => ({ ...row, date: at.toISOString().slice(0, 10) }))
    };
  }

  private async withSpendingStats(
    summaries: MemberSummary[],
    clinicId: string
  ): Promise<MemberSummary[]> {
    if (summaries.length === 0) return summaries;

    const [treatments, credits] = await Promise.all([
      // The same source as the scan screen, so a programme centre's prices come from its
      // catalogue rather than a ClinicTreatment list nothing keeps up to date.
      listTreatments(this.prisma, clinicId),
      this.prisma.pointsTransaction.findMany({
        where: {
          clinicId,
          memberId: { in: summaries.map((member) => member.id) },
          points: { gt: 0 }
        },
        orderBy: { createdAt: "desc" },
        select: { memberId: true, reason: true, createdAt: true }
      })
    ]);

    const prices = new Map(
      treatments
        .filter((treatment) => treatment.priceEuro !== null)
        .map((treatment) => [treatment.name.trim().toLowerCase(), treatment.priceEuro ?? 0])
    );
    const stats = new Map<string, SpendingStats>();
    const programme = await this.programmeSpending(
      clinicId,
      summaries.map((member) => member.id)
    );

    // A centre with a live programme: points are ten per euro of progress, and the money spent is
    // what its recorded visits paid. The treatment-name matching below is the older scheme.
    if (programme) {
      return summaries.map((summary) => ({
        ...summary,
        points: toPoints(summary.points),
        history: summary.history.map((row) => ({ ...row, points: toPoints(row.points) })),
        ...(programme.get(summary.id) ?? { moneySpent: 0, lastVisitedAt: null })
      }));
    }

    for (const credit of credits) {
      const current = stats.get(credit.memberId) ?? { moneySpent: 0, lastVisitedAt: null };

      current.lastVisitedAt ??= credit.createdAt.toISOString();
      current.moneySpent += splitTreatmentNames(credit.reason).reduce(
        (total, name) => total + (prices.get(name) ?? 0),
        0
      );
      stats.set(credit.memberId, current);
    }

    return summaries.map((summary) => ({
      ...summary,
      ...(stats.get(summary.id) ?? { moneySpent: 0, lastVisitedAt: null })
    }));
  }

  /**
   * Euros paid and the last visit, per member, for a centre running a programme; null when it
   * has none. Taken from recorded visits, which hold the amount, rather than from ledger reasons.
   */
  private async programmeSpending(
    clinicId: string,
    memberIds: string[]
  ): Promise<Map<string, SpendingStats> | null> {
    const live = await this.prisma.onboardingProgram.findFirst({
      where: { clinicId, status: OnboardingProgramStatus.ACTIVO },
      select: { id: true }
    });

    if (!live) return null;

    const rows = await this.prisma.paidVisit.groupBy({
      by: ["memberId"],
      where: { clinicId, memberId: { in: memberIds }, voidedAt: null },
      _sum: { paidCents: true },
      _max: { occurredAt: true }
    });

    return new Map(
      rows.map((row) => [
        row.memberId,
        {
          moneySpent: (row._sum.paidCents ?? 0) / 100,
          lastVisitedAt: row._max.occurredAt?.toISOString() ?? null
        }
      ])
    );
  }
}
