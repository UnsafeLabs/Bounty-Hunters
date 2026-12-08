import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import type * as CodexSchema from "./_generated/schema.gen.ts";
import type { CodexAppServerClientShape } from "./client.ts";
import * as CodexError from "./errors.ts";

/**
 * Default time a stream may sit idle before a warning chunk is emitted.
 */
export const DEFAULT_CHUNK_WARNING_AFTER = "30 seconds" as const;

/**
 * Default total time a stream may sit idle before it fails.
 */
export const DEFAULT_CHUNK_TIMEOUT_AFTER = "120 seconds" as const;

/**
 * Default number of chunks buffered between the transport reader and the
 * consumer. Once the buffer is full the transport reader suspends, which is how
 * backpressure reaches the app-server process.
 */
export const DEFAULT_BUFFER_CAPACITY = 16 as const;

export interface CodexGenerationDeltaChunk {
  readonly _tag: "delta";
  readonly delta: string;
  readonly itemId: string;
  readonly turnId: string;
}

export interface CodexGenerationWarningChunk {
  readonly _tag: "warning";
  readonly message: string;
  readonly idleMs: number;
  readonly turnId: string;
}

export interface CodexGenerationCompletedChunk {
  readonly _tag: "completed";
  readonly turn: CodexSchema.V2TurnCompletedNotification["turn"];
  readonly turnId: string;
}

/**
 * Everything a generation stream can yield. A stream always ends with exactly
 * one `completed` chunk and never repeats a delta.
 */
export type CodexGenerationChunk =
  | CodexGenerationDeltaChunk
  | CodexGenerationWarningChunk
  | CodexGenerationCompletedChunk;

export interface CodexGenerationStreamOptions {
  readonly threadId: string;
  readonly input: CodexSchema.V2TurnStartParams["input"];
  /** Extra `turn/start` fields such as `model`, `cwd` or `effort`. */
  readonly turn?: Omit<CodexSchema.V2TurnStartParams, "threadId" | "input">;
  /** Aborting interrupts the upstream turn and ends the stream cleanly. */
  readonly abortSignal?: AbortSignal;
  readonly chunkWarningAfter?: Duration.Input;
  readonly chunkTimeoutAfter?: Duration.Input;
  readonly bufferCapacity?: number;
  readonly onWarning?: (warning: CodexGenerationWarningChunk) => Effect.Effect<void>;
}

type ChunkQueue = Queue.Queue<CodexGenerationChunk, Cause.Done<void>>;

const MAX_ORPHANS = 64;

const sinks = new WeakMap<CodexAppServerClientShape, Map<string, ChunkQueue>>();
const installedHandlers = new WeakSet<CodexAppServerClientShape>();
/**
 * Deltas can arrive between `turn/start` being sent and its response carrying
 * the turn id. They are parked here until the sink for that turn exists.
 */
const orphans = new WeakMap<CodexAppServerClientShape, Array<CodexGenerationDeltaChunk>>();

const sinksFor = (client: CodexAppServerClientShape): Map<string, ChunkQueue> => {
  const existing = sinks.get(client);
  if (existing) {
    return existing;
  }
  const created = new Map<string, ChunkQueue>();
  sinks.set(client, created);
  return created;
};

const route = (
  client: CodexAppServerClientShape,
  turnId: string,
  chunk: CodexGenerationChunk,
): Effect.Effect<void> => {
  const queue = sinksFor(client).get(turnId);
  if (!queue) {
    if (chunk._tag === "delta") {
      const parked = orphans.get(client) ?? [];
      parked.push(chunk);
      orphans.set(client, parked.slice(-MAX_ORPHANS));
    }
    return Effect.void;
  }
  if (chunk._tag === "completed") {
    return Queue.offer(queue, chunk).pipe(
      Effect.flatMap(() => Queue.end(queue)),
      Effect.asVoid,
    );
  }
  return Queue.offer(queue, chunk).pipe(Effect.asVoid);
};

/**
 * Delta and completion notifications are client wide, so each client installs a
 * single pair of handlers and dispatches to the per-turn queue.
 */
const ensureHandlers = (client: CodexAppServerClientShape): Effect.Effect<void> =>
  Effect.suspend(() => {
    if (installedHandlers.has(client)) {
      return Effect.void;
    }
    installedHandlers.add(client);
    return Effect.all(
      [
        client.handleServerNotification("item/agentMessage/delta", (payload) =>
          route(client, payload.turnId, {
            _tag: "delta",
            delta: payload.delta,
            itemId: payload.itemId,
            turnId: payload.turnId,
          }),
        ),
        client.handleServerNotification("turn/completed", (payload) =>
          route(client, payload.turn.id, {
            _tag: "completed",
            turn: payload.turn,
            turnId: payload.turn.id,
          }),
        ),
      ],
      { discard: true },
    );
  });

const abortListener = (
  client: CodexAppServerClientShape,
  options: CodexGenerationStreamOptions,
  turnId: string,
): Effect.Effect<void> =>
  Effect.callback<void>((resume) => {
    const signal = options.abortSignal;
    if (!signal) {
      return;
    }
    if (signal.aborted) {
      resume(Effect.void);
      return Effect.void;
    }
    const onAbort = () => resume(Effect.void);
    signal.addEventListener("abort", onAbort, { once: true });
    return Effect.sync(() => signal.removeEventListener("abort", onAbort));
  }).pipe(
    Effect.flatMap(() =>
      client
        .request("turn/interrupt", { threadId: options.threadId, turnId })
        .pipe(Effect.catch(() => Effect.void)),
    ),
  );

const failedTurnError = (turn: CodexSchema.V2TurnCompletedNotification["turn"]) =>
  CodexError.CodexAppServerRequestError.internalError(
    turn.error?.message ?? `Codex turn ${turn.id} failed`,
    turn.error ?? undefined,
  );

/**
 * Yields the raw deltas of one Codex turn as an `Effect.Stream`.
 *
 * The stream is bounded: when the consumer is slower than the producer the
 * queue fills up and the transport reader suspends instead of buffering an
 * unbounded amount of text in memory. A chunk timeout warns after
 * `chunkWarningAfter` without traffic and fails after `chunkTimeoutAfter`.
 */
export const streamGeneration = (
  client: CodexAppServerClientShape,
  options: CodexGenerationStreamOptions,
): Stream.Stream<CodexGenerationChunk, CodexError.CodexAppServerError> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const capacity = Math.max(1, options.bufferCapacity ?? DEFAULT_BUFFER_CAPACITY);
      const warnAfter = Duration.fromInputUnsafe(
        options.chunkWarningAfter ?? DEFAULT_CHUNK_WARNING_AFTER,
      );
      const timeoutAfter = Duration.fromInputUnsafe(
        options.chunkTimeoutAfter ?? DEFAULT_CHUNK_TIMEOUT_AFTER,
      );
      const warnMs = Duration.toMillis(warnAfter);
      const timeoutMs = Duration.toMillis(timeoutAfter);
      const hardWindowMs = Math.max(timeoutMs - warnMs, 0);

      if (timeoutMs <= 0) {
        throw new RangeError("chunkTimeoutAfter must be positive");
      }
      if (warnMs > timeoutMs) {
        throw new RangeError("chunkWarningAfter must not be longer than chunkTimeoutAfter");
      }

      yield* ensureHandlers(client);

      const queue = yield* Queue.bounded<CodexGenerationChunk, Cause.Done<void>>(capacity);
      const started = yield* client.request("turn/start", {
        ...options.turn,
        threadId: options.threadId,
        input: options.input,
      });
      const turnId = started.turn.id;
      const turnSinks = sinksFor(client);
      turnSinks.set(turnId, queue);

      const parked = orphans.get(client);
      if (parked) {
        for (const chunk of parked.filter((pending) => pending.turnId === turnId)) {
          yield* Queue.offer(queue, chunk);
        }
        orphans.set(
          client,
          parked.filter((pending) => pending.turnId !== turnId),
        );
      }

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          turnSinks.delete(turnId);
        }),
      );

      const warning = (): CodexGenerationWarningChunk => ({
        _tag: "warning",
        message: `No output from Codex turn ${turnId} for ${Duration.format(warnAfter)}; continuing to wait`,
        idleMs: warnMs,
        turnId,
      });

      const timeout = () =>
        new CodexError.CodexAppServerStreamTimeoutError({ turnId, idleMs: timeoutMs });

      const nextGap = (): Stream.Stream<CodexGenerationChunk, CodexError.CodexAppServerError> =>
        Stream.fromQueue(queue).pipe(
          Stream.timeoutOrElse({
            duration: warnAfter,
            orElse: () =>
              Stream.concat(
                Stream.make(warning()),
                Stream.concat(
                  Stream.fromQueue(queue).pipe(
                    Stream.timeoutOrElse({ duration: hardWindowMs, orElse: () => Stream.fail(timeout()) }),
                    Stream.take(1),
                  ),
                  Stream.suspend(nextGap),
                ),
              ),
          }),
        );

      const guarded = Stream.suspend(nextGap).pipe(
        Stream.takeUntil((chunk) => chunk._tag === "completed"),
        Stream.interruptWhen(abortListener(client, options, turnId)),
        Stream.mapEffect((chunk): Effect.Effect<CodexGenerationChunk, CodexError.CodexAppServerError> => {
          if (chunk._tag === "warning") {
            return options.onWarning ? options.onWarning(chunk).pipe(Effect.as(chunk)) : Effect.succeed(chunk);
          }
          if (chunk._tag === "completed" && chunk.turn.status === "failed") {
            return Effect.fail(failedTurnError(chunk.turn));
          }
          return Effect.succeed(chunk);
        }),
      );

      return guarded;
    }),
  );

/**
 * Runs a generation stream to completion and returns the concatenated text,
 * which equals what a non-streaming turn produces for the same input.
 */
export const collectText = (
  client: CodexAppServerClientShape,
  options: CodexGenerationStreamOptions,
): Effect.Effect<string, CodexError.CodexAppServerError> =>
  streamGeneration(client, options).pipe(
    Stream.filter((chunk): chunk is CodexGenerationDeltaChunk => chunk._tag === "delta"),
    Stream.map((chunk) => chunk.delta),
    Stream.runFold(() => "", (acc, delta) => acc + delta),
  );

