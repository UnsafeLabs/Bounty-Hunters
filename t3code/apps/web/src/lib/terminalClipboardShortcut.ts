// Platform-appropriate clipboard keybindings for the thread terminal drawer.
//
// Copy:  Cmd+C        (macOS)        / Ctrl+Shift+C (Linux & Windows)
// Paste: Cmd+V        (macOS)        / Ctrl+Shift+V (Linux & Windows)
//
// Copy only fires when there is an active selection so that, with no selection,
// Ctrl+C (non-mac) / Cmd+C (mac) falls through to the terminal and is delivered
// to the foreground process as SIGINT.

export interface ClipboardKeyEventLike {
  type?: string;
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}

export type TerminalClipboardAction = "copy" | "paste";

function isMacPlatform(platform: string): boolean {
  return /mac|iphone|ipad|ipod/i.test(platform);
}

/**
 * Resolve whether a keydown event should be handled as a terminal clipboard
 * action for the given platform. Returns `null` when the event is not a
 * clipboard shortcut and should be handled normally by the terminal.
 */
export function terminalClipboardShortcutAction(
  event: ClipboardKeyEventLike,
  hasSelection: boolean,
  platform: string = navigator.platform,
): TerminalClipboardAction | null {
  if (event.type !== undefined && event.type !== "keydown") {
    return null;
  }

  const key = event.key.toLowerCase();
  const mac = isMacPlatform(platform);

  if (key === "c") {
    // macOS: Cmd+C copies only when text is selected.
    if (mac && event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
      return hasSelection ? "copy" : null;
    }
    // Linux/Windows: Ctrl+Shift+C copies only when text is selected.
    if (!mac && event.ctrlKey && event.shiftKey && !event.metaKey && !event.altKey) {
      return hasSelection ? "copy" : null;
    }
    return null;
  }

  if (key === "v") {
    // macOS: Cmd+V pastes.
    if (mac && event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
      return "paste";
    }
    // Linux/Windows: Ctrl+Shift+V pastes.
    if (!mac && event.ctrlKey && event.shiftKey && !event.metaKey && !event.altKey) {
      return "paste";
    }
    return null;
  }

  return null;
}