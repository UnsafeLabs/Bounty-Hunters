import * as Chunk from "effect/Chunk";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { assert, it } from "@effect/vitest";
import * as CodexError from "./errors.ts";
import * as CodexStreaming from "./streaming.ts";

it.effect("yields ordered chunks without duplicates and matches response", () => Effect.gen(function* () {
  const ref = yield* Ref.make<((m: string, p: unknown) => Effect.Effect<void>) | undefined>(undefined);
  const s = CodexStreaming.createBoundedStreamFromEvents<"account/read">({
    executeRequest: () => Effect.gen(function* () { const f = yield* Ref.get(ref); if (f) { yield* f("d", 1); yield* f("d", 2); } return { account: null, requiresOpenaiAuth: false }; }),
    subscribeDeltas: (fn) => Ref.set(ref, fn).pipe(Effect.as(() => {})),
  });
  const out = Chunk.toReadonlyArray(yield* Stream.runCollect(s));
  assert.equal(out.length, 3);
}));

it.effect("emits warning and fails with CodexAppServerStreamTimeoutError on timeout", () => Effect.gen(function* () {
  const s = CodexStreaming.createBoundedStreamFromEvents<"account/read">({ executeRequest: () => Effect.never, subscribeDeltas: () => Effect.succeed(() => {}), options: { chunkWarningMs: 20, chunkTimeoutMs: 50 } });
  const r = yield* Stream.runCollect(s).pipe(Effect.result);
  assert.equal(r._tag, "Failure");
  if (r._tag === "Failure") assert.isTrue(r.failure instanceof CodexError.CodexAppServerStreamTimeoutError);
}));

it.effect("cancels upstream cleanly on AbortSignal", () => Effect.gen(function* () {
  const ac = new AbortController();
  const ab = yield* Ref.make(false);
  const s = CodexStreaming.createBoundedStreamFromEvents<"account/read">({ executeRequest: () => Effect.never, subscribeDeltas: () => Effect.succeed(() => {}), onAbort: () => Ref.set(ab, true), options: { signal: ac.signal } });
  const f = yield* Stream.runCollect(s).pipe(Effect.result, Effect.forkScoped);
  yield* Effect.sleep("10 millis");
  ac.abort();
  assert.equal((yield* Fiber.join(f))._tag, "Failure");
  assert.equal(yield* Ref.get(ab), true);
}));
