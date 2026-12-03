/**
 * Clean, canonical implementation of the Codex streaming wrapper.
 * Re-exports are assembled in index.ts. The logic here is the source of
 * truth; streaming.ts types are reused.
 */
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as Queue from "effect/Queue";
import * as Duration from "effect/Duration";
import type { Done } from "effect/Cause";
import {
  defaultStreamTimeoutOptions,
  TimeoutError,
  type GenerationEvent,
  type StreamItem,
  type StreamTimeoutOptions,
} from "./streaming.js";

const toDuration = (
  input: Duration.Input | undefined,
  fallback: Duration.Input,
): Duration.Duration => Duration.fromInputUnsafe(input ?? fallback);

/**
 * Bridge an async iterator into a Stream, emitting `Event` items and warning /
 * failing on inactivity.
 */
export const fromAsyncIterator = (
  iterator: AsyncIterator<GenerationEvent>,
  options: StreamTimeoutOptions = {},
): Stream.Stream<StreamItem, TimeoutError> => {
  const warnAfter = toDuration(options.warnAfter, defaultStreamTimeoutOptions.warnAfter);
  const failAfter = toDuration(options.failAfter, defaultStreamTimeoutOptions.failAfter);

  return Stream.unwrap(
    Effect.gen(function* () {
      const queue = yield* Queue.unbounded<StreamItem, TimeoutError | Done>();

      yield* Effect.promise(async () => {
        try {
          for (;;) {
            const next = await iterator.next();
            if (next.done === true) {
              Queue.endUnsafe(queue);
              return;
            }
            Queue.offerUnsafe(queue, { _tag: "Event", event: next.value });
          }
        } catch (error) {
          Queue.failCauseUnsafe(queue, { _tag: "Fail", error } as never);
        }
      }).pipe(
        Effect.onInterrupt(() =>
          Effect.promise(async () => {
            await iterator.return?.();
          }),
        ),
        Effect.forkScoped,
      );

      return Stream.fromQueue(queue).pipe(
        Stream.timeoutOrElse({
          duration: warnAfter,
          orElse: () =>
            Stream.succeed<StreamItem>({
              _tag: "Warning",
              message: `No generation event after ${Duration.format(warnAfter)}`,
            }),
        }),
        Stream.timeoutOrElse({
          duration: failAfter,
          orElse: () => Stream.fail(new TimeoutError("fail", failAfter)),
        }),
      );
    }),
  );
};

export const streamGeneration = (
  source: { [Symbol.asyncIterator](): AsyncIterator<GenerationEvent> },
  options: StreamTimeoutOptions = {},
): Stream.Stream<StreamItem, TimeoutError> =>
  fromAsyncIterator(source[Symbol.asyncIterator](), options);
