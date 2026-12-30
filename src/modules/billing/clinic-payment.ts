import type { Prisma } from "@prisma/client";

import type { PaidInvoice } from "./billing.types";

/**
 * Stores a paid Stripe invoice as a `ClinicPayment`, once per invoice. A repeat (a redelivered
 * webhook, or the backfill meeting a payment the webhook already stored) leaves the row as it is
 * except for fields that were empty and that the invoice now fills.
 */
export async function recordClinicPayment(
  db: Pick<Prisma.TransactionClient, "clinicPayment">,
  clinicId: string,
  invoice: PaidInvoice
): Promise<void> {
  const stored = await db.clinicPayment.upsert({
    where: { stripeInvoiceId: invoice.invoiceId },
    create: {
      clinicId,
      stripeInvoiceId: invoice.invoiceId,
      invoiceNumber: invoice.number,
      amountPaidCents: invoice.amountPaidCents,
      taxCents: invoice.taxCents,
      currency: invoice.currency,
      paidAt: invoice.paidAt,
      periodStart: invoice.periodStart,
      periodEnd: invoice.periodEnd,
      hostedInvoiceUrl: invoice.hostedInvoiceUrl
    },
    update: {}
  });

  const fill: Prisma.ClinicPaymentUpdateInput = {};

  if (stored.invoiceNumber === null && invoice.number !== null) {
    fill.invoiceNumber = invoice.number;
  }

  if (stored.periodStart === null && invoice.periodStart !== null) {
    fill.periodStart = invoice.periodStart;
  }

  if (stored.periodEnd === null && invoice.periodEnd !== null) {
    fill.periodEnd = invoice.periodEnd;
  }

  if (stored.hostedInvoiceUrl === null && invoice.hostedInvoiceUrl !== null) {
    fill.hostedInvoiceUrl = invoice.hostedInvoiceUrl;
  }

  if (Object.keys(fill).length > 0) {
    await db.clinicPayment.update({ where: { id: stored.id }, data: fill });
  }
}
