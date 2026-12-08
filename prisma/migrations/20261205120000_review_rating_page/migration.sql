-- Opt-in rating page for review requests. Additive only: every existing clinic reads
-- ratingPageEnabled = false and keeps the original one-time Google-link request unchanged.
-- No backfill; ReviewFeedback starts empty.

-- AlterTable
ALTER TABLE "ClinicNotificationSettings" ADD COLUMN     "googleFormUrl" TEXT,
ADD COLUMN     "ratingEveryVisits" INTEGER NOT NULL DEFAULT 3,
ADD COLUMN     "ratingPageEnabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "ratingPageEnabledAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "ReviewFeedback" (
    "id" TEXT NOT NULL,
    "clinicId" TEXT NOT NULL,
    "memberId" TEXT NOT NULL,
    "visitId" TEXT,
    "visitNumber" INTEGER NOT NULL,
    "token" TEXT NOT NULL,
    "sentAt" TIMESTAMP(3),
    "rating" INTEGER,
    "ratedAt" TIMESTAMP(3),
    "googleClickedAt" TIMESTAMP(3),
    "formClickedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ReviewFeedback_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ReviewFeedback_token_key" ON "ReviewFeedback"("token");

-- CreateIndex
CREATE INDEX "ReviewFeedback_clinicId_ratedAt_idx" ON "ReviewFeedback"("clinicId", "ratedAt");

-- CreateIndex
CREATE INDEX "ReviewFeedback_memberId_idx" ON "ReviewFeedback"("memberId");

-- CreateIndex
CREATE UNIQUE INDEX "ReviewFeedback_clinicId_memberId_visitNumber_key" ON "ReviewFeedback"("clinicId", "memberId", "visitNumber");

-- AddForeignKey
ALTER TABLE "ReviewFeedback" ADD CONSTRAINT "ReviewFeedback_clinicId_fkey" FOREIGN KEY ("clinicId") REFERENCES "Clinic"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReviewFeedback" ADD CONSTRAINT "ReviewFeedback_memberId_fkey" FOREIGN KEY ("memberId") REFERENCES "Member"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReviewFeedback" ADD CONSTRAINT "ReviewFeedback_visitId_fkey" FOREIGN KEY ("visitId") REFERENCES "PaidVisit"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Stars are 1 to 5 when set. Prisma cannot express a CHECK, so it lives here only.
ALTER TABLE "ReviewFeedback" ADD CONSTRAINT "ReviewFeedback_rating_check" CHECK ("rating" IS NULL OR "rating" BETWEEN 1 AND 5);
