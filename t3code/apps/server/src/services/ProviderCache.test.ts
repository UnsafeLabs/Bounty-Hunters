import { describe, expect, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProviderModel,
} from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Metric from "effect/Metric";
import * as TestClock from "effect/testing/TestClock";

import {
  makeProviderCache,
  providerCacheTotal,
  type ProviderCacheOptions,
} from "./ProviderCache.ts";

const CODEX = ProviderDriverKind.make("codex");
const INSTANCE = ProviderInstanceId.make("codex");
const OTHER_INSTANCE = ProviderInstanceId.make("claudeAgent");

const model = (slug: string): ServerProviderModel => ({
  slug,
  name: slug,
  isCustom: false,
  capabilities: null,
});

const makeHarness = Effect.fn("makeHarness")(function* (options?: ProviderCacheOptions) {
  let modelCalls = 0;
  let capabilityCalls = 0;

  const cache = yield* makeProviderCache(options, {
    listModels: (instanceId) =>
      Effect.suspend(() => {
        modelCalls += 1;
        return Effect.succeed([model(`${instanceId}-model`)]);
      }),
    readCapabilities: (instanceId) =>
      Effect.suspend(() => {
        capabilityCalls += 1;
        return Effect.succeed({
          sessionModelSwitch: "allowed",
          optionDescriptorCount: instanceId === INSTANCE ? 2 : 0,
        });
      }),
  });

  return {
    cache,
    getModelCalls: () => modelCalls,
    getCapabilityCalls: () => capabilityCalls,
  };
});

const outcomeCount = Effect.fn("outcomeCount")(function* (attributes: {
  kind: string;
  instance: string;
  result: string;
}) {
  const snapshots = yield* Metric.snapshot;
  const match = snapshots.find(
    (snapshot) =>
      snapshot.id === providerCacheTotal.id &&
      Object.entries(attributes).every(([key, value]) => snapshot.attributes?.[key] === value),
  );
  if (match?.type !== "Counter") {
    return 0;
  }
  return typeof match.state.count === "bigint"
    ? Number(match.state.count)
    : match.state.count;
});

describe("ProviderCache", () => {
  it.effect("serves model lists from cache within TTL and re-fetches after expiry", () =>
    Effect.gen(function* () {
      const missProbe = yield* outcomeCount({ kind: "models", instance: INSTANCE, result: "miss" });
      const hitProbe = yield* outcomeCount({ kind: "models", instance: INSTANCE, result: "hit" });

      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const first = yield* harness.cache.getModels(INSTANCE);
        expect(first.map((entry) => entry.slug)).toEqual([`${INSTANCE}-model`]);
        expect(harness.getModelCalls()).toBe(1);

        const second = yield* harness.cache.getModels(INSTANCE);
        expect(second).toEqual(first);
        expect(harness.getModelCalls()).toBe(1);

        yield* TestClock.adjust(Duration.minutes(5));

        const third = yield* harness.cache.getModels(INSTANCE);
        expect(third).toEqual(first);
        expect(harness.getModelCalls()).toBe(2);
      }).pipe(Effect.provide(TestClock.layer()));

      expect(yield* outcomeCount({ kind: "models", instance: INSTANCE, result: "miss" })).toBe(
        missProbe + 2,
      );
      expect(yield* outcomeCount({ kind: "models", instance: INSTANCE, result: "hit" })).toBe(
        hitProbe + 1,
      );
    }),
  );

  it.effect("uses the 15 minute capability TTL", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        yield* harness.cache.getCapabilities(INSTANCE, CODEX);
        yield* TestClock.adjust(Duration.minutes(14));
        yield* harness.cache.getCapabilities(INSTANCE, CODEX);
        expect(harness.getCapabilityCalls()).toBe(1);

        yield* TestClock.adjust(Duration.minutes(1));
        yield* harness.cache.getCapabilities(INSTANCE, CODEX);
        expect(harness.getCapabilityCalls()).toBe(2);
      }).pipe(Effect.provide(TestClock.layer()));
    }),
  );

  it.effect("invalidates cached entries for a provider instance", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        yield* harness.cache.getModels(INSTANCE);
        yield* harness.cache.getCapabilities(INSTANCE, CODEX);
        yield* harness.cache.getModels(OTHER_INSTANCE);

        yield* harness.cache.invalidateInstance(INSTANCE);

        yield* harness.cache.getModels(INSTANCE);
        expect(harness.getModelCalls()).toBe(3);
        yield* harness.cache.getCapabilities(INSTANCE, CODEX);
        expect(harness.getCapabilityCalls()).toBe(2);

        // Untouched instances keep their entries.
        yield* harness.cache.getModels(OTHER_INSTANCE);
        expect(harness.getModelCalls()).toBe(3);
      }).pipe(Effect.provide(TestClock.layer()));
    }),
  );

  it.effect("deduplicates concurrent lookups for the same key", () =>
    Effect.gen(function* () {
      let inFlight = 0;
      let calls = 0;
      const missProbe = yield* outcomeCount({ kind: "models", instance: INSTANCE, result: "miss" });

      const cache = yield* makeProviderCache(
        {},
        {
          listModels: () =>
            Effect.gen(function* () {
              calls += 1;
              inFlight += 1;
              yield* Effect.sleep(Duration.millis(50));
              inFlight -= 1;
              return [model("shared")];
            }),
          readCapabilities: () =>
            Effect.succeed({ sessionModelSwitch: "allowed", optionDescriptorCount: 0 }),
        },
      );

      const burst = yield* Effect.all(
        Array.from({ length: 8 }, () => cache.getModels(INSTANCE)),
        { concurrency: 8 },
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust(Duration.millis(100));
      const results = yield* Fiber.join(burst);

      expect(calls).toBe(1);
      expect(inFlight).toBe(0);
      for (const result of results) {
        expect(result.map((entry) => entry.slug)).toEqual(["shared"]);
      }
      // Exactly one miss recorded during the concurrent burst.
      expect(yield* outcomeCount({ kind: "models", instance: INSTANCE, result: "miss" })).toBe(
        missProbe + 1,
      );
    }),
  );

  it.effect("bounds memory by the configured capacity", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ capacity: 2 });
      yield* Effect.gen(function* () {
        for (const id of ["a", "b", "c"].map((slug) => ProviderInstanceId.make(slug))) {
          yield* harness.cache.getModels(id);
        }
        const size = yield* harness.cache.size;
        expect(size.models).toBeLessThanOrEqual(2);
      }).pipe(Effect.provide(TestClock.layer()));
    }),
  );

  it.effect("records hit/miss metrics through the observability counter", () =>
    Effect.gen(function* () {
      const missProbe = yield* outcomeCount({ kind: "models", instance: INSTANCE, result: "miss" });
      const hitProbe = yield* outcomeCount({ kind: "models", instance: INSTANCE, result: "hit" });
      const capMissProbe = yield* outcomeCount({
        kind: "capabilities",
        instance: INSTANCE,
        result: "miss",
      });
      const capHitProbe = yield* outcomeCount({
        kind: "capabilities",
        instance: INSTANCE,
        result: "hit",
      });

      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        yield* harness.cache.getModels(INSTANCE);
        yield* harness.cache.getModels(INSTANCE);
        yield* harness.cache.getCapabilities(INSTANCE, CODEX);
        yield* harness.cache.getCapabilities(INSTANCE, CODEX);
      }).pipe(Effect.provide(TestClock.layer()));

      expect(yield* outcomeCount({ kind: "models", instance: INSTANCE, result: "miss" })).toBe(
        missProbe + 1,
      );
      expect(yield* outcomeCount({ kind: "models", instance: INSTANCE, result: "hit" })).toBe(
        hitProbe + 1,
      );
      expect(
        yield* outcomeCount({ kind: "capabilities", instance: INSTANCE, result: "miss" }),
      ).toBe(capMissProbe + 1);
      expect(yield* outcomeCount({ kind: "capabilities", instance: INSTANCE, result: "hit" })).toBe(
        capHitProbe + 1,
      );
    }),
  );

  it.effect("respects per-cache TTL configuration", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ modelListTtl: Duration.seconds(10) });
      yield* Effect.gen(function* () {
        yield* harness.cache.getModels(INSTANCE);
        yield* TestClock.adjust(Duration.seconds(11));
        yield* harness.cache.getModels(INSTANCE);
        expect(harness.getModelCalls()).toBe(2);
      }).pipe(Effect.provide(TestClock.layer()));
    }),
  );
});
