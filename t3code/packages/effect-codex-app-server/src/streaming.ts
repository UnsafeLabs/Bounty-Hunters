import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as CodexError from "./errors.ts";
import type * as CodexRpc from "./_generated/meta.gen.ts";

export type CodexStreamChunk<M extends CodexRpc.ClientRequestMethod> =
  | { readonly type: "delta"; readonly sequence: number; readonly method: string; readonly payload: unknown }
  | { readonly type: "warning"; readonly elapsedMs: number; readonly message: string }
  | { readonly type: "result"; readonly sequence: number; readonly response: CodexRpc.ClientRequestResponsesByMethod[M] };

export interface CodexStreamRequestOptions {
  readonly bufferCapacity?: number;
  readonly chunkWarningMs?: number;
  readonly chunkTimeoutMs?: number;
  readonly signal?: AbortSignal;
}

export function createBoundedStreamFromEvents<M extends CodexRpc.ClientRequestMethod>(params: {
  readonly executeRequest: () => Effect.Effect<CodexRpc.ClientRequestResponsesByMethod[M], CodexError.CodexAppServerError>;
  readonly subscribeDeltas: (onDelta: (method: string, payload: unknown) => Effect.Effect<void>) => Effect.Effect<() => void>;
  readonly onAbort?: () => Effect.Effect<void>;
  readonly options?: CodexStreamRequestOptions;
}): Stream.Stream<CodexStreamChunk<M>, CodexError.CodexAppServerError> {
  const cap = params.options?.bufferCapacity ?? 16;
  const warnMs = params.options?.chunkWarningMs ?? 30_000;
  const maxMs = params.options?.chunkTimeoutMs ?? 120_000;
  const sig = params.options?.signal;
  return Stream.unwrapScoped(Effect.gen(function* () {
    const q = yield* Queue.bounded<{ readonly tag: "c"; readonly v: CodexStreamChunk<M> } | { readonly tag: "f"; readonly e: CodexError.CodexAppServerError } | { readonly tag: "end" }>(cap);
    let seq = 0, done = false;
    const fail = (e: CodexError.CodexAppServerError) => Effect.suspend(() => done ? Effect.void : ((done = true), Queue.offer(q, { tag: "f", e }).pipe(Effect.asVoid)));
    const unsub = yield* params.subscribeDeltas((method, payload) => Effect.suspend(() => done || sig?.aborted ? Effect.void : Queue.offer(q, { tag: "c", v: { type: "delta", sequence: seq++, method, payload } }).pipe(Effect.asVoid)));
    const abortFn = () => { if (!done) Effect.runFork(Effect.gen(function* () { if (params.onAbort) yield* params.onAbort().pipe(Effect.catch(() => Effect.void)); yield* fail(new CodexError.CodexAppServerTransportError({ detail: "Aborted" })); })); };
    if (sig) { if (sig.aborted) abortFn(); else sig.addEventListener("abort", abortFn, { once: true }); }
    const prod = yield* Effect.forkScoped(Effect.gen(function* () {
      const response = yield* params.executeRequest();
      if (done || sig?.aborted) return;
      yield* Queue.offer(q, { tag: "c", v: { type: "result", sequence: seq++, response } });
      done = true;
      yield* Queue.offer(q, { tag: "end" });
    }).pipe(Effect.catch(fail), Effect.ensuring(Effect.sync(() => { unsub(); sig?.removeEventListener("abort", abortFn); }))));
    yield* Scope.addFinalizer(yield* Effect.scope, Effect.gen(function* () { done = true; yield* Fiber.interrupt(prod); yield* Queue.shutdown(q); }));
    return Stream.repeatEffectOption(Effect.gen(function* () {
      if (sig?.aborted) return yield* Effect.fail(Option.some(new CodexError.CodexAppServerTransportError({ detail: "Aborted" })));
      const a1 = yield* Queue.take(q).pipe(Effect.timeoutOption(`${warnMs} millis`));
      const item = Option.isSome(a1) ? a1.value : yield* Effect.gen(function* () {
        yield* Queue.offer(q, { tag: "c", v: { type: "warning", elapsedMs: warnMs, message: `No chunk in ${warnMs}ms` } });
        const a2 = yield* Queue.take(q).pipe(Effect.timeoutOption(`${Math.max(1, maxMs - warnMs)} millis`));
        if (Option.isSome(a2)) return a2.value;
        const err = new CodexError.CodexAppServerStreamTimeoutError({ timeoutMs: maxMs, detail: `Timed out after ${maxMs}ms` });
        yield* fail(err);
        return { tag: "f" as const, e: err };
      });
      if (item.tag === "end") return yield* Effect.fail(Option.none());
      if (item.tag === "f") return yield* Effect.fail(Option.some(item.e));
      return item.v;
    }));
  }));
}
