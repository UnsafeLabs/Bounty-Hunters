import { describe, expect, it, vi } from "vitest";
import { shouldShowUpdate } from "./logic";

describe("updater logic", () => {
  it("should show update if not skipped or deferred", () => {
    const store = { get: vi.fn().mockReturnValue(null) };
    expect(shouldShowUpdate({ version: "1.1.0" }, store)).toBe(true);
  });

  it("should not show update if version is skipped", () => {
    const store = { get: vi.fn().mockImplementation((key) => key === 'skippedVersion' ? '1.1.0' : null) };
    expect(shouldShowUpdate({ version: "1.1.0" }, store)).toBe(false);
  });

  it("should show update if a different version is skipped", () => {
    const store = { get: vi.fn().mockImplementation((key) => key === 'skippedVersion' ? '1.0.0' : null) };
    expect(shouldShowUpdate({ version: "1.1.0" }, store)).toBe(true);
  });

  it("should not show update if deferred", () => {
    const future = Date.now() + 10000;
    const store = { get: vi.fn().mockImplementation((key) => key === 'deferredUntil' ? future : null) };
    expect(shouldShowUpdate({ version: "1.1.0" }, store)).toBe(false);
  });

  it("should show update if deferral expired", () => {
    const past = Date.now() - 10000;
    const store = { get: vi.fn().mockImplementation((key) => key === 'deferredUntil' ? past : null) };
    expect(shouldShowUpdate({ version: "1.1.0" }, store)).toBe(true);
  });
});