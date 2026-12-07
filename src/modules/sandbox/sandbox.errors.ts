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
