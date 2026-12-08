import type { ProjectEntry } from "@t3tools/contracts";

export interface FileTreeDirectoryNode {
  kind: "directory";
  name: string;
  path: string;
  children: FileTreeNode[];
}

export interface FileTreeFileNode {
  kind: "file";
  name: string;
  path: string;
}

export type FileTreeNode = FileTreeDirectoryNode | FileTreeFileNode;

export interface FileTreeMove {
  relativePath: string;
  targetDirectory: string;
}

export interface FileTreeMoveUndoStep {
  relativePath: string;
  targetDirectory: string;
}

const SORT_LOCALE_OPTIONS: Intl.CollatorOptions = { numeric: true, sensitivity: "base" };

function normalizeSegments(pathValue: string): string[] {
  return pathValue
    .replaceAll("\\", "/")
    .split("/")
    .filter((segment) => segment.length > 0);
}

export function parentDirectoryOf(pathValue: string): string {
  const segments = normalizeSegments(pathValue);
  segments.pop();
  const joined = segments.join("/");
  return pathValue.startsWith("/") && joined.length > 0 ? `/${joined}` : joined;
}

export function isDescendantPath(candidatePath: string, ancestorPath: string): boolean {
  if (ancestorPath.length === 0) return true;
  const prefix = `${ancestorPath}/`;
  return candidatePath.startsWith(prefix);
}

/**
 * Expand a dragged file to the full multi-selection: when the dragged entry is
 * part of the selection, all selected files move together; otherwise only the
 * dragged file moves.
 */
export function expandDraggedSelection(input: {
  draggedPath: string;
  selectedPaths: ReadonlySet<string>;
  multiSelectEnabled: boolean;
}): string[] {
  if (input.multiSelectEnabled && input.selectedPaths.has(input.draggedPath)) {
    return [...input.selectedPaths].toSorted();
  }
  return [input.draggedPath];
}

/**
 * Build the move plan for dragging entries onto a target directory.
 *
 * Drops onto the current parent, onto the dragged entry itself, and drops into
 * a descendant of the dragged entry are no-ops. The result also powers the
 * drop indicator: a target is valid when at least one move remains.
 */
export function resolveMovePlan(input: {
  draggedPaths: ReadonlyArray<string>;
  targetDirectory: string;
  isDragTargetEntry: boolean;
}): { moves: FileTreeMove[]; isValid: boolean } {
  const targetDirectory = input.targetDirectory.trim().replace(/\/+$/g, "");
  if (input.isDragTargetEntry) {
    return { moves: [], isValid: false };
  }
  const moves: FileTreeMove[] = [];
  for (const draggedPath of input.draggedPaths) {
    const currentParent = parentDirectoryOf(draggedPath);
    if (currentParent === targetDirectory) continue;
    if (isDescendantPath(targetDirectory, draggedPath)) continue;
    moves.push({ relativePath: draggedPath, targetDirectory });
  }
  return { moves, isValid: moves.length > 0 };
}

export function buildUndoMoves(
  moves: ReadonlyArray<FileTreeMove>,
  originalParentByPath: ReadonlyMap<string, string>,
): FileTreeMoveUndoStep[] {
  const undoSteps: FileTreeMoveUndoStep[] = [];
  for (const move of moves) {
    const name = normalizeSegments(move.relativePath).pop() ?? move.relativePath;
    const previousParent = originalParentByPath.get(move.relativePath);
    if (previousParent === undefined) continue;
    undoSteps.push({
      relativePath: `${move.targetDirectory}/${name}`,
      targetDirectory: previousParent,
    });
  }
  return undoSteps.toSorted((left, right) => left.relativePath.localeCompare(right.relativePath));
}

function linkChildDirectory(
  parentNode: MutableDirectoryNode,
  childPath: string,
  childNode: MutableDirectoryNode,
): void {
  if (!parentNode.directories.has(childPath)) {
    parentNode.directories.set(childPath, childNode);
  }
}

function compareByName(a: { name: string }, b: { name: string }): number {
  return a.name.localeCompare(b.name, undefined, SORT_LOCALE_OPTIONS);
}

/**
 * Normalize an optional parentPath so it matches the directory keys produced
 * by normalizeSegments ("" for the workspace root, "/weird/path" preserved).
 */
function normalizeParentPath(parentPath: string): string {
  const joined = normalizeSegments(parentPath).join("/");
  return parentPath.startsWith("/") && joined.length > 0 ? `/${joined}` : joined;
}

interface MutableDirectoryNode {
  name: string;
  path: string;
  directories: Map<string, MutableDirectoryNode>;
  files: FileTreeFileNode[];
}

function compactDirectoryNode(node: MutableDirectoryNode): FileTreeDirectoryNode {
  const children: FileTreeNode[] = [
    ...[...node.directories.values()].map(compactDirectoryNode),
    ...node.files,
  ].toSorted(compareByName);
  return { kind: "directory", name: node.name, path: node.path, children };
}

/**
 * Build a nested file tree from flat workspace entries. Entries without an
 * explicit parentPath are grouped by their directory prefix; orphaned entries
 * still render at their implied location.
 */
export function buildFileTree(entries: ReadonlyArray<ProjectEntry>): FileTreeNode[] {
  const directoryNodes = new Map<string, MutableDirectoryNode>();
  const ensureDirectory = (directoryPath: string): MutableDirectoryNode => {
    const existing = directoryNodes.get(directoryPath);
    if (existing) return existing;
    const segments = normalizeSegments(directoryPath);
    const name = segments.pop() ?? directoryPath;
    const node: MutableDirectoryNode = {
      name,
      path: directoryPath,
      directories: new Map(),
      files: [],
    };
    directoryNodes.set(directoryPath, node);
    if (segments.length > 0) {
      const parentNode = ensureDirectory(segments.join("/"));
      linkChildDirectory(parentNode, directoryPath, node);
    }
    return node;
  };

  for (const entry of entries) {
    const segments = normalizeSegments(entry.path);
    const name = segments.pop();
    if (!name) continue;
    const parentDirectory = normalizeParentPath(entry.parentPath ?? segments.join("/"));
    const parent = ensureDirectory(parentDirectory);
    if (entry.kind === "directory") {
      const childDirectory = ensureDirectory(entry.path);
      if (entry.path !== parentDirectory) {
        linkChildDirectory(parent, entry.path, childDirectory);
      }
      continue;
    }
    parent.files.push({ kind: "file", name, path: entry.path });
  }

  const rootNode = ensureDirectory("");
  for (const directoryNode of directoryNodes.values()) {
    if (directoryNode.path.length === 0) continue;
    if (directoryNode.path.includes("/")) continue;
    linkChildDirectory(rootNode, directoryNode.path, directoryNode);
  }
  return [compactDirectoryNode(rootNode)];
}

/**
 * Flatten a file tree into render rows so keyboard navigation and rendering
 * can iterate depth-first with depth metadata.
 */
export function flattenFileTree(
  nodes: ReadonlyArray<FileTreeNode>,
): Array<FileTreeNode & { depth: number }> {
  const rows: Array<FileTreeNode & { depth: number }> = [];
  const visit = (node: FileTreeNode, depth: number) => {
    rows.push({ ...node, depth });
    if (node.kind === "directory") {
      for (const child of node.children) {
        visit(child, depth + 1);
      }
    }
  };
  for (const node of nodes) {
    visit(node, 0);
  }
  return rows;
}
