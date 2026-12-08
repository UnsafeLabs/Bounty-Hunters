export function isWindowsDrivePath(value: string): boolean {
  return /^[a-zA-Z]:([/\\]|$)/.test(value);
}

export function isUncPath(value: string): boolean {
  return value.startsWith("\\\\");
}

export function isWindowsAbsolutePath(value: string): boolean {
  return isUncPath(value) || isWindowsDrivePath(value);
}

export function isExplicitRelativePath(value: string): boolean {
  return (
    value === "." ||
    value === ".." ||
    value.startsWith("./") ||
    value.startsWith("../") ||
    value.startsWith(".\\") ||
    value.startsWith("..\\")
  );
}

function normalizeSegments(value: string): string[] {
  return value.split("/").filter((segment) => segment.length > 0 && segment !== ".");
}

function joinPathSegments(base: string, value: string): string {
  const segments = [...normalizeSegments(base), ...normalizeSegments(value)];
  return segments.length === 0 ? "" : segments.join("/");
}

/**
 * Build the destination path of moving `relativePath` into `targetDirectory`.
 *
 * Returns null when the entry stays in place (already its own parent, the
 * target is the workspace root, or the name does not change).
 */
export function buildMoveDestinationPath(input: {
  relativePath: string;
  targetDirectory: string;
}): string | null {
  const parentDirectory = joinPathSegments(
    input.relativePath.split("/").slice(0, -1).join("/"),
    "",
  );
  const normalizedTarget = joinPathSegments(input.targetDirectory, "");
  if (parentDirectory === normalizedTarget) {
    return null;
  }
  const segments = input.relativePath.split("/").filter((segment) => segment.length > 0);
  const fileName = segments.length > 0 ? segments[segments.length - 1] : undefined;
  if (fileName === undefined) {
    return null;
  }
  const destination = joinPathSegments(normalizedTarget, fileName);
  return destination.length === 0 ? null : destination;
}
