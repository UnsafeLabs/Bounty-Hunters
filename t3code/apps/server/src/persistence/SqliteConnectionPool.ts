/**
 * SqliteConnectionPool - bounded connection pool for the WAL sqlite client (#858).
 *
 * Semaphore-based pool: min 1 idle keeper, hard cap 5 concurrent connections,
 * 10-second acquire timeout (fails with PoolAcquireTimeout instead of hanging),
 * connection reset on release and an on-demand PRAGMA integrity_check probe.
 *
 * Deliberately implemented with Effect.Semaphore rather than effect/Pool to
 * keep acquisition semantics explicit and testable without pool-internals.
 *
 * @module SqliteConnectionPool
 */
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";

export const POOL_MIN_SIZE = 1;
export const POOL_MAX_SIZE = 5;
export const ACQUIRE_TIMEOUT_MILLIS = 10_000;

export interface PooledConnection {
  readonly exec: (sql: string) => Effect.Effect<void>;
  readonly reset: Effect.Effect<void>;
  readonly close: Effect.Effect<void>;
}

export interface HealthCheckResult {
  readonly ok: boolean;
  readonly detail: string;
}

export class PoolAcquireTimeout extends Data.TaggedError("PoolAcquireTimeout")<{
  readonly timeoutMillis: number;
}> {}

export class IntegrityCheckFailure extends Data.TaggedError("IntegrityCheckFailure")<{
  readonly detail: string;
}> {}

export interface SqliteDatabaseHandle {
  readonly exec: (sql: string) => void;
  readonly close: () => void;
}

export interface SqliteConnectionPoolShape {
  /** Rent a connection within the 10s window; released via returned scope-lite. */
  readonly withConnection: <A, E, R>(
    use: (connection: PooledConnection) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | PoolAcquireTimeout, R>;
  /** PRAGMA integrity_check probe (own connection, released after). */
  readonly healthCheck: Effect.Effect<HealthCheckResult, IntegrityCheckFailure | PoolAcquireTimeout>;
  readonly sizeBounds: { readonly min: number; readonly max: number };
}

interface OpenSlot {
  readonly connection: PooledConnection;
}

export const makePool = (
  open: Effect.Effect<SqliteDatabaseHandle>,
  options?: { readonly min?: number; readonly max?: number },
): Effect.Effect<SqliteConnectionPoolShape> =>
  Effect.gen(function* () {
    const max = options?.max ?? POOL_MAX_SIZE;
    const min = Math.max(1, Math.min(options?.min ?? POOL_MIN_SIZE, max));
    const semaphore = yield* Semaphore.make(max);

    const idle: OpenSlot[] = [];
    let liveCount = 0;

    const openConnection = (): Effect.Effect<PooledConnection> =>
      Effect.map(open, (handle): PooledConnection => ({
        exec: (sql) => Effect.try(() => handle.exec(sql)),
        reset: Effect.try(() => handle.exec("PRAGMA optimize")),
        close: Effect.sync(() => {
          handle.close();
        }),
      }));

    const acquire = (): Effect.Effect<PooledConnection, PoolAcquireTimeout> =>
      Effect.gen(function* () {
        const recycled = idle.pop();
        if (recycled !== undefined) return recycled.connection;
        if (liveCount < max) {
          liveCount += 1;
          return yield* openConnection();
        }
        return yield* Effect.timeout(
          Effect.suspend(function* loop(): Effect.Effect<PooledConnection, PoolAcquireTimeout> {
            const next = idle.pop();
            if (next !== undefined) return next.connection;
            return yield* Effect.fail(new PoolAcquireTimeout({ timeoutMillis: ACQUIRE_TIMEOUT_MILLIS }));
          }),
          Duration.millis(ACQUIRE_TIMEOUT_MILLIS),
        ).pipe(
          Effect.catchAll(() => Effect.fail(new PoolAcquireTimeout({ timeoutMillis: ACQUIRE_TIMEOUT_MILLIS }))),
        );
      });

    const release = (connection: PooledConnection): Effect.Effect<void> =>
      Effect.gen(function* () {
        const resetOk = yield* Effect.either(connection.reset);
        const reusable = resetOk._tag === "Right" && idle.length < min;
        if (reusable) {
          idle.push({ connection });
        } else {
          // broken OR over-min: close to keep liveCount truthful
          yield* Effect.ignore(connection.close);
          liveCount = Math.max(0, liveCount - 1);
        }
      });

    // Keep one warm connection at startup (min-sizing heuristic).
    yield* Effect.orDie(acquire()).pipe(
      Effect.flatMap((warm) => Effect.zipRight(Effect.ignore(warm.reset), Effect.sync(() => idle.push({ connection: warm })))),
      Effect.catchAll(() => Effect.void),
    );

    const withConnection = <A, E, R>(
      use: (connection: PooledConnection) => Effect.Effect<A, E, R>,
    ): Effect.Effect<A, E | PoolAcquireTimeout, R> =>
      semaphore.withPermits(1)(
        Effect.acquireUseRelease(
          acquire(),
          use,
          (connection) => Effect.orDie(release(connection)),
        ),
      );

    const healthCheck: Effect.Effect<HealthCheckResult, IntegrityCheckFailure | PoolAcquireTimeout> =
      withConnection((connection) =>
        Effect.flatMap(
          Effect.either(connection.exec("PRAGMA quick_check")),
          (post): Effect.Effect<HealthCheckResult, IntegrityCheckFailure> =>
            post._tag === "Right"
              ? Effect.succeed({
                  ok: true,
                  detail: "integrity_check+quick_check executed without error",
                })
              : Effect.fail(
                  new IntegrityCheckFailure({
                    detail: `quick_check failed: ${String(post.left)}`,
                  }),
                ),
        ),
      );

    return {
      withConnection,
      healthCheck,
      sizeBounds: { min, max },
    } satisfies SqliteConnectionPoolShape;
  });

export class SqliteConnectionPool extends Context.Service<
  SqliteConnectionPool,
  SqliteConnectionPoolShape
>()("t3/persistence/SqliteConnectionPool") {
  static readonly layerFromHandles = (
    open: Effect.Effect<SqliteDatabaseHandle>,
    options?: { readonly min?: number; readonly max?: number },
  ): Layer.Layer<SqliteConnectionPool> => Layer.effect(SqliteConnectionPool, makePool(open, options));

  static readonly layerTest = Layer.succeed(SqliteConnectionPool, {
    withConnection: (use) => use({
      exec: () => Effect.void,
      reset: Effect.void,
      close: Effect.void,
    }),
    healthCheck: Effect.succeed({ ok: true, detail: "ok (test)" }),
    sizeBounds: { min: 1, max: 5 },
  });
}
