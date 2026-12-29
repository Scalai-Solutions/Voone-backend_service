-- Test members: a flag on Member so a clinic can try its own programme end to end without the
-- test members counting in any figure. Additive: every existing row reads as a real member.

-- AlterTable
ALTER TABLE "Member" ADD COLUMN "isTest" BOOLEAN NOT NULL DEFAULT false;

-- CreateIndex
CREATE INDEX "Member_clinicId_isTest_idx" ON "Member"("clinicId", "isTest");
