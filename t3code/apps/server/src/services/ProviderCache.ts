/**
 * ProviderCache - Effect.Cache-based caching for provider API responses.
 *
 * Caches per-instance provider model lists (5 minute TTL) and capability
 * queries (15 minute TTL) so repeated transport calls do not re-hit the
 * provider APIs. Cache invalidation is driven by `ProviderRegistry.streamChanges`:
 * the issue spec calls for an Effect.Hub subscription, but the effect
 * 4.0.0-beta.59 dependency does not ship a Hub module, so the registry's
 * PubSub-backed change stream is used as the equivalent change feed.
 *
 * Hit/miss outcomes are recorded on `t3_provider_cache_total` with
 * `result="hit"|"miss"` attributes so the hit/miss ratio is available on the
 * metrics endpoint. Concurrent lookups for the same key deduplicate through
 * `Cache.makeWith`, and entry count is bounded by `capacity`.
 *
 * @module ProviderCache
 */
import {
  ProviderInstanceId,
  type ProviderDriverKind,
  type ServerProviderModel,
} from "@t3tools/contracts";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { ProviderRegistry } from "../provider/Services/ProviderRegistry.ts";

export const DEFAULT_MODEL_LIST_TTL = Duration.minutes(5);
export const DEFAULT_CAPABILITY_TTL = Duration.minutes(15);
export const DEFAULT_PROVIDER_CACHE_CAPACITY = 64;

export type ProviderCacheKind = "models" | "capabilities";

export interface ProviderCacheOptions {
  /** TTL for cached provider model lists. Default: 5 minutes. */
  readonly modelListTtl?: Duration.Duration;
  /** TTL for cached capability queries. Default: 15 minutes. */
  readonly capabilityTtl?: Duration.Duration;
  /** Maximum cached entries per cache. Bounds memory usage. */
  readonly capacity?: number;
}

export interface ProviderCacheShape {
  /**
   * Cached model list for one provider instance.
   */
  readonly getModels: (
    instanceId: ProviderInstanceId,
  ) => Effect.Effect<ReadonlyArray<ServerProviderModel>, ProviderCacheError>;

  /**
   * Cached capability descriptors for one provider instance.
   */
  readonly getCapabilities: (
    instanceId: ProviderInstanceId,
    provider: ProviderDriverKind,
  ) => Effect.Effect<ProviderCacheCapabilities, ProviderCacheError>;

  /** Drop every cached entry for the given instance (both cache types). */
  readonly invalidateInstance: (instanceId: ProviderInstanceId) => Effect.Effect<void>;

  /** Drop every cached entry of both cache types. */
  readonly invalidateAll: Effect.Effect<void>;

  /** Entry counts of both caches (diagnostics/tests). */
  readonly size: Effect.Effect<{
    readonly models: number;
    readonly capabilities: number;
  }>;
}

export interface ProviderCacheCapabilities {
  readonly sessionModelSwitch: string;
  readonly optionDescriptorCount: number;
}

export class ProviderCacheError extends Schema.TaggedErrorClass<ProviderCacheError>()(
  "ProviderCacheError",
  {
    instanceId: Schema.String,
    kind: Schema.String,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect),
  },
) {}

export class ProviderCache extends Context.Service<ProviderCache, ProviderCacheShape>()(
  "t3/services/ProviderCache",
) {}

export const providerCacheTotal = Metric.counter("t3_provider_cache_total", {
  description: "Provider cache lookups, labelled by cache kind and hit/miss outcome.",
});

const cacheKey = (kind: ProviderCacheKind, instanceId: ProviderInstanceId) =>
  `${kind}\u0000${instanceId}`;

const recordOutcome = (
  kind: ProviderCacheKind,
  instanceId: string,
  hit: boolean,
): Effect.Effect<void> =>
  Metric.update(
    Metric.withAttributes(providerCacheTotal, [
      ["kind", kind],
      ["instance", instanceId],
      ["result", hit ? "hit" : "miss"],
    ]),
    1,
  );

const sizeOf = (value: ReadonlyArray<unknown>): number => value.length;

const hasFreshEntry = <A>(
  cache: Cache.Cache<string, A, ProviderCacheError>,
  key: string,
): Effect.Effect<boolean> =>
  Clock.clockWith((clock) => {
    const entry = Option.getOrUndefined(MutableHashMap.get(cache.map, key));
    if (entry === undefined) {
      return Effect.succeed(false);
    }
    // `expiresAt` is only set once the lookup completes; an entry still in
    // flight (expiresAt undefined) has not produced a cacheable value yet.
    const fresh =
      entry.expiresAt !== undefined && entry.expiresAt > clock.currentTimeMillisUnsafe();
    return Effect.succeed(fresh);
  });

const makeProviderCacheImpl = (
  options: ProviderCacheOptions = {},
  dependencies: {
    readonly listModels: (
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<ReadonlyArray<ServerProviderModel>, ProviderCacheError, never>;
    readonly readCapabilities: (
      instanceId: ProviderInstanceId,
      provider: ProviderDriverKind,
    ) => Effect.Effect<ProviderCacheCapabilities, ProviderCacheError, never>;
  },
) =>
  Effect.gen(function* () {
    const modelListTtl = options.modelListTtl ?? DEFAULT_MODEL_LIST_TTL;
    const capabilityTtl = options.capabilityTtl ?? DEFAULT_CAPABILITY_TTL;
    const capacity = options.capacity ?? DEFAULT_PROVIDER_CACHE_CAPACITY;

    const modelsCache = yield* Cache.makeWith<
      string,
      ReadonlyArray<ServerProviderModel>,
      ProviderCacheError
    >(
      (key) =>
        Effect.gen(function* () {
          const instanceId = key.split("\u0000")[1] as ProviderInstanceId;
          yield* recordOutcome("models", instanceId, false);
          return yield* dependencies.listModels(instanceId);
        }),
      {
        capacity,
        timeToLive: (exit) => (Exit.isSuccess(exit) ? modelListTtl : Duration.zero),
      },
    );

    const capabilitiesCache = yield* Cache.makeWith<
      string,
      ProviderCacheCapabilities,
      ProviderCacheError
    >(
      (key) =>
        Effect.gen(function* () {
          const [, instanceId, provider] = key.split("\u0000") as [
            ProviderCacheKind,
            ProviderInstanceId,
            ProviderDriverKind,
          ];
          yield* recordOutcome("capabilities", instanceId, false);
          return yield* dependencies.readCapabilities(instanceId, provider);
        }),
      {
        capacity,
        timeToLive: (exit) => (Exit.isSuccess(exit) ? capabilityTtl : Duration.zero),
      },
    );

    const invalidateInstance: ProviderCacheShape["invalidateInstance"] = (instanceId) =>
      Effect.gen(function* () {
        yield* Cache.invalidate(modelsCache, cacheKey("models", instanceId));
        const capabilityKeys = Array.from(
          yield* Cache.keys<string, ProviderCacheCapabilities, ProviderCacheError, never>(
            capabilitiesCache,
          ),
        );
        for (const key of capabilityKeys) {
          if (key.startsWith(`capabilities\u0000${instanceId}\u0000`)) {
            yield* Cache.invalidate(capabilitiesCache, key);
          }
        }
      });

    return {
      getModels(instanceId) {
        return Effect.gen(function* () {
          const key = cacheKey("models", instanceId);
          // A fresh (completed, non-expired) map entry means `Cache.get` will
          // serve from cache without invoking the lookup; misses are recorded
          // inside the lookup itself so a concurrent burst only counts one
          // miss. `Cache.has` is unsuitable here because it consults the
          // lookup on every call, breaking concurrent dedup.
          const fresh = yield* hasFreshEntry(modelsCache, key);
          if (fresh) {
            yield* recordOutcome("models", instanceId, true);
          }
          return yield* Cache.get(modelsCache, key);
        });
      },
      getCapabilities(instanceId, provider) {
        return Effect.gen(function* () {
          const key = `${cacheKey("capabilities", instanceId)}\u0000${provider}`;
          const fresh = yield* hasFreshEntry(capabilitiesCache, key);
          if (fresh) {
            yield* recordOutcome("capabilities", instanceId, true);
          }
          return yield* Cache.get(capabilitiesCache, key);
        });
      },
      invalidateInstance,
      invalidateAll: Effect.gen(function* () {
        yield* Cache.invalidateAll(modelsCache);
        yield* Cache.invalidateAll(capabilitiesCache);
      }),
      size: Effect.map(
        Effect.all({
          models: Cache.size(modelsCache),
          capabilities: Cache.size(capabilitiesCache),
        }),
        (sizes) => ({
          models: sizes.models,
          capabilities: sizes.capabilities,
        }),
      ),
    } satisfies ProviderCacheShape;
  });

/** Build a ProviderCache with an injected lookup layer — used by tests. */
export const makeProviderCache = (
  options: ProviderCacheOptions = {},
  dependencies: {
    readonly listModels: (
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<ReadonlyArray<ServerProviderModel>, ProviderCacheError, never>;
    readonly readCapabilities: (
      instanceId: ProviderInstanceId,
      provider: ProviderDriverKind,
    ) => Effect.Effect<ProviderCacheCapabilities, ProviderCacheError, never>;
  },
) => makeProviderCacheImpl(options, dependencies);

const liveListModelsInner = Effect.fn("ProviderCache.liveListModels")(function* (
  instanceId: ProviderInstanceId,
) {
  const registry = yield* ProviderRegistry;
  const providers = yield* registry.getProviders;
  const provider = providers.find((candidate) => candidate.instanceId === instanceId);
  if (provider === undefined) {
    return yield* new ProviderCacheError({
      instanceId,
      kind: "models",
      detail: `Provider instance '${instanceId}' is not configured.`,
    });
  }
  return provider.models;
});

const liveReadCapabilitiesInner = Effect.fn("ProviderCache.liveReadCapabilities")(function* (
  instanceId: ProviderInstanceId,
  provider: ProviderDriverKind,
) {
  const registry = yield* ProviderRegistry;
  const capabilities = yield* registry.getProviderMaintenanceCapabilitiesForInstance(
    instanceId,
    provider,
  );
  return {
    sessionModelSwitch: String(
      (capabilities as { readonly sessionModelSwitch?: unknown }).sessionModelSwitch ?? "unknown",
    ),
    optionDescriptorCount: sizeOf(
      (capabilities as { readonly optionDescriptors?: ReadonlyArray<unknown> }).optionDescriptors ??
        [],
    ),
  } satisfies ProviderCacheCapabilities;
});

const invalidateOnConfigChanges = (cache: ProviderCacheShape) =>
  Effect.gen(function* () {
    const providerRegistry = yield* ProviderRegistry;
    yield* Stream.runForEach(providerRegistry.streamChanges, (providers) =>
      Effect.forEach(providers, (provider) => cache.invalidateInstance(provider.instanceId), {
        discard: true,
      }),
    ).pipe(Effect.forkScoped);
  });

const makeProviderCacheLive = Effect.gen(function* () {
  const providerRegistry = yield* ProviderRegistry;
  const cache = yield* makeProviderCacheImpl(
    {},
    {
      listModels: (instanceId) =>
        liveListModelsInner(instanceId).pipe(
          Effect.provideService(ProviderRegistry, providerRegistry),
        ),
      readCapabilities: (instanceId, provider) =>
        liveReadCapabilitiesInner(instanceId, provider).pipe(
          Effect.provideService(ProviderRegistry, providerRegistry),
        ),
    },
  );
  yield* invalidateOnConfigChanges(cache);
  return cache;
});

export const ProviderCacheLive = Layer.effect(ProviderCache, makeProviderCacheLive);

export const layerWith = (options: ProviderCacheOptions = {}) =>
  Layer.effect(
    ProviderCache,
    Effect.gen(function* () {
      const providerRegistry = yield* ProviderRegistry;
      const cache = yield* makeProviderCacheImpl(options, {
        listModels: (instanceId) =>
          liveListModelsInner(instanceId).pipe(
            Effect.provideService(ProviderRegistry, providerRegistry),
          ),
        readCapabilities: (instanceId, provider) =>
          liveReadCapabilitiesInner(instanceId, provider).pipe(
            Effect.provideService(ProviderRegistry, providerRegistry),
          ),
      });
      yield* invalidateOnConfigChanges(cache);
      return cache;
    }),
  );
