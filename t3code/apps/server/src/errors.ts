/**
 * ServerErrors - Centralized server error taxonomy.
 *
 * Defines every server error category with `effect/Data` tagged enums so all
 * modules fail with the same six tags, and provides the two mapping helpers
 * the HTTP layer and structured logging rely on:
 *
 * - `errorToResponse`: maps an error tag to an HTTP status and JSON body.
 * - `errorToLog`: formats an error (plus its cause chain) for logging.
 *
 * Consumers pattern match with the `$match` helper that `Data.taggedEnum`
 * returns, which is exhaustive over the six categories.
 *
 * @module ServerErrors
 */
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";

const CAUSE_CHAIN_DEPTH_LIMIT = 5;

/**
 * ServerError - The six standardized server error categories.
 *
 * Every variant carries a `message`, an ISO-8601 `timestamp`, and an optional
 * `cause` chain for wrapping the underlying failure.
 */
export type ServerError = Data.TaggedEnum<{
  NetworkError: {
    readonly message: string;
    readonly timestamp: string;
    readonly cause?: unknown;
  };
  DatabaseError: {
    readonly message: string;
    readonly timestamp: string;
    readonly cause?: unknown;
  };
  AuthError: {
    readonly message: string;
    readonly timestamp: string;
    readonly cause?: unknown;
  };
  GitError: {
    readonly message: string;
    readonly timestamp: string;
    readonly cause?: unknown;
  };
  ConfigError: {
    readonly message: string;
    readonly timestamp: string;
    readonly cause?: unknown;
  };
  ValidationError: {
    readonly message: string;
    readonly timestamp: string;
    readonly cause?: unknown;
  };
}>;

const { $match: matchServerError } = Data.taggedEnum<ServerError>();

/**
 * Variant field shape shared by all constructors.
 */
interface ServerErrorFields {
  readonly message: string;
  readonly timestamp?: string;
  readonly cause?: unknown;
}

const isoTimestamp = (timestamp: string | undefined): string =>
  timestamp ?? DateTime.formatIso(DateTime.nowUnsafe());

const makeVariant =
  <Tag extends ServerErrorTag>(tag: Tag) =>
  (fields: ServerErrorFields): Extract<ServerError, { _tag: Tag }> =>
    Object.assign({}, fields, {
      timestamp: isoTimestamp(fields.timestamp),
      _tag: tag,
    }) as Extract<ServerError, { _tag: Tag }>;

/**
 * Constructors for each variant. Each stamps `timestamp` with the current
 * ISO-8601 instant when one is not provided.
 */
export const NetworkError = makeVariant("NetworkError");
export const DatabaseError = makeVariant("DatabaseError");
export const AuthError = makeVariant("AuthError");
export const GitError = makeVariant("GitError");
export const ConfigError = makeVariant("ConfigError");
export const ValidationError = makeVariant("ValidationError");

/**
 * Error tags in canonical order.
 */
export const SERVER_ERROR_TAGS = [
  "NetworkError",
  "DatabaseError",
  "AuthError",
  "GitError",
  "ConfigError",
  "ValidationError",
] as const;

export type ServerErrorTag = (typeof SERVER_ERROR_TAGS)[number];

/**
 * HTTP status each error tag maps to.
 */
export const SERVER_ERROR_HTTP_STATUS: { readonly [Tag in ServerErrorTag]: number } = {
  NetworkError: 502,
  DatabaseError: 500,
  AuthError: 401,
  GitError: 422,
  ConfigError: 500,
  ValidationError: 400,
};

/**
 * ServerErrorResponse - JSON body produced by `errorToResponse`.
 */
export interface ServerErrorResponse {
  readonly tag: ServerErrorTag;
  readonly message: string;
  readonly timestamp: string;
  readonly status: number;
}

/**
 * Maps a server error tag to its HTTP status code.
 */
export const statusForErrorTag = (tag: ServerErrorTag): number => SERVER_ERROR_HTTP_STATUS[tag];

/**
 * Maps a server error to an HTTP response body, using the tag-based status
 * mapping. Pattern matching is exhaustive over all six categories.
 */
export const errorToResponse = (error: ServerError): ServerErrorResponse => {
  const response = matchServerError(error, {
    NetworkError: (network) => ({
      tag: "NetworkError" as const,
      message: network.message,
      timestamp: network.timestamp,
      status: SERVER_ERROR_HTTP_STATUS.NetworkError,
    }),
    DatabaseError: (database) => ({
      tag: "DatabaseError" as const,
      message: database.message,
      timestamp: database.timestamp,
      status: SERVER_ERROR_HTTP_STATUS.DatabaseError,
    }),
    AuthError: (auth) => ({
      tag: "AuthError" as const,
      message: auth.message,
      timestamp: auth.timestamp,
      status: SERVER_ERROR_HTTP_STATUS.AuthError,
    }),
    GitError: (git) => ({
      tag: "GitError" as const,
      message: git.message,
      timestamp: git.timestamp,
      status: SERVER_ERROR_HTTP_STATUS.GitError,
    }),
    ConfigError: (config) => ({
      tag: "ConfigError" as const,
      message: config.message,
      timestamp: config.timestamp,
      status: SERVER_ERROR_HTTP_STATUS.ConfigError,
    }),
    ValidationError: (validation) => ({
      tag: "ValidationError" as const,
      message: validation.message,
      timestamp: validation.timestamp,
      status: SERVER_ERROR_HTTP_STATUS.ValidationError,
    }),
  });
  return response;
};

const isServerErrorValue = (value: unknown): value is ServerError => {
  if (typeof value !== "object" || value === null || !("_tag" in value)) return false;
  const tag = (value as { _tag: unknown })._tag;
  if (typeof tag !== "string") return false;
  return (SERVER_ERROR_TAGS as ReadonlyArray<string>).includes(tag);
};

const describeCause = (cause: unknown, depth: number): unknown => {
  if (depth >= CAUSE_CHAIN_DEPTH_LIMIT) return "[cause chain truncated]";
  if (cause instanceof Error) {
    return {
      name: cause.name,
      message: cause.message,
      ...(cause.cause !== undefined ? { cause: describeCause(cause.cause, depth + 1) } : {}),
    };
  }
  if (isServerErrorValue(cause)) {
    return {
      tag: cause._tag,
      message: cause.message,
      timestamp: cause.timestamp,
      ...(cause.cause !== undefined ? { cause: describeCause(cause.cause, depth + 1) } : {}),
    };
  }
  return cause;
};

const errorStack = (error: ServerError): string | undefined => {
  if (error.cause instanceof Error) return error.cause.stack;
  return undefined;
};

/**
 * ServerLogEntry - Structured log payload produced by `errorToLog`.
 */
export interface ServerLogEntry {
  readonly tag: ServerErrorTag;
  readonly message: string;
  readonly stack: string | undefined;
  readonly timestamp: string;
  readonly cause: unknown;
}

/**
 * Formats a server error for structured logging: tag, message, stack trace,
 * timestamp, and a depth-limited JSON-friendly cause chain.
 */
export const errorToLog = (error: ServerError): ServerLogEntry => {
  const entry = matchServerError(error, {
    NetworkError: (network) => ({
      tag: "NetworkError" as const,
      message: network.message,
      stack: errorStack(network),
      timestamp: network.timestamp,
      cause: describeCause(network.cause, 0),
    }),
    DatabaseError: (database) => ({
      tag: "DatabaseError" as const,
      message: database.message,
      stack: errorStack(database),
      timestamp: database.timestamp,
      cause: describeCause(database.cause, 0),
    }),
    AuthError: (auth) => ({
      tag: "AuthError" as const,
      message: auth.message,
      stack: errorStack(auth),
      timestamp: auth.timestamp,
      cause: describeCause(auth.cause, 0),
    }),
    GitError: (git) => ({
      tag: "GitError" as const,
      message: git.message,
      stack: errorStack(git),
      timestamp: git.timestamp,
      cause: describeCause(git.cause, 0),
    }),
    ConfigError: (config) => ({
      tag: "ConfigError" as const,
      message: config.message,
      stack: errorStack(config),
      timestamp: config.timestamp,
      cause: describeCause(config.cause, 0),
    }),
    ValidationError: (validation) => ({
      tag: "ValidationError" as const,
      message: validation.message,
      stack: errorStack(validation),
      timestamp: validation.timestamp,
      cause: describeCause(validation.cause, 0),
    }),
  });
  return entry;
};

/**
 * Serializes a server error log entry to JSON.
 */
export const errorToLogJson = (error: ServerError): string => JSON.stringify(errorToLog(error));
