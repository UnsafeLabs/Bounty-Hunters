import { describe, expect, it } from "vitest";
import {
  buildSnippet,
  compileSearchPattern,
  escapeRegExp,
  runGlobalSearch,
  searchRecord,
  type GlobalSearchRecord,
} from "./GlobalSearch.logic";

describe("compileSearchPattern", () => {
  it("builds a case-insensitive regex for plain text by default", () => {
    const compiled = compileSearchPattern({
      query: "hello",
      useRegex: false,
      caseSensitive: false,
    });
    expect("error" in compiled).toBe(false);
    if (!("error" in compiled)) {
      expect(compiled.regex.flags).toContain("i");
      expect(compiled.regex.test("HELLO")).toBe(true);
    }
  });

  it("honors case sensitivity", () => {
    const compiled = compileSearchPattern({
      query: "Hello",
      useRegex: false,
      caseSensitive: true,
    });
    if (!("error" in compiled)) {
      expect(compiled.regex.test("hello")).toBe(false);
      expect(compiled.regex.test("Hello")).toBe(true);
    }
  });

  it("escapes regex metacharacters in plain-text mode", () => {
    const compiled = compileSearchPattern({
      query: "a.b",
      useRegex: false,
      caseSensitive: false,
    });
    if (!("error" in compiled)) {
      expect(compiled.regex.test("a.b")).toBe(true);
      expect(compiled.regex.test("axb")).toBe(false);
    }
  });

  it("returns an error for invalid regex in regex mode", () => {
    const compiled = compileSearchPattern({
      query: "(",
      useRegex: true,
      caseSensitive: false,
    });
    expect("error" in compiled).toBe(true);
    if ("error" in compiled) {
      expect(compiled.error).toContain("Invalid regex");
    }
  });

  it("treats empty query as the sentinel empty error", () => {
    const compiled = compileSearchPattern({
      query: "",
      useRegex: false,
      caseSensitive: false,
    });
    expect(compiled).toEqual({ error: "empty" });
  });
});

describe("escapeRegExp", () => {
  it("escapes all special characters", () => {
    expect(escapeRegExp("a.b*c+d?")).toBe("a\\.b\\*c\\+d\\?");
  });
});

describe("buildSnippet", () => {
  it("centers the snippet on the match and records ranges", () => {
    const text = "x".repeat(100) + "NEEDLE" + "y".repeat(100);
    const regex = /needle/gi;
    const { snippet, matchRanges } = buildSnippet(text, regex);
    expect(snippet).toContain("NEEDLE");
    expect(matchRanges).toHaveLength(1);
    const [start, end] = matchRanges[0]!;
    expect(snippet.slice(start, end)).toBe("NEEDLE");
  });
});

const CHAT: GlobalSearchRecord = {
  kind: "chat",
  id: "m1",
  text: "How do we configure the database connection pool?",
  threadTitle: "DB setup",
};

const FILE: GlobalSearchRecord = {
  kind: "file",
  id: "f1",
  path: "src/db.ts",
  content: "const a = 1;\nexport const pool = createPool();\nconst b = 2;",
};

const GIT: GlobalSearchRecord = {
  kind: "git",
  id: "c1",
  message: "fix: database pool leak",
  author: "Ada",
  date: "2026-11-30",
};

describe("searchRecord", () => {
  it("matches chat content", () => {
    const regex = /database/gi;
    const results = searchRecord(CHAT, regex);
    expect(results).toHaveLength(1);
    expect(results[0]!.source).toBe("chat");
    expect(results[0]!.title).toBe("DB setup");
  });

  it("matches file content with line numbers", () => {
    const regex = /pool/gi;
    const results = searchRecord(FILE, regex);
    expect(results).toHaveLength(1);
    expect(results[0]!.source).toBe("file");
    expect(results[0]!.context).toBe("L2");
    expect(results[0]!.title).toBe("src/db.ts");
  });

  it("matches git commit messages with author/date context", () => {
    const regex = /database/gi;
    const results = searchRecord(GIT, regex);
    expect(results).toHaveLength(1);
    expect(results[0]!.source).toBe("git");
    expect(results[0]!.context).toContain("Ada");
  });
});

describe("runGlobalSearch", () => {
  const records: ReadonlyArray<GlobalSearchRecord> = [CHAT, FILE, GIT];

  it("groups results by source with counts", () => {
    const { groups, error } = runGlobalSearch(records, {
      query: "database",
      useRegex: false,
      caseSensitive: false,
    });
    expect(error).toBeNull();
    expect(groups.map((g) => g.source)).toEqual(["chat", "file", "git"]);
    for (const group of groups) {
      expect(group.count).toBe(group.results.length);
      expect(group.count).toBeGreaterThan(0);
    }
  });

  it("returns no groups and no error for empty query", () => {
    const { groups, error } = runGlobalSearch(records, {
      query: "",
      useRegex: false,
      caseSensitive: false,
    });
    expect(groups).toEqual([]);
    expect(error).toBeNull();
  });

  it("surfaces regex errors", () => {
    const { groups, error } = runGlobalSearch(records, {
      query: "(",
      useRegex: true,
      caseSensitive: false,
    });
    expect(groups).toEqual([]);
    expect(error).toContain("Invalid regex");
  });

  it("supports regex mode across sources", () => {
    const { groups } = runGlobalSearch(records, {
      query: "p[o]+[o]l",
      useRegex: true,
      caseSensitive: false,
    });
    const sources = groups.map((g) => g.source);
    expect(sources).toContain("file");
  });

  it("highlights matched terms via matchRanges", () => {
    const { groups } = runGlobalSearch(records, {
      query: "database",
      useRegex: false,
      caseSensitive: false,
    });
    for (const group of groups) {
      for (const result of group.results) {
        expect(result.matchRanges.length).toBeGreaterThan(0);
        for (const [start, end] of result.matchRanges) {
          expect(result.snippet.slice(start, end).toLowerCase()).toContain(
            "database",
          );
        }
      }
    }
  });
});