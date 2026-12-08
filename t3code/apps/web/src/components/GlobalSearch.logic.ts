import type { GitCommitSummary } from "@t3tools/contracts";
import type { ProjectEntry } from "@t3tools/contracts";
import type { Thread } from "../types";

export const GLOBAL_SEARCH_RESULT_LIMIT = 40;
export const GLOBAL_SEARCH_OPEN_SHORTCUT = "globalSearch.toggle";

export type GlobalSearchSource = "chat" | "files" | "git";

export interface GlobalSearchMatch {
  readonly id: string;
  readonly source: GlobalSearchSource;
  /** Leading label (thread title for chat, file path for files, subject for commits). */
  readonly title: string;
  /** Secondary context line (author + date for commits). */
  readonly description: string | null;
  /** Preview snippet with the matched term; highlight ranges are computed from it. */
  readonly preview: string;
  readonly highlightRanges: readonly HighlightRange[];
  readonly lineNumber: number | null;
  /** Navigation target: thread route for chat/file results, short sha for commits. */
  readonly threadId: string | null;
  readonly sha: string | null;
}

export interface GlobalSearchGroup {
  readonly source: GlobalSearchSource;
  readonly label: string;
  readonly count: number;
  readonly items: ReadonlyArray<GlobalSearchMatch>;
}

export type GlobalSearchRegexState =
  | { readonly status: "empty" }
  | { readonly status: "valid" }
  | { readonly status: "invalid"; readonly message: string };

export interface GlobalSearchMatcherOptions {
  readonly query: string;
  readonly regex: boolean;
  readonly caseSensitive: boolean;
}

type HighlightRange = { readonly start: number; readonly end: number };

export type GlobalSearchMatcher = (text: string) => readonly HighlightRange[];

export function resolveGlobalSearchMatcher(input: GlobalSearchMatcherOptions): {
  readonly matcher: GlobalSearchMatcher | null;
  readonly regexState: GlobalSearchRegexState;
} {
  const query = input.query.trim();
  if (query.length === 0) {
    return { matcher: null, regexState: { status: "empty" } };
  }

  const flags = input.caseSensitive ? "g" : "gi";
  if (input.regex) {
    try {
      const pattern = new RegExp(query, flags);
      return {
        matcher: (text) => toHighlightRanges(text.matchAll(pattern)),
        regexState: { status: "valid" },
      };
    } catch (error) {
      return {
        matcher: null,
        regexState: {
          status: "invalid",
          message: error instanceof Error ? error.message : "Invalid regular expression.",
        },
      };
    }
  }

  const escaped = escapeRegExp(query);
  const literalPattern = new RegExp(escaped, flags);
  return {
    matcher: (text) => toHighlightRanges(text.matchAll(literalPattern)),
    regexState: { status: "valid" },
  };
}

function toHighlightRanges(matches: IterableIterator<RegExpMatchArray>): readonly HighlightRange[] {
  const ranges: HighlightRange[] = [];
  for (const match of matches) {
    const matched = match[0];
    if (matched.length === 0) continue;
    const start = match.index ?? 0;
    ranges.push({ start, end: start + matched.length });
  }
  return ranges;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Zero-width matches (lookarounds) do not advance the lastIndex of a global
 * regex, so guard against infinite loops by skipping empty ranges.
 */
function normalizeMatchRanges(
  text: string,
  rawMatches: readonly HighlightRange[],
): HighlightRange[] {
  const ranges: HighlightRange[] = [];
  let lastEnd = -1;
  for (const match of rawMatches) {
    if (match.end <= match.start) continue;
    if (match.start < lastEnd) continue;
    ranges.push({ start: match.start, end: Math.min(match.end, text.length) });
    lastEnd = match.end;
  }
  return ranges;
}

export interface GlobalSearchSnippet {
  readonly text: string;
  readonly highlightRanges: readonly HighlightRange[];
}

const SNIPPET_RADIUS = 48;

export function buildSnippet(text: string, ranges: readonly HighlightRange[]): GlobalSearchSnippet {
  const first = ranges[0];
  if (!first || text.length <= SNIPPET_RADIUS * 2) {
    return { text, highlightRanges: ranges };
  }
  const windowStart = Math.max(0, first.start - SNIPPET_RADIUS);
  const windowEnd = Math.min(text.length, first.end + SNIPPET_RADIUS);
  const prefix = windowStart > 0 ? "…" : "";
  const suffix = windowEnd < text.length ? "…" : "";
  return {
    text: `${prefix}${text.slice(windowStart, windowEnd)}${suffix}`,
    highlightRanges: ranges
      .filter((range) => range.start >= windowStart && range.end <= windowEnd)
      .map((range) => ({
        start: range.start - windowStart + prefix.length,
        end: range.end - windowStart + prefix.length,
      })),
  };
}

export function searchChatMessages(input: {
  readonly threads: ReadonlyArray<Thread>;
  readonly matcher: GlobalSearchMatcher;
  readonly limit: number;
}): GlobalSearchMatch[] {
  const matches: GlobalSearchMatch[] = [];
  for (const thread of input.threads) {
    if (matches.length >= input.limit) break;
    for (const message of thread.messages) {
      if (matches.length >= input.limit) break;
      if (message.text.trim().length === 0) continue;
      const raw = input.matcher(message.text);
      if (raw.length === 0) continue;
      const snippet = buildSnippet(message.text, normalizeMatchRanges(message.text, raw));
      matches.push({
        id: `chat:${thread.id}:${message.id}`,
        source: "chat",
        title: thread.title,
        description: null,
        preview: snippet.text,
        highlightRanges: snippet.highlightRanges,
        lineNumber: null,
        threadId: thread.id,
        sha: null,
      });
    }
  }
  return matches;
}

export function searchFileEntries(input: {
  readonly entries: ReadonlyArray<ProjectEntry>;
  readonly matcher: GlobalSearchMatcher;
  readonly limit: number;
}): GlobalSearchMatch[] {
  const matches: GlobalSearchMatch[] = [];
  for (const entry of input.entries) {
    if (matches.length >= input.limit) break;
    if (entry.kind !== "file") continue;
    const raw = input.matcher(entry.path);
    if (raw.length === 0) continue;
    const ranges = normalizeMatchRanges(entry.path, raw);
    matches.push({
      id: `file:${entry.path}`,
      source: "files",
      title: entry.path,
      description: null,
      preview: entry.path,
      highlightRanges: ranges,
      lineNumber: null,
      threadId: null,
      sha: null,
    });
  }
  return matches;
}

export function searchFileContentLines(input: {
  readonly path: string;
  readonly contents: string;
  readonly matcher: GlobalSearchMatcher;
  readonly limit: number;
}): GlobalSearchMatch[] {
  const matches: GlobalSearchMatch[] = [];
  const lines = input.contents.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    if (matches.length >= input.limit) break;
    const line = lines[index] ?? "";
    if (line.trim().length === 0) continue;
    const raw = input.matcher(line);
    if (raw.length === 0) continue;
    const snippet = buildSnippet(line, normalizeMatchRanges(line, raw));
    matches.push({
      id: `file-line:${input.path}:${index + 1}`,
      source: "files",
      title: `${input.path}:${index + 1}`,
      description: null,
      preview: snippet.text,
      highlightRanges: snippet.highlightRanges,
      lineNumber: index + 1,
      threadId: null,
      sha: null,
    });
  }
  return matches;
}

export function searchGitCommits(input: {
  readonly commits: ReadonlyArray<GitCommitSummary>;
  readonly matcher: GlobalSearchMatcher;
  readonly limit: number;
}): GlobalSearchMatch[] {
  const matches: GlobalSearchMatch[] = [];
  for (const commit of input.commits) {
    if (matches.length >= input.limit) break;
    const subjectRaw = input.matcher(commit.subject);
    const authorRaw = input.matcher(commit.author);
    if (subjectRaw.length === 0 && authorRaw.length === 0) continue;
    const snippet = buildSnippet(commit.subject, normalizeMatchRanges(commit.subject, subjectRaw));
    const authorLabel = formatCommitAuthor(commit);
    matches.push({
      id: `git:${commit.sha}`,
      source: "git",
      title: commit.subject,
      description: authorLabel,
      preview: snippet.text,
      highlightRanges: snippet.highlightRanges,
      lineNumber: null,
      threadId: null,
      sha: commit.sha.slice(0, 7),
    });
  }
  return matches;
}

function formatCommitAuthor(commit: GitCommitSummary): string {
  const date = commit.authoredAt.split("T")[0] ?? commit.authoredAt;
  return `${commit.author} · ${date}`;
}

export function groupGlobalSearchMatches(
  matches: ReadonlyArray<GlobalSearchMatch>,
): GlobalSearchGroup[] {
  const order: readonly GlobalSearchSource[] = ["chat", "files", "git"];
  const labels: Record<GlobalSearchSource, string> = {
    chat: "Chat messages",
    files: "Files",
    git: "Git history",
  };
  return order
    .map((source) => {
      const items = matches.filter((match) => match.source === source);
      return { source, label: labels[source], count: items.length, items };
    })
    .filter((group) => group.count > 0);
}

export function countGlobalSearchMatches(groups: ReadonlyArray<GlobalSearchGroup>): number {
  return groups.reduce((total, group) => total + group.count, 0);
}

export function isGlobalSearchOpenShortcut(
  event: Pick<KeyboardEvent, "ctrlKey" | "metaKey" | "shiftKey" | "key" | "defaultPrevented">,
): boolean {
  if (event.defaultPrevented) return false;
  if (!event.shiftKey) return false;
  if (event.key.toLowerCase() !== "f") return false;
  return event.ctrlKey || event.metaKey;
}
