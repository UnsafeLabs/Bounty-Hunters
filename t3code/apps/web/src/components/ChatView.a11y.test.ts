import { describe, expect, it } from "vitest";

import {
  computeTimelineRovingTabIndexes,
  describeTimelineRow,
  resolveTimelineNavigationTarget,
  resolveTimelineRowKey,
} from "./ChatView.a11y";

describe("resolveTimelineNavigationTarget", () => {
  it("moves down one row and clamps at the last row", () => {
    expect(
      resolveTimelineNavigationTarget({ rowCount: 5, currentIndex: 1, key: "ArrowDown" }),
    ).toBe(2);
    expect(
      resolveTimelineNavigationTarget({ rowCount: 5, currentIndex: 4, key: "ArrowDown" }),
    ).toBe(4);
  });

  it("moves up one row and clamps at the first row", () => {
    expect(resolveTimelineNavigationTarget({ rowCount: 5, currentIndex: 3, key: "ArrowUp" })).toBe(
      2,
    );
    expect(resolveTimelineNavigationTarget({ rowCount: 5, currentIndex: 0, key: "ArrowUp" })).toBe(
      0,
    );
  });

  it("jumps to the ends with Home and End", () => {
    expect(resolveTimelineNavigationTarget({ rowCount: 5, currentIndex: 2, key: "Home" })).toBe(0);
    expect(resolveTimelineNavigationTarget({ rowCount: 5, currentIndex: 2, key: "End" })).toBe(4);
  });

  it("seeds ArrowDown at the first row and ArrowUp at the last when nothing is focused", () => {
    expect(
      resolveTimelineNavigationTarget({ rowCount: 5, currentIndex: null, key: "ArrowDown" }),
    ).toBe(0);
    expect(
      resolveTimelineNavigationTarget({ rowCount: 5, currentIndex: null, key: "ArrowUp" }),
    ).toBe(4);
  });

  it("returns null for activation keys and empty lists", () => {
    expect(
      resolveTimelineNavigationTarget({ rowCount: 5, currentIndex: 1, key: "Enter" }),
    ).toBeNull();
    expect(
      resolveTimelineNavigationTarget({ rowCount: 0, currentIndex: null, key: "ArrowDown" }),
    ).toBeNull();
  });
});

describe("computeTimelineRovingTabIndexes", () => {
  it("marks only the active row tabbable", () => {
    expect(computeTimelineRovingTabIndexes({ rowCount: 4, activeIndex: 2 })).toEqual([
      -1, -1, 0, -1,
    ]);
  });

  it("falls back to the first row when no row is active", () => {
    expect(computeTimelineRovingTabIndexes({ rowCount: 3, activeIndex: null })).toEqual([
      0, -1, -1,
    ]);
  });

  it("ignores out-of-range active indexes and empty lists", () => {
    expect(computeTimelineRovingTabIndexes({ rowCount: 2, activeIndex: 9 })).toEqual([0, -1]);
    expect(computeTimelineRovingTabIndexes({ rowCount: 0, activeIndex: 0 })).toEqual([]);
  });
});

describe("resolveTimelineRowKey", () => {
  it("moves focus with arrow keys and prevents default scrolling", () => {
    const result = resolveTimelineRowKey({ rowCount: 3, currentIndex: 0, eventKey: "ArrowDown" });
    expect(result).toEqual({
      nextFocusIndex: 1,
      toggleExpandRowIndex: null,
      returnToComposer: false,
      preventDefault: true,
    });
  });

  it("toggles details for the focused row on Enter", () => {
    const result = resolveTimelineRowKey({ rowCount: 3, currentIndex: 1, eventKey: "Enter" });
    expect(result.nextFocusIndex).toBeNull();
    expect(result.toggleExpandRowIndex).toBe(1);
    expect(result.preventDefault).toBe(true);
  });

  it("does not toggle without a focused row", () => {
    const result = resolveTimelineRowKey({ rowCount: 3, currentIndex: null, eventKey: "Enter" });
    expect(result.toggleExpandRowIndex).toBeNull();
    expect(result.preventDefault).toBe(false);
  });

  it("returns focus to the composer on Escape", () => {
    const result = resolveTimelineRowKey({ rowCount: 3, currentIndex: 2, eventKey: "Escape" });
    expect(result.returnToComposer).toBe(true);
    expect(result.nextFocusIndex).toBeNull();
    expect(result.preventDefault).toBe(true);
  });

  it("escapes to the composer even with an empty list", () => {
    const result = resolveTimelineRowKey({ rowCount: 0, currentIndex: null, eventKey: "Escape" });
    expect(result.returnToComposer).toBe(true);
  });

  it("leaves unhandled keys to the default behavior", () => {
    const result = resolveTimelineRowKey({ rowCount: 3, currentIndex: 1, eventKey: "a" });
    expect(result).toEqual({
      nextFocusIndex: null,
      toggleExpandRowIndex: null,
      returnToComposer: false,
      preventDefault: false,
    });
  });
});

describe("describeTimelineRow", () => {
  it("labels user and assistant messages with position context", () => {
    expect(describeTimelineRow({ kind: "message", role: "user", index: 3, rowCount: 10 })).toBe(
      "Message 4 of 10: your message",
    );
    expect(
      describeTimelineRow({ kind: "message", role: "assistant", index: 0, rowCount: 10 }),
    ).toBe("Message 1 of 10: assistant message");
  });

  it("labels work, plan, and working rows", () => {
    expect(describeTimelineRow({ kind: "work", index: 1, rowCount: 2 })).toBe(
      "Message 2 of 2: work log",
    );
    expect(describeTimelineRow({ kind: "proposed-plan", index: 1, rowCount: 2 })).toBe(
      "Message 2 of 2: proposed plan",
    );
    expect(describeTimelineRow({ kind: "working", index: 1, rowCount: 2 })).toBe(
      "Message 2 of 2: working",
    );
  });
});
