import { describe, expect, it } from "vitest";
import {
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type GitCommitSummary,
} from "@t3tools/contracts";
import type { Thread } from "../types";
import {
  buildSnippet,
  groupGlobalSearchMatches,
  resolveGlobalSearchMatcher,
  searchChatMessages,
  searchFileContentLines,
  searchFileEntries,
  searchGitCommits,
} from "./GlobalSearch.logic";

const LOCAL_ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const PROJECT_ID = ProjectId.make("project-1");

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: ThreadId.make("thread-1"),
    environmentId: LOCAL_ENVIRONMENT_ID,
    codexThreadId: null,
    projectId: PROJECT_ID,
    title: "Thread",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    session: null,
    messages: [],
    proposedPlans: [],
    error: null,
    createdAt: "2026-03-01T00:00:00.000Z",
    archivedAt: null,
    updatedAt: "2026-03-01T00:00:00.000Z",
    latestTurn: null,
    branch: null,
    worktreePath: null,
    turnDiffSummaries: [],
    activities: [],
    ...overrides,
  };
}

describe("resolveGlobalSearchMatcher", () => {
  it("returns an empty matcher state for blank queries", () => {
    const { matcher, regexState } = resolveGlobalSearchMatcher({
      query: "   ",
      regex: false,
      caseSensitive: false,
    });
    expect(matcher).toBeNull();
    expect(regexState).toEqual({ status: "empty" });
  });

  it("matches literal text case-insensitively by default", () => {
    const { matcher, regexState } = resolveGlobalSearchMatcher({
      query: "git",
      regex: false,
      caseSensitive: false,
    });
    expect(regexState).toEqual({ status: "valid" });
    expect(matcher?.("COMMIT GIT git workflow")).toEqual([
      { start: 7, end: 10 },
      { start: 11, end: 14 },
    ]);
  });

  it("respects the case-sensitive toggle", () => {
    const { matcher } = resolveGlobalSearchMatcher({
      query: "git",
      regex: false,
      caseSensitive: true,
    });
    expect(matcher?.("COMMIT GIT git workflow")).toEqual([{ start: 11, end: 14 }]);
  });

  it("treats regex metacharacters literally outside regex mode", () => {
    const { matcher } = resolveGlobalSearchMatcher({
      query: "a.c",
      regex: false,
      caseSensitive: false,
    });
    expect(matcher?.("abc")).toEqual([]);
    expect(matcher?.("a.c")).toEqual([{ start: 0, end: 3 }]);
  });

  it("supports regex mode and reports invalid patterns", () => {
    const valid = resolveGlobalSearchMatcher({
      query: "th\\d+",
      regex: true,
      caseSensitive: false,
    });
    expect(valid.regexState).toEqual({ status: "valid" });
    expect(valid.matcher?.("ids th1 th2")).toEqual([
      { start: 4, end: 7 },
      { start: 8, end: 11 },
    ]);

    const invalid = resolveGlobalSearchMatcher({ query: "(", regex: true, caseSensitive: false });
    expect(invalid.regexState.status).toBe("invalid");
    expect(invalid.matcher).toBeNull();
  });

  it("reports every match of a regex, not just the first", () => {
    const { matcher } = resolveGlobalSearchMatcher({
      query: "o.",
      regex: true,
      caseSensitive: false,
    });
    expect(matcher?.("foo boo")).toEqual([
      { start: 1, end: 3 },
      { start: 5, end: 7 },
    ]);
  });
});

describe("buildSnippet", () => {
  it("returns the whole text when it is short", () => {
    const snippet = buildSnippet("short line", [{ start: 6, end: 10 }]);
    expect(snippet.text).toBe("short line");
    expect(snippet.highlightRanges).toEqual([{ start: 6, end: 10 }]);
  });

  it("windows long text around the first match with ellipses", () => {
    const text = `${"a".repeat(100)}TARGET${"b".repeat(100)}`;
    const snippet = buildSnippet(text, [{ start: 100, end: 106 }]);
    expect(snippet.text.startsWith("…")).toBe(true);
    expect(snippet.text).toContain("TARGET");
    expect(snippet.highlightRanges).toEqual([{ start: 49, end: 55 }]);
  });
});

describe("searchChatMessages", () => {
  it("matches message text and shows thread context", () => {
    const thread = makeThread({
      title: "Refactor auth",
      messages: [
        {
          id: MessageId.make("message-1"),
          role: "user",
          text: "Please refactor the auth middleware",
          createdAt: "2026-03-01T00:00:00.000Z",
          streaming: false,
        },
        {
          id: MessageId.make("message-2"),
          role: "assistant",
          text: "Done, auth middleware is cleaner now",
          createdAt: "2026-03-01T00:01:00.000Z",
          streaming: false,
        },
      ],
    });
    const { matcher } = resolveGlobalSearchMatcher({
      query: "auth",
      regex: false,
      caseSensitive: false,
    });
    const matches = searchChatMessages({ threads: [thread], matcher: matcher!, limit: 40 });
    expect(matches).toHaveLength(2);
    expect(matches[0]?.title).toBe("Refactor auth");
    expect(matches[0]?.threadId).toBe(thread.id);
    expect(matches[0]?.highlightRanges.length).toBeGreaterThan(0);
  });

  it("respects the match limit", () => {
    const threads = [0, 1, 2].map((index) =>
      makeThread({
        id: ThreadId.make(`thread-${index}`),
        messages: [
          {
            id: MessageId.make(`message-${index}`),
            role: "user",
            text: "needle",
            createdAt: "2026-03-01T00:00:00.000Z",
            streaming: false,
          },
        ],
      }),
    );
    const { matcher } = resolveGlobalSearchMatcher({
      query: "needle",
      regex: false,
      caseSensitive: false,
    });
    expect(searchChatMessages({ threads, matcher: matcher!, limit: 2 })).toHaveLength(2);
  });
});

describe("searchFileEntries", () => {
  it("matches file paths and skips directories", () => {
    const matches = searchFileEntries({
      entries: [
        { path: "src/components/GlobalSearch.tsx", kind: "file" },
        { path: "src/components", kind: "directory" },
        { path: "src/store.ts", kind: "file" },
      ],
      matcher: (text) => {
        const lower = text.toLowerCase();
        return lower.includes("globalsearch") ? [{ start: 4, end: 18 }] : [];
      },
      limit: 40,
    });
    expect(matches).toHaveLength(1);
    expect(matches[0]?.title).toBe("src/components/GlobalSearch.tsx");
  });
});

describe("searchFileContentLines", () => {
  it("matches content lines with line numbers", () => {
    const matches = searchFileContentLines({
      path: "src/store.ts",
      contents: "const a = 1;\nconst B = 2;\nconst c = 3;\n",
      matcher: (text) => {
        const lower = text.toLowerCase();
        const index = lower.indexOf("const b");
        return index >= 0 ? [{ start: index, end: index + 7 }] : [];
      },
      limit: 40,
    });
    expect(matches).toHaveLength(1);
    expect(matches[0]?.title).toBe("src/store.ts:2");
    expect(matches[0]?.lineNumber).toBe(2);
  });
});

describe("searchGitCommits", () => {
  it("matches commit subjects with author and date context", () => {
    const commit: GitCommitSummary = {
      sha: "0123456789abcdef",
      subject: "Fix auth token refresh race",
      author: "Zach",
      authoredAt: "2026-11-30T12:00:00-06:00",
    };
    const { matcher } = resolveGlobalSearchMatcher({
      query: "auth",
      regex: false,
      caseSensitive: false,
    });
    const matches = searchGitCommits({ commits: [commit], matcher: matcher!, limit: 40 });
    expect(matches).toHaveLength(1);
    expect(matches[0]?.sha).toBe("0123456");
    expect(matches[0]?.description).toBe("Zach · 2026-11-30");
    expect(matches[0]?.highlightRanges.length).toBeGreaterThan(0);
  });
});

describe("groupGlobalSearchMatches", () => {
  it("groups by source with counts and drops empty groups", () => {
    const groups = groupGlobalSearchMatches([
      {
        id: "chat:thread-1:message-1",
        source: "chat",
        title: "Thread",
        description: null,
        preview: "auth",
        highlightRanges: [],
        lineNumber: null,
        threadId: "thread-1",
        sha: null,
      },
      {
        id: "file:src/store.ts",
        source: "files",
        title: "src/store.ts",
        description: null,
        preview: "src/store.ts",
        highlightRanges: [],
        lineNumber: null,
        threadId: null,
        sha: null,
      },
    ]);
    expect(groups.map((group) => group.source)).toEqual(["chat", "files"]);
    expect(groups[0]?.count).toBe(1);
    expect(groups[1]?.count).toBe(1);
  });
});
