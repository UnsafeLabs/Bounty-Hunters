/**
 * Port of `@effect/sql-sqlite-node` that uses the native `node:sqlite`
 * bindings instead of `better-sqlite3`.
 *
 * @module SqliteClient
 */
import { DatabaseSync, type StatementSync } from "node:sqlite";

import * as Cache from "effect/Cache";
import * as Config from "effect/Config";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { identity } from "effect/Function";
import * as Layer from "effect/Layer";
import * as Pool from "effect/Pool";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Context from "effect/Context";
import * as Stream from "effect/Stream";
import * as Reactivity from "effect/unstable/reactivity/Reactivity";
import * as Client from "effect/unstable/sql/SqlClient";
import * as SqlConnection from "effect/unstable/sql/SqlConnection";
import {
  SqlError,
  LockTimeoutError as SqlLockTimeoutError,
  classifySqliteError,
} from "effect/unstable/sql/SqlError";
import * as Statement from "effect/unstable/sql/Statement";

const ATTR_DB_SYSTEM_NAME = "db.system.name";

export const TypeId: TypeId = "~local/sqlite-node/SqliteClient";

export type TypeId = "~local/sqlite-node/SqliteClient";

/**
 * SqliteClient - Effect service tag for the sqlite SQL client.
 */
export const SqliteClient = Context.Service<Client.SqlClient>("t3/persistence/NodeSqliteClient");

export interface SqliteClientConfig {
  readonly filename: string;
  readonly readonly?: boolean | undefined;
  readonly allowExtension?: boolean | undefined;
  readonly prepareCacheSize?: number | undefined;
  readonly prepareCacheTTL?: Duration.Input | undefined;
  readonly spanAttributes?: Record<string, unknown> | undefined;
  readonly transformResultNames?: ((str: string) => string) | undefined;
  readonly transformQueryNames?: ((str: string) => string) | undefined;
  /** Maximum number of pooled connections for file-backed databases. Defaults to 5. */
  readonly poolMaxConnections?: number | undefined;
  /** How long a pooled connection may sit unused before the pool evicts it. Defaults to 10 minutes. */
  readonly poolTimeToLive?: Duration.Input | undefined;
  /** How long `Pool.get` waits for a connection before failing. Defaults to 10 seconds. */
  readonly poolAcquireTimeout?: Duration.Input | undefined;
}

/** Default maximum number of pooled connections for file-backed databases. */
export const POOL_MAX_CONNECTIONS = 5;

/** Default idle time before a pooled connection is evicted. */
export const POOL_TIME_TO_LIVE: Duration.Duration = Duration.minutes(10);

/** Default timeout for acquiring a pooled connection via `Pool.get`. */
export const POOL_ACQUIRE_TIMEOUT: Duration.Duration = Duration.seconds(10);

const POOL_BUSY_TIMEOUT_MS = 5000;

export interface SqliteHealthCheckResult {
  readonly status: "ok" | "error";
  readonly details: ReadonlyArray<string>;
}

export interface SqliteMemoryClientConfig extends Omit<
  SqliteClientConfig,
  "filename" | "readonly"
> {}

/**
 * Verify that the current Node.js version includes the `node:sqlite` APIs
 * used by `NodeSqliteClient` — specifically `StatementSync.columns()` (added
 * in Node 22.16.0 / 23.11.0).
 *
 * @see https://github.com/nodejs/node/pull/57490
 */
const checkNodeSqliteCompat = () => {
  const parts = process.versions.node.split(".").map(Number);
  const major = parts[0] ?? 0;
  const minor = parts[1] ?? 0;
  const supported = (major === 22 && minor >= 16) || (major === 23 && minor >= 11) || major >= 24;

  if (!supported) {
    return Effect.die(
      `Node.js ${process.versions.node} is missing required node:sqlite APIs ` +
        `(StatementSync.columns). Upgrade to Node.js >=22.16, >=23.11, or >=24.`,
    );
  }
  return Effect.void;
};

const makeWithDatabase = Effect.fn("makeWithDatabase")(function* (
  options: SqliteClientConfig,
  openDatabase: () => DatabaseSync,
): Effect.fn.Return<Client.SqlClient, never, Scope.Scope | Reactivity.Reactivity> {
  yield* checkNodeSqliteCompat();

  const compiler = Statement.makeCompilerSqlite(options.transformQueryNames);
  const transformRows = options.transformResultNames
    ? Statement.defaultTransforms(options.transformResultNames).array
    : undefined;

  const applyConnectionPragmas = (db: DatabaseSync) => {
    db.prepare("PRAGMA journal_mode = WAL").run();
    db.prepare(`PRAGMA busy_timeout = ${POOL_BUSY_TIMEOUT_MS}`).run();
    db.prepare("PRAGMA synchronous = NORMAL").run();
    db.prepare("PRAGMA foreign_keys = ON").run();
  };

  // Tracks the raw `DatabaseSync` handle behind each pooled Connection so the
  // acquirer can reset per-connection pragmas when a connection is released.
  const dbByConnection = new WeakMap<SqlConnection.Connection, DatabaseSync>();

  const makeConnection = Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const db = openDatabase();
    yield* Scope.addFinalizer(
      scope,
      Effect.sync(() => db.close()),
    );
    yield* Effect.sync(() => applyConnectionPragmas(db));

    const statementReaderCache = new WeakMap<StatementSync, boolean>();
    const hasRows = (statement: StatementSync): boolean => {
      const cached = statementReaderCache.get(statement);
      if (cached !== undefined) {
        return cached;
      }
      const value = statement.columns().length > 0;
      statementReaderCache.set(statement, value);
      return value;
    };

    const prepareCache = yield* Cache.make({
      capacity: options.prepareCacheSize ?? 200,
      timeToLive: options.prepareCacheTTL ?? Duration.minutes(10),
      lookup: (sql: string) =>
        Effect.try({
          try: () => db.prepare(sql),
          catch: (cause) =>
            new SqlError({
              reason: classifySqliteError(cause, {
                message: "Failed to prepare statement",
                operation: "prepare",
              }),
            }),
        }),
    });

    const runStatement = (statement: StatementSync, params: ReadonlyArray<unknown>, raw: boolean) =>
      Effect.withFiber<ReadonlyArray<any>, SqlError>((fiber) => {
        statement.setReadBigInts(Boolean(Context.get(fiber.context, Client.SafeIntegers)));
        try {
          if (hasRows(statement)) {
            return Effect.succeed(statement.all(...(params as any)));
          }
          const result = statement.run(...(params as any));
          return Effect.succeed(raw ? (result as unknown as ReadonlyArray<any>) : []);
        } catch (cause) {
          return Effect.fail(
            new SqlError({
              reason: classifySqliteError(cause, {
                message: "Failed to execute statement",
                operation: "execute",
              }),
            }),
          );
        }
      });

    const run = (sql: string, params: ReadonlyArray<unknown>, raw = false) =>
      Effect.flatMap(Cache.get(prepareCache, sql), (s) => runStatement(s, params, raw));

    const runValues = (sql: string, params: ReadonlyArray<unknown>) =>
      Effect.acquireUseRelease(
        Cache.get(prepareCache, sql),
        (statement) =>
          Effect.try({
            try: () => {
              if (hasRows(statement)) {
                statement.setReturnArrays(true);
                // Safe to cast to array after we've setReturnArrays(true)
                return statement.all(...(params as any)) as unknown as ReadonlyArray<
                  ReadonlyArray<unknown>
                >;
              }
              statement.run(...(params as any));
              return [];
            },
            catch: (cause) =>
              new SqlError({
                reason: classifySqliteError(cause, {
                  message: "Failed to execute statement",
                  operation: "execute",
                }),
              }),
          }),
        (statement) =>
          Effect.sync(() => {
            if (hasRows(statement)) {
              statement.setReturnArrays(false);
            }
          }),
      );

    const connection = identity<SqlConnection.Connection>({
      execute(sql, params, rowTransform) {
        return rowTransform ? Effect.map(run(sql, params), rowTransform) : run(sql, params);
      },
      executeRaw(sql, params) {
        return run(sql, params, true);
      },
      executeValues(sql, params) {
        return runValues(sql, params);
      },
      executeUnprepared(sql, params, rowTransform) {
        const effect = runStatement(db.prepare(sql), params ?? [], false);
        return rowTransform ? Effect.map(effect, rowTransform) : effect;
      },
      executeStream(_sql, _params) {
        return Stream.die("executeStream not implemented");
      },
    });
    dbByConnection.set(connection, db);
    return connection;
  });

  const isFileBacked = options.filename !== ":memory:" && options.filename !== "";
  const poolAcquireTimeout =
    options.poolAcquireTimeout !== undefined
      ? Duration.fromInputUnsafe(options.poolAcquireTimeout)
      : POOL_ACQUIRE_TIMEOUT;

  let acquirer: SqlConnection.Acquirer;
  let transactionAcquirer: SqlConnection.Acquirer;

  if (isFileBacked) {
    const pool = yield* Pool.makeWithTTL({
      acquire: makeConnection,
      min: 1,
      max: options.poolMaxConnections ?? POOL_MAX_CONNECTIONS,
      timeToLive: options.poolTimeToLive ?? POOL_TIME_TO_LIVE,
      timeToLiveStrategy: "usage",
    });
    // The SqlClient acquirer contract is `Effect<Connection, SqlError,
    // Scope>`; race `Pool.get` against a timer that fails with a
    // LockTimeoutError SqlError, then reset per-connection pragmas when the
    // caller's scope releases the connection back to the pool.
    const acquireFromPool: SqlConnection.Acquirer = Effect.gen(function* () {
      const scope = yield* Effect.scope;
      const connection = yield* Effect.raceFirst(
        Pool.get(pool),
        Effect.flatMap(Effect.sleep(poolAcquireTimeout), () =>
          Effect.fail(
            new SqlError({
              reason: new SqlLockTimeoutError({
                cause: new Error(
                  `Timed out acquiring a pooled sqlite connection after ${Duration.format(poolAcquireTimeout)}`,
                ),
                message: "Timed out acquiring a pooled sqlite connection",
                operation: "acquire",
              }),
            }),
          ),
        ),
      );
      yield* Scope.addFinalizer(
        scope,
        Effect.suspend(() => {
          const resetDb = dbByConnection.get(connection);
          return resetDb === undefined
            ? Effect.void
            : Effect.sync(() => applyConnectionPragmas(resetDb));
        }),
      );
      return connection;
    });
    acquirer = acquireFromPool;
    // Transactions acquire through their own scope (SqlClient wraps each
    // transaction in Scope.make), so the same pooled acquirer serves both.
    transactionAcquirer = acquirer;
  } else {
    // Each `:memory:` database is its own database; pooling would silently
    // hand out connections to separate databases, so keep a single shared
    // connection guarded by a semaphore.
    const semaphore = yield* Semaphore.make(1);
    const connection = yield* makeConnection;
    acquirer = semaphore.withPermits(1)(Effect.succeed(connection));
    transactionAcquirer = Effect.uninterruptibleMask((restore) => {
      const fiber = Fiber.getCurrent()!;
      const scope = Context.getUnsafe(fiber.context, Scope.Scope);
      return Effect.as(
        Effect.tap(restore(semaphore.take(1)), () =>
          Scope.addFinalizer(scope, semaphore.release(1)),
        ),
        connection,
      );
    });
  }

  return yield* Client.make({
    acquirer,
    compiler,
    transactionAcquirer,
    spanAttributes: [
      ...(options.spanAttributes ? Object.entries(options.spanAttributes) : []),
      [ATTR_DB_SYSTEM_NAME, "sqlite"],
    ],
    transformRows,
  });
});

const make = (
  options: SqliteClientConfig,
): Effect.Effect<Client.SqlClient, never, Scope.Scope | Reactivity.Reactivity> =>
  makeWithDatabase(
    options,
    () =>
      new DatabaseSync(options.filename, {
        readOnly: options.readonly ?? false,
        allowExtension: options.allowExtension ?? false,
      }),
  );

const makeMemory = (
  config: SqliteMemoryClientConfig = {},
): Effect.Effect<Client.SqlClient, never, Scope.Scope | Reactivity.Reactivity> =>
  makeWithDatabase(
    {
      ...config,
      filename: ":memory:",
      readonly: false,
    },
    () => {
      const database = new DatabaseSync(":memory:", {
        allowExtension: config.allowExtension ?? false,
      });
      return database;
    },
  );

/** Build a sqlite client for the given config (exposed for tests). */
export { make as makeClient };

/**
 * Runs `PRAGMA integrity_check` against the sqlite client currently in
 * context and reports pass/fail with details (the raw integrity_check rows
 * on success, the failure message otherwise).
 */
export const sqliteHealthCheck: Effect.Effect<SqliteHealthCheckResult, never, Client.SqlClient> =
  Effect.gen(function* () {
    const client = yield* Client.SqlClient;
    return yield* client`PRAGMA integrity_check`.values.pipe(
      Effect.map((rows) => ({
        status: "ok" as const,
        details: rows.map((row) => String(row[0] ?? "")),
      })),
      Effect.catch((error) =>
        Effect.succeed({
          status: "error" as const,
          details: [error instanceof Error ? error.message : String(error)],
        }),
      ),
    );
  });

export const layerConfig = (
  config: Config.Wrap<SqliteClientConfig>,
): Layer.Layer<Client.SqlClient, Config.ConfigError> =>
  Layer.effectContext(
    Config.unwrap(config)
      .asEffect()
      .pipe(
        Effect.flatMap(make),
        Effect.map((client) =>
          Context.make(SqliteClient, client).pipe(Context.add(Client.SqlClient, client)),
        ),
      ),
  ).pipe(Layer.provide(Reactivity.layer));

export const layer = (config: SqliteClientConfig): Layer.Layer<Client.SqlClient> =>
  Layer.effectContext(
    Effect.map(make(config), (client) =>
      Context.make(SqliteClient, client).pipe(Context.add(Client.SqlClient, client)),
    ),
  ).pipe(Layer.provide(Reactivity.layer));

export const layerMemory = (config: SqliteMemoryClientConfig = {}): Layer.Layer<Client.SqlClient> =>
  Layer.effectContext(
    Effect.map(makeMemory(config), (client) =>
      Context.make(SqliteClient, client).pipe(Context.add(Client.SqlClient, client)),
    ),
  ).pipe(Layer.provide(Reactivity.layer));
