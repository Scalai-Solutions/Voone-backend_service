-- Stripe billing for clinics: one billing row per clinic, the applied-event log that makes
-- webhooks idempotent, and the payment links an admin sends.

-- CreateEnum
CREATE TYPE "BillingStatus" AS ENUM ('NONE', 'ACTIVE', 'PAST_DUE', 'CANCELED');

-- CreateEnum
CREATE TYPE "BillingInterval" AS ENUM ('MONTH', 'YEAR');

-- CreateTable
CREATE TABLE "ClinicBilling" (
    "id" TEXT NOT NULL,
    "clinicId" TEXT NOT NULL,
    "stripeCustomerId" TEXT,
    "stripeSubscriptionId" TEXT,
    "status" "BillingStatus" NOT NULL DEFAULT 'NONE',
    "interval" "BillingInterval",
    "currentPeriodEnd" TIMESTAMP(3),
    "pastDueSince" TIMESTAMP(3),
    "billingStartsAt" TIMESTAMP(3),
    "lastStripeEventAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ClinicBilling_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StripeEvent" (
    "id" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processedAt" TIMESTAMP(3),

    CONSTRAINT "StripeEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BillingInvite" (
    "id" TEXT NOT NULL,
    "clinicId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "includesOnboarding" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BillingInvite_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ClinicBilling_clinicId_key" ON "ClinicBilling"("clinicId");

-- CreateIndex
CREATE UNIQUE INDEX "ClinicBilling_stripeCustomerId_key" ON "ClinicBilling"("stripeCustomerId");

-- CreateIndex
CREATE UNIQUE INDEX "ClinicBilling_stripeSubscriptionId_key" ON "ClinicBilling"("stripeSubscriptionId");

-- CreateIndex
CREATE UNIQUE INDEX "BillingInvite_tokenHash_key" ON "BillingInvite"("tokenHash");

-- CreateIndex
CREATE INDEX "BillingInvite_clinicId_createdAt_idx" ON "BillingInvite"("clinicId", "createdAt");

-- AddForeignKey
ALTER TABLE "ClinicBilling" ADD CONSTRAINT "ClinicBilling_clinicId_fkey" FOREIGN KEY ("clinicId") REFERENCES "Clinic"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BillingInvite" ADD CONSTRAINT "BillingInvite_clinicId_fkey" FOREIGN KEY ("clinicId") REFERENCES "Clinic"("id") ON DELETE CASCADE ON UPDATE CASCADE;
