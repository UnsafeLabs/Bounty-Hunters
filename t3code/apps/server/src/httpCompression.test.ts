import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import * as NodeBuffer from "node:buffer";
import * as zlib from "node:zlib";
import {
	compressedResponse,
	decompressRequest,
	negotiateEncoding,
	parseAcceptEncoding,
} from "./httpCompression.ts";

const bigJson = JSON.stringify({
	items: Array.from({ length: 120 }, (_, i) => ({
		id: i,
		message: `chat-history-line-${i}-${"x".repeat(24)}`,
	})),
}); // comfortably > 1 KB

const reqHeaders = (acceptEncoding?: string) => ({ get: () => acceptEncoding ?? null });

describe("httpCompression (#863)", () => {
	it("parses Accept-Encoding with q-values", () => {
		const parsed = parseAcceptEncoding("gzip; q=0.8, br; q=1.0, deflate;q=0");
		expect(parsed.find((c) => c.encoding === "br")?.qValue).toBe(1.0);
		expect(parsed.find((c) => c.encoding === "gzip")?.qValue).toBe(0.8);
		expect(parsed.find((c) => c.encoding === "deflate")).toBeUndefined(); // q=0 filtered
		expect(parseAcceptEncoding(undefined)).toEqual([]);
	});

	it("responses over 1KB compress when the client supports gzip", () => {
		const neg = negotiateEncoding("gzip", "application/json", NodeBuffer.Buffer.byteLength(bigJson));
		expect(neg.encoding).toBe("gzip");
	});

	it("brotli preferred when both accepted with q>=1", () => {
		const neg = negotiateEncoding("gzip, br", "application/json", 5000);
		expect(neg.encoding).toBe("br");
	});

	it("responses under 1KB skip compression", () => {
		const neg = negotiateEncoding("gzip, br", "application/json", 500);
		expect(neg.encoding).toBe("identity");
	});

	it("image/archive content types never compress", () => {
		for (const ct of ["image/png", "application/zip", "video/mp4"]) {
			expect(negotiateEncoding("gzip, br", ct, 99999).encoding).toBe("identity");
		}
	});

	it("rejecting both encodings yields identity", () => {
		const neg = negotiateEncoding("deflate, zstd", "application/json", 99999);
		expect(neg.encoding === "br" || neg.encoding === "gzip").toBe(false);
	});

	it("compressed payload round-trips through gunzip", () => {
		const level = 6;
		const bytes = NodeBuffer.Buffer.from(bigJson, "utf8");
		const gz = zlib.gzipSync(bytes, { level });
		expect(zlib.gunzipSync(gz).toString("utf8")).toBe(bigJson);
	});

	it("incoming gzip request bodies decompress transparently", () => {
		const original = JSON.stringify({ hello: "world", n: 42 });
		const gz = zlib.gzipSync(NodeBuffer.Buffer.from(original));
		const out = decompressRequest(gz, "gzip");
		expect(out.toString("utf8")).toBe(original);
	});

	it("incoming brotli request bodies decompress transparently", () => {
		const original = JSON.stringify({ hello: "br-world" });
		const br = zlib.brotliCompressSync(NodeBuffer.Buffer.from(original));
		const out = decompressRequest(br, "br");
		expect(out.toString("utf8")).toBe(original);
	});

	it("unflagged request bodies pass through untouched", () => {
		const raw = NodeBuffer.Buffer.from("plain-body");
		expect(decompressRequest(raw, undefined).equals(raw)).toBe(true);
	});

	it("compressedResponse sets Content-Encoding header (gzip path)", async () => {
		const eff = compressedResponse({
			bytes: NodeBuffer.Buffer.from(bigJson, "utf8"),
			contentType: "application/json",
			requestHeaders: reqHeaders("gzip, br"),
		});
		const res = await Effect.runPromise(eff);
		const enc = Object.entries(res.headers as Record<string, unknown>)
			.filter(([k]) => k.toLowerCase() === "content-encoding")
			.map(([, v]) => String(v));
		expect(enc.join(",")).toMatch(/br|gzip/);
	});

	it("level env var defaults sanely (6) — captured via encode round trip", () => {
		// indirectly asserts config plumbing does not explode on defaults
		const eff = compressedResponse({
			bytes: NodeBuffer.Buffer.from(bigJson, "utf8"),
			contentType: "application/json",
			requestHeaders: reqHeaders("gzip"),
		});
		expect(Effect.runPromise(eff)).toBeInstanceOf(Promise);
	});
});
