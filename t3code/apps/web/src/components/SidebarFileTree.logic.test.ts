import { describe, expect, it } from "vitest";

import type { ProjectEntry } from "@t3tools/contracts";
import {
  buildFileTree,
  buildUndoMoves,
  expandDraggedSelection,
  flattenFileTree,
  parentDirectoryOf,
  resolveMovePlan,
} from "./SidebarFileTree.logic";

const entry = (path: string, kind: "file" | "directory" = "file"): ProjectEntry => ({
  path,
  kind,
  parentPath: parentDirectoryOf(path),
});

describe("parentDirectoryOf", () => {
  it("returns the parent directory of nested paths", () => {
    expect(parentDirectoryOf("src/components/App.tsx")).toBe("src/components");
    expect(parentDirectoryOf("notes.md")).toBe("");
    expect(parentDirectoryOf("/weird/path/path.txt")).toBe("/weird/path");
  });
});

describe("expandDraggedSelection", () => {
  it("moves only the dragged file when it is not selected", () => {
    expect(
      expandDraggedSelection({
        draggedPath: "src/a.md",
        selectedPaths: new Set(["src/b.md"]),
        multiSelectEnabled: true,
      }),
    ).toEqual(["src/a.md"]);
  });

  it("moves the full selection when the dragged file is part of it", () => {
    expect(
      expandDraggedSelection({
        draggedPath: "src/b.md",
        selectedPaths: new Set(["src/a.md", "src/b.md"]),
        multiSelectEnabled: true,
      }),
    ).toEqual(["src/a.md", "src/b.md"]);
  });

  it("ignores selection without multi-select", () => {
    expect(
      expandDraggedSelection({
        draggedPath: "src/b.md",
        selectedPaths: new Set(["src/a.md", "src/b.md"]),
        multiSelectEnabled: false,
      }),
    ).toEqual(["src/b.md"]);
  });
});

describe("resolveMovePlan", () => {
  it("plans a move into another directory", () => {
    expect(
      resolveMovePlan({
        draggedPaths: ["src/a.md"],
        targetDirectory: "docs",
        isDragTargetEntry: false,
      }),
    ).toEqual({ moves: [{ relativePath: "src/a.md", targetDirectory: "docs" }], isValid: true });
  });

  it("treats a drop onto the current parent as a no-op", () => {
    expect(
      resolveMovePlan({
        draggedPaths: ["src/a.md"],
        targetDirectory: "src",
        isDragTargetEntry: false,
      }),
    ).toEqual({ moves: [], isValid: false });
  });

  it("treats a drop onto the dragged entry itself as a no-op", () => {
    expect(
      resolveMovePlan({
        draggedPaths: ["src/a.md"],
        targetDirectory: "src/a.md",
        isDragTargetEntry: true,
      }),
    ).toEqual({ moves: [], isValid: false });
  });

  it("treats a drop into a descendant as a no-op", () => {
    expect(
      resolveMovePlan({
        draggedPaths: ["src"],
        targetDirectory: "src/nested",
        isDragTargetEntry: false,
      }),
    ).toEqual({ moves: [], isValid: false });
  });

  it("keeps only the valid entries of a multi-file drag", () => {
    expect(
      resolveMovePlan({
        draggedPaths: ["src/a.md", "src/b.md", "docs/c.md"],
        targetDirectory: "src",
        isDragTargetEntry: false,
      }),
    ).toEqual({
      moves: [{ relativePath: "docs/c.md", targetDirectory: "src" }],
      isValid: true,
    });
  });

  it("normalizes trailing separators in the target directory", () => {
    expect(
      resolveMovePlan({
        draggedPaths: ["src/a.md"],
        targetDirectory: "docs///",
        isDragTargetEntry: false,
      }),
    ).toEqual({ moves: [{ relativePath: "src/a.md", targetDirectory: "docs" }], isValid: true });
  });
});

describe("buildUndoMoves", () => {
  it("maps moves back to their previous directories", () => {
    expect(
      buildUndoMoves(
        [
          { relativePath: "src/a.md", targetDirectory: "docs" },
          { relativePath: "b.md", targetDirectory: "docs" },
        ],
        new Map([
          ["src/a.md", "src"],
          ["b.md", ""],
        ]),
      ),
    ).toStrictEqual([
      { relativePath: "docs/a.md", targetDirectory: "src" },
      { relativePath: "docs/b.md", targetDirectory: "" },
    ]);
  });
});

describe("buildFileTree", () => {
  it("nests files under their directories with sorted children", () => {
    const tree = buildFileTree([
      entry("src", "directory"),
      entry("src/a.ts"),
      entry("src/b.ts"),
      entry("src/components", "directory"),
      entry("src/components/App.tsx"),
      entry("README.md"),
    ]);
    expect(tree).toHaveLength(1);
    expect(tree[0]?.kind).toBe("directory");
    if (tree[0]?.kind !== "directory") throw new Error("expected root directory");
    const root = tree[0];
    expect(root.children.map((child) => child.name)).toEqual(["README.md", "src"]);
    const srcNode = root.children[1]!;
    if (srcNode.kind !== "directory") throw new Error("expected src directory");
    expect(srcNode.children.map((child) => child.name)).toEqual(["a.ts", "b.ts", "components"]);
  });

  it("accepts orphan entries without parentPath", () => {
    const tree = buildFileTree([{ path: "src/a.ts", kind: "file" }]);
    const rows = flattenFileTree(tree);
    expect(rows.map((row) => row.path)).toContain("src/a.ts");
  });
});

describe("flattenFileTree", () => {
  it("emits depth-first rows with depths", () => {
    const tree = buildFileTree([entry("src"), entry("src/a.ts"), entry("README.md")]);
    const rows = flattenFileTree(tree);
    const depthByPath = new Map(rows.map((row) => [row.path, row.depth]));
    expect(depthByPath.get("")).toBe(0);
    expect(depthByPath.get("README.md")).toBe(1);
    expect(depthByPath.get("src")).toBe(1);
    expect(depthByPath.get("src/a.ts")).toBe(2);
  });
});
