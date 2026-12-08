"use client";

import { scopeThreadRef } from "@t3tools/client-runtime";
import { useInfiniteQuery, useQueries, useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { FileTextIcon, GitCommitHorizontalIcon, MessageSquareIcon } from "lucide-react";
import {
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { useShallow } from "zustand/react/shallow";
import { useGlobalSearchStore } from "../globalSearchStore";
import { readPrimaryEnvironmentDescriptor, usePrimaryEnvironmentId } from "../environments/primary";
import { useServerKeybindings } from "../rpc/serverState";
import { resolveShortcutCommand } from "../keybindings";
import { isTerminalFocused } from "../lib/terminalFocus";
import { gitLogCommitsInfiniteQueryOptions } from "../lib/gitReactQuery";
import {
  projectReadFileQueryOptions,
  projectSearchEntriesQueryOptions,
} from "../lib/projectReactQuery";
import { cn } from "../lib/utils";
import {
  selectProjectByIdAcrossEnvironments,
  selectThreadsAcrossEnvironments,
  useStore,
} from "../store";
import { buildThreadRouteParams } from "../threadRoutes";
import {
  GLOBAL_SEARCH_OPEN_SHORTCUT,
  GLOBAL_SEARCH_RESULT_LIMIT,
  type GlobalSearchGroup,
  type GlobalSearchMatch,
  groupGlobalSearchMatches,
  resolveGlobalSearchMatcher,
  searchChatMessages,
  searchFileContentLines,
  searchFileEntries,
  searchGitCommits,
} from "./GlobalSearch.logic";
import {
  Command,
  CommandDialog,
  CommandDialogPopup,
  CommandFooter,
  CommandGroup,
  CommandGroupLabel,
  CommandInput,
  CommandItem,
  CommandList,
  CommandPanel,
} from "./ui/command";
import { Kbd, KbdGroup } from "./ui/kbd";
import { Button } from "./ui/button";

const MAX_CONTENT_SCAN_FILES = 12;

export function GlobalSearch() {
  const open = useGlobalSearchStore((store) => store.open);
  const setOpen = useGlobalSearchStore((store) => store.setOpen);
  const toggleOpen = useGlobalSearchStore((store) => store.toggleOpen);
  const keybindings = useServerKeybindings();

  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const command = resolveShortcutCommand(event, keybindings, {
        context: {
          terminalFocus: isTerminalFocused(),
          terminalOpen: false,
        },
      });
      if (command !== GLOBAL_SEARCH_OPEN_SHORTCUT) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      toggleOpen();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [keybindings, toggleOpen]);

  return (
    <CommandDialog open={open} onOpenChange={setOpen}>
      {open ? <GlobalSearchDialog /> : null}
    </CommandDialog>
  );
}

interface HighlightedTextProps {
  readonly text: string;
  readonly ranges: ReadonlyArray<{ readonly start: number; readonly end: number }>;
}

function HighlightedText({ text, ranges }: HighlightedTextProps) {
  if (ranges.length === 0) {
    return <>{text}</>;
  }
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const range of ranges) {
    if (range.start > cursor) {
      parts.push(text.slice(cursor, range.start));
    }
    parts.push(
      <mark
        key={`${range.start}-${range.end}`}
        className="bg-transparent font-semibold text-foreground"
      >
        {text.slice(range.start, range.end)}
      </mark>,
    );
    cursor = range.end;
  }
  if (cursor < text.length) {
    parts.push(text.slice(cursor));
  }
  return <>{parts}</>;
}

const SOURCE_ICON_CLASS = "size-4 shrink-0 text-muted-foreground/80";

function GlobalSearchResultRow({
  match,
  onActivate,
}: {
  readonly match: GlobalSearchMatch;
  readonly onActivate: (match: GlobalSearchMatch) => void;
}) {
  const icon =
    match.source === "chat" ? (
      <MessageSquareIcon className={SOURCE_ICON_CLASS} />
    ) : match.source === "files" ? (
      <FileTextIcon className={SOURCE_ICON_CLASS} />
    ) : (
      <GitCommitHorizontalIcon className={SOURCE_ICON_CLASS} />
    );

  return (
    <CommandItem
      value={match.id}
      className="cursor-pointer gap-2 hover:bg-transparent hover:text-inherit data-highlighted:bg-transparent data-highlighted:text-inherit data-selected:bg-transparent data-selected:text-inherit [&[data-highlighted][data-selected]]:bg-transparent [&[data-highlighted][data-selected]]:text-inherit"
      onMouseDown={(event) => {
        event.preventDefault();
      }}
      onClick={() => {
        onActivate(match);
      }}
    >
      {icon}
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex min-w-0 items-center gap-1.5 text-sm text-foreground">
          <span className="truncate">
            <HighlightedText text={match.title} ranges={[]} />
          </span>
          {match.sha ? (
            <span className="shrink-0 font-mono text-muted-foreground text-xs">{match.sha}</span>
          ) : null}
          {match.lineNumber !== null ? (
            <span className="shrink-0 font-mono text-muted-foreground text-xs">
              L{match.lineNumber}
            </span>
          ) : null}
        </span>
        <span className="truncate text-muted-foreground/70 text-xs">
          {match.description ? (
            <HighlightedText text={match.description} ranges={[]} />
          ) : (
            <HighlightedText text={match.preview} ranges={match.highlightRanges} />
          )}
        </span>
      </span>
    </CommandItem>
  );
}

function GlobalSearchResults({
  groups,
  onActivate,
}: {
  readonly groups: ReadonlyArray<GlobalSearchGroup>;
  readonly onActivate: (match: GlobalSearchMatch) => void;
}) {
  if (groups.length === 0) {
    return (
      <div className="py-10 text-center text-sm text-muted-foreground">
        No matches across chat, files, or git history.
      </div>
    );
  }

  return (
    <CommandList>
      {groups.map((group) => (
        <CommandGroup items={group.items} key={group.source}>
          <CommandGroupLabel>
            {group.label}
            <span className="ms-1.5 text-muted-foreground/70">({group.count})</span>
          </CommandGroupLabel>
          {group.items.map((match) => (
            <GlobalSearchResultRow key={match.id} match={match} onActivate={onActivate} />
          ))}
        </CommandGroup>
      ))}
    </CommandList>
  );
}

function GlobalSearchDialog() {
  const navigate = useNavigate();
  const setOpen = useGlobalSearchStore((store) => store.setOpen);
  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query);
  const [regexMode, setRegexMode] = useState(false);
  const [caseSensitive, setCaseSensitive] = useState(false);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const primaryEnvironmentLabel = readPrimaryEnvironmentDescriptor()?.label ?? null;
  const threads = useStore(useShallow(selectThreadsAcrossEnvironments));

  useEffect(() => {
    return () => {
      setOpen(false);
    };
  }, [setOpen]);

  const firstThread = threads[0] ?? null;
  const activeProject = useStore(
    useShallow((state) =>
      selectProjectByIdAcrossEnvironments(state, firstThread?.projectId ?? null),
    ),
  );
  const workspaceCwd = activeProject?.cwd ?? null;

  const matcherResult = useMemo(
    () =>
      resolveGlobalSearchMatcher({
        query: deferredQuery,
        regex: regexMode,
        caseSensitive,
      }),
    [caseSensitive, deferredQuery, regexMode],
  );
  const matcher = matcherResult.matcher;
  const isRegexInvalid = matcherResult.regexState.status === "invalid";

  const hasQuery = deferredQuery.trim().length > 0;

  const chatMatches = useMemo(() => {
    if (!matcher || !hasQuery) return [];
    return searchChatMessages({ threads, matcher, limit: GLOBAL_SEARCH_RESULT_LIMIT });
  }, [hasQuery, matcher, threads]);

  const entriesQuery = useQuery({
    ...projectSearchEntriesQueryOptions({
      environmentId: primaryEnvironmentId,
      cwd: workspaceCwd,
      query: deferredQuery,
      limit: 60,
    }),
    enabled: matcher !== null && primaryEnvironmentId !== null && workspaceCwd !== null,
  });

  const nameMatches = useMemo(() => {
    if (!matcher || !hasQuery) return [];
    return searchFileEntries({
      entries: entriesQuery.data?.entries ?? [],
      matcher,
      limit: GLOBAL_SEARCH_RESULT_LIMIT,
    });
  }, [entriesQuery.data, hasQuery, matcher]);

  const contentCandidates = useMemo(
    () =>
      (entriesQuery.data?.entries ?? [])
        .filter((entry) => entry.kind === "file")
        .slice(0, MAX_CONTENT_SCAN_FILES),
    [entriesQuery.data],
  );

  const contentQueries = useQueries({
    queries: contentCandidates.map((entry) => ({
      ...projectReadFileQueryOptions({
        environmentId: primaryEnvironmentId,
        cwd: workspaceCwd,
        relativePath: entry.path,
      }),
      enabled: matcher !== null && primaryEnvironmentId !== null && workspaceCwd !== null,
    })),
  });

  const contentMatches = useMemo(() => {
    if (!matcher || !hasQuery) return [];
    const matches: GlobalSearchMatch[] = [];
    contentCandidates.forEach((entry, index) => {
      if (matches.length >= GLOBAL_SEARCH_RESULT_LIMIT) return;
      const result = contentQueries[index]?.data;
      if (!result) return;
      matches.push(
        ...searchFileContentLines({
          path: entry.path,
          contents: result.contents,
          matcher,
          limit: GLOBAL_SEARCH_RESULT_LIMIT - matches.length,
        }),
      );
    });
    return matches;
  }, [contentCandidates, contentQueries, hasQuery, matcher]);

  const gitQuery = useInfiniteQuery({
    ...gitLogCommitsInfiniteQueryOptions({
      environmentId: primaryEnvironmentId,
      cwd: workspaceCwd,
      query: deferredQuery,
      enabled: matcher !== null,
    }),
    enabled: matcher !== null && primaryEnvironmentId !== null && workspaceCwd !== null,
  });

  const gitCommits = useMemo(
    () => gitQuery.data?.pages.flatMap((page) => page.commits) ?? [],
    [gitQuery.data],
  );

  const gitMatches = useMemo(() => {
    if (!matcher || !hasQuery) return [];
    return searchGitCommits({ commits: gitCommits, matcher, limit: GLOBAL_SEARCH_RESULT_LIMIT });
  }, [gitCommits, hasQuery, matcher]);

  const groups = useMemo(
    () =>
      groupGlobalSearchMatches([...chatMatches, ...nameMatches, ...contentMatches, ...gitMatches]),
    [chatMatches, contentMatches, gitMatches, nameMatches],
  );

  const activateMatch = useCallback(
    async (match: GlobalSearchMatch) => {
      if (match.threadId && primaryEnvironmentId) {
        await navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(
            scopeThreadRef(primaryEnvironmentId, match.threadId as never),
          ),
        });
      }
      setOpen(false);
    },
    [navigate, primaryEnvironmentId, setOpen],
  );

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      setOpen(false);
    }
  };

  const canFetchSources =
    primaryEnvironmentId !== null && workspaceCwd !== null && matcher !== null && hasQuery;
  const isLoadingSources =
    canFetchSources &&
    (entriesQuery.isPending ||
      gitQuery.isPending ||
      contentQueries.some((query) => query.isPending));

  return (
    <CommandDialogPopup
      aria-label="Global search"
      className="overflow-hidden p-0"
      data-testid="global-search"
      onBackdropPointerDown={() => {
        setOpen(false);
      }}
    >
      <div onKeyDown={onKeyDown}>
        <Command
          aria-label="Global search"
          autoHighlight="always"
          mode="none"
          onValueChange={setQuery}
          value={query}
        >
          <CommandInput
            placeholder="Search chat messages, files, and git history…"
            startAddon={
              <div className="flex items-center gap-1">
                <Button
                  type="button"
                  variant={regexMode ? "secondary" : "ghost"}
                  size="xs"
                  className="h-auto px-1.5 font-mono text-xs"
                  aria-pressed={regexMode}
                  onClick={() => {
                    setRegexMode((current) => !current);
                  }}
                >
                  .*
                </Button>
                <Button
                  type="button"
                  variant={caseSensitive ? "secondary" : "ghost"}
                  size="xs"
                  className="h-auto px-1.5 text-xs"
                  aria-pressed={caseSensitive}
                  onClick={() => {
                    setCaseSensitive((current) => !current);
                  }}
                >
                  Aa
                </Button>
              </div>
            }
          />
          {isRegexInvalid ? (
            <div className="px-3 pb-1.5 text-muted-foreground text-xs" role="alert">
              {matcherResult.regexState.status === "invalid"
                ? matcherResult.regexState.message
                : null}
            </div>
          ) : null}
          <CommandPanel className="max-h-[min(28rem,70vh)]">
            {!hasQuery ? (
              <div className="py-10 text-center text-sm text-muted-foreground">
                Type to search across chat messages, files, and git history.
              </div>
            ) : isLoadingSources ? (
              <div className="py-10 text-center text-sm text-muted-foreground">Searching…</div>
            ) : (
              <GlobalSearchResults
                groups={groups}
                onActivate={(match) => void activateMatch(match)}
              />
            )}
          </CommandPanel>
          <CommandFooter className="gap-3 max-sm:flex-col max-sm:items-start">
            <div className="flex items-center gap-3">
              <KbdGroup className="items-center gap-1.5">
                <Kbd>
                  <span className="font-mono text-[10px]">.*</span>
                </Kbd>
                <span className={cn("text-muted-foreground/80")}>Regex</span>
              </KbdGroup>
              <KbdGroup className="items-center gap-1.5">
                <Kbd>
                  <span className="font-mono text-[10px]">Aa</span>
                </Kbd>
                <span className={cn("text-muted-foreground/80")}>Case</span>
              </KbdGroup>
              <KbdGroup className="items-center gap-1.5">
                <Kbd>Esc</Kbd>
                <span className={cn("text-muted-foreground/80")}>Close</span>
              </KbdGroup>
            </div>
            {primaryEnvironmentLabel ? (
              <span className="text-muted-foreground/70 text-xs">{primaryEnvironmentLabel}</span>
            ) : null}
          </CommandFooter>
        </Command>
      </div>
    </CommandDialogPopup>
  );
}
