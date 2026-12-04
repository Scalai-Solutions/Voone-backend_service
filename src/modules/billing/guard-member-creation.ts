import { BillingRequiredError } from "./billing.errors";
import type { BillingGuard } from "./billing.guard";

/**
 * Billing's check for creating a member. Refuses a clinic whose payment is not in order, except
 * when the person is already a member: that is a re-scan, which only moves a counter. A no-op
 * when there is no guard (billing off).
 */
export const guardMemberCreation = async (
  guard: BillingGuard | undefined,
  clinicId: string,
  alreadyMember: () => Promise<boolean>
): Promise<void> => {
  if (!guard) return;

  try {
    await guard.assertCanOperate(clinicId);
  } catch (error) {
    if (error instanceof BillingRequiredError && (await alreadyMember())) return;

    throw error;
  }
};
