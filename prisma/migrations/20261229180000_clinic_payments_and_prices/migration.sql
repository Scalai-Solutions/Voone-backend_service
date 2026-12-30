-- AlterTable
ALTER TABLE "ClinicBilling" ADD COLUMN     "customMonthlyCents" INTEGER,
ADD COLUMN     "customYearlyCents" INTEGER;

-- CreateTable
CREATE TABLE "ClinicPayment" (
    "id" TEXT NOT NULL,
    "clinicId" TEXT NOT NULL,
    "stripeInvoiceId" TEXT NOT NULL,
    "invoiceNumber" TEXT,
    "amountPaidCents" INTEGER NOT NULL,
    "taxCents" INTEGER NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'eur',
    "paidAt" TIMESTAMP(3) NOT NULL,
    "periodStart" TIMESTAMP(3),
    "periodEnd" TIMESTAMP(3),
    "hostedInvoiceUrl" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ClinicPayment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ClinicPayment_stripeInvoiceId_key" ON "ClinicPayment"("stripeInvoiceId");

-- CreateIndex
CREATE INDEX "ClinicPayment_clinicId_paidAt_idx" ON "ClinicPayment"("clinicId", "paidAt");

-- CreateIndex
CREATE INDEX "ClinicPayment_paidAt_idx" ON "ClinicPayment"("paidAt");

-- AddForeignKey
ALTER TABLE "ClinicPayment" ADD CONSTRAINT "ClinicPayment_clinicId_fkey" FOREIGN KEY ("clinicId") REFERENCES "Clinic"("id") ON DELETE CASCADE ON UPDATE CASCADE;
