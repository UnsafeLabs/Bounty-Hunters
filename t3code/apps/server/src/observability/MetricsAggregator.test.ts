import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  aggregateMethodStats,
  bucketKeyFor,
  makeMetricsAggregator,
  MAX_WINDOW_COUNT,
  MetricsAggregator,
  MetricsAggregatorLive,
  overlappingWindowStream,
  percentile,
  WINDOW_MILLIS,
  type RpcObservation,
} from "./MetricsAggregator.ts";

const observation = (
  method: string,
  durationMillis: number,
  recordedAtMillis: number,
  outcome: RpcObservation["outcome"] = "success",
): RpcObservation => ({ method, durationMillis, outcome, recordedAtMillis });

describe("percentile", () => {
  it("returns 0 for an empty sample", () => {
    assert.strictEqual(percentile([], 0.5), 0);
    assert.strictEqual(percentile([], 0.99), 0);
  });

  it("uses the nearest-rank definition on sorted values", () => {
    const durations = [10, 20, 30, 40, 50];
    assert.strictEqual(percentile(durations, 0.5), 30);
    assert.strictEqual(percentile(durations, 0.95), 50);
    assert.strictEqual(percentile(durations, 0.99), 50);
    assert.strictEqual(percentile(durations, 0), 10);
  });

  it("handles single-element samples and unsorted input", () => {
    assert.strictEqual(percentile([42], 0.99), 42);
    assert.strictEqual(percentile([50, 10, 40, 20, 30], 0.5), 30);
  });

  it("does not mutate the input array", () => {
    const durations = [3, 1, 2];
    percentile(durations, 0.5);
    assert.deepStrictEqual(durations, [3, 1, 2]);
  });
});

describe("bucketKeyFor", () => {
  it("floors a timestamp onto the 1-minute window grid", () => {
    assert.strictEqual(bucketKeyFor(0), 0);
    assert.strictEqual(bucketKeyFor(59_999), 0);
    assert.strictEqual(bucketKeyFor(60_000), 60_000);
    assert.strictEqual(bucketKeyFor(120_001), 120_000);
    assert.strictEqual(WINDOW_MILLIS, 60_000);
  });
});

describe("aggregateMethodStats", () => {
  it("computes percentiles, error rate, and throughput per method", () => {
    const observations = [
      observation("rpc.a", 10, 0),
      observation("rpc.a", 20, 1),
      observation("rpc.a", 30, 2),
      observation("rpc.a", 40, 3, "failure"),
      observation("rpc.b", 5, 0),
    ];
    const stats = aggregateMethodStats(observations);
    assert.strictEqual(stats.length, 2);
    const methodA = stats[0]!;
    assert.strictEqual(methodA.method, "rpc.a");
    assert.strictEqual(methodA.requestCount, 4);
    assert.strictEqual(methodA.errorCount, 1);
    assert.strictEqual(methodA.errorRatePercent, 25);
    assert.strictEqual(methodA.p50Millis, 20);
    assert.strictEqual(methodA.p95Millis, 40);
    assert.strictEqual(methodA.p99Millis, 40);
    const methodB = stats[1]!;
    assert.strictEqual(methodB.method, "rpc.b");
    assert.strictEqual(methodB.errorCount, 0);
    assert.strictEqual(methodB.errorRatePercent, 0);
  });

  it("returns an empty array with no observations", () => {
    assert.deepStrictEqual(aggregateMethodStats([]), []);
  });
});

describe("overlappingWindowStream", () => {
  it("emits one snapshot per sliding window using Stream.sliding", () =>
    Effect.gen(function* () {
      const observations = [
        observation("rpc.a", 10, 0),
        observation("rpc.a", 20, 1),
        observation("rpc.a", 30, 2),
      ];
      const windows = yield* overlappingWindowStream(Stream.fromIterable(observations), 2, 1).pipe(
        Stream.runCollect,
      );
      assert.strictEqual(windows.length, 2);
      const counts = windows.map((window) => window.methods.map((method) => method.requestCount));
      assert.strictEqual(counts.length, 2);
      assert.strictEqual(counts[0]!.length, 2);
      assert.strictEqual(counts[1]!.length, 2);
    }));

  it("emits one window per stride (stepSize) observations", () =>
    Effect.gen(function* () {
      const observations = [
        observation("rpc.a", 1, 0),
        observation("rpc.a", 2, 1),
        observation("rpc.a", 3, 2),
        observation("rpc.a", 4, 3),
      ];
      const windows = yield* overlappingWindowStream(Stream.fromIterable(observations), 3, 2).pipe(
        Stream.runCollect,
      );
      // stride 2 over 3 windows: [0..2] only, the second window is skipped
      assert.strictEqual(windows.length, 1);
      const counts = windows.map((window) => window.methods.map((method) => method.requestCount));
      assert.strictEqual(counts.length, 1);
      assert.strictEqual(counts[0]!.length, 3);
    }));
});

describe("MetricsAggregator", () => {
  it.effect("buckets observations by minute and serves snapshots", () =>
    Effect.gen(function* () {
      const aggregator = yield* MetricsAggregator;
      yield* aggregator.observe(observation("rpc.a", 10, 0));
      yield* aggregator.observe(observation("rpc.a", 20, 30_000));
      yield* aggregator.observe(observation("rpc.b", 5, 60_000));
      const windows = yield* aggregator.getWindows();
      assert.strictEqual(windows.length, 2);
      assert.strictEqual(windows[0]!.windowStartedAtMillis, 0);
      assert.strictEqual(windows[1]!.windowStartedAtMillis, 60_000);
      assert.strictEqual(windows[0]!.methods[0]!.requestCount, 2);
      assert.strictEqual(windows[1]!.methods[0]!.method, "rpc.b");
      assert.strictEqual(windows[0]!.windowStartedAt.endsWith("Z"), true);
    }).pipe(Effect.provide(Layer.effect(MetricsAggregator, makeMetricsAggregator))),
  );

  it.effect("retains exactly the last 60 windows regardless of volume", () =>
    Effect.gen(function* () {
      const aggregator = yield* MetricsAggregator;
      for (let minute = 0; minute < 100; minute += 1) {
        yield* aggregator.observe(observation("rpc.a", minute + 1, minute * 60_000));
      }
      const windows = yield* aggregator.getWindows();
      assert.strictEqual(windows.length, MAX_WINDOW_COUNT);
      assert.strictEqual(windows[0]!.windowStartedAtMillis, 40 * 60_000);
      assert.strictEqual(windows[windows.length - 1]!.windowStartedAtMillis, 99 * 60_000);
    }).pipe(Effect.provide(Layer.effect(MetricsAggregator, makeMetricsAggregator))),
  );

  it.effect("clears all windows on reset", () =>
    Effect.gen(function* () {
      const aggregator = yield* MetricsAggregator;
      yield* aggregator.observe(observation("rpc.a", 10, 0));
      yield* aggregator.reset();
      const windows = yield* aggregator.getWindows();
      assert.deepStrictEqual(windows, []);
    }).pipe(Effect.provide(Layer.effect(MetricsAggregator, makeMetricsAggregator))),
  );

  it.effect("bounds memory: 10k observations across 200 windows keep 60", () =>
    Effect.gen(function* () {
      const aggregator = yield* MetricsAggregator;
      for (let i = 0; i < 10_000; i += 1) {
        const minute = i % 200;
        yield* aggregator.observe(observation(`rpc.${i % 3}`, (i % 50) + 1, minute * 60_000));
      }
      const windows = yield* aggregator.getWindows();
      assert.strictEqual(windows.length, MAX_WINDOW_COUNT);
      for (const window of windows) {
        assert.ok(window.methods.length <= 3);
      }
    }).pipe(Effect.provide(Layer.effect(MetricsAggregator, makeMetricsAggregator))),
  );
});

describe("MetricsAggregatorLive", () => {
  it.effect("provides a working aggregator with a rotation fiber", () =>
    Effect.gen(function* () {
      const program = Effect.gen(function* () {
        const aggregator = yield* MetricsAggregator;
        yield* aggregator.observe(observation("rpc.a", 7, 1000));
        return yield* aggregator.getWindows();
      });
      const windows = yield* program.pipe(Effect.provide(MetricsAggregatorLive), Effect.scoped);
      assert.strictEqual(windows.length, 1);
      assert.strictEqual(windows[0]!.methods[0]!.requestCount, 1);
    }).pipe(Effect.provide(TestClock.layer())),
  );
});
