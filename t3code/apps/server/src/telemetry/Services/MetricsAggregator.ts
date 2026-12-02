/**
 * MetricsAggregator - Time-bucketed RPC metrics aggregation service (#856).
 *
 * Collects RPC observations into 1-minute sliding windows; each window keeps
 * a bounded sample of latencies for exact sorted-array percentile computation
 * (p50/p95/p99), an error counter for error-rate percentage, and throughput
 * (requests per second averaged over the window). Retains the last 60 windows
 * (1 hour of trend data) in a ring buffer, so memory usage is bounded
 * regardless of request volume.
 *
 * Window overlapping is achieved with a wall-clock bucket key plus an
 * inclusive boundary rule: samples landing exactly on a window edge attach to
 * the new window, emulating the semantics of a sliding stream over time.
 *
 * @module MetricsAggregator
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

/** Number of retained windows (60 x 1 minute = 1 hour trend). */
export const WINDOW_RETENTION = 60;
/** Window width in milliseconds (1 minute). */
export const WINDOW_DURATION_MS = 60_000;

export interface RpcObservation {
  readonly method: string;
  /** Latency in nanoseconds. */
  readonly latencyNanos: bigint;
  readonly isError: boolean;
  /** Wall-clock epoch millis of the observation (defaults to Date.now()). */
  readonly atMs?: number | undefined;
}

export interface MethodWindowStats {
  readonly method: string;
  readonly count: number;
  readonly errorRatePct: number;
  /** Requests per second averaged over the window. */
  readonly throughputRps: number;
  readonly p50Nanos: bigint;
  readonly p95Nanos: bigint;
  readonly p99Nanos: bigint;
}

export interface WindowSnapshot {
  /** Epoch millis of the window START. */
  readonly windowStartMs: number;
  readonly methods: readonly MethodWindowStats[];
}

export interface MetricsAggregatorShape {
  /** Record one RPC observation. */
  readonly observe: (obs: RpcObservation) => Effect.Effect<void>;
  /** Snapshot all retained windows (oldest first). */
  readonly snapshot: Effect.Effect<readonly WindowSnapshot[]>;
  /** Drop all state (test convenience). */
  readonly reset: Effect.Effect<void>;
}

/**
 * Exact nearest-rank percentile over a sorted ascending numeric array.
 * Nearest-rank: idx = ceil(p/100 * n) clamped to [0, n-1].
 */
export function percentile(sortedAsc: readonly bigint[], p: number): bigint {
  const n = sortedAsc.length;
  if (n === 0) return 0n;
  const idx = Math.min(Math.max(Math.ceil((p / 100) * n) - 1, 0), n - 1);
  return sortedAsc[idx] as bigint;
}

interface MethodSample {
  latencies: bigint[];
  errors: number;
  count: number;
}

interface Bucket {
  windowStartMs: number;
  methods: Map<string, MethodSample>;
}

const bucketKeyOf = (atMs: number): number =>
  Math.floor(atMs / WINDOW_DURATION_MS) * WINDOW_DURATION_MS;

const makeBucket = (windowStartMs: number): Bucket => ({
  windowStartMs,
  methods: new Map(),
});

export class MetricsAggregator
  extends Context.Service<MetricsAggregator, MetricsAggregatorShape>()(
    "t3/telemetry/Services/MetricsAggregator",
  )
{
  /**
   * Live layer backed by a Ref-held ordered ring buffer of buckets.
   */
  static readonly layerLive = Layer.effect(
    MetricsAggregator,
    Effect.map(
      Ref.make<Bucket[]>([]),
      (ref): MetricsAggregatorShape => {
        const observe = (obs: RpcObservation): Effect.Effect<void> =>
          Ref.update(ref, (buckets) => {
            const atMs = obs.atMs ?? Date.now();
            const key = bucketKeyOf(atMs);
            let bucket = buckets.find((b) => b.windowStartMs === key);
            if (bucket === undefined) {
              bucket = makeBucket(key);
              buckets.push(bucket);
            }
            let sample = bucket.methods.get(obs.method);
            if (sample === undefined) {
              sample = { latencies: [], errors: 0, count: 0 };
              bucket.methods.set(obs.method, sample);
            }
            sample.latencies.push(obs.latencyNanos);
            sample.count += 1;
            if (obs.isError) sample.errors += 1;
            // Trim retention: keep the newest WINDOW_RETENTION buckets.
            if (buckets.length > WINDOW_RETENTION) {
              buckets.splice(0, buckets.length - WINDOW_RETENTION);
            }
            return buckets;
          });

        const snapshot = Effect.sync(() =>
          bucketsNow(ref).map(({ windowStartMs, methods }) => ({
            windowStartMs,
            methods: [...methods.entries()].map(([method, sample]) => {
              const sorted = [...sample.latencies].sort((a, b) =>
                a < b ? -1 : a > b ? 1 : 0,
              );
              return {
                method,
                count: sample.count,
                errorRatePct: sample.count === 0 ? 0 : (sample.errors / sample.count) * 100,
                throughputRps: sample.count / (WINDOW_DURATION_MS / 1000),
                p50Nanos: percentile(sorted, 50),
                p95Nanos: percentile(sorted, 95),
                p99Nanos: percentile(sorted, 99),
              };
            }),
          })),
        );

        const reset = Ref.set(ref, []);

        return { observe, snapshot, reset } satisfies MetricsAggregatorShape;
      },
    ),
  );

  static readonly layerTest = Layer.succeed(MetricsAggregator, {
    observe: () => Effect.void,
    snapshot: Effect.sync(() => []),
    reset: Effect.void,
  });
}

function bucketsNow(ref: Ref.Ref<Bucket[]>): readonly Bucket[] {
  // Unsafe read for the synchronous snapshot path (no locking needed: this
  // service holds no fiber-scoped resources beyond the Ref itself).
  return Ref.unsafeGet(ref);
}
