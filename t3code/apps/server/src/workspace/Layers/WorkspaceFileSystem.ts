import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import type { ProjectMoveEntriesResult } from "@t3tools/contracts";

import {
  WorkspaceFileSystem,
  WorkspaceFileSystemError,
  type WorkspaceFileSystemShape,
} from "../Services/WorkspaceFileSystem.ts";
import { WorkspaceEntries } from "../Services/WorkspaceEntries.ts";
import { WorkspacePaths } from "../Services/WorkspacePaths.ts";
import { GitVcsDriver } from "../../vcs/GitVcsDriver.ts";
import { buildMoveDestinationPath } from "@t3tools/shared/path";

function fileNameOf(relativePath: string): string {
  const segments = relativePath.split("/").filter((segment) => segment.length > 0);
  return segments[segments.length - 1] ?? relativePath;
}

function joinWorkspacePath(targetDirectory: string, fileName: string): string {
  const trimmed = targetDirectory.replace(/^\/+|\/+$/g, "");
  return trimmed.length === 0 ? fileName : `${trimmed}/${fileName}`;
}

export const makeWorkspaceFileSystem = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const workspacePaths = yield* WorkspacePaths;
  const workspaceEntries = yield* WorkspaceEntries;
  const vcsDriver = yield* GitVcsDriver;

  const writeFile: WorkspaceFileSystemShape["writeFile"] = Effect.fn(
    "WorkspaceFileSystem.writeFile",
  )(function* (input) {
    const target = yield* workspacePaths.resolveRelativePathWithinRoot({
      workspaceRoot: input.cwd,
      relativePath: input.relativePath,
    });

    yield* fileSystem.makeDirectory(path.dirname(target.absolutePath), { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new WorkspaceFileSystemError({
            cwd: input.cwd,
            relativePath: input.relativePath,
            operation: "workspaceFileSystem.makeDirectory",
            detail: cause.message,
            cause,
          }),
      ),
    );
    yield* fileSystem.writeFileString(target.absolutePath, input.contents).pipe(
      Effect.mapError(
        (cause) =>
          new WorkspaceFileSystemError({
            cwd: input.cwd,
            relativePath: input.relativePath,
            operation: "workspaceFileSystem.writeFile",
            detail: cause.message,
            cause,
          }),
      ),
    );
    yield* workspaceEntries.invalidate(input.cwd);
    return { relativePath: target.relativePath };
  });

  const resolveTrackedPaths = Effect.fn("WorkspaceFileSystem.resolveTrackedPaths")(function* (
    cwd: string,
    relativePaths: ReadonlyArray<string>,
  ): Effect.fn.Return<ReadonlySet<string>> {
    const result = yield* vcsDriver
      .execute({
        operation: "WorkspaceFileSystem.lsFiles",
        cwd,
        args: ["ls-files", "--cached", "-z", "--", ...relativePaths],
        allowNonZeroExit: true,
      })
      .pipe(Effect.catch(() => Effect.succeed(null)));
    if (result === null || result.exitCode !== 0) {
      return new Set();
    }
    return new Set(
      result.stdout
        .split("\0")
        .map((value) => value.trim())
        .filter((value) => value.length > 0),
    );
  });

  const moveEntries: WorkspaceFileSystemShape["moveEntries"] = Effect.fn(
    "WorkspaceFileSystem.moveEntries",
  )(function* (input) {
    const moves = input.moves.filter(
      (move) =>
        buildMoveDestinationPath({
          relativePath: move.relativePath,
          targetDirectory: move.targetDirectory.trim(),
        }) !== null,
    );
    if (moves.length === 0) {
      return { movedEntries: [] };
    }
    const relativePaths = moves.map((move) => move.relativePath);
    const targets: Array<{
      directory: string;
      destinationPath: string;
      isDirectory: boolean;
    }> = [];
    const targetDirectories = new Set(moves.map((move) => move.targetDirectory.trim()));
    const directoryStats = new Map<string, boolean>();
    for (const targetDirectory of targetDirectories) {
      const resolved = yield* workspacePaths.resolveRelativePathWithinRoot({
        workspaceRoot: input.cwd,
        relativePath: targetDirectory,
      });
      const stat = yield* fileSystem
        .stat(resolved.absolutePath)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      directoryStats.set(targetDirectory, stat !== null && stat.type === "Directory");
    }
    for (const move of moves) {
      const targetDirectory = move.targetDirectory.trim();
      targets.push({
        directory: targetDirectory,
        destinationPath:
          buildMoveDestinationPath({
            relativePath: move.relativePath,
            targetDirectory,
          }) ?? joinWorkspacePath(targetDirectory, fileNameOf(move.relativePath)),
        isDirectory: directoryStats.get(targetDirectory) ?? false,
      });
    }

    const tracked = yield* resolveTrackedPaths(input.cwd, relativePaths);
    const movedEntries: Array<ProjectMoveEntriesResult["movedEntries"][number]> = [];
    for (const [index, move] of moves.entries()) {
      const source = yield* workspacePaths.resolveRelativePathWithinRoot({
        workspaceRoot: input.cwd,
        relativePath: move.relativePath,
      });
      const target = targets[index]!;
      const useGitMv = tracked.has(move.relativePath);
      if (useGitMv) {
        yield* fileSystem
          .makeDirectory(path.dirname(path.join(input.cwd, target.destinationPath)), {
            recursive: true,
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new WorkspaceFileSystemError({
                  cwd: input.cwd,
                  relativePath: move.relativePath,
                  operation: "WorkspaceFileSystem.moveEntries.gitMvMakeDirectory",
                  detail: cause.message,
                  cause,
                }),
            ),
          );
        yield* vcsDriver
          .execute({
            operation: "WorkspaceFileSystem.gitMv",
            cwd: input.cwd,
            args: ["mv", source.relativePath, target.destinationPath],
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new WorkspaceFileSystemError({
                  cwd: input.cwd,
                  relativePath: move.relativePath,
                  operation: "WorkspaceFileSystem.moveEntries.gitMv",
                  detail: cause.detail,
                  cause,
                }),
            ),
          );
      } else {
        const dest = path.join(input.cwd, target.destinationPath);
        yield* fileSystem.makeDirectory(path.dirname(dest), { recursive: true }).pipe(
          Effect.mapError(
            (cause) =>
              new WorkspaceFileSystemError({
                cwd: input.cwd,
                relativePath: move.relativePath,
                operation: "WorkspaceFileSystem.moveEntries.makeDirectory",
                detail: cause.message,
                cause,
              }),
          ),
        );
        yield* fileSystem.rename(source.absolutePath, dest).pipe(
          Effect.mapError(
            (cause) =>
              new WorkspaceFileSystemError({
                cwd: input.cwd,
                relativePath: move.relativePath,
                operation: "WorkspaceFileSystem.moveEntries.rename",
                detail: cause.message,
                cause,
              }),
          ),
        );
      }
      movedEntries.push({
        relativePath: move.relativePath,
        targetDirectory: move.targetDirectory,
        strategy: useGitMv ? ("git-mv" as const) : ("rename" as const),
      });
    }

    yield* workspaceEntries.invalidate(input.cwd);
    return { movedEntries };
  });

  return { writeFile, moveEntries } satisfies WorkspaceFileSystemShape;
});

export const WorkspaceFileSystemLive = Layer.effect(WorkspaceFileSystem, makeWorkspaceFileSystem);
