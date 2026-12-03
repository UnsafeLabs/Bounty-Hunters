import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import type { Done } from "effect/Cause";

export type AbortSignal = globalThis.AbortSignal;

export type GenerationEvent = {
  readonly type: string;
  readonly [key: string]: unknown;
};

export interface StreamTimeoutOptions {
  readonly warnAfter?: Duration.Input;
  readonly failAfter?: Duration.Input;
}

export const defaultStreamTimeoutOptions: Required<StreamTimeoutOptions> = {
  warnAfter: Duration.seconds(30),
  failAfter: Duration.seconds(120),
};

export class TimeoutError extends Error {
  readonly _tag = "TimeoutError";
  readonly phase: "warn" | "fail";
  readonly after: Duration.Duration;

  constructor(phase: "warn" | "fail", after: Duration.Duration) {
    super(
      `stream ${phase === "warn" ? "inactive" : "timed out"} after ${Duration.toMillis(after)}ms`,
    );
    this.name = "TimeoutError";
    this.phase = phase;
    this.after = after;
  }
}

export type StreamItem =
  | { readonly _tag: "Event"; readonly event: GenerationEvent }
  | { readonly _tag: "Warning"; readonly message: string };

const toDuration = (
  input: Duration.Input | undefined,
  fallback: Duration.Input,
): Duration.Duration => Duration.fromInputUnsafe(input ?? fallback);

/**
 * Convert an async iterator into a Stream, emitting a warning event after
 * `warnAfter` of inactivity and failing with a `TimeoutError` after
 * `failAfter`.
 *
 * Both deadlines are measured from the last real event, so a warning never
 * restarts the hard deadline. The upstream iterator is pulled by a scoped
 * pump fiber and handed to the consumer through a bounded queue, which keeps
 * a fast producer from outrunning a slow consumer.
 */
export const fromAsyncIterator = (
  iterator: AsyncIterator<GenerationEvent>,
  options: StreamTimeoutOptions = {},
  signal?: AbortSignal,
): Stream.Stream<StreamItem, TimeoutError> => {
  const warnAfter = toDuration(options.warnAfter, defaultStreamTimeoutOptions.warnAfter);
  const failAfter = toDuration(options.failAfter, defaultStreamTimeoutOptions.failAfter);

  return Stream.unwrap(
    Effect.gen(function* () {
      // Bounded so a fast producer cannot outrun the consumer: the pump
      // suspends on `offer` and the upstream iterator is only pulled when
      // there is room in the queue.
      const queue = yield* Queue.bounded<StreamItem, TimeoutError | Done>(16);

      // Timestamp of the last real event. `undefined` means "no event yet",
      // in which case the clock starts at stream construction.
      const lastEventAt = yield* Ref.make(yield* Clock.currentTimeMillis);
      const warned = yield* Ref.make(false);

      const closeUpstream = Effect.promise(() => Promise.resolve(iterator.return?.())).pipe(
        Effect.asVoid,
        Effect.orDie,
      );

      // Abort signal: when it fires we close the upstream iterator and end the
      // queue so the consumer drains what it already has and terminates
      // cleanly instead of hanging on a producer that will never resume.
      // The listener fires outside the Effect runtime, so it uses the unsafe
      // queue API instead of re-entering the runtime via `Effect.runPromise`
      // (which the `runEffectInsideEffect` lint flags).
      const onAbort = () => {
        void Promise.resolve(iterator.return?.()).catch(() => {});
        Queue.endUnsafe(queue);
      };
      if (signal) {
        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener("abort", onAbort, { once: true });
        }
      }

      yield* Effect.forkScoped(
        Effect.gen(function* () {
          while (true) {
            const next = yield* Effect.tryPromise({
              try: () => Promise.resolve(iterator.next()),
              catch: () => new TimeoutError("fail", failAfter),
            });
            if (next.done === true) {
              yield* Queue.end(queue);
              return;
            }
            yield* Ref.set(lastEventAt, yield* Clock.currentTimeMillis);
            yield* Queue.offer(queue, { _tag: "Event", event: next.value });
          }
        }).pipe(
          Effect.catchTag("TimeoutError", (error: TimeoutError) => Queue.fail(queue, error)),
          Effect.onInterrupt(() => closeUpstream),
        ),
      );

      // Watcher fiber: sleeps until the next deadline, then either emits a
      // single warning (soft) or fails the queue (hard). It re-reads the
      // last-event timestamp after every wake so a real event pushes both
      // deadlines forward.
      yield* Effect.forkScoped(
        Effect.gen(function* () {
          while (true) {
            const last = yield* Ref.get(lastEventAt);
            const now = yield* Clock.currentTimeMillis;
            const idle = now - last;
            const failAt = Duration.toMillis(failAfter);
            const warnAt = Duration.toMillis(warnAfter);

            if (idle >= failAt) {
              yield* Queue.fail(queue, new TimeoutError("fail", failAfter));
              return;
            }

            if (idle >= warnAt) {
              const alreadyWarned = yield* Ref.getAndSet(warned, true);
              if (!alreadyWarned) {
                yield* Queue.offer(queue, {
                  _tag: "Warning",
                  message: `stream inactive for ${warnAt}ms`,
                });
              }
              yield* Effect.sleep(Duration.millis(failAt - idle));
              continue;
            }

            yield* Effect.sleep(Duration.millis(warnAt - idle));
          }
        }).pipe(
          Effect.onInterrupt(() => closeUpstream),
          Effect.ensuring(Effect.sync(() => signal?.removeEventListener("abort", onAbort))),
        ),
      );

      return Stream.fromQueue(queue);
    }),
  );
};

export const streamGeneration = (
  source: { [Symbol.asyncIterator](): AsyncIterator<GenerationEvent> },
  options: StreamTimeoutOptions = {},
  signal?: AbortSignal,
): Stream.Stream<StreamItem, TimeoutError> =>
  fromAsyncIterator(source[Symbol.asyncIterator](), options, signal);
