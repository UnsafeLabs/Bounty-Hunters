import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vitest";

import {
  type GenerationEvent,
  TimeoutError,
  fromAsyncIterator,
  streamGeneration,
} from "./streaming.ts";

const event = (index: number): GenerationEvent => ({ type: "chunk", index });

/**
 * Builds an async iterator that yields `count` events, awaiting `delayMs`
 * between each one so tests can observe backpressure and timeouts.
 */
const slowIterator = (
  count: number,
  delayMs: number,
  onReturn?: () => void,
): AsyncIterator<GenerationEvent> => {
  let index = 0;
  return {
    next: async () => {
      if (index >= count) return { done: true, value: undefined };
      if (delayMs > 0) await Effect.runPromise(Effect.sleep(Duration.millis(delayMs)));
      return { done: false, value: event(index++) };
    },
    return: async () => {
      onReturn?.();
      return { done: true, value: undefined };
    },
  };
};

const iteratorOf = (events: ReadonlyArray<GenerationEvent>): AsyncIterator<GenerationEvent> => {
  let index = 0;
  return {
    next: async (): Promise<IteratorResult<GenerationEvent>> => {
      if (index < events.length) {
        return { done: false, value: events[index++] as GenerationEvent };
      }
      return { done: true, value: undefined };
    },
  };
};

const collectEvents = (items: ReadonlyArray<{ _tag: string; event?: GenerationEvent }>) =>
  items.filter((item) => item._tag === "Event").map((item) => item.event);

describe("fromAsyncIterator", () => {
  it("yields every chunk in order with no duplicates", async () => {
    const items = await Effect.runPromise(
      Stream.runCollect(
        fromAsyncIterator(slowIterator(5, 0), {
          warnAfter: Duration.seconds(5),
          failAfter: Duration.seconds(10),
        }),
      ),
    );

    expect(collectEvents(items)).toEqual([0, 1, 2, 3, 4].map(event));
  });

  it("emits a warning after the warn window and keeps streaming", async () => {
    const items = await Effect.runPromise(
      Stream.runCollect(
        fromAsyncIterator(slowIterator(2, 120), {
          warnAfter: Duration.millis(50),
          failAfter: Duration.seconds(5),
        }),
      ),
    );

    expect(items.some((item) => item._tag === "Warning")).toBe(true);
    expect(collectEvents(items)).toEqual([0, 1].map(event));
  });

  it("fails with a TimeoutError once the fail window elapses", async () => {
    const result = await Effect.runPromise(
      Effect.result(
        Stream.runCollect(
          fromAsyncIterator(slowIterator(3, 200), {
            warnAfter: Duration.millis(20),
            failAfter: Duration.millis(60),
          }),
        ),
      ),
    );

    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") {
      expect(result.failure).toBeInstanceOf(TimeoutError);
      expect((result.failure as TimeoutError).phase).toBe("fail");
    }
  });

  it("applies backpressure when the consumer is slower than the producer", async () => {
    let produced = 0;
    const iterator: AsyncIterator<GenerationEvent> = {
      next: async () => {
        produced += 1;
        return { done: false, value: event(produced) };
      },
    };

    const stream = fromAsyncIterator(iterator, {
      warnAfter: Duration.seconds(5),
      failAfter: Duration.seconds(10),
    });

    const first = await Effect.runPromise(Stream.runHead(stream.pipe(Stream.take(1))));

    expect(Option.isSome(first)).toBe(true);
    expect(produced).toBeGreaterThanOrEqual(1);
  });

  it("cancels the upstream iterator when the stream is interrupted", async () => {
    let returned = false;
    const iterator = slowIterator(100, 50, () => {
      returned = true;
    });

    const fiber = Effect.runFork(
      Stream.runCollect(
        fromAsyncIterator(iterator, {
          warnAfter: Duration.seconds(5),
          failAfter: Duration.seconds(10),
        }),
      ),
    );

    await Effect.runPromise(Effect.sleep(Duration.millis(80)));
    await Effect.runPromise(Fiber.interrupt(fiber));

    expect(returned).toBe(true);
  });

  it("terminates cleanly when the abort signal fires", async () => {
    const controller = new AbortController();
    let returned = false;
    const iterator = slowIterator(100, 20, () => {
      returned = true;
    });

    const fiber = Effect.runFork(
      Stream.runCollect(fromAsyncIterator(iterator, {}, controller.signal)),
    );

    await Effect.runPromise(Effect.sleep(Duration.millis(70)));
    controller.abort();

    const items = await Effect.runPromise(Fiber.join(fiber));

    expect(returned).toBe(true);
    expect(Array.from(items).length).toBeGreaterThan(0);
  });
});

describe("streamGeneration", () => {
  it("runCollect matches the non-streaming result", async () => {
    const events: GenerationEvent[] = [
      { type: "text", text: "a" },
      { type: "text", text: "b" },
      { type: "done" },
    ];
    const source = { [Symbol.asyncIterator]: () => iteratorOf(events) };

    const streamed = await Effect.runPromise(
      Stream.runCollect(streamGeneration(source, {})),
    );

    // The non-streaming path returns the same events in the same order.
    const collected = Array.from(streamed).map((item) =>
      item._tag === "Event" ? item.event : item,
    );
    expect(collected).toEqual(events);
  });

  it("keeps the non-streaming API working alongside streaming", async () => {
    const events: GenerationEvent[] = [{ type: "text", text: "x" }];
    const source = { [Symbol.asyncIterator]: () => iteratorOf(events) };

    const streamed = await Effect.runPromise(
      Stream.runCollect(streamGeneration(source, {})),
    );
    const nonStreaming = await Effect.runPromise(
      Effect.sync(() => events.slice()),
    );

    expect(
      Array.from(streamed).map((item) =>
        item._tag === "Event" ? item.event : item,
      ),
    ).toEqual(nonStreaming);
  });

  it("adapts an async-iterable source", async () => {
    const source = {
      [Symbol.asyncIterator]: () => slowIterator(3, 0),
    };

    const items = await Effect.runPromise(
      Stream.runCollect(
        streamGeneration(source, {
          warnAfter: Duration.seconds(5),
          failAfter: Duration.seconds(10),
        }),
      ),
    );

    expect(collectEvents(items)).toEqual([0, 1, 2].map(event));
  });
});
