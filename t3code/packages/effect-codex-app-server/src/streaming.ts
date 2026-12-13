import type * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import type * as Pull from "effect/Pull";
import * as Stream from "effect/Stream";

import * as CodexError from "./errors.ts";
import * as CodexProtocol from "./protocol.ts";
import * as CodexRpc from "./_generated/meta.gen.ts";

const DEFAULT_CAPACITY = 16;
const DEFAULT_CHUNK_WARNING_AFTER = "30 seconds" as const;
const DEFAULT_CHUNK_TIMEOUT_AFTER = "120 seconds" as const;

/**
 * A notification that is still being produced by the Codex App Server while a
 * client request is in flight, such as `item/agentMessage/delta` deltas for a
 * long-running turn.
 */
export interface CodexStreamChunk {
  readonly _tag: "Chunk";
  readonly method: string;
  readonly params: unknown;
}

/**
 * Emitted when no new chunk arrived for `silentForMillis`; the stream keeps
 * waiting until `chunkTimeoutAfter` elapses before failing.
 */
export interface CodexStreamTimeoutWarning {
  readonly _tag: "TimeoutWarning";
  readonly method: string;
  readonly silentForMillis: number;
}

/** The decoded response of the streaming request, emitted once the request completes. */
export interface CodexStreamCompleted<M> {
  readonly _tag: "Completed";
  readonly result: M;
}

export type CodexStreamEvent<M> =
  | CodexStreamChunk
  | CodexStreamTimeoutWarning
  | CodexStreamCompleted<M>;

export interface CodexStreamRequestOptions {
  /**
   * Maximum number of buffered chunk events between the producer and the
   * consumer. The producer suspends once the buffer is full, applying
   * backpressure to the Codex App Server output.
   */
  readonly capacity?: number;
  /** Emit a warning event after this much silence between chunks. Defaults to 30 seconds. */
  readonly chunkWarningAfter?: Duration.Input;
  /** Fail the stream after this much silence between chunks. Defaults to 120 seconds. */
  readonly chunkTimeoutAfter?: Duration.Input;
  /**
   * Restrict chunk events to these notification methods. Defaults to every
   * notification method ending in `/delta` or `/outputDelta`.
   */
  readonly notificationMethods?: ReadonlyArray<string>;
  /**
   * Aborts the generation mid-stream: interrupts the upstream request and
   * terminates the stream cleanly.
   */
  readonly signal?: AbortSignal;
}

export type CodexStreamNotificationListener = (
  notification: CodexProtocol.CodexAppServerIncomingNotification,
) => Effect.Effect<void, never>;

export interface CodexStreamTransport {
  readonly request: <M extends CodexRpc.ClientRequestMethod>(
    method: M,
    payload: CodexRpc.ClientRequestParamsByMethod[M],
  ) => Effect.Effect<CodexRpc.ClientRequestResponsesByMethod[M], CodexError.CodexAppServerError>;
  readonly addNotificationListener: (listener: CodexStreamNotificationListener) => void;
  readonly removeNotificationListener: (listener: CodexStreamNotificationListener) => void;
}

type PullOutcome<M> =
  | {
      readonly _tag: "Pull";
      readonly chunk: Arr.NonEmptyReadonlyArray<CodexStreamEvent<M>>;
    }
  | { readonly _tag: "Silence" };

type CodexStreamPull<M> = Pull.Pull<
  Arr.NonEmptyReadonlyArray<CodexStreamEvent<M>>,
  CodexError.CodexAppServerError
>;

const isDefaultStreamingMethod = (method: string): boolean =>
  method.endsWith("/delta") || method.endsWith("/outputDelta");

const awaitAbort = (signal: AbortSignal) =>
  Effect.callback<void>((resume) => {
    if (signal.aborted) {
      resume(Effect.void);
      return;
    }
    const onAbort = () => resume(Effect.void);
    signal.addEventListener("abort", onAbort, { once: true });
    return Effect.sync(() => {
      signal.removeEventListener("abort", onAbort);
    });
  });

const pullWithChunkTimeout = <M>(
  pull: Effect.Effect<
    Arr.NonEmptyReadonlyArray<CodexStreamEvent<M>>,
    CodexError.CodexAppServerError | Cause.Done<void>
  >,
  method: string,
  warningAfterMillis: number,
  timeoutAfterMillis: number,
): CodexStreamPull<M> => {
  let silentForMillis = 0;
  let warned = false;

  return Effect.gen(function* () {
    while (true) {
      const milestoneMillis = warned ? timeoutAfterMillis : warningAfterMillis;
      const remainingMillis = milestoneMillis - silentForMillis;
      if (remainingMillis <= 0) {
        return yield* new CodexError.CodexAppServerStreamTimeoutError({
          method,
          warningAfterMillis,
          timeoutAfterMillis,
          silentForMillis,
        });
      }

      const outcome = yield* Effect.raceFirst(
        Effect.map(pull, (chunk): PullOutcome<M> => ({ _tag: "Pull", chunk })),
        Effect.map(Effect.sleep(remainingMillis), (): PullOutcome<M> => ({ _tag: "Silence" })),
      );

      if (outcome._tag === "Pull") {
        silentForMillis = 0;
        warned = false;
        return outcome.chunk;
      }

      silentForMillis = milestoneMillis;
      if (!warned) {
        warned = true;
        return [
          {
            _tag: "TimeoutWarning",
            method,
            silentForMillis,
          },
        ];
      }
    }
  });
};

/**
 * Streams a Codex App Server client request as an `Effect.Stream` of decoded
 * chunk events, completing with the same response the non-streaming `request`
 * would return.
 *
 * Chunks are offered into a bounded queue, so a slow consumer suspends the
 * producer (backpressure). A per-chunk timeout emits a warning event after
 * `chunkWarningAfter` of silence and fails the stream with a
 * `CodexAppServerStreamTimeoutError` after `chunkTimeoutAfter` of silence. An
 * optional abort signal interrupts the upstream request and ends the stream
 * cleanly.
 */
export const streamRequest = <M extends CodexRpc.ClientRequestMethod>(
  transport: CodexStreamTransport,
  method: M,
  payload: CodexRpc.ClientRequestParamsByMethod[M],
  options: CodexStreamRequestOptions = {},
): Stream.Stream<
  CodexStreamEvent<CodexRpc.ClientRequestResponsesByMethod[M]>,
  CodexError.CodexAppServerError
> =>
  Stream.scoped(
    Stream.unwrap(
      Effect.gen(function* () {
        const capacity = options.capacity ?? DEFAULT_CAPACITY;
        const warningAfterMillis = Duration.toMillis(
          Duration.fromInputUnsafe(options.chunkWarningAfter ?? DEFAULT_CHUNK_WARNING_AFTER),
        );
        const timeoutAfterMillis = Duration.toMillis(
          Duration.fromInputUnsafe(options.chunkTimeoutAfter ?? DEFAULT_CHUNK_TIMEOUT_AFTER),
        );
        const configuredMethods = options.notificationMethods;
        const shouldEmitChunk = (notificationMethod: string): boolean =>
          configuredMethods
            ? configuredMethods.includes(notificationMethod)
            : isDefaultStreamingMethod(notificationMethod);

        const queue = yield* Queue.bounded<
          CodexStreamEvent<CodexRpc.ClientRequestResponsesByMethod[M]>,
          CodexError.CodexAppServerError | Cause.Done<void>
        >(capacity);

        const listener: CodexStreamNotificationListener = (notification) =>
          shouldEmitChunk(notification.method)
            ? Queue.offer(queue, {
                _tag: "Chunk",
                method: notification.method,
                params: notification.params,
              }).pipe(Effect.asVoid)
            : Effect.void;

        transport.addNotificationListener(listener);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => transport.removeNotificationListener(listener)),
        );

        const requestFiber = yield* transport.request(method, payload).pipe(
          Effect.matchEffect({
            onSuccess: (result) =>
              Queue.offer(queue, { _tag: "Completed", result }).pipe(
                Effect.andThen(Queue.end(queue)),
              ),
            onFailure: (error) => Queue.fail(queue, error).pipe(Effect.asVoid),
          }),
          Effect.onInterrupt(() => Queue.end(queue)),
          Effect.forkScoped,
        );

        if (options.signal) {
          const signal = options.signal;
          yield* Effect.forkScoped(
            awaitAbort(signal).pipe(
              Effect.andThen(Fiber.interrupt(requestFiber)),
              Effect.andThen(Queue.end(queue)),
            ),
          );
        }

        const pull = yield* Stream.toPull(Stream.fromQueue(queue));
        return Stream.fromPull(
          Effect.succeed(
            pullWithChunkTimeout(pull, method, warningAfterMillis, timeoutAfterMillis),
          ),
        );
      }),
    ),
  );
