import { AppError } from "../../common/errors/app-error";

/** Payment is needed before this can happen. 402, and the message is safe to show a clinic. */
export class BillingRequiredError extends AppError {
  constructor(message: string) {
    super(message, { statusCode: 402, code: "BILLING_REQUIRED", expose: true });
  }
}

/** Billing is off in this environment: the Stripe variables are not all set. */
export class BillingNotConfiguredError extends AppError {
  constructor() {
    super("Los pagos no están disponibles en este momento.", {
      statusCode: 503,
      code: "BILLING_NOT_CONFIGURED",
      expose: true,
      logged: true
    });
  }
}

/** A clinic on its own price needs the portal without plan switching, and none is configured. */
export class PortalNotConfiguredError extends AppError {
  constructor() {
    super("El portal de facturación para precios personalizados no está configurado.", {
      statusCode: 503,
      code: "BILLING_PORTAL_NOT_CONFIGURED",
      expose: true,
      logged: true
    });
  }
}

/** A custom price that is not a positive whole number of cents. */
export class InvalidPriceError extends AppError {
  constructor() {
    super("El precio debe ser un importe positivo en céntimos, sin decimales.", {
      statusCode: 400,
      code: "BILLING_INVALID_PRICE",
      expose: true
    });
  }
}

/** A webhook whose signature did not verify. Never exposes why. */
export class BillingSignatureError extends AppError {
  constructor(cause?: unknown) {
    super("Invalid signature", {
      statusCode: 400,
      code: "BILLING_BAD_SIGNATURE",
      expose: false,
      logged: true,
      cause
    });
  }
}

/** An invite link that is unknown, expired or used. One neutral answer for all three. */
export class InviteNotFoundError extends AppError {
  constructor() {
    super("Este enlace de pago no es válido o ha caducado. Pide uno nuevo a Voone.", {
      statusCode: 404,
      code: "BILLING_INVITE_NOT_FOUND",
      expose: true,
      logged: true
    });
  }
}

/** The clinic already pays, so there is nothing to check out. */
export class AlreadyPaidError extends AppError {
  constructor(message = "Este centro ya tiene el pago al día.") {
    super(message, {
      statusCode: 409,
      code: "BILLING_ALREADY_ACTIVE",
      expose: true,
      logged: true
    });
  }
}

/** The clinic has no Stripe customer yet, so there is no portal to open. */
export class NoSubscriptionError extends AppError {
  constructor() {
    super("Este centro todavía no tiene una suscripción. Completa primero el pago.", {
      statusCode: 409,
      code: "BILLING_NO_SUBSCRIPTION",
      expose: true,
      logged: true
    });
  }
}

/**
 * The live subscription is on another billing interval than the one billing has on record (a plan
 * switch in the portal whose webhook has not arrived yet), or Stripe's interval cannot be read.
 * Changing a price's interval in Stripe restarts the cycle and invoices at once, so nothing is sent.
 */
export class IntervalMismatchError extends AppError {
  constructor() {
    super(
      "La suscripción está en otra periodicidad que la registrada. Espera unos minutos a que se actualice y vuelve a intentarlo.",
      { statusCode: 409, code: "BILLING_INTERVAL_MISMATCH", expose: true, logged: true }
    );
  }
}

/** The caller's role may not do this. Billing writes are for Voone admins; the portal is for owners. */
export class BillingForbiddenError extends AppError {
  constructor(message = "No tienes permiso para gestionar la facturación.") {
    super(message, { statusCode: 403, code: "BILLING_FORBIDDEN", expose: true });
  }
}

/**
 * A webhook whose signature is good but whose content billing cannot read. Retrying cannot help, so
 * the route acknowledges it and logs it; refusing would make Stripe retry for days and then disable
 * the endpoint, which loses every later event.
 */
export class BillingEventUnreadableError extends Error {
  constructor(cause?: unknown) {
    super("Unreadable Stripe event", { cause });
    this.name = "BillingEventUnreadableError";
  }
}
