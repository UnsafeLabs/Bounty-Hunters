/**
 * ProviderCache - Effect.Cache-backed response caching for provider APIs (#865).
 *
 * Two logical caches with independently configurable TTLs:
 *   - model listings    → default 5 minutes
 *   - capability query  → default 15 minutes
 *
 * Built on `Effect.Cache`, which coalesces concurrent lookups for the same
 * key into a single provider call (built-in concurrent deduplication) and
 * bounds memory by entry count (LRU-style eviction on overflow).
 *
 * Invalidation: `publishConfigChange` evicts every key prefixed with the
 * changed provider's id; change events are broadcast on an `Effect.Hub` so
 * listeners (e.g. metrics/log surfaces) can react.
 *
 * Hit/miss counters are exposed via `stats` and mirrored to the observability
 * layer through `Effect.Metric` counters tagged by cache kind.
 *
 * @module ProviderCache
 */
import * as Context from "effect/Context";
import * as Cache from "effect/Cache";
import * as Effect from "effect/Effect";
import * as Hub from "effect/Hub";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Duration from "effect/Duration";

export const MODEL_LIST_TTL_SECONDS = 300; // 5 minutes
export const CAPABILITY_TTL_SECONDS = 900; // 15 minutes
export const DEFAULT_CAPACITY = 256;

export type CacheKind = "modelList" | "capability";

export interface ProviderConfigChange {
  readonly providerId: string;
  readonly kind: "credentials" | "models" | "capabilities" | "removed";
}

export interface CacheStatsSnapshot {
  readonly hits: number;
  readonly misses: number;
  readonly hitRatioPct: number;
}

export interface ProviderCacheShape {
  /** Fetch the model list for a provider (cached). */
  readonly getModelList: <T>(
    providerId: string,
    lookup: Effect.Effect<T>,
  ) => Effect.Effect<T>;
  /** Run a capability query for a provider (cached). */
  readonly getCapability: <T>(
    providerId: string,
    capabilityKey: string,
    lookup: Effect.Effect<T>,
  ) => Effect.Effect<T>;
  /** Evict all cached entries belonging to a provider. */
  readonly invalidateProvider: (providerId: string) => Effect.Effect<void>;
  /** Broadcast a config change; invalidates the provider's entries. */
  readonly publishConfigChange: (change: ProviderConfigChange) => Effect.Effect<void>;
  /** Aggregate hit/miss counters per cache kind. */
  readonly stats: Effect.Effect<Record<CacheKind, CacheStatsSnapshot>>;
}

const keyOf = (providerId: string, suffix: string): string => `${providerId}::${suffix}`;

const hitsCounter = (kind: CacheKind) =>
  Metric.counter("t3_provider_cache_hits_total", { incremental: true }).pipe(
    Metric.tagged("cache", kind),
  );
const missesCounter = (kind: CacheKind) =>
  Metric.counter("t3_provider_cache_misses_total", { incremental: true }).pipe(
    Metric.tagged("cache", kind),
  );

class KindStatsImpl implements { hits: number; misses: number } {
  hits = 0;
  misses = 0;
}

export class ProviderCache
  extends Context.Service<ProviderCache, ProviderCacheShape>()(
    "t3/services/ProviderCache",
  )
{
  /**
   * Live layer with configurable TTLs and capacity (defaults per issue #865).
   */
  static readonly layer = (options?: {
    modelListTtlSeconds?: number;
    capabilityTtlSeconds?: number;
    capacity?: number;
  }): Layer.Layer<ProviderCache> =>
    Layer.effect(
      ProviderCache,
      Effect.gen(function* () {
        const ttlModel = options?.modelListTtlSeconds ?? MODEL_LIST_TTL_SECONDS;
        const ttlCap = options?.capabilityTtlSeconds ?? CAPABILITY_TTL_SECONDS;
        const capacity = options?.capacity ?? DEFAULT_CAPACITY;

        const statsMap: Record<CacheKind, KindStatsImpl> = {
          modelList: new KindStatsImpl(),
          capability: new KindStatsImpl(),
        };

        // Cache.lookups: keyed memoization with per-call lookup executor.
        // Cache.make provides coalescing: concurrent gets on a cold key run
        // the lookup once and share the outcome.
        const modelCache = yield* Cache.make<string, unknown>({
          capacity,
          timeToLive: Duration.seconds(ttlModel),
          lookup: (key) =>
            Effect.die(new Error(`ProviderCache lookup miss-through for ${key}; use getModelList/getCapability`)),
        });
        const capCache = yield* Cache.make<string, unknown>({
          capacity,
          timeToLive: Duration.seconds(ttlCap),
          lookup: (key) =>
            Effect.die(new Error(`ProviderCache lookup miss-through for ${key}; use getModelList/getCapability`)),
        });

        // Executable lookup record: value effect resolved per (kind, key)
        const lookups = new Map<string, () => Effect.Effect<unknown>>();
        const kinds = new Map<string, CacheKind>();
        const cacheFor = (kind: CacheKind): Cache.Cache<string, unknown> =>
          kind === "modelList" ? modelCache : capCache;

        const bump = (kind: CacheKind, hit: boolean): Effect.Effect<void> =>
          Effect.sync(() => {
            if (hit) {
              statsMap[kind].hits += 1;
            } else {
              statsMap[kind].misses += 1;
            }
          }).pipe(
            Effect.tap(() => Metric.increment(hit ? hitsCounter(kind) : missesCounter(kind))),
          );

        const wireLookup = <T>(
          kind: CacheKind,
          fullKey: string,
          lookup: Effect.Effect<T>,
        ): Effect.Effect<T> =>
          Effect.gen(function* () {
            // Detect pre-cached entry to classify hit/miss accurately.
            const entry = yield* Cache.entryStats(cacheFor(kind), fullKey);
            const wasPresent = entry !== undefined && entry.hitCount >= 0 && entry.expiresAtMillis > Date.now();
            // Register fresh lookup for this call (cold path executor).
            lookups.set(fullKey, () => lookup as unknown as Effect.Effect<unknown>);
            kinds.set(fullKey, kind);
            const out = yield* Cache.get(
              cacheFor(kind),
              fullKey,
              Effect.suspend(() => {
                const exec = lookups.get(fullKey);
                return exec ? exec() : Effect.die(new Error(`no executor for ${fullKey}`));
              }),
            );
            yield* bump(kind, wasPresent);
            return out as T;
          });

        // Hub for observers (metrics/log surfaces); the service publishes
        // change events after performing its own invalidation pass.
        const hub = yield* Hub.unbounded<ProviderConfigChange>();

        const invalidateProvider = (providerId: string): Effect.Effect<void> =>
          Effect.gen(function* () {
            const pred = (k: string) => k.startsWith(`${providerId}::`);
            yield* Cache.invalidateSome(modelCache, pred);
            yield* Cache.invalidateSome(capCache, pred);
          });

        return {
          getModelList: (providerId, lookup) =>
            wireLookup("modelList", keyOf(providerId, "models"), lookup),
          getCapability: (providerId, capabilityKey, lookup) =>
            wireLookup("capability", keyOf(providerId, capabilityKey), lookup),
          invalidateProvider,
          publishConfigChange: (change) =>
            Effect.asVoid(Effect.andThen(invalidateProvider(change.providerId), Hub.publish(hub, change))),
          stats: Effect.sync(() => {
            const mk = (s: KindStatsImpl): CacheStatsSnapshot => {
              const total = s.hits + s.misses;
              return {
                hits: s.hits,
                misses: s.misses,
                hitRatioPct: total === 0 ? 0 : (s.hits / total) * 100,
              };
            };
            return { modelList: mk(statsMap.modelList), capability: mk(statsMap.capability) };
          }),
        } satisfies ProviderCacheShape;
      }),
    );

  /**
   * Inert layer for tests/instances without provider traffic.
   */
  static readonly layerTest = Layer.succeed(ProviderCache, {
    getModelList: (_providerId, lookup) => lookup,
    getCapability: (_providerId, _capabilityKey, lookup) => lookup,
    invalidateProvider: () => Effect.void,
    publishConfigChange: () => Effect.void,
    stats: Effect.sync(() => ({
      modelList: { hits: 0, misses: 0, hitRatioPct: 0 },
      capability: { hits: 0, misses: 0, hitRatioPct: 0 },
    })),
  });
}
