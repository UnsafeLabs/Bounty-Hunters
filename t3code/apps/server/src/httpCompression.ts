// @effect-diagnostics nodeBuiltinImport:off
import {
  brotliCompressSync,
  brotliDecompressSync,
  constants as zlibConstants,
  gunzipSync,
  gzipSync,
} from "node:zlib";

import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import {
  Headers,
  HttpRouter,
  HttpServerError,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/unstable/http";

export type CompressionEncoding = "br" | "gzip";

export const COMPRESSION_LEVEL_ENV_VAR = "T3CODE_COMPRESSION_LEVEL";

export const COMPRESSION_MIN_BYTES = 1024;

const DEFAULT_GZIP_LEVEL = 6;
const DEFAULT_BROTLI_LEVEL = 4;

const CONTENT_TYPES_WITHOUT_COMPRESSION = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "font/woff",
  "font/woff2",
  "application/zip",
  "application/gzip",
  "application/x-gzip",
  "application/brotli",
  "application/pdf",
  "application/7z",
  "application/x-7z-compressed",
  "application/rar",
  "application/x-rar-compressed",
  "application/zstd",
  "application/wasm",
]);

interface AcceptEncodingEntry {
  readonly encoding: string;
  readonly quality: number;
}

const parseAcceptEncoding = (acceptEncoding: string): ReadonlyArray<AcceptEncodingEntry> =>
  acceptEncoding
    .split(",")
    .map((token) => token.trim())
    .filter((token) => token.length > 0)
    .map((token) => {
      const [encoding, ...parameters] = token.split(";");
      let quality = 1;
      for (const parameter of parameters) {
        const trimmed = parameter.trim();
        if (trimmed.startsWith("q=")) {
          const parsed = Number.parseFloat(trimmed.slice(2));
          if (Number.isFinite(parsed)) {
            quality = parsed;
          }
        }
      }
      return { encoding: (encoding ?? "").trim().toLowerCase(), quality };
    });

export const negotiateEncoding = (
  acceptEncoding: string | undefined,
): CompressionEncoding | undefined => {
  if (acceptEncoding === undefined || acceptEncoding.trim().length === 0) {
    return undefined;
  }
  const entries = parseAcceptEncoding(acceptEncoding);
  const supports = (encoding: CompressionEncoding) =>
    entries.some((entry) => entry.encoding === encoding && entry.quality > 0);
  const wildcard = entries.find((entry) => entry.encoding === "*");
  const identity = entries.find((entry) => entry.encoding === "identity");
  if (supports("br")) {
    return "br";
  }
  if (supports("gzip")) {
    return "gzip";
  }
  if (wildcard !== undefined && wildcard.quality > 0 && identity === undefined) {
    return "br";
  }
  return undefined;
};

export const shouldCompress = (
  contentType: string | undefined,
  contentLength: number | undefined,
  minBytes: number = COMPRESSION_MIN_BYTES,
): boolean => {
  if (contentLength === undefined || contentLength <= minBytes) {
    return false;
  }
  if (contentType === undefined) {
    return true;
  }
  const baseType = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (CONTENT_TYPES_WITHOUT_COMPRESSION.has(baseType)) {
    return false;
  }
  if (baseType.startsWith("image/") && baseType !== "image/svg+xml") {
    return false;
  }
  return true;
};

export const parseCompressionLevel = (
  raw: string | undefined,
  encoding: CompressionEncoding,
): number => {
  const defaultLevel = encoding === "br" ? DEFAULT_BROTLI_LEVEL : DEFAULT_GZIP_LEVEL;
  const maxLevel = encoding === "br" ? 11 : 9;
  if (raw === undefined || raw.trim().length === 0) {
    return defaultLevel;
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed)) {
    return defaultLevel;
  }
  return Math.min(Math.max(parsed, 0), maxLevel);
};

export const compressBytes = (
  bytes: Uint8Array,
  encoding: CompressionEncoding,
  level: number,
): Uint8Array => {
  if (encoding === "br") {
    return brotliCompressSync(Buffer.from(bytes), {
      params: { [zlibConstants.BROTLI_PARAM_QUALITY]: level },
    });
  }
  return gzipSync(Buffer.from(bytes), { level });
};

export const decompressBytes = (bytes: Uint8Array, encoding: CompressionEncoding): Uint8Array =>
  encoding === "br" ? brotliDecompressSync(Buffer.from(bytes)) : gunzipSync(Buffer.from(bytes));

const decompressRequestBody = (
  request: HttpServerRequest.HttpServerRequest,
): Effect.Effect<HttpServerRequest.HttpServerRequest, HttpServerError.HttpServerError> =>
  Effect.gen(function* () {
    const contentEncoding = request.headers["content-encoding"];
    if (contentEncoding !== "gzip" && contentEncoding !== "br") {
      return request;
    }
    const bytes = yield* Stream.mkUint8Array(request.stream);
    if (bytes.byteLength === 0) {
      return request;
    }
    const decompressed = decompressBytes(bytes, contentEncoding);
    const headers = Headers.set(
      Headers.remove(Headers.remove(request.headers, "content-encoding"), "content-length"),
      "content-length",
      decompressed.byteLength.toString(),
    );
    const url = new URL(request.originalUrl, "http://localhost").toString();
    const webRequest = new globalThis.Request(url, {
      method: request.method,
      headers,
      body: decompressed,
    });
    return HttpServerRequest.fromWeb(webRequest);
  });

const compressResponseBody = (
  response: HttpServerResponse.HttpServerResponse,
  encoding: CompressionEncoding,
): HttpServerResponse.HttpServerResponse => {
  if (response.body._tag === "Empty") {
    return response;
  }
  if (response.body._tag !== "Uint8Array") {
    return response;
  }
  const bytes = response.body.body;
  const contentType = response.body.contentType;
  if (!shouldCompress(contentType, bytes.byteLength)) {
    return response;
  }
  const level = parseCompressionLevel(process.env[COMPRESSION_LEVEL_ENV_VAR], encoding);
  const compressed = compressBytes(bytes, encoding, level);
  return HttpServerResponse.setHeaders(
    HttpServerResponse.uint8Array(compressed, {
      status: response.status,
      ...(response.statusText !== undefined ? { statusText: response.statusText } : {}),
      headers: response.headers,
      cookies: response.cookies,
      ...(contentType !== undefined ? { contentType } : {}),
    }),
    { "content-encoding": encoding },
  );
};

const httpCompressionMiddlewareImpl = <E, R>(
  httpApp: Effect.Effect<
    HttpServerResponse.HttpServerResponse,
    E,
    HttpServerRequest.HttpServerRequest | R
  >,
): Effect.Effect<
  HttpServerResponse.HttpServerResponse,
  HttpServerError.HttpServerError | E,
  HttpServerRequest.HttpServerRequest | R
> =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const encoding = negotiateEncoding(request.headers["accept-encoding"]);
    const decompressedRequest = yield* decompressRequestBody(request);
    const swapped =
      decompressedRequest === request
        ? httpApp
        : Effect.updateService(
            httpApp,
            HttpServerRequest.HttpServerRequest,
            () => decompressedRequest,
          );
    const response = yield* swapped;
    if (encoding === undefined) {
      return response;
    }
    return compressResponseBody(response, encoding);
  });

export const httpCompressionMiddleware = httpCompressionMiddlewareImpl;

export const httpCompressionLayer = HttpRouter.middleware(httpCompressionMiddleware).layer;
