/**
 * Queries that count or sum member data without leaving test members out, each on purpose.
 *
 * A figure never belongs here: filter it with the helpers in src/modules/members/test-member.ts.
 * What does belong is a read about one member (a test member's own balance is real), a rule that
 * must see everyone, a lock, or a maintenance script.
 *
 * `snippetStartsWith` is the start of the query as the guard prints it (whitespace collapsed).
 * Each entry must match exactly one query, so a new one cannot hide behind an old entry.
 */
export interface GuardException {
  file: string;
  snippetStartsWith: string;
  reason: string;
}

export const GUARD_ALLOWLIST: readonly GuardException[] = [
  {
    file: "scripts/wipe-sandbox-twins.ts",
    snippetStartsWith: "db.member.count({ where })",
    reason: "Maintenance script: counts the one sandbox twin's own members before wiping it."
  },
  {
    file: "scripts/wipe-sandbox-twins.ts",
    snippetStartsWith: "db.member.aggregate({ where, _max: { createdAt: true } })",
    reason: "Maintenance script: newest member of the sandbox twin about to be wiped."
  },
  {
    file: "scripts/wipe-sandbox-twins.ts",
    snippetStartsWith: "db.pointsTransaction.aggregate({ where, _max: { createdAt: true } })",
    reason: "Maintenance script: newest points activity of the sandbox twin about to be wiped."
  },
  {
    file: "scripts/wipe-sandbox-twins.ts",
    snippetStartsWith: "db.notification.aggregate({ where, _max: { createdAt: true } })",
    reason: "Maintenance script: newest notification of the sandbox twin about to be wiped."
  },
  {
    file: "src/modules/billing/billing-event.service.ts",
    snippetStartsWith: 'tx.$queryRaw`SELECT 1 FROM "ClinicBilling"',
    reason: "Row lock on the clinic's billing record; reads no member data."
  },
  {
    file: "src/modules/notifications/automations/dispatcher.ts",
    snippetStartsWith:
      "tx.$queryRaw< Array<{ locked: boolean }> >`SELECT pg_try_advisory_xact_lock(",
    reason: "Advisory lock that keeps two replicas from running the daily tick at once."
  },
  {
    file: "src/modules/onboarding/runtime/visit.service.ts",
    snippetStartsWith: 'tx.$queryRaw`SELECT id FROM "Member" WHERE id = ${memberId} FOR UPDATE`',
    reason: "Row lock on the one member whose visit is being voided."
  },
  {
    file: "src/modules/onboarding/runtime/visit.service.ts",
    snippetStartsWith:
      'tx.$queryRaw`SELECT id FROM "Member" WHERE id = ${input.memberId} FOR UPDATE`',
    reason: "Row lock on the one member whose visit is being recorded."
  },
  {
    file: "src/modules/onboarding/runtime/visit.service.ts",
    snippetStartsWith: "this.prisma.paidVisit.aggregate({ where: { memberId: input.memberId,",
    reason: "One member's discounted products this month, returned with their own visit."
  },
  {
    file: "src/modules/onboarding/runtime/visit.service.ts",
    snippetStartsWith: "tx.paidVisit.aggregate({ where: { memberId: input.memberId,",
    reason: "One member's monthly discount allowance, which limits a test member too."
  },
  {
    file: "src/modules/onboarding/runtime/referral.service.ts",
    snippetStartsWith: "this.prisma.paidVisit.count({ where: { memberId: referred.id,",
    reason: "Whether one referred member has already paid, so is too late to be referred."
  },
  {
    file: "src/modules/onboarding/runtime/savings.ts",
    snippetStartsWith: "db.memberSaving.aggregate({ where: { memberId },",
    reason: "One member's own savings total, rebuilt from their rows."
  },
  {
    file: "src/modules/onboarding/runtime/placement.ts",
    snippetStartsWith:
      'prisma.pointsTransaction.groupBy({ by: ["memberId"], where: { member: { clinicId },',
    reason:
      "Each member's own lifetime points, to place everyone, test members too, on a new programme's tiers."
  },
  {
    file: "src/modules/points/prisma-points-ledger.repository.ts",
    snippetStartsWith: "this.prisma.pointsTransaction.aggregate({ where: { memberId },",
    reason: "One member's own spendable balance; a test member's is real."
  },
  {
    file: "src/modules/points/prisma-points-ledger.repository.ts",
    snippetStartsWith: "this.prisma.pointsTransaction.aggregate({ where: { memberId, kind:",
    reason: "One member's own lifetime points, which set their tier."
  },
  {
    file: "src/modules/points/prisma-points-ledger.repository.ts",
    snippetStartsWith: "tx.pointsTransaction.aggregate({ where: { memberId: entry.memberId },",
    reason: "One member's balance, checked before they spend from it."
  },
  {
    file: "src/modules/members/member-directory.service.ts",
    snippetStartsWith: "this.prisma.member.count({ where: await this.listWhere(options) })",
    reason:
      "X-Total-Count pages the members list, which shows test members; kindCounts gives the real figure."
  },
  {
    file: "src/modules/members/member-directory.service.ts",
    snippetStartsWith:
      'this.prisma.paidVisit.groupBy({ by: ["memberId"], where: { clinicId, memberId: { in: memberIds },',
    reason: "Each listed member's own spending and last visit, shown on their own row."
  },
  {
    file: "src/modules/bonos/bono-plan.service.ts",
    snippetStartsWith: "prisma.memberBono.count({ where: { planId: id } })",
    reason: "removePlan's safety check: a plan a test member holds is retired, not deleted."
  },
  {
    file: "src/modules/dashboard/dashboard.service.ts",
    snippetStartsWith:
      'this.prisma.walletObject.groupBy({ by: ["provider"], where: { status: WalletSyncStatus.FAILED,',
    reason:
      "walletInfrastructure's health signal: a failed sync on a test card is a real failure (spec R5)."
  },
  {
    file: "src/modules/notifications/automation-report.service.ts",
    snippetStartsWith: "_count: { select: { deliveries: true } }",
    reason:
      "Only tells whether a run had any delivery, to list a test-only daily run as empty; never shown."
  },
  {
    file: "src/modules/notifications/automations/triggers/bono-inactive.trigger.ts",
    snippetStartsWith: 'this.prisma.paidVisit.groupBy({ by: ["memberBonoId"],',
    reason:
      "Each bono's own last session, to choose who is reminded; test members are reminded too."
  },
  {
    file: "src/modules/notifications/automations/triggers/rating-page.trigger.ts",
    snippetStartsWith: "this.prisma.paidVisit.count({ where: scope })",
    reason: "One member's own visit number, to know whether this visit is due a rating link."
  },
  {
    file: "src/modules/notifications/automations/triggers/rating-page.trigger.ts",
    snippetStartsWith: "this.prisma.paidVisit.count({ where: { ...scope,",
    reason: "One member's own visit number as of the recorded visit, for the same rule."
  },
  {
    file: "scripts/backfill-member-codes.ts",
    snippetStartsWith: "prisma.member.count({ where: { clinic:",
    reason:
      "Maintenance script: every member needs a card code, so its progress line counts everyone."
  },
  {
    file: "scripts/report-notification-automations.ts",
    snippetStartsWith: "_count: { select: { deliveries: true } }",
    reason:
      "Only tells whether a run had any delivery, to print a test-only daily run as empty; never printed."
  }
];
