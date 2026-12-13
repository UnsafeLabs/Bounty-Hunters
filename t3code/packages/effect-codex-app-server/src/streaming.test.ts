import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";

import * as CodexClient from "./client.ts";
import * as CodexError from "./errors.ts";
import * as CodexStreaming from "./streaming.ts";
import { makeInMemoryStdio } from "./_internal/stdio.ts";

const encodeUnknownJsonString = Schema.encodeUnknownSync(Schema.UnknownFromJsonString);

const encoder = new TextEncoder();

const encodeJsonl = (value: unknown) => encoder.encode(`${encodeUnknownJsonString(value)}\n`);

const decodeJson = Schema.decodeEffect(Schema.UnknownFromJsonString);

const accountResult = {
  account: {
    type: "chatgpt",
    email: "mock@example.com",
    planType: "plus",
  },
  requiresOpenaiAuth: false,
} as const;

const messageDelta = (delta: string) =>
  ({
    method: "item/agentMessage/delta",
    params: {
      delta,
      itemId: "item-1",
      threadId: "thread-1",
      turnId: "turn-1",
    },
  }) as const;

const eventDeltas = (events: ReadonlyArray<CodexStreaming.CodexStreamEvent<unknown>>) =>
  events.flatMap((event) =>
    event._tag === "Chunk" ? [(event.params as { readonly delta: string }).delta] : [],
  );

it.layer(NodeServices.layer)("effect-codex-app-server streaming", (it) => {
  it.effect("streams chunk events in order and completes with the non-streaming result", () =>
    Effect.gen(function* () {
      const { stdio, input, output } = yield* makeInMemoryStdio();
      const client = yield* CodexClient.make(stdio);

      const referenceFiber = yield* client.request("account/read", {}).pipe(Effect.forkScoped);
      assert.deepEqual(yield* decodeJson(yield* Queue.take(output)), {
        id: 1,
        method: "account/read",
        params: {},
      });
      yield* Queue.offer(input, encodeJsonl({ id: 1, result: accountResult }));
      assert.deepEqual(yield* Fiber.join(referenceFiber), accountResult);

      const collectedFiber = yield* client
        .streamRequest("account/read", {})
        .pipe(Stream.runCollect, Effect.forkScoped);

      const outgoing = (yield* decodeJson(yield* Queue.take(output))) as {
        readonly id: number;
        readonly method: string;
        readonly params: unknown;
      };

      yield* Queue.offer(input, encodeJsonl(messageDelta("Hello")));
      yield* Queue.offer(input, encodeJsonl(messageDelta(" from the mock peer.")));
      yield* Queue.offer(input, encodeJsonl({ method: "x/ignored", params: { ignored: true } }));
      yield* Queue.offer(input, encodeJsonl({ id: outgoing.id, result: accountResult }));

      const events = yield* Fiber.join(collectedFiber);

      assert.deepEqual(events, [
        { _tag: "Chunk", method: "item/agentMessage/delta", params: messageDelta("Hello").params },
        {
          _tag: "Chunk",
          method: "item/agentMessage/delta",
          params: messageDelta(" from the mock peer.").params,
        },
        { _tag: "Completed", result: accountResult },
      ]);
      assert.deepEqual(eventDeltas(events), ["Hello", " from the mock peer."]);
    }),
  );

  it.effect("restricts chunks to the configured notification methods", () =>
    Effect.gen(function* () {
      const { stdio, input, output } = yield* makeInMemoryStdio();
      const client = yield* CodexClient.make(stdio);

      const collectedFiber = yield* client
        .streamRequest("account/read", {}, { notificationMethods: ["item/plan/delta"] })
        .pipe(Stream.runCollect, Effect.forkScoped);

      const outgoing = (yield* decodeJson(yield* Queue.take(output))) as { readonly id: number };
      yield* Queue.offer(input, encodeJsonl(messageDelta("ignored")));
      yield* Queue.offer(
        input,
        encodeJsonl({
          method: "item/plan/delta",
          params: {
            delta: "planned",
            itemId: "item-2",
            threadId: "thread-1",
            turnId: "turn-1",
          },
        }),
      );
      yield* Queue.offer(input, encodeJsonl({ id: outgoing.id, result: accountResult }));

      const events = yield* Fiber.join(collectedFiber);
      assert.deepEqual(events, [
        {
          _tag: "Chunk",
          method: "item/plan/delta",
          params: {
            delta: "planned",
            itemId: "item-2",
            threadId: "thread-1",
            turnId: "turn-1",
          },
        },
        { _tag: "Completed", result: accountResult },
      ]);
    }),
  );

  it.effect("applies backpressure when the consumer is slower than the producer", () =>
    Effect.gen(function* () {
      const { stdio, input, output } = yield* makeInMemoryStdio();
      const client = yield* CodexClient.make(stdio);
      const markers = yield* Ref.make<Array<string>>([]);
      yield* client.handleUnknownServerNotification((method) =>
        Ref.update(markers, (current) => [...current, method]),
      );

      const processed = yield* Ref.make<Array<CodexStreaming.CodexStreamEvent<unknown>>>([]);
      const firstChunkProcessed = yield* Deferred.make<void>();
      const drainFiber = yield* client.streamRequest("account/read", {}, { capacity: 1 }).pipe(
        Stream.mapEffect((event) =>
          Effect.gen(function* () {
            yield* Ref.update(processed, (current) => [...current, event]);
            if ((yield* Ref.get(processed)).length === 1) {
              yield* Deferred.succeed(firstChunkProcessed, void 0);
              yield* Effect.sleep("10 minutes");
            }
          }),
        ),
        Stream.runDrain,
        Effect.forkScoped,
      );

      const outgoing = (yield* decodeJson(yield* Queue.take(output))) as { readonly id: number };

      yield* Queue.offer(input, encodeJsonl(messageDelta("one")));
      yield* Deferred.await(firstChunkProcessed);

      // The buffer (capacity 1) absorbs the second chunk while the consumer is
      // stalled, and the third chunk suspends the producer's read loop.
      yield* Queue.offer(input, encodeJsonl(messageDelta("two")));
      yield* Queue.offer(input, encodeJsonl(messageDelta("three")));
      yield* Queue.offer(input, encodeJsonl({ method: "x/marker" }));
      assert.deepEqual(yield* Ref.get(markers), []);

      yield* TestClock.adjust("10 minutes");
      yield* Queue.offer(input, encodeJsonl({ id: outgoing.id, result: accountResult }));
      yield* Fiber.join(drainFiber);

      assert.deepEqual(yield* Ref.get(markers), ["x/marker"]);
      const events = yield* Ref.get(processed);
      assert.deepEqual(eventDeltas(events), ["one", "two", "three"]);
      assert.deepEqual(events[events.length - 1], { _tag: "Completed", result: accountResult });
    }),
  );

  it.effect("warns after the per-chunk warning timeout and fails after the hard timeout", () =>
    Effect.gen(function* () {
      const { stdio } = yield* makeInMemoryStdio();
      const client = yield* CodexClient.make(stdio);

      const events = yield* Ref.make<Array<CodexStreaming.CodexStreamEvent<unknown>>>([]);
      const failure = yield* Deferred.make<CodexError.CodexAppServerError>();
      const drainFiber = yield* client
        .streamRequest(
          "account/read",
          {},
          {
            chunkWarningAfter: "2 seconds",
            chunkTimeoutAfter: "5 seconds",
          },
        )
        .pipe(
          Stream.tap((event) => Ref.update(events, (current) => [...current, event])),
          Stream.runDrain,
          Effect.catch((error) => Deferred.succeed(failure, error).pipe(Effect.asVoid)),
          Effect.forkScoped,
        );

      yield* TestClock.adjust("2 seconds");
      assert.deepEqual(yield* Ref.get(events), [
        { _tag: "TimeoutWarning", method: "account/read", silentForMillis: 2000 },
      ]);

      yield* TestClock.adjust("3 seconds");
      const error = yield* Deferred.await(failure);
      assert.instanceOf(error, CodexError.CodexAppServerStreamTimeoutError);
      assert.equal(error.method, "account/read");
      assert.equal(error.silentForMillis, 5000);
      yield* Fiber.join(drainFiber);
    }),
  );

  it.effect("continues after a warning when a new chunk arrives before the hard timeout", () =>
    Effect.gen(function* () {
      const { stdio, input, output } = yield* makeInMemoryStdio();
      const client = yield* CodexClient.make(stdio);

      const collectedFiber = yield* client
        .streamRequest(
          "account/read",
          {},
          {
            chunkWarningAfter: "2 seconds",
            chunkTimeoutAfter: "5 seconds",
          },
        )
        .pipe(Stream.runCollect, Effect.forkScoped);

      const outgoing = (yield* decodeJson(yield* Queue.take(output))) as { readonly id: number };
      yield* TestClock.adjust("2 seconds");
      yield* Queue.offer(input, encodeJsonl(messageDelta("recovered")));
      yield* Queue.offer(input, encodeJsonl({ id: outgoing.id, result: accountResult }));

      const events = yield* Fiber.join(collectedFiber);
      assert.deepEqual(events, [
        { _tag: "TimeoutWarning", method: "account/read", silentForMillis: 2000 },
        {
          _tag: "Chunk",
          method: "item/agentMessage/delta",
          params: messageDelta("recovered").params,
        },
        { _tag: "Completed", result: accountResult },
      ]);
    }),
  );

  it.effect("aborts mid-stream, cancels the upstream request, and terminates cleanly", () =>
    Effect.gen(function* () {
      const { stdio, input, output } = yield* makeInMemoryStdio();
      const client = yield* CodexClient.make(stdio);
      const controller = new AbortController();

      const events = yield* Ref.make<Array<CodexStreaming.CodexStreamEvent<unknown>>>([]);
      const firstChunk = yield* Deferred.make<void>();
      const drainFiber = yield* client
        .streamRequest("account/read", {}, { signal: controller.signal })
        .pipe(
          Stream.mapEffect((event) =>
            Ref.update(events, (current) => [...current, event]).pipe(
              Effect.andThen(Deferred.succeed(firstChunk, void 0).pipe(Effect.asVoid)),
            ),
          ),
          Stream.runDrain,
          Effect.forkScoped,
        );

      const outgoing = (yield* decodeJson(yield* Queue.take(output))) as { readonly id: number };
      yield* Queue.offer(input, encodeJsonl(messageDelta("one")));
      yield* Deferred.await(firstChunk);
      assert.equal((yield* Ref.get(events)).length, 1);

      controller.abort();
      yield* Fiber.join(drainFiber);

      // The stream ended with the single chunk and no Completed event.
      assert.deepEqual(yield* Ref.get(events), [
        { _tag: "Chunk", method: "item/agentMessage/delta", params: messageDelta("one").params },
      ]);

      // The upstream request was canceled, so a late response is ignored.
      yield* Queue.offer(input, encodeJsonl({ id: outgoing.id, result: accountResult }));
      assert.equal((yield* Ref.get(events)).length, 1);
    }),
  );

  it.effect("ends immediately when the abort signal is already aborted", () =>
    Effect.gen(function* () {
      const { stdio } = yield* makeInMemoryStdio();
      const client = yield* CodexClient.make(stdio);
      const controller = new AbortController();
      controller.abort();

      const events = yield* client
        .streamRequest("account/read", {}, { signal: controller.signal })
        .pipe(Stream.runCollect);

      assert.deepEqual(events, []);
    }),
  );

  it.effect(
    "streams turn/start deltas from a child process in order and matches the non-streaming result",
    () =>
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const path = yield* Path.Path;
        const command = ChildProcess.make(
          "bun",
          ["run", path.join(import.meta.dirname, "../test/fixtures/codex-app-server-mock-peer.ts")],
          {
            cwd: path.join(import.meta.dirname, ".."),
            shell: process.platform === "win32",
          },
        );
        const handle = yield* spawner.spawn(command);
        const scope = yield* Scope.make();
        const context = yield* Layer.buildWithScope(CodexClient.layerChildProcess(handle), scope);

        const turnParams = {
          threadId: "thread-1",
          input: [{ type: "text", text: "Write hello world." }],
        } as const;

        const streamed = yield* Effect.gen(function* () {
          const client = yield* CodexClient.CodexAppServerClient;
          const events = yield* client
            .streamRequest("turn/start", turnParams)
            .pipe(Stream.runCollect);
          const plain = yield* client.request("turn/start", turnParams);
          return { events, plain };
        }).pipe(Effect.provide(context), Effect.ensuring(Scope.close(scope, Exit.void)));

        assert.equal(streamed.events.length, 6);
        assert.deepEqual(eventDeltas(streamed.events), [
          "Mock",
          " server",
          " turn",
          " complete",
          "!",
        ]);
        const completedResults = streamed.events.flatMap((event) =>
          event._tag === "Completed" ? [event.result] : [],
        );
        assert.deepEqual(completedResults, [streamed.plain]);
      }),
  );
});
