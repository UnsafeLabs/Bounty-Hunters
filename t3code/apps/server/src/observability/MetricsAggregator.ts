/**
 * MetricsAggregator - Sliding window RPC metrics aggregation.
 *
 * Collects per-RPC-method observations (duration, outcome) into 1-minute
 * time-bucketed windows and computes per-method p50/p95/p99 latency,
 * error rate, and throughput per window. The aggregated view is backed by a
 * circular buffer that retains exactly the last {@link MAX_WINDOW_COUNT}
 * windows (1 hour of trend data) so memory stays bounded regardless of
 * request volume.
 *
 * @module MetricsAggregator
 */
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

/** Width of one aggregation window. */
export const WINDOW_MILLIS = 60_000;

/** Number of windows retained by the circular buffer (1 hour). */
export const MAX_WINDOW_COUNT = 60;

/** One RPC observation inside an aggregation window. */
export interface RpcObservation {
  readonly method: string;
  readonly durationMillis: number;
  readonly outcome: "success" | "failure" | "interrupt";
  readonly recordedAtMillis: number;
}

/** Aggregated statistics for one method inside one window. */
export interface MethodWindowStats {
  readonly method: string;
  readonly requestCount: number;
  readonly errorCount: number;
  readonly p50Millis: number;
  readonly p95Millis: number;
  readonly p99Millis: number;
  readonly errorRatePercent: number;
  readonly throughputPerSecond: number;
}

/** One aggregated window snapshot as exposed by the endpoint. */
export interface AggregatedWindow {
  readonly windowStartedAtMillis: number;
  readonly windowStartedAt: string;
  readonly windowEndedAtMillis: number;
  readonly methods: ReadonlyArray<MethodWindowStats>;
}

/**
 * Computes the nearest-rank percentile of a latency sample.
 *
 * The sample array is sorted and the value at index `ceil(p * n) - 1` is
 * returned, which matches the standard nearest-rank definition. An empty
 * sample yields 0.
 *
 * @example
 * percentile([10, 20, 30, 40, 50], 0.95) // => 50
 */
export const percentile = (durations: ReadonlyArray<number>, p: number): number => {
  if (durations.length === 0) {
    return 0;
  }
  const sorted = [...durations].sort((left, right) => left - right);
  const rank = Math.max(1, Math.ceil(p * sorted.length));
  return sorted[Math.min(rank, sorted.length) - 1]!;
};

/** The bucket key of an observation: floor(recordedAt / window) * window. */
export const bucketKeyFor = (recordedAtMillis: number): number =>
  Math.floor(recordedAtMillis / WINDOW_MILLIS) * WINDOW_MILLIS;

const roundTo = (value: number, decimals: number): number => {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
};

/** Aggregates a set of observations into per-method window statistics. */
export const aggregateMethodStats = (
  observations: ReadonlyArray<RpcObservation>,
): ReadonlyArray<MethodWindowStats> => {
  const byMethod = new Map<string, Array<RpcObservation>>();
  for (const observation of observations) {
    const bucket = byMethod.get(observation.method);
    if (bucket === undefined) {
      byMethod.set(observation.method, [observation]);
    } else {
      bucket.push(observation);
    }
  }
  return Array.from(byMethod.entries())
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([method, methodObservations]) => {
      const durations = methodObservations.map((observation) => observation.durationMillis);
      const errorCount = methodObservations.filter(
        (observation) => observation.outcome === "failure",
      ).length;
      const requestCount = methodObservations.length;
      const spanMillis = Math.max(
        WINDOW_MILLIS,
        methodObservations[methodObservations.length - 1]!.recordedAtMillis -
          methodObservations[0]!.recordedAtMillis +
          1,
      );
      return {
        method,
        requestCount,
        errorCount,
        p50Millis: roundTo(percentile(durations, 0.5), 3),
        p95Millis: roundTo(percentile(durations, 0.95), 3),
        p99Millis: roundTo(percentile(durations, 0.99), 3),
        errorRatePercent: roundTo((errorCount / requestCount) * 100, 2),
        throughputPerSecond: roundTo((requestCount / spanMillis) * 1000, 3),
      };
    });
};

/**
 * Streams overlapping observation windows using `Effect.Stream.sliding`.
 *
 * Given a stream of observations in arrival order, `windowSize` consecutive
 * observations form one window and each window advances by `stepSize`
 * observations (default 1), so adjacent windows overlap exactly like
 * `Effect.Stream.slidingSize` but built from `Stream.sliding` plus the
 * overlap-preserving `dropWhile`/`takeWhile` reshaping below.
 */
const formatWindowStart = (windowStartedAtMillis: number): string => {
  const made = DateTime.make(windowStartedAtMillis);
  if (Option.isSome(made)) {
    return DateTime.formatIso(made.value);
  }
  return "1970-01-01T00:00:00.000Z";
};

const snapshotForWindow = (window: ReadonlyArray<RpcObservation>): AggregatedWindow => {
  const windowStartedAtMillis = bucketKeyFor(window[0]!.recordedAtMillis);
  return {
    windowStartedAtMillis,
    windowStartedAt: formatWindowStart(windowStartedAtMillis),
    windowEndedAtMillis: windowStartedAtMillis + WINDOW_MILLIS,
    methods: aggregateMethodStats(window),
  };
};

/**
 * Streams overlapping observation windows using `Effect.Stream.sliding`.
 *
 * `windowSize` consecutive observations form one window; `stepSize` is the
 * stride between consecutive window starts (default 1), so adjacent emitted
 * windows overlap exactly like `Effect.Stream.slidingSize` but built on top
 * of `Effect.Stream.sliding` with an index-stride filter.
 */
export const overlappingWindowStream = (
  observations: Stream.Stream<RpcObservation>,
  windowSize: number,
  stepSize: number = 1,
): Stream.Stream<AggregatedWindow> => {
  const stride = Math.max(1, stepSize);
  return observations.pipe(
    Stream.sliding(windowSize),
    Stream.map((window, index) => ({ index, window })),
    Stream.filterMap(({ index, window }) =>
      index % stride === 0 ? Result.succeed(snapshotForWindow(window)) : Result.fail(undefined),
    ),
  );
};

export interface MetricsAggregatorShape {
  /** Records one RPC observation into the current window. */
  readonly observe: (observation: RpcObservation) => Effect.Effect<void>;
  /** Returns every retained window snapshot, oldest first. */
  readonly getWindows: () => Effect.Effect<ReadonlyArray<AggregatedWindow>>;
  /** Clears all retained windows. */
  readonly reset: () => Effect.Effect<void>;
}

export class MetricsAggregator extends Context.Service<MetricsAggregator, MetricsAggregatorShape>()(
  "t3/observability/MetricsAggregator",
) {}

interface WindowState {
  readonly startedAtMillis: number;
  readonly observations: Array<RpcObservation>;
}

const currentWindow = (state: WindowState, recordedAtMillis: number): boolean =>
  bucketKeyFor(recordedAtMillis) === state.startedAtMillis;

/**
 * Keeps at most `maxWindows` windows in a fixed-size array (circular buffer).
 * Older windows are dropped from the front so memory is bounded regardless
 * of request volume.
 */
class WindowBuffer {
  private readonly windows: Array<WindowState>;
  private readonly maxWindows: number;

  constructor(maxWindows: number) {
    this.windows = [];
    this.maxWindows = maxWindows;
  }

  get size(): number {
    return this.windows.length;
  }

  append(observation: RpcObservation): void {
    const bucketKey = bucketKeyFor(observation.recordedAtMillis);
    let last = this.windows[this.windows.length - 1];
    if (last === undefined) {
      last = { startedAtMillis: bucketKey, observations: [] };
      this.windows.push(last);
    }
    if (bucketKey === last.startedAtMillis) {
      last.observations.push(observation);
      return;
    }
    if (bucketKey > last.startedAtMillis) {
      const next: WindowState = { startedAtMillis: bucketKey, observations: [observation] };
      this.windows.push(next);
    } else {
      const existing = this.windows.find((window) => window.startedAtMillis === bucketKey);
      if (existing !== undefined) {
        existing.observations.push(observation);
        return;
      }
      this.windows.push({ startedAtMillis: bucketKey, observations: [observation] });
    }
    while (this.windows.length > this.maxWindows) {
      this.windows.shift();
    }
  }

  snapshot(): ReadonlyArray<AggregatedWindow> {
    return this.windows.map((window) => snapshotForWindow(window.observations));
  }

  clear(): void {
    this.windows.length = 0;
  }
}

export const makeMetricsAggregator = Effect.gen(function* () {
  const bufferRef = yield* Ref.make(new WindowBuffer(MAX_WINDOW_COUNT));

  const observe = (observation: RpcObservation): Effect.Effect<void> =>
    Ref.update(bufferRef, (buffer) => {
      buffer.append(observation);
      return buffer;
    });

  const getWindows: MetricsAggregatorShape["getWindows"] = () =>
    Effect.suspend(() => Ref.get(bufferRef).pipe(Effect.map((buffer) => buffer.snapshot())));

  const reset: MetricsAggregatorShape["reset"] = () =>
    Ref.update(bufferRef, (buffer) => {
      buffer.clear();
      return buffer;
    });

  return MetricsAggregator.of({ observe, getWindows, reset });
});

/** A MetricsAggregator that also runs a scheduled window-rotation sweep. */
/**
/**
 * Live layer for {@link MetricsAggregator}. Also forks a background fiber on
 * a 1-minute schedule that snapshots the window buffer, keeping the rotated
 * view warm for consumers polling `/metrics/aggregated`.
 */
export const MetricsAggregatorLive: Layer.Layer<MetricsAggregator> = Layer.effect(
  MetricsAggregator,
  Effect.gen(function* () {
    const aggregator = yield* makeMetricsAggregator;
    const rotation = Schedule.spaced(Duration.millis(WINDOW_MILLIS));
    yield* Effect.forkScoped(
      Stream.fromEffect(aggregator.getWindows()).pipe(Stream.schedule(rotation), Stream.runDrain),
    );
    return aggregator;
  }),
);
