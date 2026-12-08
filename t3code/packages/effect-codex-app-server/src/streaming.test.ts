import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";

import * as CodexClient from "./client.ts";
import * as CodexError from "./errors.ts";
import * as Streaming from "./streaming.ts";

const mockPeerPath = Effect.map(Effect.service(Path.Path), (path) =>
  path.join(import.meta.dirname, "../test/fixtures/codex-app-server-mock-peer.ts"),
);

const input = (text: string) => [{ type: "text" as const, text }];

it.layer(NodeServices.layer)("effect-codex-app-server streaming", (it) => {
  const withClient = <A, E, R>(
    use: (client: CodexClient.CodexAppServerClientShape) => Effect.Effect<A, E, R>,
    options: { env?: Record<string, string> } = {},
  ) =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const command = ChildProcess.make("bun", ["run", yield* mockPeerPath], {
        cwd: path.join(import.meta.dirname, ".."),
        shell: process.platform === "win32",
        ...(options.env ? { env: { ...process.env, ...options.env } } : {}),
      });
      const handle = yield* spawner.spawn(command);
      const scope = yield* Scope.make();
      const context = yield* Layer.buildWithScope(CodexClient.layerChildProcess(handle), scope);
      const client = Context.get(context, CodexClient.CodexAppServerClient);
      return yield* use(client).pipe(Effect.provide(context), Effect.ensuring(Scope.close(scope, Exit.void)));
    });

  it.effect("streams every delta in order exactly once", () =>
    withClient((client) =>
      Effect.gen(function* () {
        const text = "one two three four five six";
        const chunks = yield* Streaming.streamGeneration(client, {
          threadId: "thread-order",
          input: input(`complete:${text}`),
          bufferCapacity: 2,
        }).pipe(Stream.runCollect);

        const deltas = chunks.filter((chunk) => chunk._tag === "delta").map((chunk) => chunk.delta);
        assert.deepEqual(deltas, text.match(/\S+\s*/g));
        assert.equal(chunks.filter((chunk) => chunk._tag === "completed").length, 1);
        assert.equal(chunks.at(-1)?._tag, "completed");
        assert.equal(
          yield* Streaming.collectText(client, {
            threadId: "thread-order",
            input: input(`complete:${text}`),
          }),
          text,
        );
      }),
    ),
  );

  it.effect("collecting a stream matches the non-streaming turn result", () =>
    withClient((client) =>
      Effect.gen(function* () {
        const text = "the quick brown fox jumps over the lazy dog";
        const staticTurn = yield* client.request("turn/start", {
          threadId: "thread-static",
          input: input(`static:${text}`),
        });
        const staticText = staticTurn.turn.items
          .map((item) => (item.type === "agentMessage" ? item.text : ""))
          .join("");
        const streamed = yield* Streaming.collectText(client, {
          threadId: "thread-streamed",
          input: input(`complete:${text}`),
        });
        assert.equal(streamed, staticText);
        assert.equal(streamed, text);
      }),
    ),
  );

  it.effect("suspends the producer instead of dropping chunks when the consumer is slow", () =>
    TestClock.withLive(
      withClient(
        (client) =>
          Effect.gen(function* () {
            const text = "alpha beta gamma delta epsilon zeta eta theta";
            const deltas = yield* Ref.make<Array<string>>([]);
            yield* Streaming.streamGeneration(client, {
              threadId: "thread-slow",
              input: input(`slow:${text}`),
              bufferCapacity: 1,
            }).pipe(
              Stream.filter((chunk) => chunk._tag === "delta"),
              Stream.runForEach((chunk) =>
                Ref.update(deltas, (all) => [...all, chunk.delta]).pipe(
                  Effect.flatMap(() => Effect.sleep("12 millis")),
                ),
              ),
            );
            assert.deepEqual(yield* Ref.get(deltas), text.match(/\S+\s*/g));
          }),
        { env: { MOCK_CHUNK_DELAY_MS: "4" } },
      ),
    ),
  );

  it.effect("warns after 30 idle seconds and fails at 120", () =>
    withClient((client) =>
      Effect.gen(function* () {
        const firstDelta = yield* Deferred.make<void>();
        const warnings = yield* Ref.make<Array<number>>([]);
        const fiber = yield* Streaming.streamGeneration(client, {
          threadId: "thread-stall",
          input: input("stall:"),
          onWarning: (warning) => Ref.update(warnings, (all) => [...all, warning.idleMs]),
        }).pipe(
          Stream.tap((chunk) =>
            chunk._tag === "delta" ? Deferred.succeed(firstDelta, void 0).pipe(Effect.asVoid) : Effect.void,
          ),
          Stream.runCollect,
          Effect.forkScoped,
        );

        yield* Deferred.await(firstDelta);
        yield* TestClock.adjust("31 seconds");
        assert.deepEqual(yield* Ref.get(warnings), [30_000]);

        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* TestClock.adjust("90 seconds");
        const exit = yield* Fiber.join(fiber).pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(exit));
        if (Exit.isFailure(exit)) {
          const error = Cause.squash(exit.cause) as CodexError.CodexAppServerError;
          assert.equal(error._tag, "CodexAppServerStreamTimeoutError");
        }
      }),
    ),
  );

  it.effect("aborting interrupts the upstream turn and ends the stream cleanly", () =>
    TestClock.withLive(
      withClient(
        (client) =>
          Effect.gen(function* () {
            const firstDelta = yield* Deferred.make<void>();
            const completions = yield* Ref.make<Array<string>>([]);
            yield* client.handleServerNotification("turn/completed", (payload) =>
              Ref.update(completions, (all) => [...all, payload.turn.status]).pipe(Effect.asVoid),
            );

            const controller = new AbortController();
            const deltas = yield* Ref.make<Array<string>>([]);
            const fiber = yield* Streaming.streamGeneration(client, {
              threadId: "thread-abort",
              input: input("interruptible:one two three four five six seven eight nine ten"),
              abortSignal: controller.signal,
              bufferCapacity: 2,
            }).pipe(
              Stream.filter((chunk) => chunk._tag === "delta"),
              Stream.runForEach((chunk) =>
                Ref.update(deltas, (all) => [...all, chunk.delta]).pipe(
                  Effect.flatMap(() =>
                    chunk.delta.trim() === "one" ? Deferred.succeed(firstDelta, void 0).pipe(Effect.asVoid) : Effect.void,
                  ),
                ),
              ),
              Effect.forkScoped,
            );

            yield* Deferred.await(firstDelta);
            controller.abort();
            const exit = yield* Fiber.join(fiber).pipe(Effect.exit);
            assert.isTrue(Exit.isSuccess(exit));

            const received = yield* Ref.get(deltas);
            assert.isTrue(received.length >= 1 && received.length < 10);
            yield* Effect.sleep("200 millis");
            assert.include(yield* Ref.get(completions), "interrupted");
          }),
        { env: { MOCK_CHUNK_DELAY_MS: "120" } },
      ),
    ),
  );

  it.effect("fails the stream when the turn completes with a failure", () =>
    withClient((client) =>
      Effect.gen(function* () {
        const error = yield* Streaming.collectText(client, {
          threadId: "thread-fail",
          input: input("fail:"),
        }).pipe(Effect.flip);
        assert.equal(error._tag, "CodexAppServerRequestError");
        assert.include(error.message, "mock turn failure");
      }),
    ),
  );

  it.effect("rejects a warning window that is longer than the timeout", () =>
    withClient((client) =>
      Effect.gen(function* () {
        const exit = yield* Streaming.collectText(client, {
          threadId: "thread-bad-timeout",
          input: input("complete:hi"),
          chunkWarningAfter: "5 seconds",
          chunkTimeoutAfter: "2 seconds",
        }).pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(exit));
      }),
    ),
  );
});
