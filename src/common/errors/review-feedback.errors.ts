import { AppError } from "./app-error";

/** An unknown or malformed rating-page link, or one whose clinic is no longer active. */
export class ReviewFeedbackNotFoundError extends AppError {
  constructor() {
    super("Este enlace no es válido", {
      statusCode: 404,
      code: "REVIEW_FEEDBACK_NOT_FOUND",
      expose: true
    });
  }
}

export class ReviewFeedbackValidationError extends AppError {
  constructor(message: string) {
    super(message, { statusCode: 400, code: "REVIEW_FEEDBACK_VALIDATION_FAILED", expose: true });
  }
}
