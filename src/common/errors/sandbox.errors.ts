import { AppError } from "./app-error";

/**
 * A staff request whose session does not match the clinic it addresses: a sandbox session
 * reaching a real clinic, a real session reaching a twin, or one clinic's session reaching
 * another. 403, not 404: the caller is staff and already knows the clinic exists, and the
 * frontend has to be able to tell this bug from an unknown clinic.
 */
export class ClinicScopeMismatchError extends AppError {
  constructor() {
    super("This request is not scoped to that clinic.", {
      statusCode: 403,
      code: "CLINIC_SCOPE_MISMATCH",
      expose: true
    });
  }
}
