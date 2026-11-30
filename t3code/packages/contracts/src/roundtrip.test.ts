import * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";

import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
  TrimmedString,
} from "./baseSchemas.ts";
import {
  EnvironmentConnectionState,
  ExecutionEnvironmentCapabilities,
  ExecutionEnvironmentDescriptor,
  ExecutionEnvironmentPlatform,
  RepositoryIdentity,
  RepositoryIdentityLocator,
  ScopedProjectRef,
  ScopedThreadRef,
} from "./environment.ts";
import {
  GitRunStackedActionInput,
  GitRunStackedActionResult,
  VcsCreateWorktreeInput,
  VcsListRefsInput,
  VcsRef,
} from "./git.ts";
import {
  KeybindingCommand,
  KeybindingRule,
  KeybindingWhenNode,
  MAX_KEYBINDING_VALUE_LENGTH,
} from "./keybindings.ts";

// Round-trip helpers: decode unknown input into the schema's Type, then encode
// the Type back into its serialized form. A healthy codec must satisfy
// encode(decode(x)) === x for already-canonical inputs, and decode must be
// idempotent across a second decode/encode cycle.
const roundTrip = <A, I>(schema: Schema.Codec<A, I>, input: I): A => {
  const decode = Schema.decodeUnknownSync(schema);
  const encode = Schema.encodeSync(schema);
  return decode(encode(decode(input)));
};

describe("baseSchemas round-trip", () => {
  it("round-trips a trimmed non-empty string unchanged", () => {
    const value = "feature/login";
    expect(roundTrip(TrimmedNonEmptyString, value)).toBe(value);
  });

  it("trims surrounding whitespace on decode and is stable thereafter", () => {
    const decode = Schema.decodeUnknownSync(TrimmedString);
    const encode = Schema.encodeSync(TrimmedString);
    const once = decode("  hello  ");
    expect(once).toBe("hello");
    expect(encode(once)).toBe("hello");
    expect(decode(encode(once))).toBe("hello");
  });

  it("round-trips branded entity identifiers", () => {
    expect(roundTrip(ThreadId, "thread-123")).toBe("thread-123");
    expect(roundTrip(ProjectId, "project-abc")).toBe("project-abc");
    expect(roundTrip(EnvironmentId, "env-1")).toBe("env-1");
  });

  it("rejects an empty branded identifier", () => {
    const decode = Schema.decodeUnknownSync(ThreadId);
    expect(() => decode("")).toThrow();
  });
});

describe("environment round-trip", () => {
  const descriptor = {
    environmentId: "env-1",
    label: "Local macOS",
    platform: { os: "darwin", arch: "arm64" },
    serverVersion: "0.0.24",
    capabilities: { repositoryIdentity: true },
  } as const;

  it("round-trips a full execution environment descriptor", () => {
    expect(roundTrip(ExecutionEnvironmentDescriptor, descriptor)).toEqual(descriptor);
  });

  it("defaults capabilities.repositoryIdentity to false when omitted", () => {
    const decode = Schema.decodeUnknownSync(ExecutionEnvironmentDescriptor);
    const parsed = decode({
      environmentId: "env-2",
      label: "CI Linux",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.24",
      capabilities: {},
    });
    expect(parsed.capabilities.repositoryIdentity).toBe(false);
  });

  it("round-trips platform and connection-state literals", () => {
    expect(roundTrip(ExecutionEnvironmentPlatform, { os: "windows", arch: "other" })).toEqual({
      os: "windows",
      arch: "other",
    });
    expect(roundTrip(EnvironmentConnectionState, "connected")).toBe("connected");
  });

  it("round-trips a repository identity with optional fields", () => {
    const identity = {
      canonicalKey: "github.com/pingdotgg/codething-mvp",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "git@github.com:pingdotgg/codething-mvp.git",
      },
      rootPath: "/repo",
      owner: "pingdotgg",
      name: "codething-mvp",
    } as const;
    expect(roundTrip(RepositoryIdentity, identity)).toEqual(identity);
    // The locator itself is a discriminated struct that round-trips on its own.
    expect(roundTrip(RepositoryIdentityLocator, identity.locator)).toEqual(identity.locator);
  });

  it("round-trips scoped project and thread references", () => {
    const projectRef = { environmentId: "env-1", projectId: "project-abc" } as const;
    const threadRef = { environmentId: "env-1", threadId: "thread-123" } as const;
    expect(roundTrip(ScopedProjectRef, projectRef)).toEqual(projectRef);
    expect(roundTrip(ScopedThreadRef, threadRef)).toEqual(threadRef);
  });
});

describe("git round-trip", () => {
  it("round-trips a create-worktree input with an existing ref", () => {
    const input = {
      cwd: "/repo",
      refName: "feature/existing",
      path: "/tmp/worktree",
    } as const;
    expect(roundTrip(VcsCreateWorktreeInput, input)).toEqual(input);
  });

  it("round-trips a list-refs input with pagination", () => {
    const input = {
      cwd: "/repo",
      query: "feature/",
      cursor: 0,
      limit: 50,
    } as const;
    expect(roundTrip(VcsListRefsInput, input)).toEqual(input);
  });

  it("round-trips a VcsRef with a null worktree path", () => {
    const ref = {
      name: "origin/main",
      isRemote: true,
      remoteName: "origin",
      current: false,
      isDefault: true,
      worktreePath: null,
    } as const;
    expect(roundTrip(VcsRef, ref)).toEqual(ref);
  });

  it("round-trips a stacked-action input and result", () => {
    const input = {
      actionId: "action-1",
      cwd: "/repo",
      action: "commit_push_pr",
      commitMessage: "feat: thing",
      featureBranch: true,
      filePaths: ["src/a.ts"],
    } as const;
    expect(roundTrip(GitRunStackedActionInput, input)).toEqual(input);

    const result = {
      action: "commit_push",
      branch: { status: "created", name: "feature/x" },
      commit: { status: "created", commitSha: "89abcdef", subject: "feat: x" },
      push: { status: "pushed", branch: "feature/x", upstreamBranch: "origin/feature/x" },
      pr: { status: "skipped_not_requested" },
      toast: {
        title: "Pushed 89abcde to origin/feature/x",
        cta: { kind: "none" },
      },
    } as const;
    expect(roundTrip(GitRunStackedActionResult, result)).toEqual(result);
  });
});

describe("keybindings round-trip", () => {
  it("round-trips a static keybinding rule", () => {
    const rule = {
      key: "ctrl+shift+p",
      command: "commandPalette.toggle",
      when: "editorTextFocus",
    } as const;
    expect(roundTrip(KeybindingRule, rule)).toEqual(rule);
  });

  it("round-trips a script-run command pattern", () => {
    const decode = Schema.decodeUnknownSync(KeybindingCommand);
    const encode = Schema.encodeSync(KeybindingCommand);
    const command = "script.my-script.run";
    expect(decode(encode(decode(command)))).toBe(command);
  });

  it("round-trips a nested when-expression AST", () => {
    const ast = {
      type: "and",
      left: { type: "identifier", name: "editorTextFocus" },
      right: {
        type: "or",
        left: { type: "identifier", name: "terminalFocus" },
        right: { type: "not", node: { type: "identifier", name: "dialogOpen" } },
      },
    } as const;
    expect(roundTrip(KeybindingWhenNode, ast)).toEqual(ast);
  });

  it("rejects a keybinding value that exceeds the max length", () => {
    const decode = Schema.decodeUnknownSync(KeybindingRule);
    const tooLong = "k".repeat(MAX_KEYBINDING_VALUE_LENGTH + 1);
    expect(() => decode({ key: tooLong, command: "chat.new" })).toThrow();
  });
});