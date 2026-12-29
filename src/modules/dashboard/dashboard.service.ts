import {
  PointsTransactionKind,
  WalletProviderType,
  WalletSyncStatus,
  type PrismaClient
} from "@prisma/client";

import {
  CLINIC_TIME_ZONE,
  startOfMonthIn,
  startOfNextMonthIn
} from "../../common/utils/zoned-month";
import { REAL_MEMBER, REAL_VISIT_MEMBER, REFERRAL_BOTH_REAL } from "../members/test-member";
import { isProgrammeCentre, toPoints } from "../onboarding/runtime/points-unit";
import { isDoublePointsPerk } from "../onboarding/runtime/rules";
import { GOOGLE_MIN_RATING } from "../review-feedback/review-feedback";

export interface TopClient {
  memberId: string;
  name: string;
  amountCents: number;
}

export interface DashboardOverview {
  activeMembers: number;
  /**
   * Points credited this month, in the unit every screen shows: ten per euro of progress at a
   * programme centre, the ledger's own figure elsewhere.
   *
   * CHANGED MEANING. This field used to hold the ALL-TIME sum of paid euros (see
   * revenueAllTimeCents). The frontend must stop reading it as euros.
   */
  pointsIssuedThisMonth: number;
  /**
   * What clients paid through visits this month, in cents (Europe/Madrid calendar month): the
   * sum of PaidVisit.paidCents, medicine and medical acts included even though they earn no
   * progress; a bono session counts its price divided by its sessions.
   */
  revenueThisMonthCents: number;
  /** The old `pointsIssuedThisMonth` figure, honestly named: all time, same source, in cents. */
  revenueAllTimeCents: number;
  /** What clients actually paid through visits, all time, in cents: PaidVisit.paidCents, medicine included. */
  moneySpentTotalCents: number;
  /**
   * Rewards redeemed this month: programme rewards by MemberReward.redeemedAt (not counting a
   * double-points perk, which a visit spends automatically) plus ledger REDEEM rows (what a centre
   * without a programme records). A centre never has both for the same redemption, so summing
   * cannot double count.
   */
  rewardsRedeemedThisMonth: number;
  /**
   * The five clients who paid the most this month (PaidVisit.paidCents, medicine and medical acts
   * included even though they earn no points), biggest first. Erased members are left out.
   */
  topClientsThisMonth: TopClient[];
  walletAdds: number;
  recentActivity: Array<{ id: string; label: string; date: string }>;
  /** Referrals that count so far (the referred person has paid for a treatment), all time. */
  referralsCounted: number;
  /** Every referral recorded at sign-up, counted or still waiting for a first payment. */
  referralsTotal: number;
  /**
   * 5-star ratings on the rating page that pressed its Google review button, all time: the
   * clinic's count of people who went on to leave a 5-star Google review.
   */
  fiveStarGoogleClicks: number;
}

export interface WalletInfrastructure {
  /** ISO date. Empty when no certificate is configured — see appleEnabled. */
  appleCertificateExpiresAt: string;
  appleEnabled: boolean;
  googlePublishingStatus: "demo" | "live";
  recentErrors: Array<{ provider: "apple" | "google"; count: number; label: string }>;
}

export interface PlatformOverview {
  totalClinics: number;
  totalMembers: number;
  wallet: WalletInfrastructure;
}

const RECENT_ACTIVITY = 10;
const TOP_CLIENTS = 5;

/**
 * How many of the overview's queries run at once. Four, not ten: see `inRounds`.
 */
const OVERVIEW_QUERY_ROUND = 4;

/**
 * Runs the overview's queries in rounds rather than all at once.
 *
 * The pooler behind Supabase's session port caps concurrent client sessions (pool_size: 15 in
 * session mode, shared with every other client of the database — other machines included), and
 * this overview was the one place that fired ten queries in a single Promise.all: Prisma opened
 * ten connections together, the pooler refused the ones that did not fit with EMAXCONNSESSION,
 * and the dashboard died with a 500 while every one-at-a-time endpoint kept working. A round runs
 * on the connections the pool already has open, and the next round waits for them to idle.
 */
export const inRounds = async <T extends readonly unknown[]>(thunks: {
  [K in keyof T]: () => Promise<T[K]>;
}): Promise<T> => {
  const queue = thunks as unknown as Array<() => Promise<unknown>>;
  const out: unknown[] = [];

  for (let start = 0; start < queue.length; start += OVERVIEW_QUERY_ROUND) {
    out.push(
      ...(await Promise.all(
        queue.slice(start, start + OVERVIEW_QUERY_ROUND).map((thunk) => thunk())
      ))
    );
  }

  return out as unknown as T;
};

/**
 * Ledger kinds that are a credit when positive. A negative ADJUSTMENT is a claw-back and is
 * never counted; EXPIRY and REDEEM only ever subtract.
 */
const CREDIT_KINDS = [
  PointsTransactionKind.EARN,
  PointsTransactionKind.REFERRAL,
  PointsTransactionKind.ADJUSTMENT
];

/**
 * The numbers the clinic dashboard and the Voone admin panel show.
 *
 * Every one of these was fabricated by the frontend until now: the pages call endpoints
 * that did not exist, and withMockFallback substituted invented figures on 404. They are
 * computable at all because the points ledger exists — before it, there was genuinely
 * nothing to count.
 */
export class DashboardService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly certificate: () => { expiresAt: Date | null; enabled: boolean },
    private readonly googlePublishing: () => "demo" | "live",
    private readonly now: () => Date = () => new Date()
  ) {}

  async clinicOverview(clinicId: string): Promise<DashboardOverview> {
    // The clinic's calendar month, in Madrid: [start, end).
    //
    // Two things to know when reading these figures side by side:
    // - Points are bucketed by the ledger row's createdAt (when it was written), while revenue,
    //   top clients and programme rewards use the visit's occurredAt / the reward's redeemedAt. A
    //   visit backdated across a month edge can therefore sit in one month's revenue and the
    //   other month's points.
    // - Programme versus legacy (x10 and the REDEEM count) is decided by TODAY's programme status
    //   for the whole month, so a centre that switched mid-month shows all of it one way.
    const at = this.now();
    const monthStart = startOfMonthIn(CLINIC_TIME_ZONE, at);
    const monthEnd = startOfNextMonthIn(CLINIC_TIME_ZONE, at);
    const inMonth = { gte: monthStart, lt: monthEnd };

    const [
      activeMembers,
      revenueAllTime,
      revenueMonth,
      walletAdds,
      recent,
      credited,
      voidedCredits,
      redeemedProgramme,
      ledgerRedeemed,
      topSpenders,
      programme,
      referralsCounted,
      referralsTotal,
      fiveStarGoogleClicks
    ] = await inRounds([
      () => this.prisma.member.count({ where: { clinicId, erasedAt: null, ...REAL_MEMBER } }),

      () =>
        this.prisma.paidVisit.aggregate({
          where: { clinicId, voidedAt: null, ...REAL_VISIT_MEMBER },
          _sum: { amountCents: true, paidCents: true }
        }),

      () =>
        this.prisma.paidVisit.aggregate({
          where: { clinicId, occurredAt: inMonth, voidedAt: null, ...REAL_VISIT_MEMBER },
          _sum: { paidCents: true }
        }),

      // Cards that reached the provider. PENDING is issued-but-unconfirmed and counting
      // it would overstate adoption, which is the one number nobody should flatter.
      () =>
        this.prisma.walletObject.count({
          where: { status: WalletSyncStatus.SYNCED, member: { clinicId, ...REAL_MEMBER } }
        }),

      () =>
        this.prisma.pointsTransaction.findMany({
          where: { clinicId, ...REAL_VISIT_MEMBER },
          orderBy: { createdAt: "desc" },
          take: RECENT_ACTIVITY,
          select: { id: true, reason: true, kind: true, createdAt: true }
        }),

      // Points credited this month: positive EARN (visits, with any staff bonus already
      // inside the row), REFERRAL (welcome credit) and ADJUSTMENT rows. Claw-backs (negative
      // ADJUSTMENT), EXPIRY and REDEEM are subtractions and never counted.
      () =>
        this.prisma.pointsTransaction.aggregate({
          where: {
            clinicId,
            ...REAL_VISIT_MEMBER,
            kind: { in: CREDIT_KINDS },
            points: { gt: 0 },
            createdAt: inMonth,
            // Reconciliation rows written by scripts/backfill-points-ledger.ts
            // (idempotencyKey "backfill:pre-ledger:<member>") restate points earned before the
            // ledger existed; they are not points issued this month. A genuine staff ADJUSTMENT has
            // no such prefix and is counted.
            NOT: { idempotencyKey: { startsWith: "backfill:" } }
          },
          _sum: { points: true }
        }),

      // What voiding visits this month took back. The visit's own EARN row stays in the ledger (it is
      // append-only), so the voided points are subtracted from the figure above rather than counted.
      () =>
        this.prisma.pointsTransaction.aggregate({
          where: {
            clinicId,
            ...REAL_VISIT_MEMBER,
            kind: PointsTransactionKind.ADJUSTMENT,
            points: { lt: 0 },
            createdAt: inMonth,
            idempotencyKey: { startsWith: "void:" }
          },
          _sum: { points: true }
        }),

      // A double-points perk gets a redeemedAt too, when the next visit uses it up. That is the
      // visit spending it, not a reward handed over at the desk, so it is not counted (the card
      // makes the same distinction: it is "not a gift"). Filtered here, with the same predicate
      // the card uses, because a SQL NOT over a JSON path drops rows whose detail has no path.
      () =>
        this.prisma.memberReward.findMany({
          where: { clinicId, redeemedAt: inMonth, ...REAL_VISIT_MEMBER },
          select: { kind: true, detail: true }
        }),

      () =>
        this.prisma.pointsTransaction.count({
          where: {
            clinicId,
            kind: PointsTransactionKind.REDEEM,
            createdAt: inMonth,
            ...REAL_VISIT_MEMBER
          }
        }),

      // Ties break on the member id so the order is stable between two requests.
      () =>
        this.prisma.paidVisit.groupBy({
          by: ["memberId"],
          where: {
            clinicId,
            occurredAt: inMonth,
            voidedAt: null,
            member: { erasedAt: null, ...REAL_MEMBER }
          },
          // paidCents, not amountCents: a client who only bought medicine earns nothing but still paid.
          _sum: { paidCents: true },
          having: { paidCents: { _sum: { gt: 0 } } },
          orderBy: [{ _sum: { paidCents: "desc" } }, { memberId: "asc" }],
          take: TOP_CLIENTS
        }),

      () => isProgrammeCentre(this.prisma, clinicId),

      () =>
        this.prisma.referral.count({
          where: { clinicId, countedAt: { not: null }, ...REFERRAL_BOTH_REAL }
        }),

      () => this.prisma.referral.count({ where: { clinicId, ...REFERRAL_BOTH_REAL } }),

      () =>
        this.prisma.reviewFeedback.count({
          where: {
            clinicId,
            rating: GOOGLE_MIN_RATING,
            googleClickedAt: { not: null },
            ...REAL_VISIT_MEMBER
          }
        })
    ]);

    const names = new Map(
      (
        await this.prisma.member.findMany({
          where: { id: { in: topSpenders.map((row) => row.memberId) } },
          select: { id: true, name: true }
        })
      ).map((member) => [member.id, member.name])
    );

    const programmeRedeemed = redeemedProgramme.filter(
      (row) => !isDoublePointsPerk(row.kind, row.detail)
    ).length;
    const creditedProgress = Math.max(
      0,
      (credited._sum.points ?? 0) + (voidedCredits._sum.points ?? 0)
    );
    const allTimeCents = revenueAllTime._sum.amountCents ?? 0;

    return {
      activeMembers,
      // The ledger holds euro progress at a programme centre; every screen shows it x10.
      pointsIssuedThisMonth: programme ? toPoints(creditedProgress) : creditedProgress,
      revenueThisMonthCents: revenueMonth._sum.paidCents ?? 0,
      revenueAllTimeCents: allTimeCents,
      moneySpentTotalCents: revenueAllTime._sum.paidCents ?? 0,
      rewardsRedeemedThisMonth: programmeRedeemed + ledgerRedeemed,
      topClientsThisMonth: topSpenders.map((row) => ({
        memberId: row.memberId,
        name: names.get(row.memberId) ?? "",
        amountCents: row._sum?.paidCents ?? 0
      })),
      walletAdds,
      recentActivity: recent.map((row) => ({
        id: row.id,
        // Staff-authored reason where there is one, the kind otherwise. Never a treatment
        // name — the ledger does not hold them.
        label: row.reason ?? row.kind,
        date: row.createdAt.toISOString().slice(0, 10)
      })),
      referralsCounted,
      referralsTotal,
      fiveStarGoogleClicks
    };
  }

  async platformOverview(): Promise<PlatformOverview> {
    const [totalClinics, totalMembers, wallet] = await Promise.all([
      this.prisma.clinic.count({ where: { isActive: true, isSandbox: false } }),
      this.prisma.member.count({
        where: { erasedAt: null, clinic: { isSandbox: false }, ...REAL_MEMBER }
      }),
      this.walletInfrastructure()
    ]);

    return { totalClinics, totalMembers, wallet };
  }

  async walletInfrastructure(): Promise<WalletInfrastructure> {
    const { expiresAt, enabled } = this.certificate();

    const failures = await this.prisma.walletObject.groupBy({
      by: ["provider"],
      where: { status: WalletSyncStatus.FAILED, member: { clinic: { isSandbox: false } } },
      _count: { _all: true }
    });

    return {
      appleCertificateExpiresAt: expiresAt ? expiresAt.toISOString() : "",
      appleEnabled: enabled,
      googlePublishingStatus: this.googlePublishing(),
      recentErrors: failures.map((row) => ({
        provider: row.provider === WalletProviderType.APPLE ? "apple" : "google",
        count: row._count._all,
        // WalletObject records a status, not a message, so there is no error text to
        // report. Inventing one would be worse than naming the state plainly.
        label: "Sincronización fallida"
      }))
    };
  }
}
