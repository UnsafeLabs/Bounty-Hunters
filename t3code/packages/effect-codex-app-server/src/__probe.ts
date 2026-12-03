import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { fromAsyncIterator, type GenerationEvent } from "./streaming.ts";

const event = (index: number): GenerationEvent => ({ type: "chunk", index });

const toJson = Schema.encodeSync(Schema.UnknownFromJsonString);

const slowIterator = (count: number, delayMs: number): AsyncIterator<GenerationEvent> => {
  let index = 0;
  return {
    next: async () => {
      if (index >= count) return { done: true, value: undefined };
      if (delayMs > 0) await Effect.runPromise(Effect.sleep(Duration.millis(delayMs)));
      return { done: false, value: event(index++) };
    },
  };
};

const run = <A, E>(label: string, effect: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    yield* Effect.log("START", label);
    const start = yield* Clock.currentTimeMillis;
    const exit = yield* Effect.exit(effect);
    const elapsed = (yield* Clock.currentTimeMillis) - start;
    if (exit._tag === "Success") {
      yield* Effect.log("OK", label, elapsed, "ms", toJson(exit.value));
    } else {
      yield* Effect.log("ERR", label, elapsed, "ms", String(exit.cause));
    }
  });

const program = Effect.gen(function* () {
  yield* run(
    "1-fast",
    Stream.runCollect(
      fromAsyncIterator(slowIterator(5, 0), {
        warnAfter: Duration.seconds(5),
        failAfter: Duration.seconds(10),
      }),
    ),
  );

  yield* run(
    "2-warn",
    Stream.runCollect(
      fromAsyncIterator(slowIterator(2, 120), {
        warnAfter: Duration.millis(50),
        failAfter: Duration.seconds(5),
      }),
    ),
  );

  yield* run(
    "3-fail",
    Stream.runCollect(
      fromAsyncIterator(slowIterator(3, 200), {
        warnAfter: Duration.millis(20),
        failAfter: Duration.millis(60),
      }),
    ),
  );

  yield* run(
    "4-head",
    Stream.runHead(
      fromAsyncIterator(slowIterator(100, 0), {
        warnAfter: Duration.seconds(5),
        failAfter: Duration.seconds(10),
      }).pipe(Stream.take(1)),
    ),
  );

  yield* Effect.log("DONE");
});

Effect.runPromise(program);
