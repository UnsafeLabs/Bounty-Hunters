import { describe, expect, it } from "vitest";
import { Effect, Match } from "effect";
import {
	ERROR_STATUS,
	collectCauseChain,
	classifyUnknown,
	effectClassify,
	errorToLog,
	errorToResponse,
	makeAuthError,
	makeConfigError,
	makeDatabaseError,
	makeGitError,
	makeNetworkError,
	makeValidationError,
	type ServerError,
} from "./errors.ts";

describe("errors taxonomy (#861)", () => {
	it("each constructor stamps a unique _tag and ISO timestamp", () => {
		const err = makeAuthError("bad token");
		expect(err._tag).toBe("AuthError");
		expect(err.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);
		expect(makeDatabaseError("boom")._tag).toBe("DatabaseError");
		expect(makeGitError("merge fail")._tag).toBe("GitError");
		expect(makeConfigError("missing var")._tag).toBe("ConfigError");
		expect(makeNetworkError("upstream 503")._tag).toBe("NetworkError");
		expect(makeValidationError("field X")._tag).toBe("ValidationError");
	});

	it("STATUS_MAP covers the exact criteria mappings", () => {
		expect(ERROR_STATUS.AuthError).toBe(401);
		expect(ERROR_STATUS.ValidationError).toBe(400);
		expect(ERROR_STATUS.DatabaseError).toBe(500);
		expect(ERROR_STATUS.NetworkError).toBe(502);
		expect(ERROR_STATUS.ConfigError).toBe(500);
		expect(ERROR_STATUS.GitError).toBe(422);
	});

	it("errorToResponse builds status+body for every category", () => {
		const errors: readonly ServerError[] = [
			makeAuthError("a"),
			makeValidationError("v"),
			makeDatabaseError("d"),
			makeNetworkError("n"),
			makeConfigError("c"),
			makeGitError("g"),
		];
		for (const e of errors) {
			const mapped = errorToResponse(e);
			expect(mapped.status).toBe(ERROR_STATUS[e._tag]);
			expect(mapped.body.tag).toBe(e._tag);
			expect(mapped.body.message).toBe(e.message);
		}
	});

	it("errorToLog yields parseable JSON with tag/message/stack/timestamp", () => {
		const inner = new Error("root cause: socket hangup");
		const log = errorToLog(makeNetworkError("fetch failed", inner));
		const parsed = JSON.parse(log) as Record<string, unknown>;
		expect(parsed.tag).toBe("NetworkError");
		expect(parsed.message).toBe("fetch failed");
		expect(String(parsed.stack)).toContain("socket hangup");
		expect(String(parsed.timestamp)).toMatch(/^\d{4}-\d{2}-\d{2}T/);
	});

	it("cause chains are collected depth-first", () => {
		const root = new Error("root");
		const mid: Error & { cause?: unknown } = new Error("mid");
		mid.cause = root;
		const chain = collectCauseChain(mid);
		expect(chain.some((c) => c.includes("mid"))).toBe(true);
		expect(chain.some((c) => c.includes("root"))).toBe(true);
	});

	it("classifyUnknown passes tagged errors through and wraps strangers", () => {
		const known = makeAuthError("keep-me");
		expect(classifyUnknown(known)._tag).toBe("AuthError");
		const rogue = new TypeError("unexpected");
		expect(classifyUnknown(rogue)._tag).toBe("NetworkError");
	});

	it("Effect.Match discriminates exhaustively on _tag", () => {
		const resolver = Match.type<ServerError>().pipe(
			Match.when({ _tag: "AuthError" }, () => 401),
			Match.when({ _tag: "ValidationError" }, () => 400),
			Match.when({ _tag: "DatabaseError" }, () => 500),
			Match.when({ _tag: "NetworkError" }, () => 502),
			Match.when({ _tag: "ConfigError" }, () => 500),
			Match.when({ _tag: "GitError" }, () => 422),
			Match.exhaustive,
		);
		expect(resolver(makeGitError("x"))).toBe(422);
		expect(resolver(makeAuthError("y"))).toBe(401);
	});

	it("effectClassify reroutes unknown failures into the taxonomy", async () => {
		const classified = await Effect.runPromise(
			Effect.flip(effectClassify(Effect.fail(new RangeError("oops")))),
		);
		expect(classified._tag).toBe("NetworkError");
		expect(classified.message).toBe("oops");
	});
});
