import { AppError } from "./app-error";

/**
 * The URL names a clinic that does not exist, is inactive, or is not a well-formed slug.
 * All three are one 404: a slug that fails the format could never have been seeded, and
 * an inactive clinic should not be confirmed to exist.
 */
export class ClinicNotFoundError extends AppError {
  constructor(slug: string) {
    super(`Clinic "${slug}" not found`, {
      statusCode: 404,
      code: "CLINIC_NOT_FOUND",
      // Safe: the message contains only the slug the caller already sent.
      expose: true
    });
  }
}

/**
 * No member with that id, or one that has been erased.
 *
 * The two are deliberately one answer. Erasure overwrites the row in place so a future
 * ledger keeps its references, which means the row still exists — but saying so would
 * confirm that a given person was once a member of a named aesthetic clinic, which is
 * exactly what erasure is meant to prevent.
 *
 * Not exposed: the id is ours, and echoing it back tells a caller which ids are real.
 */
export class MemberNotFoundError extends AppError {
  constructor(memberId: string) {
    super(`Member "${memberId}" not found`, {
      statusCode: 404,
      code: "MEMBER_NOT_FOUND",
      expose: false
    });
  }
}

/** The submitted sign-up form does not satisfy the schema. */
export class MembershipValidationError extends AppError {
  constructor(details: string, cause?: unknown) {
    super(details, {
      statusCode: 422,
      code: "MEMBERSHIP_DATA_INVALID",
      // The message is the Spanish copy the form renders; it echoes nothing stored.
      expose: true,
      cause
    });
  }
}

/**
 * Another member of the same clinic already holds that phone number. The phone is the
 * identity, so it cannot be silently duplicated. Spanish copy, exposed.
 */
export class MemberPhoneTakenError extends AppError {
  constructor() {
    super("Ese número de móvil ya pertenece a otra persona de este centro.", {
      statusCode: 409,
      code: "MEMBER_PHONE_TAKEN",
      expose: true
    });
  }
}

/**
 * The email or phone of a staff add belongs to a member of the other kind: a test member where a
 * real one was being added, or the reverse. Nothing is written, so neither can overwrite the other.
 */
export class MemberKindMismatchError extends AppError {
  constructor(requestedTest: boolean) {
    super(
      requestedTest
        ? "Ese email o móvil ya pertenece a un cliente real de este centro. Usa otros datos para el miembro de prueba."
        : "Ese email o móvil pertenece a un miembro de prueba de este centro. Elimínalo antes de añadir al cliente.",
      { statusCode: 409, code: "MEMBER_KIND_MISMATCH", expose: true }
    );
  }
}

/**
 * A staff add of a test member gave the email of another test member, with a phone that is not
 * theirs. Updating that member would turn one tester into another, so nothing is written.
 */
export class MemberEmailInUseError extends AppError {
  constructor() {
    super("Ese email ya lo usa otro miembro de prueba. Usa otro email.", {
      statusCode: 409,
      code: "MEMBER_EMAIL_IN_USE",
      expose: true
    });
  }
}

/**
 * Several members share the email of a staff add and no phone says which one is meant. Picking
 * one would rename whichever row the database returned first, so nothing is written.
 */
export class MemberMatchAmbiguousError extends AppError {
  constructor() {
    super("Varias personas de este centro comparten ese email. Indica el móvil de la persona.", {
      statusCode: 409,
      code: "MEMBER_MATCH_AMBIGUOUS",
      expose: true
    });
  }
}

/** A sign-up gave the phone or email of a test member, who must not stand in for a real person. */
export class TestMemberContactError extends AppError {
  constructor() {
    super(
      "Ese móvil o email está asignado a un miembro de prueba de este centro. Pide en recepción que lo eliminen para poder darte de alta.",
      { statusCode: 409, code: "TEST_MEMBER_CONTACT", expose: true }
    );
  }
}

/** The body carries `isTest` where the flag can never be set: public sign-up and member edits. */
export class TestFlagNotAllowedError extends AppError {
  constructor() {
    super("isTest: no permitido", {
      statusCode: 400,
      code: "TEST_FLAG_NOT_ALLOWED",
      expose: true
    });
  }
}

/** The slug is already taken. Slugs are printed on posters, so they cannot be reassigned. */
export class ClinicSlugTakenError extends AppError {
  constructor(slug: string) {
    super(`Clinic slug "${slug}" is already in use`, {
      statusCode: 409,
      code: "CLINIC_SLUG_TAKEN",
      // Safe: it echoes only the slug the caller sent, and the sign-up endpoint already
      // reveals whether a slug resolves.
      expose: true
    });
  }
}

/** The chosen template preset does not exist. */
export class TemplatePresetNotFoundError extends AppError {
  constructor(presetId: string) {
    super(`Template preset "${presetId}" not found`, {
      statusCode: 422,
      code: "TEMPLATE_PRESET_NOT_FOUND",
      expose: true
    });
  }
}

/**
 * Onboarding could not create the clinic's wallet class for a reason other than Google
 * rejecting the card, so the clinic that was being created has been removed again.
 *
 * 502: the failure is in the wallet step, not in what the operator sent. Exposed, because
 * the message is fixed Spanish text the operator needs to read; the cause stays in the log.
 */
export class ClinicCardCreationError extends AppError {
  constructor(options: { rolledBack: boolean; cause?: unknown }) {
    super(
      options.rolledBack
        ? "No se ha podido crear la tarjeta del centro. No se ha guardado nada; inténtalo de nuevo."
        : "No se ha podido crear la tarjeta del centro y el centro ha quedado a medias. Avisa al equipo técnico antes de volver a intentarlo.",
      {
        statusCode: 502,
        code: "CLINIC_CARD_CREATION_FAILED",
        expose: true,
        cause: options.cause
      }
    );
  }
}
