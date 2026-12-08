import { assert, it } from "@effect/vitest";
import { layer as NodeFileSystemLayer } from "@effect/platform-node/NodeFileSystem";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Reactivity from "effect/unstable/reactivity/Reactivity";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as SqlError from "effect/unstable/sql/SqlError";
import * as TestClock from "effect/testing/TestClock";

import * as SqliteClient from "./NodeSqliteClient.ts";

const memoryTest = it.layer(SqliteClient.layerMemory());

memoryTest("NodeSqliteClient", (it) => {
  it.effect("runs prepared queries and returns positional values", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      yield* sql`CREATE TABLE entries(id INTEGER PRIMARY KEY, name TEXT NOT NULL)`;
      yield* sql`INSERT INTO entries(name) VALUES (${"alpha"}), (${"beta"})`;

      const rows = yield* sql<{ readonly id: number; readonly name: string }>`
      SELECT id, name FROM entries ORDER BY id
    `;
      assert.equal(rows.length, 2);
      assert.equal(rows[0]?.name, "alpha");
      assert.equal(rows[1]?.name, "beta");

      const values = yield* sql`SELECT id, name FROM entries ORDER BY id`.values;
      assert.equal(values.length, 2);
      assert.equal(values[0]?.[1], "alpha");
      assert.equal(values[1]?.[1], "beta");
    }),
  );
});

type PoolTestConfig = SqliteClient.SqliteClientConfig;

const pooledFileTest = (
  buildConfig: (filename: string) => Effect.Effect<PoolTestConfig, PlatformError.PlatformError>,
) =>
  it.layer(
    Layer.effectContext(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const directory = yield* fileSystem.makeTempDirectoryScoped();
        const config = yield* buildConfig(`${directory}/test.sqlite`);
        const client = yield* SqliteClient.makeClient(config);
        return Context.make(SqliteClient.SqliteClient, client).pipe(
          Context.add(SqlClient.SqlClient, client),
        );
      }),
    ).pipe(Layer.provide(Reactivity.layer), Layer.provide(NodeFileSystemLayer)),
  );

pooledFileTest((filename) => Effect.succeed({ filename }))(
  "NodeSqliteClient pooled file databases",
  (it) => {
    it.effect("defaults match the issue: max 5 connections, 10s acquire timeout", () =>
      Effect.sync(() => {
        assert.equal(SqliteClient.POOL_MAX_CONNECTIONS, 5);
        assert.equal(Duration.toMillis(SqliteClient.POOL_ACQUIRE_TIMEOUT), 10_000);
        assert.equal(
          Duration.toMillis(SqliteClient.POOL_TIME_TO_LIVE),
          Duration.toMillis(Duration.minutes(10)),
        );
      }),
    );

    it.effect("enables WAL mode and applies per-connection pragmas", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        const journalModes = yield* sql<Record<string, string>>`PRAGMA journal_mode`.values;
        assert.equal(String(journalModes[0]?.[0] ?? "").toLowerCase(), "wal");

        const busyTimeout = yield* sql<Record<string, number>>`PRAGMA busy_timeout`.values;
        assert.equal(Number(busyTimeout[0]?.[0]), 5000);

        const synchronous = yield* sql<Record<string, number>>`PRAGMA synchronous`.values;
        // 1 === NORMAL
        assert.equal(Number(synchronous[0]?.[0]), 1);

        const foreignKeys = yield* sql<Record<string, number>>`PRAGMA foreign_keys`.values;
        assert.equal(Number(foreignKeys[0]?.[0]), 1);
      }),
    );

    it.effect("health check reports integrity_check details", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE health_probe(id INTEGER PRIMARY KEY)`;
        yield* sql`INSERT INTO health_probe(id) VALUES (${1})`;

        const health = yield* SqliteClient.sqliteHealthCheck;
        assert.equal(health.status, "ok");
        assert.deepEqual(health.details, ["ok"]);
      }),
    );

    it.effect("pool serves concurrent transactions without deadlock", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE counters(id INTEGER PRIMARY KEY, value INTEGER NOT NULL)`;
        yield* sql`INSERT INTO counters(id, value) VALUES (${1}, ${0})`;

        const results = yield* Effect.forEach(
          Array.from({ length: 8 }, (_, index) => index),
          () =>
            sql.withTransaction(
              Effect.gen(function* () {
                yield* sql`UPDATE counters SET value = value + 1 WHERE id = 1`;
                const rows = yield* sql<{ readonly value: number }>`
                SELECT value FROM counters WHERE id = 1
              `;
                return rows[0]?.value ?? -1;
              }),
            ),
          { concurrency: 8 },
        );

        assert.equal(results.length, 8);
        for (const value of results) {
          assert.isNumber(value);
        }

        const final = yield* sql<{ readonly value: number }>`
        SELECT value FROM counters WHERE id = 1
      `;
        assert.equal(final[0]?.value, 8);
      }),
    );

    it.effect("interleaved reads and writes do not deadlock", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE race_log(id INTEGER PRIMARY KEY, writer INTEGER NOT NULL)`;

        const effects: Array<Effect.Effect<void, SqlError.SqlError>> = [];
        for (let writer = 0; writer < 4; writer++) {
          effects.push(
            sql.withTransaction(
              Effect.gen(function* () {
                yield* sql`INSERT INTO race_log(writer) VALUES (${writer})`;
                yield* sql`SELECT COUNT(*) FROM race_log`;
              }),
            ),
          );
        }
        for (let reader = 0; reader < 4; reader++) {
          effects.push(Effect.flatMap(sql`SELECT COUNT(*) FROM race_log`, () => Effect.void));
        }

        yield* Effect.forEach(effects, (effect) => effect, { concurrency: 8 });

        const count = yield* sql<{ readonly n: number }>`SELECT COUNT(*) AS n FROM race_log`;
        assert.equal(Number(count[0]?.n), 4);
      }),
    );
  },
);

pooledFileTest((filename) =>
  Effect.succeed({
    filename,
    poolMaxConnections: 1,
    poolAcquireTimeout: Duration.millis(50),
  }),
)("NodeSqliteClient pool exhaustion", (it) => {
  it.effect("fails with LockTimeoutError when the pool is exhausted past the acquire timeout", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE exhausted(id INTEGER PRIMARY KEY)`;

      // Hold the single pooled connection inside a long-lived transaction
      // forked in the test scope, then advance the TestClock past the
      // 50ms acquire timeout so the second acquisition fails with a
      // LockTimeoutError SqlError.
      const holderStarted = yield* Deferred.make<void>();
      const holder = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`INSERT INTO exhausted(id) VALUES (${1})`;
            yield* Deferred.succeed(holderStarted, void 0);
            yield* Effect.sleep(Duration.seconds(5));
          }),
        )
        .pipe(Effect.forkScoped);

      yield* Deferred.await(holderStarted);

      const acquisition = yield* Effect.flip(sql`SELECT COUNT(*) FROM exhausted`).pipe(
        Effect.forkChild,
      );
      yield* TestClock.adjust(Duration.seconds(1));
      const failure = yield* Fiber.join(acquisition);

      assert.equal(failure.reason._tag, "LockTimeoutError");
      if (failure.reason.message !== undefined) {
        assert.include(failure.reason.message, "Timed out acquiring");
      }

      yield* Fiber.interrupt(holder).pipe(Effect.ignore);
    }),
  );
});
