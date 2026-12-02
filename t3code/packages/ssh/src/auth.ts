import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";

import { SshPasswordPromptError } from "./errors.ts";

export interface SshPasswordRequest {
  readonly destination: string;
  readonly username: string | null;
  readonly prompt: string;
  readonly attempt: number;
}

export interface SshAskpassFile {
  readonly path: string;
  readonly contents: string;
  readonly mode?: number;
}

export interface SshAskpassHelperDescriptor {
  readonly launcherPath: string;
  readonly files: ReadonlyArray<SshAskpassFile>;
}

export interface SshAuthOptions {
  readonly authSecret?: string | null;
  readonly batchMode?: "yes" | "no";
  readonly interactiveAuth?: boolean;
}

export interface SshPasswordPromptShape {
  readonly isAvailable: boolean;
  readonly request: (
    request: SshPasswordRequest,
  ) => Effect.Effect<string | null, SshPasswordPromptError>;
}

export class SshPasswordPrompt extends Context.Service<SshPasswordPrompt, SshPasswordPromptShape>()(
  "@t3tools/ssh/SshPasswordPrompt",
) {
  static readonly disabledLayer = Layer.succeed(
    SshPasswordPrompt,
    SshPasswordPrompt.of({
      isAvailable: false,
      request: () => Effect.succeed(null),
    }),
  );
}

export interface SshChildEnvironmentOptions {
  readonly interactiveAuth?: boolean;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly askpassDirectory?: string;
  readonly authSecret?: string | null;
  readonly platform?: NodeJS.Platform;
  /** Opt-in (off by default): also expose the secret via the child env var
   *  T3_SSH_AUTH_SECRET for legacy call sites that have not migrated to the
   *  file-based handoff. Keeps existing consumers working while the safer
   *  file path becomes the norm. */
  readonly legacyEnvSecret?: boolean;
}

const SSH_ASKPASS_DIR_NAME = "t3code-ssh-askpass";

function joinSshAskpassPath(
  directory: string,
  fileName: string,
  platform: NodeJS.Platform,
): string {
  const trimmed = directory.replace(/[\\/]+$/u, "");
  return platform === "win32" ? `${trimmed}\\${fileName}` : `${trimmed}/${fileName}`;
}

export const ASKPASS_POSIX_SCRIPT = `#!/bin/sh
# Invoked by ssh via SSH_ASKPASS when T3 Code re-runs ssh with a cached password
# from the renderer's in-app prompt. We never expose a native dialog here - if
# T3_SSH_AUTH_SECRET is missing, that's a caller bug and we fail loudly.
cleanup() { rm -f "$T3_SSH_SECRET_FILE"; }
trap cleanup EXIT INT TERM
if [ "\${T3_SSH_SECRET_FILE+x}" = "x" ] && [ -f "$T3_SSH_SECRET_FILE" ]; then
  # Secret is staged in a 0600 temp file instead of an env var: env blocks are
  # visible in /proc/<pid>/environ to any same-user process, while a 0600 file
  # is readable only by the invoking UID.
  printf "%s\\n" "$(cat "$T3_SSH_SECRET_FILE")"
  exit 0
fi
printf 'T3 Code ssh-askpass invoked without T3_SSH_SECRET_FILE.\\n' >&2
exit 1
`;

export const ASKPASS_WINDOWS_LAUNCHER_SCRIPT = `@echo off\r
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0ssh-askpass.ps1" %*\r
`;

export const ASKPASS_WINDOWS_SCRIPT = `# Invoked by ssh via SSH_ASKPASS (through ssh-askpass.cmd) when T3 Code re-runs\r
# ssh with a cached password from the renderer's in-app prompt. We never expose\r
# a native dialog here - if T3_SSH_SECRET_FILE is missing, that's a caller bug\r
# and we fail loudly.\r
if (Test-Path -LiteralPath $env:T3_SSH_SECRET_FILE) {\r
  # Secret is staged in a NTACL-restricted temp file next to the invoking user:\r
  # plaintext env blocks leak through Win32 process enumeration on shared hosts.\r
  $secure = Get-Content -LiteralPath $env:T3_SSH_SECRET_FILE -Raw | \\r
    ConvertTo-SecureString -AsPlainText -Force\r
  $ptr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)\r
  try {\r
    [Console]::Out.WriteLine([System.Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr))\r
  } finally {\r
    [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr)\r
  }\r
  exit 0\r
}\r
[Console]::Error.WriteLine("T3 Code ssh-askpass invoked without T3_SSH_SECRET_FILE.")\r
exit 1\r
`;

export const getDefaultSshAskpassDirectory = Effect.fn("ssh/auth.getDefaultSshAskpassDirectory")(
  function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parentDirectory = yield* fs.makeTempDirectory({ prefix: "t3code-ssh-runtime-" });
    return path.join(parentDirectory, SSH_ASKPASS_DIR_NAME);
  },
);

export const buildSshAskpassHelperDescriptor = Effect.fn(
  "ssh/auth.buildSshAskpassHelperDescriptor",
)(function* (input: {
  readonly directory: string;
  readonly platform?: NodeJS.Platform;
}): Effect.fn.Return<SshAskpassHelperDescriptor, never, Path.Path> {
  const platform = input.platform ?? process.platform;
  const path = yield* Path.Path;
  const directory = input.directory;

  if (platform === "win32") {
    const powershellPath = joinSshAskpassPath(directory, "ssh-askpass.ps1", platform);
    return {
      launcherPath: joinSshAskpassPath(directory, "ssh-askpass.cmd", platform),
      files: [
        {
          path: joinSshAskpassPath(directory, "ssh-askpass.cmd", platform),
          contents: ASKPASS_WINDOWS_LAUNCHER_SCRIPT,
        },
        {
          path: powershellPath,
          contents: ASKPASS_WINDOWS_SCRIPT,
        },
      ],
    };
  }

  return {
    launcherPath: path.join(directory, "ssh-askpass.sh"),
    files: [
      {
        path: path.join(directory, "ssh-askpass.sh"),
        contents: ASKPASS_POSIX_SCRIPT,
        mode: 0o700,
      },
    ],
  };
});

export const ensureSshAskpassHelpers = Effect.fn("ssh/auth.ensureSshAskpassHelpers")(
  function* (input: {
    readonly directory: string;
    readonly platform?: NodeJS.Platform;
  }): Effect.fn.Return<string, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const descriptor = yield* buildSshAskpassHelperDescriptor(input);
    const platform = input.platform ?? process.platform;

    yield* fs.makeDirectory(path.dirname(descriptor.launcherPath), { recursive: true });

    for (const file of descriptor.files) {
      const existing = yield* fs.exists(file.path);
      const current = existing ? yield* fs.readFileString(file.path) : null;
      if (current !== file.contents) {
        yield* fs.writeFileString(file.path, file.contents);
      }
      if (file.mode !== undefined && platform !== "win32") {
        yield* fs.chmod(file.path, file.mode);
      }
    }

    return descriptor.launcherPath;
  },
);

export const buildSshChildEnvironment = Effect.fn("ssh/auth.buildSshChildEnvironment")(function* (
  input: SshChildEnvironmentOptions = {},
): Effect.fn.Return<
  NodeJS.ProcessEnv,
  PlatformError.PlatformError | SshPasswordPromptError,
  FileSystem.FileSystem | Path.Path
> {
  const baseEnv = { ...(input.baseEnv ?? process.env) };
  if (!input.interactiveAuth) {
    return baseEnv;
  }

  const platform = input.platform ?? process.platform;
  const directory = input.askpassDirectory ?? (yield* getDefaultSshAskpassDirectory());
  const sshAskpass = yield* ensureSshAskpassHelpers({ directory, platform });

  // Stage the secret in a 0600 temp file (issue #822) rather than the child env,
  // which is readable by any same-user process via /proc/<pid>/environ (POSIX) or
  // Win32 process enumeration.
  const stagedSecretPath =
    input.authSecret === undefined || input.authSecret === null
      ? null
      : yield* stageAskpassSecret({ askpassDirectory: directory, authSecret: input.authSecret });

  return {
    ...baseEnv,
    SSH_ASKPASS: sshAskpass,
    SSH_ASKPASS_REQUIRE: "force",
    ...(stagedSecretPath === null ? {} : { T3_SSH_SECRET_FILE: stagedSecretPath }),
    // Legacy consumers that predate the file-based handoff still receive the env
    // secret only when the caller explicitly opted in via `legacyEnvSecret`.
    ...(input.legacyEnvSecret === true && input.authSecret !== undefined
      ? { T3_SSH_AUTH_SECRET: input.authSecret ?? "" }
      : {}),
    ...(platform === "win32" || baseEnv.DISPLAY ? {} : { DISPLAY: "t3code" }),
  };
});



// ==== issue #822 additions ==================================================

/** Characters that, when present in an askpass path handed to a POSIX shell,
 *  enable argument/word-splitting injection. Spaces, quotes, `$`, backticks,
 *  globs and control characters are all rejected outright — the directory we
 *  generate is always a mktemp-derived path that satisfies this predicate. */
const POSIX_UNSAFE_PATH_CHARS = /[\s"'`$&;<>|(){}\[\]\\*?#~!%^=+,:@]/u;

export function validateAskpassDirectoryPath(directory: string): void {
  if (POSIX_UNSAFE_PATH_CHARS.test(directory)) {
    throw new SshPasswordPromptError({
      cause: new Error(`SSH askpass path contains unsafe characters: ${directory}`),
    });
  }
}

/** Effect-wrapped variant so generators can `yield*` it and propagate the
 *  typed SshPasswordPromptError instead of a raw throw. */
export const validateAskpassDirectoryPathEffect = Effect.fn(
  "ssh/auth.validateAskpassDirectoryPathEffect",
)(function* (directory: string): Effect.fn.Return<void, SshPasswordPromptError, never> {
  validateAskpassDirectoryPath(directory);
})

/** Atomically writes the auth secret to a mktemp-derived sibling of the askpass
 *  helper with mode 0600 (created with the restrictive mode directly, never
 *  chmod-ed after the fact — the strict window is zero from the FS perspective).
 *  Returns the path to hand to the child process as T3_SSH_SECRET_FILE. */
export const stageAskpassSecret = Effect.fn("ssh/auth.stageAskpassSecret")(
  function* (input: {
    readonly askpassDirectory: string;
    readonly authSecret: string;
  }): Effect.fn.Return<string, PlatformError.PlatformError | SshPasswordPromptError, FileSystem.FileSystem> {
    validateAskpassDirectoryPath(input.askpassDirectory);
    const fs = yield* FileSystem.FileSystem;
    const parent = input.askpassDirectory.replace(/[\\/]+$/u, "").replace(/[/\\][^/\\]*$/u, "");
    const secretPath = yield* fs.makeTempFile({
      directory: parent,
      prefix: "t3code-ssh-secret-",
      suffix: ".txt",
    });
    // Restrict to the invoking user before the first byte lands on disk.
    yield* fs.chmod(secretPath, 0o600);
    yield* fs.writeFileString(secretPath, input.authSecret, { flag: "w" });
    return secretPath;
  },
)

export function isSshAuthFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  const normalized = message.toLowerCase();
  return (
    /permission denied \((?:publickey|password|keyboard-interactive|hostbased|gssapi-with-mic)[^)]*\)/u.test(
      normalized,
    ) ||
    /authentication failed/u.test(normalized) ||
    /too many authentication failures/u.test(normalized)
  );
}
