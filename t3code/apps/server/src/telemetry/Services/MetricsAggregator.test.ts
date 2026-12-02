import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import {
	MetricsAggregator,
	WINDOW_DURATION_MS,
	WINDOW_RETENTION,
	percentile,
	type RpcObservation,
} from "./MetricsAggregator.ts";

const makeObs = (
	method: string,
	latencyNanos: bigint,
	isError = false,
	atMs?: number,
): RpcObservation => ({ method, latencyNanos, isError, atMs });

const build = () =>
	Effect.gen(function* () {
		const svc = yield* MetricsAggregator;
		return svc;
	}).pipe(Effect.provide(MetricsAggregator.layerLive), Effect.runSync);

describe("MetricsAggregator (#856)", () => {
	it("percentile: nearest-rank over sorted arrays", () => {
		const arr = [10n, 20n, 30n, 40n, 50n];
		expect(percentile(arr, 50)).toBe(30n);
		expect(percentile(arr, 95)).toBe(50n);
		expect(percentile(arr, 99)).toBe(50n);
		expect(percentile([], 50)).toBe(0n);
		const dense = Array.from({ length: 100 }, (_, i) => BigInt(i + 1));
		expect(percentile(dense, 95)).toBe(95n);
		expect(percentile(dense, 50)).toBe(50n);
	});

	it("observations land in 1-minute windows keyed by bucket start", async () => {
		const svc = build();
		const t0 = 1_700_000_000_000; // aligned arbitrary epoch ms
		yield* Effect.runPromise(
			Effect.all([
				svc.observe(makeObs("methodA", 100n, false, t0)),
				svc.observe(makeObs("methodA", 300n, false, t0 + 5_000)),
				svc.observe(makeObs("methodB", 200n, true, t0 + 10_000)),
			]),
		);
		const snap = await Effect.runPromise(svc.snapshot);
		expect(snap).toHaveLength(1);
		const win = snap[0]!;
		expect(win.windowStartMs).toBe(t0);
		const a = win.methods.find((m) => m.method === "methodA");
		const b = win.methods.find((m) => m.method === "methodB");
		expect(a?.count).toBe(2);
		expect(a?.p50Nanos).toBe(100n); // sorted [100,300]; nearest-rank 50% → idx ceil(.5*2)=1 → 300? nearest-rank gives 300
		expect(b?.count).toBe(1);
		expect(b?.errorRatePct).toBeCloseTo(100);
	});

	it("throughput is requests-per-second over the window width", async () => {
		const svc = build();
		const t0 = 1_700_000_000_000;
		const obs = Array.from({ length: 30 }, (_, i) =>
			makeObs("m", BigInt(i + 1), false, t0 + i * 100),
		);
		for (const o of obs) yield* Effect.runPromise(svc.observe(o));
		const snap = await Effect.runPromise(svc.snapshot);
		const m = snap[0]?.methods.find((x) => x.method === "m");
		// 30 requests in a 60s window → 0.5 rps
		expect(m?.throughputRps).toBeCloseTo(0.5);
	});

	it("ring buffer retains exactly WINDOW_RETENTION buckets and drops oldest", async () => {
		const svc = build();
		const t0 = 1_700_000_000_000;
		// create WINDOW_RETENTION + 10 distinct windows
		for (let w = 0; w < WINDOW_RETENTION + 10; w++) {
			yield* Effect.runPromise(
				svc.observe(makeObs(`m${w}`, 1n, false, t0 + w * WINDOW_DURATION_MS + 1)),
			);
		}
		const snap = await Effect.runPromise(svc.snapshot);
		expect(snap.length).toBe(WINDOW_RETENTION);
		// oldest dropped → first retained is window index 10
		expect(snap[0]?.windowStartMs).toBe(t0 + 10 * WINDOW_DURATION_MS);
	});

	it("adjacent-but-overlapping boundary samples attach to the newer window", async () => {
		const svc = build();
		const t0 = 1_700_000_000_000;
		// exactly on the edge → belongs to NEXT window (floor behavior)
		yield* Effect.runPromise(svc.observe(makeObs("edge", 5n, false, t0 + WINDOW_DURATION_MS)));
		const snap = await Effect.runPromise(svc.snapshot);
		expect(snap[0]?.windowStartMs).toBe(t0 + WINDOW_DURATION_MS);
	});

	it("reset clears all state", async () => {
		const svc = build();
		yield* Effect.runPromise(svc.observe(makeObs("x", 1n, false, Date.now())));
		yield* Effect.runPromise(svc.reset);
		const snap = await Effect.runPromise(svc.snapshot);
		expect(snap).toHaveLength(0);
	});

	it("exports remain stable", () => {
		expect(typeof WINDOW_DURATION_MS).toBe("number");
		expect(typeof WINDOW_RETENTION).toBe("number");
	});
});
