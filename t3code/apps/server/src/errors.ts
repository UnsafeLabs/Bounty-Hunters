/**
 * errors - Centralized server error taxonomy (#861).
 *
 * Every server-facing failure is a member of `ServerError`, defined with
 * `Effect.Data.TaggedEnum` so `Effect.Match` discriminates on `_tag` with
 * exhaustive narrowing. Shared envelope: unique `_tag`, descriptive
 * `message`, optional `cause` chain, and an ISO-8601 `timestamp`.
 *
 * Mapping utilities:
 *   - `errorToResponse` → HTTP status per category
 *   - `errorToLog`      → structured JSON (tag/message/stack/timestamp)
 *
 * @module errors
 */
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";

/** Categories mandated by issue #861. */
export type ServerError = NetworkError | DatabaseError | AuthError | GitError | ConfigError | ValidationError;

export interface NetworkError extends Data.TaggedEnum.WithGenerics<0> {
  readonly _tag: "NetworkError";
  readonly message: string;
  readonly cause?: unknown;
  readonly timestamp: string;
}
export interface DatabaseError extends Data.TaggedEnum.WithGenerics<0> {
  readonly _tag: "DatabaseError";
  readonly message: string;
  readonly cause?: unknown;
  readonly timestamp: string;
}
export interface AuthError extends Data.TaggedEnum.WithGenerics<0> {
  readonly _tag: "AuthError";
  readonly message: string;
  readonly cause?: unknown;
  readonly timestamp: string;
}
export interface GitError extends Data.TaggedEnum.WithGenerics<0> {
  readonly _tag: "GitError";
  readonly message: string;
  readonly cause?: unknown;
  readonly timestamp: string;
}
export interface ConfigError extends Data.TaggedEnum.WithGenerics<0> {
  readonly _tag: "ConfigError";
  readonly message: string;
  readonly cause?: unknown;
  readonly timestamp: string;
}
export interface ValidationError extends Data.TaggedEnum.WithGenerics<0> {
  readonly _tag: "ValidationError";
  readonly message: string;
  readonly cause?: unknown;
  readonly timestamp: string;
}

/** Canonical constructors (timestamp auto-filled, cause optional). */
export const ServerError = Data.TaggedEnum<ServerError>();
export type ServerErrorKind = ServerError["_tag"];

export const {
  NetworkError: mkNetworkError,
  DatabaseError: mkDatabaseError,
  AuthError: mkAuthError,
  GitError: mkGitError,
  ConfigError: mkConfigError,
  ValidationError: mkValidationError,
} = ServerError;

const isoNow = (): string => new Date().toISOString();

export const makeNetworkError = (message: string, cause?: unknown): NetworkError =>
  mkNetworkError({ _tag: "NetworkError", message, cause, timestamp: isoNow() });
export const makeDatabaseError = (message: string, cause?: unknown): DatabaseError =>
  mkDatabaseError({ _tag: "DatabaseError", message, cause, timestamp: isoNow() });
export const makeAuthError = (message: string, cause?: unknown): AuthError =>
  mkAuthError({ _tag: "AuthError", message, cause, timestamp: isoNow() });
export const makeGitError = (message: string, cause?: unknown): GitError =>
  mkGitError({ _tag: "GitError", message, cause, timestamp: isoNow() });
export const makeConfigError = (message: string, cause?: unknown): ConfigError =>
  mkConfigError({ _tag: "ConfigError", message, cause, timestamp: isoNow() });
export const makeValidationError = (message: string, cause?: unknown): ValidationError =>
  mkValidationError({ _tag: "ValidationError", message, cause, timestamp: isoNow() });

/** Category → HTTP status mapping fixed by the acceptance criteria. */
export const ERROR_STATUS: Readonly<Record<ServerErrorKind, number>> = {
  AuthError: 401,
  ValidationError: 400,
  DatabaseError: 500,
  ConfigError: 500,
  NetworkError: 502,
  GitError: 422,
};

export interface ErrorResponseShape {
  readonly status: number;
  readonly body: {
    readonly tag: ServerErrorKind;
    readonly message: string;
    readonly timestamp: string;
  };
}

/** Map any ServerError to its HTTP representation. */
export function errorToResponse(error: ServerError): ErrorResponseShape {
  const status = ERROR_STATUS[error._tag] ?? 500;
  return {
    status,
    body: {
      tag: error._tag,
      message: error.message,
      timestamp: error.timestamp,
    },
  };
}

/** Walk an optional cause chain (plain `cause` links, depth-capped). */
export function collectCauseChain(cause: unknown, depth = 6): readonly string[] {
  const chain: string[] = [];
  let cursor: unknown = cause;
  let hops = 0;
  while (cursor !== undefined && cursor !== null && hops < depth) {
    if (cursor instanceof Error) {
      chain.push(cursor.stack ?? cursor.message);
      cursor = (cursor as { cause?: unknown }).cause;
    } else {
      chain.push(JSON.stringify(cursor));
      cursor = undefined;
    }
    hops += 1;
  }
  return chain;
}

/** Structured-log projection (JSON-serializable). */
export function errorToLog(error: ServerError): string {
  const stack =
    error.cause instanceof Error ? (error.cause.stack ?? error.cause.message) : undefined;
  return JSON.stringify({
    tag: error._tag,
    message: error.message,
    stack: stack ?? "(no stack)",
    timestamp: error.timestamp,
    causes: collectCauseChain(error.cause),
  });
}

/** Effect-side helper: route a failure into the taxonomy (wraps unknowns). */
export const classifyUnknown = (error: unknown): ServerError => {
  if (
    typeof error === "object" &&
    error !== null &&
    "_tag" in error &&
    typeof (error as { _tag?: unknown })._tag === "string" &&
    (error as { _tag: string })._tag in ERROR_STATUS
  ) {
    return error as ServerError;
  }
  const message = error instanceof Error ? error.message : String(error);
  return makeNetworkError(message, error);
};

/** Lift classification into the Effect channel (tap-style helper). */
export const effectClassify = <A>(effect: Effect.Effect<A, unknown>): Effect.Effect<A, ServerError> =>
  Effect.mapError(effect, classifyUnknown);
