// Keyboard navigation helpers for the ChatView accessibility layer.
// Kept DOM-free so the navigation semantics can be unit tested without a
// renderer; the component only wires these results into refs and focus calls.

/** DOM events the timeline keyboard handler understands. */
export type TimelineNavigationKey =
  | "ArrowDown"
  | "ArrowUp"
  | "Home"
  | "End"
  | "Enter"
  | "Escape"
  | "Space";

/**
 * Roving-tabindex target for the message list: the row index that should
 * receive focus after the given key. Returns `null` when the key is not a
 * navigation key (Enter/Escape/Space are activation keys, not movement keys)
 * or when there are no rows to move between.
 */
export function resolveTimelineNavigationTarget(input: {
  rowCount: number;
  currentIndex: number | null;
  key: TimelineNavigationKey;
}): number | null {
  const { rowCount, currentIndex, key } = input;
  if (rowCount === 0) return null;
  switch (key) {
    case "ArrowDown":
      return currentIndex === null ? 0 : Math.min(currentIndex + 1, rowCount - 1);
    case "ArrowUp":
      return currentIndex === null ? rowCount - 1 : Math.max(currentIndex - 1, 0);
    case "Home":
      return 0;
    case "End":
      return rowCount - 1;
    default:
      return null;
  }
}

/**
 * Computes the roving tabindex for every rendered row. Only the active row
 * (or the first row when nothing is active yet) is tabbable; every other row
 * uses tabIndex -1 so Tab leaves the list in a single step.
 */
export function computeTimelineRovingTabIndexes(input: {
  rowCount: number;
  activeIndex: number | null;
}): number[] {
  const { rowCount, activeIndex } = input;
  const indexes: number[] = [];
  const focusedIndex =
    activeIndex !== null && activeIndex >= 0 && activeIndex < rowCount
      ? activeIndex
      : rowCount > 0
        ? 0
        : -1;
  for (let index = 0; index < rowCount; index += 1) {
    indexes[index] = index === focusedIndex ? 0 : -1;
  }
  return indexes;
}

/** Result of handling a timeline row keydown. */
export interface TimelineRowKeyResult {
  /** Next roving-tabindex focus target, or null when focus should not move. */
  nextFocusIndex: number | null;
  /** Row whose details should toggle (Enter on a message row). */
  toggleExpandRowIndex: number | null;
  /** Focus should return to the composer (Escape). */
  returnToComposer: boolean;
  /** preventDefault was appropriate (navigation/activation keys only). */
  preventDefault: boolean;
}

/**
 * Pure keydown resolver for timeline rows. Arrow/Home/End move the roving
 * focus, Enter toggles the focused row's details, Escape hands focus back to
 * the composer, Space (while a row is focused) scrolls the page container.
 */
export function resolveTimelineRowKey(input: {
  rowCount: number;
  currentIndex: number | null;
  eventKey: string;
}): TimelineRowKeyResult {
  const { rowCount, currentIndex, eventKey } = input;
  const noMove: TimelineRowKeyResult = {
    nextFocusIndex: null,
    toggleExpandRowIndex: null,
    returnToComposer: false,
    preventDefault: false,
  };
  if (rowCount === 0 && eventKey !== "Escape") {
    return noMove;
  }
  switch (eventKey) {
    case "ArrowDown":
    case "ArrowUp":
    case "Home":
    case "End": {
      const nextFocusIndex = resolveTimelineNavigationTarget({
        rowCount,
        currentIndex,
        key: eventKey,
      });
      return {
        ...noMove,
        nextFocusIndex,
        preventDefault: nextFocusIndex !== null,
      };
    }
    case "Enter":
      return {
        ...noMove,
        toggleExpandRowIndex: currentIndex !== null && rowCount > 0 ? currentIndex : null,
        preventDefault: currentIndex !== null,
      };
    case "Escape":
      return { ...noMove, returnToComposer: true, preventDefault: true };
    case " ":
      return { ...noMove, toggleExpandRowIndex: currentIndex, preventDefault: true };
    default:
      return noMove;
  }
}

/** Human-readable label for a timeline row, used for aria-label. */
export function describeTimelineRow(input: {
  kind: "message" | "work" | "proposed-plan" | "working";
  role?: "user" | "assistant" | "system" | undefined;
  index: number;
  rowCount: number;
}): string {
  const position = `Message ${input.index + 1} of ${input.rowCount}`;
  switch (input.kind) {
    case "message":
      return input.role === "user"
        ? `${position}: your message`
        : input.role === "assistant"
          ? `${position}: assistant message`
          : `${position}: system message`;
    case "work":
      return `${position}: work log`;
    case "proposed-plan":
      return `${position}: proposed plan`;
    case "working":
      return `${position}: working`;
  }
}
