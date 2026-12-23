-- The "reward about to expire" automation. Additive only: two new enum values, no rows touched.
-- A clinic without a ClinicAutomation row for it reads the catalog default (switched off).

-- AlterEnum
ALTER TYPE "NotificationType" ADD VALUE 'REWARD_EXPIRING';

-- AlterEnum
ALTER TYPE "AutomationEvent" ADD VALUE 'REWARD_EXPIRING';
