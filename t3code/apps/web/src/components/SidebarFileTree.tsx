import {
  DndContext,
  DragOverlay,
  type DragEndEvent,
  type DragStartEvent,
  PointerSensor,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import type { EnvironmentId } from "@t3tools/contracts";
import { useQuery } from "@tanstack/react-query";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  projectSearchEntriesQueryOptions,
  useMoveProjectEntriesMutation,
} from "~/lib/projectReactQuery";
import { cn } from "~/lib/utils";
import { useTheme } from "../hooks/useTheme";
import { VscodeEntryIcon } from "./chat/VscodeEntryIcon";
import {
  buildFileTree,
  buildUndoMoves,
  expandDraggedSelection,
  parentDirectoryOf,
  resolveMovePlan,
  type FileTreeMoveUndoStep,
  type FileTreeNode,
} from "./SidebarFileTree.logic";

const FILE_TREE_QUERY = "";
const FILE_TREE_LIMIT = 200;

interface UndoEntry {
  steps: FileTreeMoveUndoStep[];
}

const UndoStackLimit = 20;

interface SidebarFileTreeRowProps {
  node: FileTreeNode;
  depth: number;
  isSelected: boolean;
  isDropTarget: boolean;
  isDropValid: boolean;
  isDragging: boolean;
  expandedDirectories: ReadonlySet<string>;
  onToggleDirectory: (path: string) => void;
  onSelectEntry: (event: React.MouseEvent, path: string, kind: "file" | "directory") => void;
  themeForIcon: "light" | "dark";
}

const SidebarFileTreeRow = memo(function SidebarFileTreeRow(props: SidebarFileTreeRowProps) {
  const { node, depth, isSelected, isDropTarget, isDropValid, isDragging } = props;
  const rowClassName = cn(
    "group/tree-row relative flex h-6 w-full items-center gap-1 rounded-md pr-1 text-left text-xs",
    isSelected
      ? "bg-accent text-accent-foreground"
      : "text-foreground/80 hover:bg-accent/60 hover:text-foreground",
    isDragging && "opacity-40",
  );
  const indentStyle = { paddingLeft: `${4 + depth * 14}px` };

  if (node.kind === "directory") {
    const { setNodeRef, isOver } = useDroppable({
      id: `dir:${node.path}`,
      data: { kind: "directory", path: node.path },
    });
    const expanded = props.expandedDirectories.has(node.path);
    const showIndicator = isOver && isDropTarget;
    return (
      <div
        ref={setNodeRef}
        className={cn(rowClassName, showIndicator && isDropValid && "ring-1 ring-primary/70")}
        style={indentStyle}
        onClick={() => {
          props.onToggleDirectory(node.path);
        }}
        data-tree-row
      >
        {showIndicator && isDropValid ? (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-1 bottom-0 h-0.5 rounded-full bg-primary"
          />
        ) : null}
        <VscodeEntryIcon
          pathValue={node.path}
          kind="directory"
          theme={props.themeForIcon ?? "dark"}
          className="size-3.5"
        />
        <span className="truncate">{node.name || "Workspace"}</span>
        {expanded ? (
          <span aria-hidden="true" className="ml-auto text-[9px] text-muted-foreground/60">
            ▾
          </span>
        ) : null}
      </div>
    );
  }

  const { setNodeRef } = useDraggable({
    id: `file:${node.path}`,
    data: { kind: "file", path: node.path },
  });
  const { setNodeRef: setDropRef } = useDroppable({
    id: `file:${node.path}`,
    data: { kind: "file", path: node.path },
  });
  return (
    <div
      ref={(instance) => {
        setNodeRef(instance);
        setDropRef(instance);
      }}
      className={rowClassName}
      style={indentStyle}
      onClick={(event) => {
        props.onSelectEntry(event, node.path, "file");
      }}
      data-tree-row
      data-dragging={isDragging || undefined}
    >
      <VscodeEntryIcon
        pathValue={node.path}
        kind="file"
        theme={props.themeForIcon ?? "dark"}
        className="size-3.5"
      />
      <span className="truncate">{node.name}</span>
    </div>
  );
});

export const SidebarFileTree = memo(function SidebarFileTree(props: {
  environmentId: EnvironmentId;
  projectCwd: string;
}) {
  const { environmentId, projectCwd } = props;
  const { resolvedTheme } = useTheme();
  const entriesQuery = useQuery(
    projectSearchEntriesQueryOptions({
      environmentId,
      cwd: projectCwd,
      query: FILE_TREE_QUERY,
      limit: FILE_TREE_LIMIT,
      staleTime: 30_000,
    }),
  );
  const moveMutation = useMoveProjectEntriesMutation({
    environmentId,
    cwd: projectCwd,
  });
  const emptyEntries = useMemo(() => [], []);
  const entries = entriesQuery.data?.entries ?? emptyEntries;
  const fileTree = useMemo(() => buildFileTree(entries), [entries]);
  const [expandedDirectories, setExpandedDirectories] = useState<ReadonlySet<string>>(
    () => new Set<string>(),
  );
  const [selectedPaths, setSelectedPaths] = useState<ReadonlySet<string>>(() => new Set<string>());
  const selectionAnchorRef = useRef<string | null>(null);
  const undoStackRef = useRef<UndoEntry[]>([]);
  const [undoDepth, setUndoDepth] = useState(0);
  const [draggedPath, setDraggedPath] = useState<string | null>(null);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));

  useEffect(() => {
    setExpandedDirectories(new Set<string>());
    setSelectedPaths(new Set<string>());
    selectionAnchorRef.current = null;
    undoStackRef.current = [];
    setUndoDepth(0);
    setDraggedPath(null);
  }, [environmentId, projectCwd]);

  const handleToggleDirectory = useCallback((path: string) => {
    setExpandedDirectories((current) => {
      const next = new Set(current);
      if (next.has(path)) {
        next.delete(path);
      } else {
        next.add(path);
      }
      return next;
    });
  }, []);

  const handleSelectEntry = useCallback(
    (event: React.MouseEvent, path: string, kind: "file" | "directory") => {
      if (kind === "directory") return;
      const multiSelect = event.shiftKey || event.metaKey || event.ctrlKey;
      setSelectedPaths((current) => {
        if (!multiSelect) {
          selectionAnchorRef.current = path;
          return new Set(current.has(path) && current.size === 1 ? [] : [path]);
        }
        if (event.shiftKey && selectionAnchorRef.current) {
          const allFilePaths = entries.flatMap((entry) =>
            entry.kind === "file" ? [entry.path] : [],
          );
          const anchorIndex = allFilePaths.indexOf(selectionAnchorRef.current);
          const targetIndex = allFilePaths.indexOf(path);
          if (anchorIndex >= 0 && targetIndex >= 0) {
            const [start, end] =
              anchorIndex <= targetIndex ? [anchorIndex, targetIndex] : [targetIndex, anchorIndex];
            return new Set(allFilePaths.slice(start, end + 1));
          }
        }
        const next = new Set(current);
        if (next.has(path)) {
          next.delete(path);
        } else {
          next.add(path);
        }
        selectionAnchorRef.current = path;
        return next;
      });
    },
    [entries],
  );

  const performMoves = useCallback(
    (
      moves: ReadonlyArray<{ relativePath: string; targetDirectory: string }>,
      undoSteps: ReadonlyArray<FileTreeMoveUndoStep>,
    ) => {
      if (moves.length === 0) return;
      moveMutation.mutate(
        { moves: [...moves] },
        {
          onSuccess: () => {
            undoStackRef.current = [
              ...undoStackRef.current.slice(-(UndoStackLimit - 1)),
              { steps: [...undoSteps] },
            ];
            setUndoDepth(undoStackRef.current.length);
          },
        },
      );
    },
    [moveMutation],
  );

  const handleUndo = useCallback(() => {
    const entry = undoStackRef.current.pop();
    if (!entry) return;
    setUndoDepth(undoStackRef.current.length);
    performMoves(
      entry.steps.map((step) => ({
        relativePath: step.relativePath,
        targetDirectory: step.targetDirectory,
      })),
      [],
    );
  }, [performMoves]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "z") {
        const target = event.target;
        if (
          target instanceof HTMLElement &&
          (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)
        ) {
          return;
        }
        if (undoStackRef.current.length === 0) return;
        event.preventDefault();
        handleUndo();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [handleUndo]);

  const handleDragStart = useCallback((event: DragStartEvent) => {
    const data = event.active.data.current as { kind?: string; path?: string } | undefined;
    if (data?.kind === "file" && typeof data.path === "string") {
      setDraggedPath(data.path);
    }
  }, []);

  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      setDraggedPath(null);
      const data = event.over?.data.current as { kind?: string; path?: string } | undefined;
      if (data?.kind !== "directory" || typeof data.path !== "string") return;
      const dragData = event.active.data.current as { kind?: string; path?: string } | undefined;
      if (dragData?.kind !== "file" || typeof dragData.path !== "string") return;
      const draggedPaths = expandDraggedSelection({
        draggedPath: dragData.path,
        selectedPaths,
        multiSelectEnabled: true,
      });
      const { moves } = resolveMovePlan({
        draggedPaths,
        targetDirectory: data.path,
        isDragTargetEntry: false,
      });
      if (moves.length === 0) return;
      const originalParentByPath = new Map(
        moves.map((move) => [move.relativePath, parentDirectoryOf(move.relativePath)]),
      );
      performMoves(moves, buildUndoMoves(moves, originalParentByPath));
    },
    [selectedPaths, performMoves],
  );

  const activeFileLabel = useMemo(() => {
    if (!draggedPath) return null;
    const segments = draggedPath.split("/").filter(Boolean);
    return segments.pop() ?? draggedPath;
  }, [draggedPath]);

  if (entries.length === 0 && !entriesQuery.isLoading) {
    return null;
  }

  return (
    <div
      className="mx-3.5 my-0.5 flex min-w-0 translate-x-px flex-col gap-0.5 border-sidebar-border border-l px-1.5 py-0.5"
      data-sidebar="file-tree"
      data-testid="sidebar-file-tree"
    >
      <DndContext
        sensors={sensors}
        onDragStart={handleDragStart}
        onDragEnd={handleDragEnd}
        onDragCancel={() => setDraggedPath(null)}
      >
        {fileTree.map((node) => (
          <FileTreeBranch
            key={node.path}
            node={node}
            depth={0}
            expandedDirectories={expandedDirectories}
            selectedPaths={selectedPaths}
            draggedPath={draggedPath}
            onToggleDirectory={handleToggleDirectory}
            onSelectEntry={handleSelectEntry}
            themeForIcon={resolvedTheme}
          />
        ))}
        <DragOverlay dropAnimation={null}>
          {activeFileLabel ? (
            <div className="rounded-md bg-accent px-2 py-1 text-xs text-accent-foreground shadow-md">
              {activeFileLabel}
            </div>
          ) : null}
        </DragOverlay>
      </DndContext>
      {undoDepth > 0 ? (
        <button
          type="button"
          className="self-start px-2 text-[10px] text-muted-foreground/70 hover:text-foreground"
          onClick={handleUndo}
          data-testid="file-tree-undo"
        >
          Undo move
        </button>
      ) : null}
    </div>
  );
});

interface FileTreeBranchProps {
  node: FileTreeNode;
  depth: number;
  expandedDirectories: ReadonlySet<string>;
  selectedPaths: ReadonlySet<string>;
  draggedPath: string | null;
  onToggleDirectory: (path: string) => void;
  onSelectEntry: (event: React.MouseEvent, path: string, kind: "file" | "directory") => void;
  themeForIcon: "light" | "dark";
}

const FileTreeBranch = memo(function FileTreeBranch(props: FileTreeBranchProps) {
  const { node, depth } = props;
  const dropTargetDirectory = dropTargetDirectoryFor(node, props.draggedPath);
  const isDropTarget = dropTargetDirectory === node.path;
  const dropPlan = isDropTarget
    ? resolveMovePlan({
        draggedPaths: props.draggedPath ? [props.draggedPath] : [],
        targetDirectory: node.path,
        isDragTargetEntry: false,
      })
    : null;
  const row = (
    <SidebarFileTreeRow
      node={node}
      depth={depth}
      isSelected={props.selectedPaths.has(node.path)}
      isDropTarget={isDropTarget}
      isDropValid={dropPlan?.isValid ?? false}
      isDragging={props.draggedPath === node.path}
      expandedDirectories={props.expandedDirectories}
      onToggleDirectory={props.onToggleDirectory}
      onSelectEntry={props.onSelectEntry}
      themeForIcon={props.themeForIcon}
    />
  );
  const children =
    node.kind === "directory" && props.expandedDirectories.has(node.path)
      ? node.children.map((child) => (
          <FileTreeBranch
            key={child.path}
            node={child}
            depth={depth + 1}
            expandedDirectories={props.expandedDirectories}
            selectedPaths={props.selectedPaths}
            draggedPath={props.draggedPath}
            onToggleDirectory={props.onToggleDirectory}
            onSelectEntry={props.onSelectEntry}
            themeForIcon={props.themeForIcon}
          />
        ))
      : null;
  return (
    <>
      {row}
      {children}
    </>
  );
});

function dropTargetDirectoryFor(node: FileTreeNode, draggedPath: string | null): string | null {
  if (node.kind !== "directory") return null;
  return draggedPath === node.path ? null : node.path;
}
