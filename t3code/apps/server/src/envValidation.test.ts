import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { describe } from "vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/unstable/cli";
import * as NetService from "@t3tools/shared/Net";

import {
  formatProblemTable,
  renderValidationReport,
  SERVER_ENV_VARIABLES,
  validateServerEnv,
} from "./envValidation.ts";
import { cli } from "./bin.ts";

const validEnv: Readonly<Record<string, string>> = {
  T3CODE_TRACE_FILE: "/tmp/t3.ndjson",
  T3CODE_OTLP_TRACES_URL: "http://localhost:4318/v1/traces",
  T3CODE_OTLP_METRICS_URL: "http://localhost:4318/v1/metrics",
  T3CODE_MODE: "web",
  T3CODE_HOST: "127.0.0.1",
  T3CODE_HOME: "/tmp/t3-home",
  VITE_DEV_SERVER_URL: "http://localhost:5173",
  T3CODE_NO_BROWSER: "true",
  T3CODE_BOOTSTRAP_FD: "3",
  T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "false",
  T3CODE_LOG_WS_EVENTS: "false",
  T3CODE_TAILSCALE_SERVE: "false",
};

describe("envValidation", () => {
  it("validates a complete environment and reports passed", () => {
    const rows = validateServerEnv(validEnv);
    const report = renderValidationReport(rows);

    assert.isTrue(report.includes("passed"));
    assert.isTrue(report.includes(`${rows.length} variables checked`));
    const problems = rows.filter((row) => row.status === "invalid" || row.status === "missing");
    assert.equal(problems.length, 0);
  });

  it("marks optional variables with defaults as defaulted", () => {
    const rows = validateServerEnv(validEnv);
    const defaulted = rows.filter((row) => row.status === "defaulted");

    assert.isTrue(defaulted.length > 0);
    for (const row of defaulted) {
      const spec = SERVER_ENV_VARIABLES.find((candidate) => candidate.name === row.name);
      assert.isTrue(spec !== undefined);
      assert.isTrue(spec?.defaultValue !== undefined);
      assert.equal(row.defaultValue, spec?.defaultValue);
    }
  });

  it("lists missing required variables in the problem table", () => {
    const rows = validateServerEnv({});
    const missing = rows.filter((row) => row.status === "missing");
    const table = formatProblemTable(rows);

    assert.isTrue(missing.length > 0);
    for (const row of missing) {
      const spec = SERVER_ENV_VARIABLES.find((candidate) => candidate.name === row.name);
      assert.isTrue(spec?.required === true);
      assert.isTrue(table.includes(row.name));
      assert.isTrue(table.includes("[required]"));
    }
  });

  it("shows the expected format alongside the received value for invalid values", () => {
    const rows = validateServerEnv({
      ...validEnv,
      T3CODE_MODE: "laptop",
      T3CODE_PORT: "99999",
      T3CODE_LOG_LEVEL: "Debug",
    });
    const mode = rows.find((row) => row.name === "T3CODE_MODE");
    const port = rows.find((row) => row.name === "T3CODE_PORT");
    const logLevel = rows.find((row) => row.name === "T3CODE_LOG_LEVEL");

    assert.equal(mode?.status, "invalid");
    assert.equal(mode?.received, "laptop");
    assert.isTrue((mode?.message ?? "").includes("web"));
    assert.isTrue((mode?.message ?? "").includes("desktop"));
    assert.equal(port?.status, "invalid");
    assert.equal(port?.received, "99999");
    assert.isTrue((port?.message ?? "").includes("65535"));
    // Valid values are accepted regardless of casing.
    assert.equal(logLevel?.status, "ok");
  });

  it("reports every invalid variable so a single bad value does not hide others", () => {
    const rows = validateServerEnv({
      ...validEnv,
      T3CODE_MODE: "laptop",
      VITE_DEV_SERVER_URL: "not a url",
      T3CODE_BOOTSTRAP_FD: "three",
    });
    const invalid = rows.filter((row) => row.status === "invalid");

    assert.equal(invalid.length, 3);
    assert.isTrue(invalid.some((row) => row.name === "T3CODE_MODE"));
    assert.isTrue(invalid.some((row) => row.name === "VITE_DEV_SERVER_URL"));
    assert.isTrue(invalid.some((row) => row.name === "T3CODE_BOOTSTRAP_FD"));
  });
});

const CliRuntimeLayer = Layer.mergeAll(NodeServices.layer, NetService.layer);

const runValidateConfig = () =>
  Command.runWith(cli, { version: "0.0.0" })(["--validate-config"]).pipe(
    Effect.exit,
    Effect.provide(CliRuntimeLayer),
  );

describe("envValidation CLI", () => {
  it.effect("exits 0 and prints the passed report when every variable is present", () =>
    Effect.gen(function* () {
      const result = yield* withEnv(
        validEnv,
        runValidateConfig().pipe(
          Effect.flatMap((exit) =>
            Effect.gen(function* () {
              const logs = yield* TestConsole.logLines;
              return { exit, logs };
            }),
          ),
          Effect.provide(TestConsole.layer),
        ),
      );
      assert.isTrue(Exit.isSuccess(result.exit));
      const output = result.logs.join("\n");
      assert.isTrue(output.includes("passed"));
    }).pipe(Effect.provide(TestConsole.layer)),
  );

  it.effect("exits 1 and prints the problem table when required variables are missing", () =>
    Effect.gen(function* () {
      const result = yield* withEnv(
        {},
        runValidateConfig().pipe(
          Effect.flatMap((exit) =>
            Effect.gen(function* () {
              const logs = yield* TestConsole.logLines;
              return { exit, logs };
            }),
          ),
          Effect.provide(TestConsole.layer),
        ),
      );
      assert.isTrue(Exit.isFailure(result.exit));
      const output = result.logs.join("\n");
      assert.isTrue(output.includes("T3CODE_MODE"));
      assert.isTrue(output.includes("problem(s)"));
      if (Exit.isFailure(result.exit)) {
        const error = result.exit.cause;
        assert.isTrue(String(error).includes("problem(s)"));
      }
    }).pipe(Effect.provide(TestConsole.layer)),
  );
});

const withEnv = <A, E>(
  env: Readonly<Record<string, string>>,
  effect: Effect.Effect<A, E, never>,
): Effect.Effect<A, E> =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const saved = new Map<string, string | undefined>();
      for (const name of Object.keys(env)) {
        saved.set(name, process.env[name]);
      }
      return saved;
    }),
    (_saved) =>
      Effect.sync(() => {
        for (const name of Object.keys(env)) {
          if (env[name] === undefined) {
            delete process.env[name];
          } else {
            process.env[name] = env[name];
          }
        }
      }).pipe(Effect.andThen(effect)),
    (saved) =>
      Effect.sync(() => {
        for (const [name, value] of saved) {
          if (value === undefined) {
            delete process.env[name];
          } else {
            process.env[name] = value;
          }
        }
      }),
  );
