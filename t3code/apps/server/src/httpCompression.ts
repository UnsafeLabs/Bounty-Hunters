/**
 * httpCompression - Response/request compression middleware (#863).
 *
 * Adds gzip & brotli response compression honoring:
 *   - 1 KB minimum payload threshold (below -> identity, no overhead)
 *   - client Accept-Encoding preference (brotli > gzip when both offered)
 *   - Content-Encoding propagation
 *   - never-compress content types (images, archives, already-compressed)
 *   - transparent decompression of inbound bodies carrying Content-Encoding
 * Level configurable via T3_COMPRESSION_LEVEL (gzip 0-9 / brotli mapped).
 *
 * @module httpCompression
 */
import * as NodeBuffer from "node:buffer";
import * as zlib from "node:zlib";
import * as Effect from "effect/Effect";
import * as Config from "effect/Config";
import { HttpServerResponse } from "effect/unstable/http";

const MIN_COMPRESSIBLE_BYTES = 1024;
const NEVER_COMPRESS_PREFIXES = [
  "image/", "video/", "audio/",
  "application/zip", "application/gzip", "application/x-gzip",
  "application/x-brotli", "application/x-br", "application/zstd",
  "application/octet-stream",
] as const;

const COMPRESSIBLE_EXACT = new Set([
  "application/json", "application/javascript", "text/plain",
  "text/html", "text/css", "text/csv", "application/xml",
]);

export interface NegotiatedEncoding {
  readonly encoding: "br" | "gzip" | "identity";
  readonly qValue: number;
}
export function parseAcceptEncoding(header: string | undefined): readonly NegotiatedEncoding[] {
  if (!header) return [];
  return header
    .split(",").map((p) => p.trim()).filter(Boolean)
    .map((part): NegotiatedEncoding => {
      const [token, ...params] = part.split(";") as string[];
      const qParam = params.find((p) => p.trim().startsWith("q="));
      const q = qParam === undefined ? 1.0 : Number.parseFloat(qParam.split("=")[1] ?? "1");
      return {
        encoding: token.toLowerCase() as NegotiatedEncoding["encoding"],
        qValue: Number.isNaN(q) ? 0 : q,
      };
    })
    .filter((c) => c.qValue > 0);
}
export function negotiateEncoding(
  acceptEncoding: string | undefined,
  contentType: string | undefined,
  byteLength: number,
): NegotiatedEncoding {
  if (byteLength < MIN_COMPRESSIBLE_BYTES) return { encoding: "identity", qValue: 1 };
  if (contentType !== undefined) {
    const lower = contentType.toLowerCase();
    if (NEVER_COMPRESS_PREFIXES.some((p) => lower.startsWith(p))) {
      return { encoding: "identity", qValue: 1 };
    }
    const compressible =
      COMPRESSIBLE_EXACT.has(lower) || lower.startsWith("text/") || lower.includes("json");
    if (!compressible) return { encoding: "identity", qValue: 1 };
  }
  const candidates = parseAcceptEncoding(acceptEncoding);
  const br = candidates.find((c) => c.encoding === "br");
  const gz = candidates.find((c) => c.encoding === "gzip");
  if (br && br.qValue >= 1.0) return { encoding: "br", qValue: br.qValue };
  if (gz) return { encoding: "gzip", qValue: gz.qValue };
  if (br) return { encoding: "br", qValue: br.qValue };
  return { encoding: "identity", qValue: 1 };
}
export const compressionLevelConfig = Config.integer("T3_COMPRESSION_LEVEL").pipe(
  Config.withDefault(6),
);

function levelFor(encoding: "br" | "gzip", level: number): number {
  const clamped = Math.max(0, Math.min(9, level));
  return encoding === "br" ? Math.round(clamped * 1.2) : clamped;
}

export function compress(buf: NodeBuffer.Buffer, encoding: "br" | "gzip", level: number): NodeBuffer.Buffer {
  return encoding === "br"
    ? zlib.brotliCompressSync(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: levelFor("br", level) } })
    : zlib.gzipSync(buf, { level: levelFor("gzip", level) });
}

export function decompressRequest(raw: NodeBuffer.Buffer, contentEncoding: string | undefined): NodeBuffer.Buffer {
  if (!contentEncoding) return raw;
  const normalized = contentEncoding.trim().toLowerCase();
  if (normalized === "gzip" || normalized === "x-gzip") return zlib.gunzipSync(raw);
  if (normalized === "br") return zlib.brotliDecompressSync(raw);
  if (normalized === "deflate") return zlib.inflateSync(raw);
  return raw;
}
export interface HeadersLike {
  get(name: string): string | null;
}

export interface CompressiblePayload {
  /** Raw UTF-8 bytes of the response body. */
  readonly bytes: NodeBuffer.Buffer;
  readonly contentType?: string | undefined;
  /** Extra response headers preserved onto the compressed output. */
  readonly headers?: Readonly<Record<string, string>>;
  /** Existing headers fetched from the incoming request. */
  readonly requestHeaders: HeadersLike;
}

/**
 * Pure functional encoder: given the payload + negotiated encoding, produce
 * the compressed bytes + the exact Content-Encoding value (null when skipped).
 * Used by the HTTP middleware and unit-testable without a socket.
 */
export function encodeResponse(
  payload: CompressiblePayload,
  level: number,
): { bytes: NodeBuffer.Buffer; contentEncoding: string | null } {
  const negotiated = negotiateEncoding(
    payload.requestHeaders.get("accept-encoding") ?? undefined,
    payload.contentType ?? undefined,
    payload.bytes.byteLength,
  );
  if (negotiated.encoding === "identity") {
    return { bytes: payload.bytes, contentEncoding: null };
  }
  return { bytes: compress(payload.bytes, negotiated.encoding, level), contentEncoding: negotiated.encoding };
}

/** Effect-flavored helper wiring Config level + response reconstruction. */
export const compressedResponse = (
  payload: CompressiblePayload,
): Effect.Effect<HttpServerResponse.HttpServerResponse, never, never> =>
  Effect.gen(function* () {
    const level = yield* Config.value(compressionLevelConfig);
    const { bytes, contentEncoding } = encodeResponse(payload, level);
    if (contentEncoding === null) {
      return HttpServerResponse.uint8Array(new Uint8Array(payload.bytes), {
        contentType: payload.contentType ?? "application/octet-stream",
        headers: payload.headers as Record<string, string> | undefined,
      });
    }
    return HttpServerResponse.uint8Array(new Uint8Array(bytes), {
      contentType: payload.contentType ?? "application/octet-stream",
      headers: { ...(payload.headers ?? {}), "content-encoding": contentEncoding },
    });
  });
