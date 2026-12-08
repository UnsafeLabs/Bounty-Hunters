import { describe, expect, it } from "vitest";
import {
  buildMoveDestinationPath,
  isExplicitRelativePath,
  isUncPath,
  isWindowsAbsolutePath,
  isWindowsDrivePath,
} from "./path.ts";

describe("path helpers", () => {
  it("detects windows drive paths", () => {
    expect(isWindowsDrivePath("C:\\repo")).toBe(true);
    expect(isWindowsDrivePath("D:/repo")).toBe(true);
    expect(isWindowsDrivePath("/repo")).toBe(false);
  });

  it("detects UNC paths", () => {
    expect(isUncPath("\\\\server\\share\\repo")).toBe(true);
    expect(isUncPath("C:\\repo")).toBe(false);
  });

  it("detects windows absolute paths", () => {
    expect(isWindowsAbsolutePath("C:\\repo")).toBe(true);
    expect(isWindowsAbsolutePath("\\\\server\\share\\repo")).toBe(true);
    expect(isWindowsAbsolutePath("./repo")).toBe(false);
  });

  it("detects explicit relative paths", () => {
    expect(isExplicitRelativePath(".")).toBe(true);
    expect(isExplicitRelativePath("..")).toBe(true);
    expect(isExplicitRelativePath("./repo")).toBe(true);
    expect(isExplicitRelativePath("..\\repo")).toBe(true);
    expect(isExplicitRelativePath("~/repo")).toBe(false);
  });

  it("builds move destination paths", () => {
    expect(
      buildMoveDestinationPath({ relativePath: "src/notes.md", targetDirectory: "docs" }),
    ).toBe("docs/notes.md");
    expect(buildMoveDestinationPath({ relativePath: "notes.md", targetDirectory: "docs" })).toBe(
      "docs/notes.md",
    );
  });

  it("treats same-directory moves as no-ops", () => {
    expect(
      buildMoveDestinationPath({ relativePath: "src/notes.md", targetDirectory: "src" }),
    ).toBeNull();
    expect(buildMoveDestinationPath({ relativePath: "notes.md", targetDirectory: "" })).toBeNull();
  });
});
