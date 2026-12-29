import {
  BillingStatus,
  MemberRewardKind,
  NotificationStatus,
  NotificationType,
  PointsTransactionKind,
  Prisma,
  WalletSyncStatus,
  type PrismaClient
} from "@prisma/client";

import {
  CLINIC_TIME_ZONE,
  startOfMonthIn,
  startOfNextMonthIn
} from "../../common/utils/zoned-month";
import {
  NOT_TEST_ONLY_NOTIFICATION,
  REAL_MEMBER,
  REAL_VISIT_MEMBER,
  REFERRAL_BOTH_REAL
} from "../members/test-member";
import { GOOGLE_MIN_RATING } from "../review-feedback/review-feedback";
import { isDoublePointsPerk } from "../onboarding/runtime/rules";
import { inRounds } from "./dashboard.service";

export interface TierMetrics {
  /** The tier's name as members carry it, trimmed; "Sin nivel" for members without one. */
  tier: string;
  members: number;
  /** What those members paid through visits, all time, in cents (PaidVisit.paidCents). */
  spentCents: number;
  /** spentCents / members, rounded; 0 for an empty tier. */
  averageSpentCents: number;
}

export interface CommunicationTypeMetrics {
  type: NotificationType;
  /** Messages that reached a member's card (SENT, or DOWNGRADED: shown without a push). */
  sent: number;
  sentThisMonth: number;
}

export interface ClinicMetricsRow {
  id: string;
  name: string;
  isActive: boolean;
  members: number;
  spentCents: number;
  /** Referrals that count (the referred person has paid for a treatment). */
  referrals: number;
  communicationsSent: number;
  /** 5-star ratings that pressed the page's Google review button. */
  fiveStarGoogleClicks: number;
  /** When the clinic's newest payment was made (ISO), or null when it has never paid. */
  lastPaymentAt: string | null;
  /** Everything the clinic has paid Voone, net of IVA, in cents. */
  collectedTotalCents: number;
}

/**
 * Every clinic's figures added together, for the Voone admin's metrics panel. Sandbox clinics
 * ("Modo prueba" twins) are left out everywhere: their members and visits are not real. So are
 * test members (Member.isTest) of a real clinic, and everything they did.
 * "This month" is the Madrid calendar month, as on the clinic dashboard.
 */
export interface PlatformMetrics {
  generatedAt: string;
  clinics: { total: number; active: number };
  members: { total: number; withWallet: number; newThisMonth: number };
  money: { spentTotalCents: number; spentThisMonthCents: number; averagePerMemberCents: number };
  rewards: { issued: number; redeemed: number; redeemedThisMonth: number };
  tiers: TierMetrics[];
  communications: {
    /** Per-member messages that reached a card, all time. */
    sent: number;
    sentThisMonth: number;
    /** Messages sent to every card of a clinic at once (no per-member delivery rows). */
    broadcasts: number;
    byType: CommunicationTypeMetrics[];
  };
  referrals: { total: number; counted: number };
  reviews: {
    /** Rating-page links that reached a member's card. */
    requested: number;
    rated: number;
    /** Mean of the stars given, to one decimal; null with no ratings. */
    averageRating: number | null;
    fiveStar: number;
    fiveStarGoogleClicks: number;
    comments: number;
  };
  /**
   * What clinics have paid Voone, from the stored Stripe payments and net of IVA
   * (amountPaidCents - taxCents). "This month" counts payments by when they were made.
   */
  revenue: {
    collectedThisMonthCents: number;
    collectedTotalCents: number;
    /** Real clinics with at least one payment. */
    payingClinics: number;
    /** Real clinics whose subscription is past due. */
    pastDueClinics: number;
  };
  clinicsBreakdown: ClinicMetricsRow[];
}

const NO_TIER = "Sin nivel";
const REAL_CLINIC = { isSandbox: false } as const;
const DELIVERED = Prisma.sql`('SENT', 'DOWNGRADED')`;

/** Net of IVA: what was paid minus the tax part of it. */
const netCents = (sum?: { amountPaidCents?: number | null; taxCents?: number | null } | null) =>
  (sum?.amountPaidCents ?? 0) - (sum?.taxCents ?? 0);

const asNumber = (value: bigint | number | null | undefined): number => Number(value ?? 0);

/** A groupBy row's `_count._all` (its type is loose once the rows pass through inRounds). */
const allCount = (count: unknown): number =>
  typeof count === "object" && count !== null && "_all" in count ? Number(count._all) : 0;

export class PlatformMetricsService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly now: () => Date = () => new Date()
  ) {}

  async metrics(): Promise<PlatformMetrics> {
    const at = this.now();
    const monthStart = startOfMonthIn(CLINIC_TIME_ZONE, at);
    const inMonth = { gte: monthStart, lt: startOfNextMonthIn(CLINIC_TIME_ZONE, at) };
    const member = { erasedAt: null, clinic: REAL_CLINIC, ...REAL_MEMBER };
    const visit = { voidedAt: null, clinic: REAL_CLINIC, ...REAL_VISIT_MEMBER };
    // Per-member rows the shared filters above do not reach: rewards, ledger, reviews.
    const ofRealMember = { clinic: REAL_CLINIC, ...REAL_VISIT_MEMBER };
    const realReferral = { clinic: REAL_CLINIC, ...REFERRAL_BOTH_REAL };

    const [
      clinics,
      totalMembers,
      withWallet,
      newMembers,
      spentAll,
      spentMonth,
      issued,
      redeemedRewards,
      redeemedRewardsMonth,
      ledgerRedeemed,
      ledgerRedeemedMonth,
      redeemedPerks,
      tiers,
      deliveries,
      broadcasts,
      referralsTotal,
      referralsCounted,
      reviewRequested,
      reviewRated,
      fiveStarGoogle,
      comments,
      membersByClinic,
      spentByClinic,
      referralsByClinic,
      googleByClinic,
      paymentsAll,
      paymentsMonth,
      paymentsByClinic,
      pastDueClinics
    ] = await inRounds([
      () =>
        this.prisma.clinic.findMany({
          where: REAL_CLINIC,
          orderBy: { name: "asc" },
          select: { id: true, name: true, isActive: true }
        }),
      () => this.prisma.member.count({ where: member }),
      () =>
        this.prisma.member.count({
          where: { ...member, walletObjects: { some: { status: WalletSyncStatus.SYNCED } } }
        }),
      () => this.prisma.member.count({ where: { ...member, createdAt: inMonth } }),
      () => this.prisma.paidVisit.aggregate({ where: visit, _sum: { paidCents: true } }),
      () =>
        this.prisma.paidVisit.aggregate({
          where: { ...visit, occurredAt: inMonth },
          _sum: { paidCents: true }
        }),
      () => this.prisma.memberReward.count({ where: ofRealMember }),
      () =>
        this.prisma.memberReward.count({
          where: { ...ofRealMember, redeemedAt: { not: null } }
        }),
      () => this.prisma.memberReward.count({ where: { ...ofRealMember, redeemedAt: inMonth } }),
      () =>
        this.prisma.pointsTransaction.count({
          where: { ...ofRealMember, kind: PointsTransactionKind.REDEEM }
        }),
      () =>
        this.prisma.pointsTransaction.count({
          where: { ...ofRealMember, kind: PointsTransactionKind.REDEEM, createdAt: inMonth }
        }),
      // A double-points perk is "redeemed" by the visit that spends it, not handed over at the
      // desk: the clinic overview leaves it out of rewards redeemed, and so does this.
      () =>
        this.prisma.memberReward.findMany({
          where: {
            ...ofRealMember,
            kind: MemberRewardKind.VENTAJA,
            redeemedAt: { not: null }
          },
          select: { kind: true, detail: true, redeemedAt: true }
        }),
      () => this.tierRows(),
      () => this.deliveryRows(monthStart),
      () =>
        this.prisma.notification.count({
          where: {
            clinic: REAL_CLINIC,
            ...NOT_TEST_ONLY_NOTIFICATION,
            type: NotificationType.BROADCAST,
            status: { in: [NotificationStatus.SENT, NotificationStatus.PARTIAL_FAILED] }
          }
        }),
      () => this.prisma.referral.count({ where: realReferral }),
      () => this.prisma.referral.count({ where: { ...realReferral, countedAt: { not: null } } }),
      () =>
        this.prisma.reviewFeedback.count({
          where: { ...ofRealMember, sentAt: { not: null } }
        }),
      () =>
        this.prisma.reviewFeedback.groupBy({
          by: ["rating"],
          where: { ...ofRealMember, rating: { not: null } },
          orderBy: { rating: "asc" },
          _count: { _all: true }
        }),
      () =>
        this.prisma.reviewFeedback.count({
          where: {
            ...ofRealMember,
            rating: GOOGLE_MIN_RATING,
            googleClickedAt: { not: null }
          }
        }),
      () =>
        this.prisma.reviewFeedback.count({
          where: { ...ofRealMember, comment: { not: null } }
        }),
      () =>
        this.prisma.member.groupBy({
          by: ["clinicId"],
          where: member,
          orderBy: { clinicId: "asc" },
          _count: { _all: true }
        }),
      () =>
        this.prisma.paidVisit.groupBy({
          by: ["clinicId"],
          where: visit,
          orderBy: { clinicId: "asc" },
          _sum: { paidCents: true }
        }),
      () =>
        this.prisma.referral.groupBy({
          by: ["clinicId"],
          where: { ...realReferral, countedAt: { not: null } },
          orderBy: { clinicId: "asc" },
          _count: { _all: true }
        }),
      () =>
        this.prisma.reviewFeedback.groupBy({
          by: ["clinicId"],
          where: {
            ...ofRealMember,
            rating: GOOGLE_MIN_RATING,
            googleClickedAt: { not: null }
          },
          orderBy: { clinicId: "asc" },
          _count: { _all: true }
        }),
      () =>
        this.prisma.clinicPayment.aggregate({
          where: { clinic: REAL_CLINIC },
          _sum: { amountPaidCents: true, taxCents: true }
        }),
      () =>
        this.prisma.clinicPayment.aggregate({
          where: { clinic: REAL_CLINIC, paidAt: inMonth },
          _sum: { amountPaidCents: true, taxCents: true }
        }),
      () =>
        this.prisma.clinicPayment.groupBy({
          by: ["clinicId"],
          where: { clinic: REAL_CLINIC },
          orderBy: { clinicId: "asc" },
          _sum: { amountPaidCents: true, taxCents: true },
          _max: { paidAt: true }
        }),
      () =>
        this.prisma.clinicBilling.count({
          where: { clinic: REAL_CLINIC, status: BillingStatus.PAST_DUE }
        })
    ]);

    const perks = redeemedPerks.filter((row) => isDoublePointsPerk(row.kind, row.detail));
    const perksThisMonth = perks.filter(
      (row) => row.redeemedAt && row.redeemedAt >= inMonth.gte && row.redeemedAt < inMonth.lt
    ).length;
    const spentTotalCents = spentAll._sum.paidCents ?? 0;

    const ratings = reviewRated.reduce(
      (sum, row) => ({
        count: sum.count + allCount(row._count),
        stars: sum.stars + (row.rating ?? 0) * allCount(row._count)
      }),
      { count: 0, stars: 0 }
    );

    const byType = new Map<NotificationType, CommunicationTypeMetrics>();
    const sentByClinic = new Map<string, number>();

    for (const row of deliveries) {
      const kept = byType.get(row.type) ?? { type: row.type, sent: 0, sentThisMonth: 0 };

      kept.sent += asNumber(row.sent);
      kept.sentThisMonth += asNumber(row.sentThisMonth);
      byType.set(row.type, kept);
      sentByClinic.set(row.clinicId, (sentByClinic.get(row.clinicId) ?? 0) + asNumber(row.sent));
    }

    const communicationTypes = [...byType.values()].sort((a, b) => b.sent - a.sent);
    const countOf = (rows: Array<{ clinicId: string; _count?: unknown }>) =>
      new Map(rows.map((row) => [row.clinicId, allCount(row._count)]));
    const membersOf = countOf(membersByClinic);
    const referralsOf = countOf(referralsByClinic);
    const googleOf = countOf(googleByClinic);
    const spentOf = new Map(spentByClinic.map((row) => [row.clinicId, row._sum?.paidCents ?? 0]));

    const paidOf = new Map(
      paymentsByClinic.map((row) => [
        row.clinicId,
        { total: netCents(row._sum), lastAt: row._max?.paidAt ?? null }
      ])
    );

    return {
      generatedAt: at.toISOString(),
      clinics: {
        total: clinics.length,
        active: clinics.filter((clinic) => clinic.isActive).length
      },
      members: { total: totalMembers, withWallet, newThisMonth: newMembers },
      money: {
        spentTotalCents,
        spentThisMonthCents: spentMonth._sum.paidCents ?? 0,
        averagePerMemberCents: totalMembers > 0 ? Math.round(spentTotalCents / totalMembers) : 0
      },
      rewards: {
        issued,
        redeemed: redeemedRewards - perks.length + ledgerRedeemed,
        redeemedThisMonth: redeemedRewardsMonth - perksThisMonth + ledgerRedeemedMonth
      },
      tiers: tiers.map((row) => {
        const members = asNumber(row.members);
        const spentCents = asNumber(row.spent);

        return {
          tier: row.tier,
          members,
          spentCents,
          averageSpentCents: members > 0 ? Math.round(spentCents / members) : 0
        };
      }),
      communications: {
        sent: communicationTypes.reduce((sum, row) => sum + row.sent, 0),
        sentThisMonth: communicationTypes.reduce((sum, row) => sum + row.sentThisMonth, 0),
        broadcasts,
        byType: communicationTypes
      },
      referrals: { total: referralsTotal, counted: referralsCounted },
      reviews: {
        requested: reviewRequested,
        rated: ratings.count,
        averageRating:
          ratings.count > 0 ? Math.round((ratings.stars / ratings.count) * 10) / 10 : null,
        fiveStar: allCount(reviewRated.find((row) => row.rating === GOOGLE_MIN_RATING)?._count),
        fiveStarGoogleClicks: fiveStarGoogle,
        comments
      },
      revenue: {
        collectedThisMonthCents: netCents(paymentsMonth._sum),
        collectedTotalCents: netCents(paymentsAll._sum),
        payingClinics: paymentsByClinic.length,
        pastDueClinics
      },
      clinicsBreakdown: clinics
        .map((clinic) => ({
          id: clinic.id,
          name: clinic.name,
          isActive: clinic.isActive,
          members: membersOf.get(clinic.id) ?? 0,
          spentCents: spentOf.get(clinic.id) ?? 0,
          referrals: referralsOf.get(clinic.id) ?? 0,
          communicationsSent: sentByClinic.get(clinic.id) ?? 0,
          fiveStarGoogleClicks: googleOf.get(clinic.id) ?? 0,
          lastPaymentAt: paidOf.get(clinic.id)?.lastAt?.toISOString() ?? null,
          collectedTotalCents: paidOf.get(clinic.id)?.total ?? 0
        }))
        .sort((a, b) => b.members - a.members || a.name.localeCompare(b.name))
    };
  }

  /**
   * Members by their current tier, with what they paid through visits. Tier names are each
   * clinic's own, so the same name at two clinics is one row: a network-wide view of "Gold".
   */
  private tierRows() {
    return this.prisma.$queryRaw<Array<{ tier: string; members: bigint; spent: bigint }>>`
      WITH spend AS (
        SELECT v."memberId", SUM(v."paidCents")::bigint AS paid
        FROM "PaidVisit" v
        JOIN "Member" vm ON vm."id" = v."memberId" AND vm."isTest" = false
        WHERE v."voidedAt" IS NULL
        GROUP BY v."memberId"
      )
      SELECT COALESCE(NULLIF(BTRIM(m."tier"), ''), ${NO_TIER}) AS tier,
             COUNT(*)::bigint AS members,
             COALESCE(SUM(s.paid), 0)::bigint AS spent
      FROM "Member" m
      JOIN "Clinic" c ON c."id" = m."clinicId" AND c."isSandbox" = false
      LEFT JOIN spend s ON s."memberId" = m."id"
      WHERE m."erasedAt" IS NULL AND m."isTest" = false
      GROUP BY 1
      ORDER BY members DESC, tier ASC
    `;
  }

  /** Per-member messages that reached a card, by clinic and message type. */
  private deliveryRows(monthStart: Date) {
    return this.prisma.$queryRaw<
      Array<{ clinicId: string; type: NotificationType; sent: bigint; sentThisMonth: bigint }>
    >`
      SELECT n."clinicId" AS "clinicId",
             n."type" AS "type",
             COUNT(*)::bigint AS sent,
             COUNT(*) FILTER (WHERE d."sentAt" >= ${monthStart})::bigint AS "sentThisMonth"
      FROM "NotificationDelivery" d
      JOIN "Notification" n ON n."id" = d."notificationId"
      JOIN "Member" dm ON dm."id" = d."memberId" AND dm."isTest" = false
      JOIN "Clinic" c ON c."id" = n."clinicId" AND c."isSandbox" = false
      WHERE d."status"::text IN ${DELIVERED}
      GROUP BY n."clinicId", n."type"
    `;
  }
}
