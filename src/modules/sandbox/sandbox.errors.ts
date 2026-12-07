import { AppError } from "../../common/errors/app-error";

/**
 * An action that must never happen to a sandbox twin (activating it, hard-deleting it, and later
 * the outbound sends Task 5 blocks). 403 with a fixed Spanish message the dashboard can show.
 */
export class SandboxBlockedError extends AppError {
  constructor() {
    super("No disponible en modo prueba.", {
      statusCode: 403,
      code: "SANDBOX_ACTION_BLOCKED",
      expose: true
    });
  }
}

/** The "Modo prueba" switch is off here, or this clinic is not on its allowlist. 503, Spanish. */
export class SandboxDisabledError extends AppError {
  constructor() {
    super("El modo prueba no está disponible para este centro.", {
      statusCode: 503,
      code: "SANDBOX_DISABLED",
      expose: true
    });
  }
}

/** Reset of a twin that was never made: the caller has to enter test mode first. */
export class SandboxNotFoundError extends AppError {
  constructor() {
    super("Todavía no hay un centro de prueba. Entra en modo prueba primero.", {
      statusCode: 404,
      code: "SANDBOX_NOT_FOUND",
      expose: true
    });
  }
}

/** The caller's role may not switch test mode on or off: only owners and managers may. */
export class SandboxForbiddenError extends AppError {
  constructor() {
    super(
      "Solo la persona propietaria o la persona gerente del centro puede usar el modo prueba.",
      {
        statusCode: 403,
        code: "SANDBOX_FORBIDDEN",
        expose: true
      }
    );
  }
}
