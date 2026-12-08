/**
 * EnvValidation - Environment variable validation at server startup.
 *
 * Validates every T3CODE/VITE environment variable the server understands
 * with Effect Schema before any service, database, or listener is created.
 * Failures render a formatted table (variable / expected / received /
 * description) and exit with code 1; the `--validate-config` CLI flag runs
 * the same validation without starting the server.
 *
 * @module EnvValidation
 */
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as LogLevel from "effect/LogLevel";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import * as SchemaTransformation from "effect/SchemaTransformation";

import { DEFAULT_PORT, RuntimeMode } from "./config.ts";

const BooleanLiteralValues = [
  "true",
  "yes",
  "on",
  "1",
  "y",
  "false",
  "no",
  "off",
  "0",
  "n",
] as const;

/**
 * Validates a string as an integer, reporting the received value on failure.
 */
const IntFromString = Schema.String.pipe(
  Schema.decodeTo(
    Schema.Int,
    SchemaTransformation.transformOrFail({
      decode: (value) => {
        const parsed = Number.parseInt(value, 10);
        return /^-?\d+$/.test(value.trim()) && Number.isFinite(parsed)
          ? Effect.succeed(parsed)
          : Effect.fail(
              new SchemaIssue.InvalidValue(Option.some(value), {
                message: `Expected an integer, got "${value}"`,
              }),
            );
      },
      encode: (value) => Effect.succeed(String(value)),
    }),
  ),
);

/**
 * Validates a string as a TCP port (1-65535).
 */
const PortFromString = Schema.String.pipe(
  Schema.decodeTo(
    Config.Port,
    SchemaTransformation.transformOrFail({
      decode: (value) => {
        const parsed = Number.parseInt(value, 10);
        return Number.isFinite(parsed) && parsed >= 1 && parsed <= 65535
          ? Effect.succeed(parsed)
          : Effect.fail(
              new SchemaIssue.InvalidValue(Option.some(value), {
                message: `Expected a port between 1 and 65535, got "${value}"`,
              }),
            );
      },
      encode: (value) => Effect.succeed(String(value)),
    }),
  ),
);

/**
 * Validates a string as a boolean ("true"/"false"/"yes"/"no"/"on"/"off"/"1"/"0"/"y"/"n").
 */
const BooleanFromString = Schema.Literals([...BooleanLiteralValues]).pipe(
  Schema.decodeTo(
    Schema.Boolean,
    SchemaTransformation.transform({
      decode: (value) =>
        value === "true" || value === "yes" || value === "on" || value === "1" || value === "y",
      encode: (value) => (value ? "true" : "false"),
    }),
  ),
);

/**
 * Validates a string as a URL.
 */
const UrlFromString = Schema.String.pipe(
  Schema.check(
    Schema.makeFilter(
      (value) => {
        try {
          const parsed = new URL(value);
          void parsed;
          return undefined;
        } catch {
          return new SchemaIssue.InvalidValue(Option.some(value), {
            message: `Expected a URL (http://host/path), got "${value}"`,
          });
        }
      },
      { expected: "a URL" },
    ),
  ),
);

/**
 * One documented environment variable.
 */
export interface EnvVariableSpec {
  readonly name: string;
  readonly schema: Schema.Codec<unknown>;
  readonly expected: string;
  readonly description: string;
  readonly defaultValue?: string;
  readonly required?: boolean;
}

const LOG_LEVELS = LogLevel.values.join("|");

/**
 * Every T3CODE/VITE variable the server understands, in declaration order.
 */
export const SERVER_ENV_VARIABLES: ReadonlyArray<EnvVariableSpec> = [
  {
    name: "T3CODE_LOG_LEVEL",
    schema: Config.LogLevel,
    expected: LOG_LEVELS,
    description: "Minimum log level for server logs.",
    defaultValue: "Info",
  },
  {
    name: "T3CODE_TRACE_MIN_LEVEL",
    schema: Config.LogLevel,
    expected: LOG_LEVELS,
    description: "Minimum level for trace diagnostics.",
    defaultValue: "Info",
  },
  {
    name: "T3CODE_TRACE_TIMING_ENABLED",
    schema: BooleanFromString,
    expected: "true|false|yes|no|on|off|1|0|y|n",
    description: "Record timing spans in traces.",
    defaultValue: "true",
  },
  {
    name: "T3CODE_TRACE_FILE",
    schema: Schema.String,
    expected: "file path",
    description: "Override the trace NDJSON file location.",
    required: true,
  },
  {
    name: "T3CODE_TRACE_MAX_BYTES",
    schema: IntFromString,
    expected: "integer",
    description: "Maximum trace file size in bytes before rotation.",
    defaultValue: String(10 * 1024 * 1024),
  },
  {
    name: "T3CODE_TRACE_MAX_FILES",
    schema: IntFromString,
    expected: "integer",
    description: "Maximum number of retained trace files.",
    defaultValue: "10",
  },
  {
    name: "T3CODE_TRACE_BATCH_WINDOW_MS",
    schema: IntFromString,
    expected: "integer",
    description: "Trace flush batch window in milliseconds.",
    defaultValue: "200",
  },
  {
    name: "T3CODE_OTLP_TRACES_URL",
    schema: UrlFromString,
    expected: "URL",
    description: "OTLP HTTP endpoint for traces.",
    required: true,
  },
  {
    name: "T3CODE_OTLP_METRICS_URL",
    schema: UrlFromString,
    expected: "URL",
    description: "OTLP HTTP endpoint for metrics.",
    required: true,
  },
  {
    name: "T3CODE_OTLP_EXPORT_INTERVAL_MS",
    schema: IntFromString,
    expected: "integer",
    description: "OTLP export interval in milliseconds.",
    defaultValue: "10000",
  },
  {
    name: "T3CODE_OTLP_SERVICE_NAME",
    schema: Schema.String,
    expected: "string",
    description: "Service name reported to OTLP.",
    defaultValue: "t3-server",
  },
  {
    name: "T3CODE_MODE",
    schema: RuntimeMode,
    expected: "web|desktop",
    description: "Runtime mode. Desktop keeps loopback defaults unless overridden.",
    required: true,
  },
  {
    name: "T3CODE_PORT",
    schema: PortFromString,
    expected: "port (1-65535)",
    description: "Port for the HTTP/WebSocket server.",
    defaultValue: String(DEFAULT_PORT),
  },
  {
    name: "T3CODE_HOST",
    schema: Schema.String,
    expected: "host address",
    description: "Host/interface to bind (for example 127.0.0.1, 0.0.0.0).",
    required: true,
  },
  {
    name: "T3CODE_HOME",
    schema: Schema.String,
    expected: "directory path",
    description: "Base directory for server state (default ~/.t3).",
    required: true,
  },
  {
    name: "VITE_DEV_SERVER_URL",
    schema: UrlFromString,
    expected: "URL",
    description: "Dev web URL to proxy/redirect to.",
    required: true,
  },
  {
    name: "T3CODE_NO_BROWSER",
    schema: BooleanFromString,
    expected: "true|false|yes|no|on|off|1|0|y|n",
    description: "Disable automatic browser opening.",
    required: true,
  },
  {
    name: "T3CODE_BOOTSTRAP_FD",
    schema: IntFromString,
    expected: "integer",
    description: "File descriptor carrying one-time bootstrap secrets.",
    required: true,
  },
  {
    name: "T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD",
    schema: BooleanFromString,
    expected: "true|false|yes|no|on|off|1|0|y|n",
    description: "Create a project for the current working directory on startup when missing.",
    required: true,
  },
  {
    name: "T3CODE_LOG_WS_EVENTS",
    schema: BooleanFromString,
    expected: "true|false|yes|no|on|off|1|0|y|n",
    description: "Emit server-side logs for outbound WebSocket push traffic.",
    required: true,
  },
  {
    name: "T3CODE_TAILSCALE_SERVE",
    schema: BooleanFromString,
    expected: "true|false|yes|no|on|off|1|0|y|n",
    description: "Expose this backend over HTTPS on the Tailnet via Tailscale Serve.",
    required: true,
  },
  {
    name: "T3CODE_TAILSCALE_SERVE_PORT",
    schema: PortFromString,
    expected: "port (1-65535)",
    description: "HTTPS port for Tailscale Serve when --tailscale-serve is enabled.",
    defaultValue: "443",
  },
] satisfies ReadonlyArray<EnvVariableSpec>;

/**
 * EnvValidationRow - One rendered row of the validation table.
 */
export interface EnvValidationRow {
  readonly name: string;
  readonly expected: string;
  readonly received: string;
  readonly description: string;
  readonly defaultValue: string | undefined;
  readonly status: "ok" | "defaulted" | "missing" | "invalid";
  readonly message: string | undefined;
}

const formatIssue = (issue: SchemaIssue.Issue): string => SchemaIssue.makeFormatterDefault()(issue);

/**
 * Validates the provided environment against {@link SERVER_ENV_VARIABLES}.
 * Every variable is validated independently so a single bad value does not
 * hide the remaining problems.
 */
export const validateServerEnv = (
  env: Readonly<Record<string, string>>,
): ReadonlyArray<EnvValidationRow> => {
  return SERVER_ENV_VARIABLES.map((spec) => {
    const raw = env[spec.name];
    if (raw === undefined) {
      return {
        name: spec.name,
        expected: spec.expected,
        received: "",
        description: spec.description,
        defaultValue: spec.defaultValue,
        status: spec.defaultValue === undefined && spec.required === true ? "missing" : "defaulted",
        message: undefined,
      };
    }
    const decoded = Schema.decodeUnknownResult(spec.schema)(raw);
    if (Result.isSuccess(decoded)) {
      return {
        name: spec.name,
        expected: spec.expected,
        received: raw,
        description: spec.description,
        defaultValue: spec.defaultValue,
        status: "ok" as const,
        message: undefined,
      };
    }
    return {
      name: spec.name,
      expected: spec.expected,
      received: raw,
      description: spec.description,
      defaultValue: spec.defaultValue,
      status: "invalid" as const,
      message: formatIssue(decoded.failure),
    };
  });
};

const pad = (value: string, width: number): string => value.padEnd(width, " ");

/**
 * Renders validation rows as a fixed-width table. Invalid and missing rows
 * are marked with a leading `!`; defaulted rows with `~`.
 */
export const formatValidationTable = (rows: ReadonlyArray<EnvValidationRow>): string => {
  const nameWidth = Math.max(...rows.map((row) => row.name.length), "VARIABLE".length);
  const expectedWidth = Math.max(...rows.map((row) => row.expected.length), "EXPECTED".length);
  const receivedWidth = Math.max(...rows.map((row) => row.received.length), "RECEIVED".length);
  const lines: string[] = [
    `${pad("  ", 2)}${pad("VARIABLE", nameWidth)}  ${pad("EXPECTED", expectedWidth)}  ${pad("RECEIVED", receivedWidth)}  DEFAULT  DESCRIPTION`,
    `  ${"-".repeat(nameWidth)}  ${"-".repeat(expectedWidth)}  ${"-".repeat(receivedWidth)}  -------  -----------`,
  ];
  for (const row of rows) {
    if (row.status === "ok") continue;
    const marker = row.status === "invalid" ? "!" : row.status === "missing" ? "?" : "~";
    const detail =
      row.message !== undefined
        ? `${row.description} [${row.message}]`
        : row.status === "missing"
          ? `${row.description} [required]`
          : `${row.description} [default: ${row.defaultValue ?? "none"}]`;
    lines.push(
      `  ${marker} ${pad(row.name, nameWidth)}  ${pad(row.expected, expectedWidth)}  ${pad(row.received, receivedWidth)}  ${pad(row.defaultValue ?? "-", 7)}  ${detail}`,
    );
  }
  return lines.join("\n");
};

/**
 * Renders only the problem rows (invalid + missing) of the validation table.
 */
export const formatProblemTable = (rows: ReadonlyArray<EnvValidationRow>): string =>
  formatValidationTable(rows.filter((row) => row.status === "invalid" || row.status === "missing"));

/**
 * Runs validation against the process environment and returns the rows.
 */
export const validateProcessEnv = Effect.sync(() =>
  validateServerEnv(process.env as Readonly<Record<string, string>>),
);

/**
 * A failure whose exit code is always 1, so NodeRuntime exits non-zero when
 * environment validation fails at startup or under --validate-config. The
 * failure message is the rendered problem table, already printed by the
 * caller, so automatic error reporting is disabled.
 */
export class EnvValidationError extends Data.TaggedError("EnvValidationError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {
  override readonly [Runtime.errorExitCode] = 1;
  override readonly [Runtime.errorReported] = false;
}

/**
 * Validates the process environment and fails with {@link EnvValidationError}
 * when any required variable is missing or any present value is invalid.
 * The failure message is the rendered problem table.
 */
export const validateProcessEnvOrFail = Effect.sync(() =>
  validateServerEnv(process.env as Readonly<Record<string, string>>),
).pipe(
  Effect.filterOrFail(
    (rows) => rows.every((row) => row.status !== "invalid" && row.status !== "missing"),
    (rows) =>
      new EnvValidationError({
        message: `${formatProblemTable(rows)}\n\n${
          rows.filter((row) => row.status === "invalid" || row.status === "missing").length
        } problem(s) across ${rows.length} variables.`,
      }),
  ),
  Effect.asVoid,
);

/**
 * Renders the table for the problem rows plus a summary line. Used for both
 * stdout (--validate-config) and stderr (startup failure) output.
 */
export const formatValidationReport = (rows: ReadonlyArray<EnvValidationRow>): string => {
  const problems = rows.filter((row) => row.status === "invalid" || row.status === "missing");
  if (problems.length === 0) {
    return `Environment validation passed: ${rows.length} variables checked.`;
  }
  return `${formatProblemTable(rows)}\n\n${problems.length} problem(s) across ${rows.length} variables.`;
};

/**
 * Renders the validation report for the given rows.
 */
export const renderValidationReport = (rows: ReadonlyArray<EnvValidationRow>): string =>
  formatValidationReport(rows);

/**
 * Validates the process environment, prints the report to stdout, and dies
 * with {@link EnvValidationError} (exit code 1) when any required variable is
 * missing or any present value is invalid. Intended for the `--validate-config`
 * CLI path, which never starts the server.
 */
export const validateProcessEnvOrExit = Effect.gen(function* () {
  const rows = validateServerEnv(process.env as Readonly<Record<string, string>>);
  const report = formatValidationReport(rows);
  yield* Console.log(report);
  const problems = rows.filter((row) => row.status === "invalid" || row.status === "missing");
  if (problems.length > 0) {
    return yield* Effect.die(
      new EnvValidationError({
        message: report,
      }),
    );
  }
}).pipe(Effect.asVoid);
