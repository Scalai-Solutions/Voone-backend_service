import { config } from "../../config/env";
import { prisma } from "../../infrastructure/database/prisma-client";
import { billingSettings } from "../../modules/billing/billing.config";
import { buildBilling } from "../../modules/billing/billing.composition";

/**
 * The one billing module for the process, shared by app.ts (which mounts the webhook ahead of the
 * JSON parser) and routes/v1/index.ts (which mounts the rest and hands the guard to the services
 * that enforce). Null when billing is off.
 */
export const billing = buildBilling(billingSettings(config), prisma, config.FRONTEND_URL);
