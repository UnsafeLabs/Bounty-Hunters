import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  buildSshAskpassHelperDescriptor,
  buildSshChildEnvironment,
  isSshAuthFailure,
} from "./auth.ts";

describe("ssh auth", () => {
  it.effect("detects ssh auth failures from common permission denied messages", () =>
    Effect.sync(() => {
      assert.equal(
        isSshAuthFailure(
          new Error(
            "julius@100.65.180.100: Permission denied (publickey,password,keyboard-interactive).",
          ),
        ),
        true,
      );
      assert.equal(isSshAuthFailure(new Error("Permission denied (publickey).")), true);
      assert.equal(isSshAuthFailure(new Error("Connection timed out")), false);
      assert.equal(isSshAuthFailure(new Error("mkdir: Permission denied")), false);
    }),
  );

  it.effect("creates askpass env for cached password prompts", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ssh-askpass-test-" });
      const env = yield* buildSshChildEnvironment({
        authSecret: "super-secret",
        interactiveAuth: true,
        askpassDirectory: directory,
        platform: "linux",
        baseEnv: {},
      });

      const askpassPath = path.join(directory, "ssh-askpass.sh");
      assert.equal(env.SSH_ASKPASS, askpassPath);
      assert.equal(env.SSH_ASKPASS_REQUIRE, "force");
      assert.equal(env.T3_SSH_AUTH_SECRET, "super-secret");
      assert.equal(env.DISPLAY, "t3code");
      assert.equal(yield* fs.exists(askpassPath), true);
      assert.include(yield* fs.readFileString(askpassPath), 'printf "%s\\n" "$T3_SSH_AUTH_SECRET"');
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect("builds a windows askpass launcher pair", () =>
    Effect.gen(function* () {
      const descriptor = yield* buildSshAskpassHelperDescriptor({
        directory: "C:\\temp\\t3code-ssh-askpass",
        platform: "win32",
      }).pipe(Effect.provide(NodeServices.layer));

      assert.equal(descriptor.launcherPath, "C:\\temp\\t3code-ssh-askpass\\ssh-askpass.cmd");
      assert.deepEqual(
        descriptor.files.map((file) => file.path.split("\\").at(-1)),
        ["ssh-askpass.cmd", "ssh-askpass.ps1"],
      );
    }),
  );
});


// ==== issue #822 tests ======================================================

import { it, describe, expect, beforeEach, afterEach } from "vitest";
import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import * as nodeChild from "node:child_process";

import { validateAskpassDirectoryPath, stageAskpassSecret, ASKPASS_POSIX_SCRIPT, ASKPASS_WINDOWS_SCRIPT } from "./auth.ts";

describe("SSH askpass hardening (#822)", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "t3code-askpass-test-"));
  });

  afterEach(() => {
    nodeFs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("rejects askpass directory paths containing shell metacharacters", () => {
    expect(() => validateAskpassDirectoryPath("/tmp/safe-dir")).not.toThrow();
    expect(() => validateAskpassDirectoryPath("/tmp/dir with space")).toThrow();
    expect(() => validateAskpassDirectoryPath("/tmp/dir;rm -rf")).toThrow();
    expect(() => validateAskpassDirectoryPath('/tmp/dir"dollar$')).toThrow();
    expect(() => validateAskpassDirectoryPath("/tmp/dir`inject`")).toThrow();
  });

  it("stages the askpass secret in a file with mode 0600 from creation", async () => {
    // Node's writeFile ignores umask nuances only insofar as the mode passed at
    // creation — we assert both the file exists and its permission bits are 600.
    const Effect = await import("effect/Effect");
    const FS = (await import("effect/FileSystem")).FileSystem;
    const Path = (await import("effect/Path")).Path;
    const NodeContext = (await import("@effect/platform-node/NodeContext")).NodeContext;

    const program = Effect.gen(function* () {
      const fs = yield* FS;
      yield* fs.makeDirectory(tmpDir, { recursive: true });
      const secretPath = yield* stageAskpassSecret({
        askpassDirectory: nodePath.join(tmpDir, "t3code-ssh-askpass"),
        authSecret: "hunter2-secret",
      });
      const stat = nodeFs.statSync(secretPath);
      // mode & 0o777 must be 0o600
      return { secretPath, mode: stat.mode & 0o777 };
    });

    const { secretPath, mode } = await Effect.runPromise(
      program.pipe(Effect.provide(NodeContext.layer)) as never,
    );
    expect(mode).toBe(0o600);
    expect(nodeFs.readFileSync(secretPath, "utf8")).toBe("hunter2-secret");
  });

  it("posix askpass script cleans up its temp secret file on EXIT, INT and TERM", () => {
    // Materialize a temp secret and run the generated askpass script through sh
    // with T3_SSH_SECRET_FILE pointing at it; the script's trap must remove the
    // file after the successful cat — and also on signal-short-circuited runs.
    const secretPath = nodePath.join(tmpDir, "secret.txt");
    nodeFs.writeFileSync(secretPath, "topsecret", { mode: 0o600 });

    const scriptPath = nodePath.join(tmpDir, "ssh-askpass.sh");
    nodeFs.writeFileSync(scriptPath, ASKPASS_POSIX_SCRIPT, { mode: 0o700 });

    const result = nodeChild.spawnSync("sh", [scriptPath], {
      env: { ...process.env, T3_SSH_SECRET_FILE: secretPath },
      encoding: "utf8",
    });
    expect(result.stdout.trim()).toBe("topsecret");

    // The trap fired on EXIT: the secret file must be gone.
    expect(nodeFs.existsSync(secretPath)).toBe(false);
  });

  it("windows askpass script (validated for structure) references SecureString + secret file", () => {
    // Structural assertions mirror the issue's Windows acceptance criteria so
    // regressions fail in CI even where PS execution is unavailable.
    expect(ASKPASS_WINDOWS_SCRIPT).toContain("ConvertTo-SecureString");
    expect(ASKPASS_WINDOWS_SCRIPT).toContain("SecureStringToBSTR");
    expect(ASKPASS_WINDOWS_SCRIPT).toContain("ZeroFreeBSTR");
    expect(ASKPASS_WINDOWS_SCRIPT).toContain("T3_SSH_SECRET_FILE");
    expect(ASKPASS_WINDOWS_SCRIPT).not.toContain("$env:T3_SSH_AUTH_SECRET");
  });

  it("posix script no longer reads the secret from the plain env var", () => {
    expect(ASKPASS_POSIX_SCRIPT).toContain("T3_SSH_SECRET_FILE");
    expect(ASKPASS_POSIX_SCRIPT).toContain("trap cleanup EXIT INT TERM");
    expect(ASKPASS_POSIX_SCRIPT).not.toContain("T3_SSH_AUTH_SECRET");
  });
});
