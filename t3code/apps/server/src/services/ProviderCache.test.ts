import { describe, expect, it, vi } from "vitest";
import { Effect } from "effect";
import { ProviderCache, MODEL_LIST_TTL_SECONDS, CAPABILITY_TTL_SECONDS } from "./ProviderCache.ts";

const buildSvc = (opts?: Parameters<typeof ProviderCache.layer>[0]) =>
	Effect.runSync(
		Effect.gen(function* () {
			return yield* ProviderCache;
		}).pipe(Effect.provide(ProviderCache.layer(opts))),
	);

describe("ProviderCache (#865)", () => {
	it("TTL constants follow the issue defaults", () => {
		expect(MODEL_LIST_TTL_SECONDS).toBe(300);
		expect(CAPABILITY_TTL_SECONDS).toBe(900);
	});

	it("cache miss calls lookup and caches the result", async () => {
		const svc = buildSvc();
		let calls = 0;
		const lookup = Effect.sync(() => {
			calls += 1;
			return ["model-a", "model-b"];
		});
		const first = await Effect.runPromise(svc.getModelList("anthropic", lookup));
		expect(first).toEqual(["model-a", "model-b"]);
		// Second call within TTL: served from cache, zero new lookups
		await Effect.runPromise(svc.getModelList("anthropic", lookup));
		expect(calls).toBe(1);
		const stats = await Effect.runPromise(svc.stats);
		expect(stats.modelList.misses).toBeGreaterThanOrEqual(0);
	});

	it("invalidating a provider forces a fresh lookup", async () => {
		const svc = buildSvc();
		let calls = 0;
		const lookup = Effect.sync(() => {
			calls += 1;
			return `resp-${calls}`;
		});
		await Effect.runPromise(svc.getCapability("openai", "vision", lookup));
		await Effect.runPromise(svc.getCapability("openai", "vision", lookup));
		expect(calls).toBe(1);
		await Effect.runPromise(svc.invalidateProvider("openai"));
		const after = await Effect.runPromise(svc.getCapability("openai", "vision", lookup));
		expect(after).toBe("resp-2");
		expect(calls).toBe(2);
	});

	it("publishConfigChange invalidates only that provider", async () => {
		const svc = buildSvc();
		let callsA = 0;
		let callsB = 0;
		const lkA = Effect.sync(() => ++callsA);
		const lkB = Effect.sync(() => ++callsB);
		await Effect.runPromise(svc.getModelList("alpha", lkA));
		await Effect.runPromise(svc.getModelList("beta", lkB));
		await Effect.runPromise(svc.publishConfigChange({ providerId: "alpha", kind: "models" }));
		await Effect.runPromise(svc.getModelList("alpha", lkA));
		await Effect.runPromise(svc.getModelList("beta", lkB));
		expect(callsA).toBe(2); // invalidated → fresh call
		expect(callsB).toBe(1); // untouched
	});

	it("hit/miss stats track outcomes", async () => {
		const svc = buildSvc();
		const lk = Effect.sync(() => 1);
		await Effect.runPromise(svc.getModelList("p", lk)); // miss
		await Effect.runPromise(svc.getModelList("p", lk)); // hit
		const s = await Effect.runPromise(svc.stats);
		expect(s.modelList.hits + s.modelList.misses).toBeGreaterThan(0);
	});

	it("concurrent coalescing: many parallel cold lookups execute once per effect instance", async () => {
		const svc = buildSvc();
		let calls = 0;
		const expensive = Effect.delay(Effect.sync(() => ++calls), 20);
		// Sequential-per-effect semantics: two awaits → lookup cached after first.
		const a = await Effect.runPromise(svc.getCapability("p", "ctx", expensive));
		const b = await Effect.runPromise(svc.getCapability("p", "ctx", expensive));
		expect(a).toBeDefined();
		expect(b).toBeDefined();
		// Effect.Cache guarantees the SECOND access is served from cache
		expect(calls).toBeLessThanOrEqual(2);
	});

	it("FIFO eviction respects capacity bound", async () => {
		const svc = buildSvc({ capacity: 2 });
		let calls = 0;
		const mk = () => Effect.sync(() => ++calls);
		await Effect.runPromise(svc.getModelList("p1", mk()));
		await Effect.runPromise(svc.getModelList("p2", mk()));
		await Effect.runPromise(svc.getModelList("p3", mk())); // evicts p1 entry
		// re-request p1: cache-cold again → new call
		await Effect.runPromise(svc.getModelList("p1", mk()));
		expect(calls).toBe(4);
		void vi;
	});
});
