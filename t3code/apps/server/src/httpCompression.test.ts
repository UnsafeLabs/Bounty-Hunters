import { describe, expect, it } from "vitest";

// @effect-diagnostics nodeBuiltinImport:off
import { gzipSync } from "node:zlib";

import {
  compressBytes,
  decompressBytes,
  negotiateEncoding,
  parseCompressionLevel,
  shouldCompress,
} from "./httpCompression.ts";

describe("negotiateEncoding", () => {
  it("prefers brotli over gzip when both are accepted", () => {
    expect(negotiateEncoding("gzip, deflate, br")).toBe("br");
    expect(negotiateEncoding("br;q=0.5, gzip;q=0.9")).toBe("br");
  });

  it("falls back to gzip when brotli is absent", () => {
    expect(negotiateEncoding("gzip, deflate")).toBe("gzip");
    expect(negotiateEncoding("GZIP")).toBe("gzip");
  });

  it("respects q=0 and identity-only negotiation", () => {
    expect(negotiateEncoding("br;q=0, gzip")).toBe("gzip");
    expect(negotiateEncoding("br;q=0, gzip;q=0")).toBeUndefined();
    expect(negotiateEncoding("identity")).toBeUndefined();
    expect(negotiateEncoding("identity;q=1, br;q=0")).toBeUndefined();
  });

  it("handles wildcard accept-encoding", () => {
    expect(negotiateEncoding("*")).toBe("br");
    expect(negotiateEncoding("*;q=0")).toBeUndefined();
    expect(negotiateEncoding("gzip, *;q=0.5")).toBe("gzip");
  });

  it("returns undefined for empty or missing headers", () => {
    expect(negotiateEncoding(undefined)).toBeUndefined();
    expect(negotiateEncoding("")).toBeUndefined();
    expect(negotiateEncoding("   ")).toBeUndefined();
  });
});

describe("shouldCompress", () => {
  it("skips payloads at or below the 1KB threshold", () => {
    expect(shouldCompress("application/json", 1024)).toBe(false);
    expect(shouldCompress("application/json", 1025)).toBe(true);
    expect(shouldCompress("application/json", undefined)).toBe(false);
  });

  it("skips already-compressed images, fonts, and archives", () => {
    expect(shouldCompress("image/png", 4096)).toBe(false);
    expect(shouldCompress("image/jpeg", 4096)).toBe(false);
    expect(shouldCompress("font/woff2", 8192)).toBe(false);
    expect(shouldCompress("application/zip", 8192)).toBe(false);
    expect(shouldCompress("application/pdf", 8192)).toBe(false);
    expect(shouldCompress("image/webp;charset=binary", 4096)).toBe(false);
  });

  it("compresses text, json, svg, and unknown content types", () => {
    expect(shouldCompress("application/json", 4096)).toBe(true);
    expect(shouldCompress("text/html; charset=utf-8", 4096)).toBe(true);
    expect(shouldCompress("image/svg+xml", 4096)).toBe(true);
    expect(shouldCompress(undefined, 4096)).toBe(true);
  });
});

describe("parseCompressionLevel", () => {
  it("uses per-encoding defaults", () => {
    expect(parseCompressionLevel(undefined, "gzip")).toBe(6);
    expect(parseCompressionLevel(undefined, "br")).toBe(4);
    expect(parseCompressionLevel("  ", "gzip")).toBe(6);
  });

  it("clamps into range and falls back on invalid input", () => {
    expect(parseCompressionLevel("9", "gzip")).toBe(9);
    expect(parseCompressionLevel("42", "gzip")).toBe(9);
    expect(parseCompressionLevel("-3", "gzip")).toBe(0);
    expect(parseCompressionLevel("11", "br")).toBe(11);
    expect(parseCompressionLevel("99", "br")).toBe(11);
    expect(parseCompressionLevel("abc", "gzip")).toBe(6);
  });
});

describe("compressBytes / decompressBytes", () => {
  it("round-trips gzip and brotli payloads", () => {
    const payload = new TextEncoder().encode(JSON.stringify({ hello: "world".repeat(64) }));
    for (const encoding of ["gzip", "br"] as const) {
      const compressed = compressBytes(payload, encoding, 6);
      expect(compressed.length).toBeLessThan(payload.length);
      expect(new Uint8Array(decompressBytes(compressed, encoding))).toEqual(payload);
    }
  });

  it("accepts externally provided gzip bodies", () => {
    const payload = new TextEncoder().encode("x".repeat(2048));
    const compressed = gzipSync(payload);
    expect(new Uint8Array(decompressBytes(compressed, "gzip"))).toEqual(payload);
  });
});
