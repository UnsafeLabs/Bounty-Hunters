"use client";

import {
  FileTextIcon,
  GitCommitIcon,
  MessageSquareIcon,
  SearchIcon,
} from "lucide-react";
import {
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useState,
} from "react";
import { cn } from "../lib/utils";
import {
  GLOBAL_SEARCH_SOURCE_LABELS,
  runGlobalSearch,
  type GlobalSearchGroup,
  type GlobalSearchRecord,
  type GlobalSearchResult,
  type GlobalSearchSourceKind,
} from "./GlobalSearch.logic";

const SOURCE_ICON: Record<GlobalSearchSourceKind, typeof SearchIcon> = {
  chat: MessageSquareIcon,
  file: FileTextIcon,
  git: GitCommitIcon,
};

export interface GlobalSearchProps {
  /** Records to search across (chat, files, git history). */
  readonly records: ReadonlyArray<GlobalSearchRecord>;
  readonly open: boolean;
  readonly onClose: () => void;
}

/**
 * Global search overlay (issue #860).
 *
 * Opened via Ctrl+Shift+F (wired by the host shell). Searches chat messages,
 * file names/contents, and git commit messages, grouping results by source and
 * highlighting matched terms. Supports regex + case-sensitivity toggles and
 * streams results progressively via deferred rendering so the UI never blocks.
 */
export function GlobalSearch({ records, open, onClose }: GlobalSearchProps) {
  const [query, setQuery] = useState("");
  const [useRegex, setUseRegex] = useState(false);
  const [caseSensitive, setCaseSensitive] = useState(false);

  // Escape closes the overlay.
  useEffect(() => {
    if (!open) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  const deferredQuery = useDeferredValue(query);

  const { groups, error } = useMemo(
    () =>
      runGlobalSearch(records, {
        query: deferredQuery,
        useRegex,
        caseSensitive,
      }),
    [records, deferredQuery, useRegex, caseSensitive],
  );

  const handleQueryChange = useCallback((value: string) => {
    setQuery(value);
  }, []);

  if (!open) {
    return null;
  }

  const totalCount = groups.reduce((sum, group) => sum + group.count, 0);

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/40 p-4 pt-[10vh]"
      role="dialog"
      aria-modal="true"
      aria-label="Global search"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div className="flex max-h-[70vh] w-full max-w-2xl flex-col overflow-hidden rounded-lg border border-border bg-background shadow-xl">
        <div className="flex items-center gap-2 border-b border-border px-3 py-2">
          <SearchIcon className="size-4 text-muted-foreground" />
          <input
            autoFocus
            type="text"
            value={query}
            onChange={(event) => handleQueryChange(event.target.value)}
            placeholder="Search chat, files, and git history…"
            className="flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
            aria-label="Global search query"
          />
          <ToggleChip
            active={caseSensitive}
            label="Aa"
            title="Case sensitive"
            onClick={() => setCaseSensitive((value) => !value)}
          />
          <ToggleChip
            active={useRegex}
            label=".*"
            title="Use regular expression"
            onClick={() => setUseRegex((value) => !value)}
          />
        </div>

        <div className="flex-1 overflow-y-auto">
          {error ? (
            <p className="px-3 py-2 text-sm text-destructive">{error}</p>
          ) : null}

          {!error && deferredQuery.length > 0 && totalCount === 0 ? (
            <p className="px-3 py-6 text-center text-sm text-muted-foreground">
              No results for “{deferredQuery}”
            </p>
          ) : null}

          {deferredQuery.length === 0 && !error ? (
            <p className="px-3 py-6 text-center text-sm text-muted-foreground">
              Type to search across chat, files, and git history.
            </p>
          ) : null}

          {groups.map((group) => (
            <ResultGroup key={group.source} group={group} />
          ))}
        </div>

        <div className="flex items-center justify-between border-t border-border px-3 py-1.5 text-xs text-muted-foreground">
          <span>
            {deferredQuery.length > 0 ? `${totalCount} result(s)` : ""}
          </span>
          <span>Esc to close</span>
        </div>
      </div>
    </div>
  );
}

function ToggleChip(props: {
  readonly active: boolean;
  readonly label: string;
  readonly title: string;
  readonly onClick: () => void;
}) {
  return (
    <button
      type="button"
      title={props.title}
      aria-pressed={props.active}
      onClick={props.onClick}
      className={cn(
        "rounded px-1.5 py-0.5 text-xs font-medium transition-colors",
        props.active
          ? "bg-primary text-primary-foreground"
          : "bg-muted text-muted-foreground hover:bg-muted/70",
      )}
    >
      {props.label}
    </button>
  );
}

function ResultGroup(props: { readonly group: GlobalSearchGroup }) {
  const { group } = props;
  const Icon = SOURCE_ICON[group.source];
  return (
    <section className="border-b border-border last:border-b-0">
      <header className="flex items-center gap-2 bg-muted/40 px-3 py-1.5 text-xs font-semibold text-muted-foreground">
        <Icon className="size-3.5" />
        <span>{GLOBAL_SEARCH_SOURCE_LABELS[group.source]}</span>
        <span className="ml-auto rounded-full bg-muted px-1.5 text-[10px]">
          {group.count}
        </span>
      </header>
      <ul>
        {group.results.map((result) => (
          <ResultRow key={result.id} result={result} />
        ))}
      </ul>
    </section>
  );
}

function ResultRow(props: { readonly result: GlobalSearchResult }) {
  const { result } = props;
  return (
    <li className="flex flex-col gap-0.5 px-3 py-1.5 hover:bg-muted/50">
      <div className="flex items-baseline gap-2">
        <span className="truncate text-sm font-medium">{result.title}</span>
        <span className="ml-auto shrink-0 text-[11px] text-muted-foreground">
          {result.context}
        </span>
      </div>
      <p className="truncate text-xs text-muted-foreground">
        <HighlightedSnippet
          snippet={result.snippet}
          matchRanges={result.matchRanges}
        />
      </p>
    </li>
  );
}

function HighlightedSnippet(props: {
  readonly snippet: string;
  readonly matchRanges: ReadonlyArray<readonly [number, number]>;
}) {
  const { snippet, matchRanges } = props;
  if (matchRanges.length === 0) {
    return <>{snippet}</>;
  }
  const parts: React.ReactNode[] = [];
  let cursor = 0;
  matchRanges.forEach(([start, end], index) => {
    if (start > cursor) {
      parts.push(snippet.slice(cursor, start));
    }
    parts.push(
      <mark
        key={index}
        className="rounded bg-yellow-200 px-0.5 text-inherit dark:bg-yellow-500/40"
      >
        {snippet.slice(start, end)}
      </mark>,
    );
    cursor = end;
  });
  if (cursor < snippet.length) {
    parts.push(snippet.slice(cursor));
  }
  return <>{parts}</>;
}

export default GlobalSearch;