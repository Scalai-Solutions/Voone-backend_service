-- The rating page's free-text feedback (1-4 stars), stored in Voone instead of an external form.
-- Additive only: existing rows read comment = NULL. No backfill.

-- AlterTable
ALTER TABLE "ReviewFeedback" ADD COLUMN     "comment" TEXT,
ADD COLUMN     "commentedAt" TIMESTAMP(3);
