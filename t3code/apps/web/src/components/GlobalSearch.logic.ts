// Pure search logic for the global search overlay (issue #860).
//
// This module is intentionally free of React / DOM / network concerns so it can
// be unit tested in isolation (see GlobalSearch.logic.test.ts). The React
// component (GlobalSearch.tsx) is responsible for gathering the raw source
// records (chat messages, files, git commits) and for rendering the grouped,
// highlighted results produced here.

export type GlobalSearchSourceKind = "chat" | "file" | "git";

export interface GlobalSearchChatRecord {
  readonly kind: "chat";
  readonly id: string;
  readonly text: string;
  /** Thread title / context shown alongside the match. */
  readonly threadTitle: string;
}

export interface GlobalSearchFileRecord {
  readonly kind: "file";
  readonly id: string;
  readonly path: string;
  /** Full file contents; matched line-by-line. */
  readonly content: string;
}

export interface GlobalSearchGitRecord {
  readonly kind: "git";
  readonly id: string;
  readonly message: string;
  readonly author: string;
  readonly date: string;
}

export type GlobalSearchRecord =
  | GlobalSearchChatRecord
  | GlobalSearchFileRecord
  | GlobalSearchGitRecord;

export interface GlobalSearchOptions {
  readonly query: string;
  readonly useRegex: boolean;
  readonly caseSensitive: boolean;
}

export interface GlobalSearchResult {
  readonly source: GlobalSearchSourceKind;
  readonly id: string;
  /** Primary title (thread title, file path, or commit subject). */
  readonly title: string;
  /** Context line (e.g. "L12" for files, author/date for git). */
  readonly context: string;
  /** Preview snippet containing the match. */
  readonly snippet: string;
  /** Zero-based character offsets of matches within `snippet`. */
  readonly matchRanges: ReadonlyArray<readonly [number, number]>;
}

export interface GlobalSearchGroup {
  readonly source: GlobalSearchSourceKind;
  readonly label: string;
  readonly count: number;
  readonly results: ReadonlyArray<GlobalSearchResult>;
}

export const GLOBAL_SEARCH_SOURCE_LABELS: Readonly<
  Record<GlobalSearchSourceKind, string>
> = {
  chat: "Chat messages",
  file: "Files",
  git: "Git history",
};

const SOURCE_ORDER: ReadonlyArray<GlobalSearchSourceKind> = ["chat", "file", "git"];

/** Compile the user query into a RegExp, or return an error message. */
export function compileSearchPattern(
  options: GlobalSearchOptions,
): { readonly regex: RegExp } | { readonly error: string } {
  const { query, useRegex, caseSensitive } = options;
  if (query.length === 0) {
    return { error: "empty" };
  }
  const source = useRegex ? query : escapeRegExp(query);
  try {
    return {
      regex: new RegExp(source, caseSensitive ? "g" : "gi"),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { error: `Invalid regex: ${message}` };
  }
}

export function escapeRegExp(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Build a preview snippet centered on the first match, with match ranges. */
export function buildSnippet(
  text: string,
  regex: RegExp,
  contextRadius = 40,
): { snippet: string; matchRanges: Array<readonly [number, number]> } {
  const match = regex.exec(text);
  if (!match) {
    return { snippet: truncate(text, contextRadius * 2), matchRanges: [] };
  }
  const matchStart = match.index;
  const matchEnd = matchStart + match[0].length;
  const snippetStart = Math.max(0, matchStart - contextRadius);
  const snippetEnd = Math.min(text.length, matchEnd + contextRadius);
  const prefix = snippetStart > 0 ? "…" : "";
  const suffix = snippetEnd < text.length ? "…" : "";
  const snippet = `${prefix}${text.slice(snippetStart, snippetEnd)}${suffix}`;
  const offset = prefix.length + snippetStart;
  const matchRanges: Array<readonly [number, number]> = [
    [matchStart - snippetStart + prefix.length, matchEnd - snippetStart + prefix.length],
  ];
  void offset;
  return { snippet, matchRanges };
}

function truncate(text: string, max: number): string {
  if (text.length <= max) {
    return text;
  }
  return `${text.slice(0, max)}…`;
}

function collectMatches(text: string, regex: RegExp): number {
  let count = 0;
  regex.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(text)) !== null) {
    count += 1;
    if (m[0].length === 0) {
      regex.lastIndex += 1;
    }
    if (count > 1000) {
      break;
    }
  }
  return count;
}

/** Search a single record, returning 0+ results (file records may yield many). */
export function searchRecord(
  record: GlobalSearchRecord,
  regex: RegExp,
): ReadonlyArray<GlobalSearchResult> {
  switch (record.kind) {
    case "chat": {
      regex.lastIndex = 0;
      if (!regex.test(record.text)) {
        return [];
      }
      regex.lastIndex = 0;
      const { snippet, matchRanges } = buildSnippet(record.text, regex);
      return [
        {
          source: "chat",
          id: record.id,
          title: record.threadTitle,
          context: "Message",
          snippet,
          matchRanges,
        },
      ];
    }
    case "git": {
      regex.lastIndex = 0;
      if (!regex.test(record.message)) {
        return [];
      }
      regex.lastIndex = 0;
      const { snippet, matchRanges } = buildSnippet(record.message, regex);
      return [
        {
          source: "git",
          id: record.id,
          title: record.message.split("\n")[0] ?? record.message,
          context: `${record.author} · ${record.date}`,
          snippet,
          matchRanges,
        },
      ];
    }
    case "file": {
      const results: GlobalSearchResult[] = [];
      const lines = record.content.split("\n");
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i] ?? "";
        regex.lastIndex = 0;
        if (!regex.test(line)) {
          continue;
        }
        regex.lastIndex = 0;
        const { snippet, matchRanges } = buildSnippet(line, regex);
        results.push({
          source: "file",
          id: `${record.id}:${i}`,
          title: record.path,
          context: `L${i + 1}`,
          snippet,
          matchRanges,
        });
        if (results.length >= 50) {
          break;
        }
      }
      return results;
    }
    default:
      return [];
  }
}

/** Run the search across all records, grouped by source and ordered. */
export function runGlobalSearch(
  records: ReadonlyArray<GlobalSearchRecord>,
  options: GlobalSearchOptions,
): { groups: ReadonlyArray<GlobalSearchGroup>; error: string | null } {
  const compiled = compileSearchPattern(options);
  if ("error" in compiled) {
    return { groups: [], error: compiled.error === "empty" ? null : compiled.error };
  }
  // Fresh regex per record so lastIndex state never leaks between records.
  const makeRegex = () =>
    new RegExp(compiled.regex.source, compiled.regex.flags);

  const buckets: Record<GlobalSearchSourceKind, GlobalSearchResult[]> = {
    chat: [],
    file: [],
    git: [],
  };

  for (const record of records) {
    const results = searchRecord(record, makeRegex());
    for (const result of results) {
      buckets[result.source].push(result);
    }
  }

  const groups: GlobalSearchGroup[] = [];
  for (const source of SOURCE_ORDER) {
    const items = buckets[source];
    if (items.length > 0) {
      groups.push({
        source,
        label: GLOBAL_SEARCH_SOURCE_LABELS[source],
        count: items.length,
        results: items,
      });
    }
  }
  return { groups, error: null };
}

export { collectMatches };