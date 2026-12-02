import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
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
  "@threadlines/ssh/auth/SshPasswordPrompt",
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
}

const SSH_ASKPASS_DIR_NAME = "threadlines-ssh-askpass";

function joinSshAskpassPath(
  directory: string,
  fileName: string,
  platform: NodeJS.Platform,
): string {
  const trimmed = directory.replace(/[\\/]+$/u, "");
  return platform === "win32" ? `${trimmed}\\${fileName}` : `${trimmed}/${fileName}`;
}

export const ASKPASS_POSIX_SCRIPT = `#!/bin/sh
# Invoked by ssh via SSH_ASKPASS when Threadlines re-runs ssh with a cached password
# from the renderer's in-app prompt. Refuse host-key confirmation prompts so a
# password is never echoed into them, and fail loudly if the secret is missing.
case "$(printf '%s' "\${1:-}" | tr '[:upper:]' '[:lower:]')" in
  *"are you sure you want to continue connecting"*|*"yes/no"*|*"authenticity of host"*|*"host key"*)
    printf 'Threadlines ssh-askpass refused a host-key prompt.\\n' >&2
    exit 1
    ;;
esac
if [ "\${THREADLINES_SSH_AUTH_SECRET+x}" = "x" ]; then
  printf "%s\\n" "$THREADLINES_SSH_AUTH_SECRET"
  exit 0
fi
printf 'Threadlines ssh-askpass invoked without THREADLINES_SSH_AUTH_SECRET.\\n' >&2
exit 1
`;

export const ASKPASS_WINDOWS_LAUNCHER_SCRIPT = `@echo off\r
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0ssh-askpass.ps1" %*\r
`;

export const ASKPASS_WINDOWS_SCRIPT = `# Invoked by ssh via SSH_ASKPASS (through ssh-askpass.cmd) when Threadlines re-runs\r
# ssh with a cached password from the renderer's in-app prompt. Refuse host-key\r
# confirmation prompts so a password is never echoed into them, and fail loudly\r
# if the secret is missing.\r
$prompt = ($args -join " ").ToLowerInvariant()\r
if ($prompt.Contains("are you sure you want to continue connecting") -or $prompt.Contains("yes/no") -or $prompt.Contains("authenticity of host") -or $prompt.Contains("host key")) {\r
  [Console]::Error.WriteLine("Threadlines ssh-askpass refused a host-key prompt.")\r
  exit 1\r
}\r
if ($null -ne $env:THREADLINES_SSH_AUTH_SECRET) {\r
  [Console]::Out.WriteLine($env:THREADLINES_SSH_AUTH_SECRET)\r
  exit 0\r
}\r
[Console]::Error.WriteLine("Threadlines ssh-askpass invoked without THREADLINES_SSH_AUTH_SECRET.")\r
exit 1\r
`;

let cachedDefaultSshAskpassDirectory: string | null = null;
let pendingDefaultSshAskpassDirectory: Deferred.Deferred<
  string,
  PlatformError.PlatformError
> | null = null;

export const getDefaultSshAskpassDirectory = Effect.fn("ssh/auth.getDefaultSshAskpassDirectory")(
  function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    for (;;) {
      if (
        cachedDefaultSshAskpassDirectory !== null &&
        (yield* fs.exists(cachedDefaultSshAskpassDirectory))
      ) {
        return cachedDefaultSshAskpassDirectory;
      }
      const existing = pendingDefaultSshAskpassDirectory;
      if (existing !== null) {
        const joined = yield* Effect.exit(Deferred.await(existing));
        if (Exit.isSuccess(joined)) {
          return joined.value;
        }
        if (!Cause.hasInterruptsOnly(joined.cause)) {
          return yield* Effect.failCause(joined.cause);
        }
        continue;
      }
      const created = yield* Deferred.make<string, PlatformError.PlatformError>();
      pendingDefaultSshAskpassDirectory = created;
      return yield* Effect.gen(function* () {
        const parentDirectory = yield* fs.makeTempDirectory({ prefix: "threadlines-ssh-runtime-" });
        const directory = path.join(parentDirectory, SSH_ASKPASS_DIR_NAME);
        yield* fs.makeDirectory(directory, { recursive: true });
        cachedDefaultSshAskpassDirectory = directory;
        return directory;
      }).pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            if (pendingDefaultSshAskpassDirectory === created) {
              pendingDefaultSshAskpassDirectory = null;
            }
          }).pipe(Effect.andThen(Deferred.done(created, exit)), Effect.ignore),
        ),
      );
    }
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
  PlatformError.PlatformError,
  FileSystem.FileSystem | Path.Path
> {
  const baseEnv = { ...(input.baseEnv ?? process.env) };
  if (!input.interactiveAuth) {
    return baseEnv;
  }

  const platform = input.platform ?? process.platform;
  const directory = input.askpassDirectory ?? (yield* getDefaultSshAskpassDirectory());
  const sshAskpass = yield* ensureSshAskpassHelpers({ directory, platform });

  return {
    ...baseEnv,
    SSH_ASKPASS: sshAskpass,
    SSH_ASKPASS_REQUIRE: "force",
    ...(input.authSecret === undefined
      ? {}
      : { THREADLINES_SSH_AUTH_SECRET: input.authSecret ?? "" }),
    ...(platform === "win32" || baseEnv.DISPLAY ? {} : { DISPLAY: "threadlines" }),
  };
});

export function isSshAuthFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  const normalized = message.toLowerCase();
  const permissionMarker = "permission denied (";
  const permissionStart = normalized.indexOf(permissionMarker);
  const permissionEnd =
    permissionStart === -1
      ? -1
      : normalized.indexOf(")", permissionStart + permissionMarker.length);
  const firstMethod =
    permissionStart === -1 || permissionEnd === -1
      ? null
      : (normalized
          .slice(permissionStart + permissionMarker.length, permissionEnd)
          .split(",", 1)[0]
          ?.trim() ?? null);
  const recognizedMethods = new Set([
    "publickey",
    "password",
    "keyboard-interactive",
    "hostbased",
    "gssapi-with-mic",
  ]);
  return (
    (firstMethod !== null && recognizedMethods.has(firstMethod)) ||
    normalized.includes("authentication failed") ||
    normalized.includes("too many authentication failures")
  );
}
