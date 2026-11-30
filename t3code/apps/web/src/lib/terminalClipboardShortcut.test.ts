import { describe, expect, it } from "vitest";

import { terminalClipboardShortcutAction } from "./terminalClipboardShortcut";

const LINUX = "Linux x86_64";
const MAC = "MacIntel";

function key(
  keyName: string,
  mods: Partial<{ type: string; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }>,
) {
  return {
    type: "keydown",
    key: keyName,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    ...mods,
  };
}

describe("terminalClipboardShortcutAction", () => {
  it("copies with Ctrl+Shift+C on Linux/Windows when text is selected", () => {
    const action = terminalClipboardShortcutAction(
      key("C", { ctrlKey: true, shiftKey: true }),
      true,
      LINUX,
    );
    expect(action).toBe("copy");
  });

  it("does not copy with Ctrl+Shift+C on Linux/Windows when nothing is selected", () => {
    const action = terminalClipboardShortcutAction(
      key("C", { ctrlKey: true, shiftKey: true }),
      false,
      LINUX,
    );
    expect(action).toBeNull();
  });

  it("copies with Cmd+C on macOS when text is selected", () => {
    const action = terminalClipboardShortcutAction(key("c", { metaKey: true }), true, MAC);
    expect(action).toBe("copy");
  });

  it("lets Cmd+C fall through to the terminal (SIGINT) on macOS with no selection", () => {
    const action = terminalClipboardShortcutAction(key("c", { metaKey: true }), false, MAC);
    expect(action).toBeNull();
  });

  it("pastes with Ctrl+Shift+V on Linux/Windows", () => {
    const action = terminalClipboardShortcutAction(
      key("V", { ctrlKey: true, shiftKey: true }),
      false,
      LINUX,
    );
    expect(action).toBe("paste");
  });

  it("pastes with Cmd+V on macOS", () => {
    const action = terminalClipboardShortcutAction(key("v", { metaKey: true }), false, MAC);
    expect(action).toBe("paste");
  });

  it("ignores plain Ctrl+C on Linux/Windows so SIGINT reaches the process", () => {
    const action = terminalClipboardShortcutAction(key("c", { ctrlKey: true }), true, LINUX);
    expect(action).toBeNull();
  });

  it("ignores non-keydown events", () => {
    const action = terminalClipboardShortcutAction(
      key("c", { type: "keypress", metaKey: true }),
      true,
      MAC,
    );
    expect(action).toBeNull();
  });
});