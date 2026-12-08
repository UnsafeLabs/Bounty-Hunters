import { assert, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import {
  AuthError,
  ConfigError,
  DatabaseError,
  errorToLog,
  errorToLogJson,
  errorToResponse,
  GitError,
  NetworkError,
  SERVER_ERROR_HTTP_STATUS,
  SERVER_ERROR_TAGS,
  ValidationError,
  type ServerError,
} from "./errors.ts";

const SAMPLE_ERRORS: ReadonlyArray<ServerError> = [
  NetworkError({ message: "upstream unreachable" }),
  DatabaseError({ message: "sqlite disk I/O error" }),
  AuthError({ message: "authentication required" }),
  GitError({ message: "merge conflict in README.md" }),
  ConfigError({ message: "T3CODE_PORT is not an integer" }),
  ValidationError({ message: "cwd parameter is missing" }),
];

const EXPECTED_STATUS_BY_TAG: Record<string, number> = {
  NetworkError: 502,
  DatabaseError: 500,
  AuthError: 401,
  GitError: 422,
  ConfigError: 500,
  ValidationError: 400,
};

it("defines all six error categories with unique tags", () => {
  expect(SERVER_ERROR_TAGS.length).toBe(6);
  expect(new Set(SERVER_ERROR_TAGS).size).toBe(6);
  for (const error of SAMPLE_ERRORS) {
    expect(SERVER_ERROR_TAGS).toContain(error._tag);
  }
});

it("maps each error tag to the documented HTTP status", () => {
  for (const error of SAMPLE_ERRORS) {
    const response = errorToResponse(error);
    expect(response.tag).toBe(error._tag);
    expect(response.message).toBe(error.message);
    expect(response.status).toBe(EXPECTED_STATUS_BY_TAG[error._tag]);
  }
  for (const tag of SERVER_ERROR_TAGS) {
    expect(SERVER_ERROR_HTTP_STATUS[tag]).toBe(EXPECTED_STATUS_BY_TAG[tag]);
  }
});

it("stamps an ISO-8601 timestamp on construction", () => {
  const parsed = DateTime.formatIso(DateTime.nowUnsafe());
  for (const error of SAMPLE_ERRORS) {
    expect(error.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(typeof error.timestamp).toBe("string");
    expect(parsed).toMatch(/^\d{4}-/);
  }
});

it("preserves the cause chain through errorToLog", () => {
  const rootCause = new Error("connection refused");
  const wrapped = new Error("dial failed", { cause: rootCause });
  const error = NetworkError({ message: "upstream unreachable", cause: wrapped });
  const entry = errorToLog(error);
  expect(entry.tag).toBe("NetworkError");
  expect(entry.message).toBe("upstream unreachable");
  expect(entry.cause).toMatchObject({
    name: "Error",
    message: "dial failed",
    cause: { name: "Error", message: "connection refused" },
  });
});

it("preserves nested server-error causes in the log entry", () => {
  const inner = ValidationError({ message: "bad port" });
  const outer = ConfigError({ message: "invalid config", cause: inner });
  const entry = errorToLog(outer);
  expect(entry.cause).toMatchObject({ tag: "ValidationError", message: "bad port" });
});

it("captures the cause stack trace when the cause is an Error", () => {
  const cause = new Error("boom");
  const entry = errorToLog(DatabaseError({ message: "db down", cause }));
  expect(entry.stack).toBe(cause.stack);
});

it("truncates long cause chains", () => {
  let cause: unknown = "root";
  for (let index = 0; index < 8; index += 1) {
    cause = new Error(`layer ${index}`, { cause });
  }
  const entry = errorToLog(DatabaseError({ message: "deep", cause }));
  const flattened: string[] = [];
  let node: unknown = entry.cause;
  while (node !== undefined && node !== null) {
    if (typeof node === "object" && node !== null && "cause" in node) {
      const record = node as { message?: unknown; cause?: unknown };
      if (record.message !== undefined) flattened.push(String(record.message));
      node = record.cause;
    } else {
      flattened.push(String(node));
      node = undefined;
    }
  }
  expect(flattened).toContain("[cause chain truncated]");
});

it("serializes log entries as JSON with tag, message, stack, and timestamp", () => {
  const parsed = JSON.parse(
    errorToLogJson(AuthError({ message: "expired session", cause: new Error("root") })),
  ) as Record<string, unknown>;
  expect(parsed.tag).toBe("AuthError");
  expect(parsed.message).toBe("expired session");
  expect(typeof parsed.timestamp).toBe("string");
  expect(typeof parsed.stack).toBe("string");
});

it("fails effects with standardized errors and recovers via Effect.fail", () => {
  const effect = Effect.fail(DatabaseError({ message: "db down" }));
  const exit = Effect.runSyncExit(effect);
  assert.equal(Exit.isFailure(exit), true);
  if (Exit.isFailure(exit)) {
    const failResult = Cause.findFail(exit.cause);
    assert.equal(failResult._tag, "Success");
    if (failResult._tag === "Success") {
      const error = failResult.success.error as ServerError;
      expect(error._tag).toBe("DatabaseError");
      expect(errorToResponse(error).status).toBe(500);
    }
  }
});
