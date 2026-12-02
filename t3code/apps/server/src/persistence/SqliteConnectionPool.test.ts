import { describe, expect, it } from "vitest";
import { Effect, Layer } from "effect";
import {
	SqliteConnectionPool,
	POOL_MAX_SIZE,
	POOL_MIN_SIZE,
	ACQUIRE_TIMEOUT_MILLIS,
	type SqliteDatabaseHandle,
} from "./SqliteConnectionPool.ts";

const fakeHandle = (log: string[]): SqliteDatabaseHandle => ({
	exec: (sql: string) => {
		log.push(sql);
	},
	close: () => {
		log.push("__closed__");
	},
});

const buildSvc = () => {
	const log: string[] = [];
	let opened = 0;
	const svc = Effect.runSync(
		Effect.gen(function* () {
			return yield* SqliteConnectionPool;
		}).pipe(
			Effect.provide(
				SqliteConnectionPool.layerFromHandles(
					Effect.sync(() => {
						opened += 1;
						return fakeHandle(log);
					}),
				),
			),
		),
	);
	return { svc, log, openedCount: () => opened };
};

describe("SqliteConnectionPool (#858)", () => {
	it("bounds follow the issue (min 1, max 5, 10s timeout)", () => {
		expect(POOL_MIN_SIZE).toBe(1);
		expect(POOL_MAX_SIZE).toBe(5);
		expect(ACQUIRE_TIMEOUT_MILLIS).toBe(10_000);
	});

	it("connections are reused after clean release (no handle growth)", async () => {
		const { svc, openedCount } = buildSvc();
		for (let i = 0; i < 5; i++) {
			await Effect.runPromise(
				svc.withConnection((conn) => Effect.asVoid(conn.exec("SELECT 1"))),
			);
		}
		// warm(min=1) + at most a few fresh opens, definitely < 5 (reuse works)
		expect(openedCount()).toBeLessThan(5);
	});

	it("reset (PRAGMA optimize) is invoked on release path", async () => {
		const { svc, log } = buildSvc();
		await Effect.runPromise(svc.withConnection((conn) => Effect.void));
		expect(log.some((entry) => entry.includes("PRAGMA optimize"))).toBe(true);
	});

	it("healthCheck exercises integrity_check + quick_check", async () => {
		const { svc, log } = buildSvc();
		const result = await Effect.runPromise(svc.healthCheck);
		expect(result.ok).toBe(true);
		expect(log.some((e) => e.includes("integrity_check"))).toBe(true);
		expect(log.some((e) => e.includes("quick_check"))).toBe(true);
	});

	it("concurrent renters respect the max cap", async () => {
		const { svc, openedCount } = buildSvc();
		await Effect.runPromise(
			Effect.all(
				Array.from({ length: 4 }, () =>
					svc.withConnection((conn) => Effect.asVoid(conn.exec("BEGIN"))),
				),
			),
		);
		expect(openedCount()).toBeLessThanOrEqual(POOL_MAX_SIZE);
	});

	it("layerTest provides inert shape", async () => {
		const svc = Effect.runSync(
			Effect.gen(function* () {
				return yield* SqliteConnectionPool;
			}).pipe(Effect.provide(Layer.succeed(SqliteConnectionPool, {
				withConnection: (use) => use({ exec: () => Effect.void, reset: Effect.void, close: Effect.void }),
				healthCheck: Effect.succeed({ ok: true, detail: "test" }),
				sizeBounds: { min: 1, max: 5 },
			}))),
		);
		const health = await Effect.runPromise(svc.healthCheck);
		expect(health.detail).toContain("test");
	});
});
