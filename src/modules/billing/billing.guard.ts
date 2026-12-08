import type { BillingInterval, BillingStatus, ClinicBilling, PrismaClient } from "@prisma/client";

import { billingAccess, canPublishFirstProgramme, type BillingAccess } from "./billing-access";
import { BillingRequiredError } from "./billing.errors";

/**
 * What the services that enforce billing depend on. They take it as an optional dependency:
 * without one (billing off, or an existing test) nothing is enforced.
 */
export interface BillingGuard {
  /** Throws BillingRequiredError unless a clinic may make this draft its first live programme. */
  assertCanPublishFirstProgramme(clinicId: string): Promise<void>;
  /** Throws BillingRequiredError when the clinic may not sign up members or record visits. */
  assertCanOperate(clinicId: string): Promise<void>;
}

export const PUBLISH_REFUSAL =
  "Para activar el programa, el centro debe completar primero el pago. Envía el enlace de pago desde la ficha del centro.";

export const OPERATE_REFUSAL =
  "El pago de este centro está pendiente. Hasta que se regularice no se pueden registrar nuevas altas ni visitas.";

export interface BillingStatusView extends BillingAccess {
  status: BillingStatus;
  interval: BillingInterval | null;
  currentPeriodEnd: Date | null;
  billingStartsAt: Date | null;
}

export class PrismaBillingGuard implements BillingGuard {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly now: () => Date = () => new Date()
  ) {}

  /** The one place a clinic's billing row and programme are read to decide anything. */
  async evaluate(clinicId: string): Promise<{
    billing: ClinicBilling | null;
    established: boolean;
    access: BillingAccess;
  }> {
    const [billing, live, clinic] = await Promise.all([
      this.prisma.clinicBilling.findUnique({ where: { clinicId } }),
      this.prisma.onboardingProgram.count({ where: { clinicId, status: "ACTIVO" } }),
      this.prisma.clinic.findUnique({
        where: { id: clinicId },
        select: { isActive: true, isSandbox: true }
      })
    ]);

    // A "Modo prueba" twin bills nothing: it is never blocked, never shown a payment banner, and
    // its status reads as "none" whatever its real clinic (or any stray row of its own) says.
    // Its isActive is always false and it has no billing row, so the rule below would otherwise
    // block the twin of every template-model clinic and tell staff a real business owes money.
    if (clinic?.isSandbox) {
      return {
        billing: null,
        established: true,
        access: { allowed: true, banner: { kind: "none" } }
      };
    }
    // Already running before billing: a live programme, or simply active. Clinics on the older
    // template model have no programme, so a programme alone would switch them off. Provisioning
    // creates every new clinic inactive, so "active" never describes one still being set up.
    const established = live > 0 || clinic?.isActive === true;

    return {
      billing,
      established,
      access: billingAccess(billing, this.now(), { established })
    };
  }

  async statusFor(clinicId: string): Promise<BillingStatusView> {
    const { billing, access } = await this.evaluate(clinicId);

    return {
      ...access,
      status: billing?.status ?? "NONE",
      interval: billing?.interval ?? null,
      currentPeriodEnd: billing?.currentPeriodEnd ?? null,
      billingStartsAt: billing?.billingStartsAt ?? null
    };
  }

  async assertCanPublishFirstProgramme(clinicId: string): Promise<void> {
    const { billing, established } = await this.evaluate(clinicId);

    if (!canPublishFirstProgramme(billing, { established })) {
      throw new BillingRequiredError(PUBLISH_REFUSAL);
    }
  }

  async assertCanOperate(clinicId: string): Promise<void> {
    const { access } = await this.evaluate(clinicId);

    if (!access.allowed) throw new BillingRequiredError(OPERATE_REFUSAL);
  }
}
