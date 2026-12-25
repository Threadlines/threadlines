import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, normalize, sep } from "node:path";
import * as Effect from "effect/Effect";
import type { ToolCallUpdate } from "effect-acp/schema";
import { ROOM_MCP_SERVER_NAME } from "../../mcp/roomToolAccess.ts";
import { antigravityDirectMcpTool, antigravityProxiedMcpTool } from "./AntigravityToolCalls.ts";
import {
  makeSideRuntimeHome,
  removeSideRuntimeHome,
  SideRuntimeHomeError,
} from "../sideRuntimeHome.ts";
import { antigravityEnvironment, antigravityTokenPath } from "./AntigravityProfile.ts";
import { antigravityLaunchArgs } from "./AntigravityRelease.ts";
import {
  antigravityCredentialEnvironment,
  writeAntigravityProfileSettings,
  type AntigravitySignInConfig,
} from "./AntigravitySignInMethod.ts";
import type { AntigravityUsageReader } from "./AntigravityUsage.ts";

const launcher = "/usr/bin/sandbox-exec";
export function supportsAntigravityReview(
  platform: NodeJS.Platform,
  binaryPath: string,
  signIn: AntigravitySignInConfig,
) {
  return (
    platform === "darwin" &&
    !binaryPath.trim() &&
    existsSync(launcher) &&
    (signIn.method !== "agent-platform" || Boolean(signIn.key))
  );
}

const isWithin = (folder: string, path: string) =>
  path === folder || path.startsWith(folder.endsWith(sep) ? folder : folder + sep);

/**
 * Where the user's files can be. The sandbox blocks reads here, apart from the
 * folders a review may read. The folder reviews keep their homes in is one:
 * each home holds a copy of the sign-in.
 */
const sealedFolders = (root: string) => [
  homedir(),
  "/Users",
  dirname(root),
  "/private/tmp",
  "/private/var/folders",
  "/private/var/tmp",
  "/Volumes",
];

/**
 * The CLI starts outside the project. Deny child commands even if the agent
 * would run them without an ACP permission request. Only its own temporary
 * profile is writable. Paths are parameters, never sandbox source.
 */
export function reviewSandboxArgs(input: {
  readonly agent: string;
  /** The review's own folder. Its `home` is the only place it can write. */
  readonly root: string;
  readonly readable: ReadonlyArray<string>;
}) {
  const params: string[] = [];
  const param = (name: string, path: string) => {
    params.push("-D", `${name}=${path}`);
    return `(param "${name}")`;
  };
  const subpaths = (name: string, paths: ReadonlyArray<string>) =>
    paths.map((path, index) => `(subpath ${param(`${name}_${index}`, path)})`).join(" ");
  const agent = param("AGENT", input.agent);
  // The CLI has to see the folder it runs from, not only its own file. Without
  // that macOS fails its TLS checks and every model ID comes back unknown.
  const agentFolder = param("AGENT_FOLDER", dirname(input.agent));
  const policy = `(version 1)
(allow default)
(deny file-write* process-exec appleevent-send)
(deny file-read* ${subpaths("SEALED", sealedFolders(input.root))})
(allow file-read* ${subpaths("READABLE", input.readable)} (literal ${agent}) (literal ${agentFolder}) (subpath ${param("ROOT", input.root)}))
(allow file-write* (subpath ${param("TEMP", join(input.root, "home"))}))
(allow file-write* (literal "/dev/null"))
(allow process-exec (literal ${agent}))`;
  return [...params, "-p", policy, input.agent];
}

const isMissingPath = (error: unknown) =>
  error instanceof Error &&
  "code" in error &&
  (error.code === "ENOENT" || error.code === "ENOTDIR");

// Let read_file report a missing path itself (see `allowReviewRead`), but only
// after checking the existing prefix for symlinks.
async function resolveReviewPath(file: string): Promise<string | undefined> {
  if (normalize(file) !== file) return undefined;
  try {
    return await fs.realpath(file);
  } catch (error) {
    if (!isMissingPath(error)) return undefined;
  }
  // A checkout can itself be reached through a link. Resolve the closest
  // existing entry, stopping even at a dangling link so realpath rejects it.
  let prefix = file;
  while (true) {
    try {
      await fs.lstat(prefix);
      break;
    } catch (error) {
      const parent = dirname(prefix);
      if (!isMissingPath(error) || parent === prefix) return undefined;
      prefix = parent;
    }
  }
  const resolved = await fs.realpath(prefix);
  return resolved + file.slice(prefix.length);
}

/** A setting that can't name a file: a number, a flag, a plain word, or a set of those. */
const isPlainSetting = (value: unknown): boolean =>
  typeof value === "object" && value !== null
    ? Object.values(value).every(isPlainSetting)
    : typeof value === "number" ||
      typeof value === "boolean" ||
      (typeof value === "string" && /^\w+$/.test(value));

/**
 * What a read may say besides its path. Numbers pick a part of the file:
 * StartLine, EndLine, and the ByteOffset a file over 46 KB is paged with. The
 * media options say how closely to look at a picture or a clip.
 */
const isReadSetting = ([key, value]: readonly [string, unknown]) =>
  typeof value === "number" ||
  ((key === "ImageOptions" || key === "VideoOptions") && isPlainSetting(value));

/**
 * Antigravity ends the whole review on one refusal, with no answer. So a read
 * the sandbox governs is let through: outside `readable` it comes back as an
 * ordinary file error, and the review carries on. Refused here is only what
 * the sandbox would let happen, above all a read of the review's own folder,
 * which holds a copy of the sign-in.
 */
function allowReviewRead(
  review: { readonly root: string; readonly readable: ReadonlyArray<string> },
  call: ToolCallUpdate,
): Effect.Effect<boolean> {
  if (call.name === "mcp_threadlines_room_room_diff" || call.name === "call_mcp_tool") {
    const mcp =
      call.name === "call_mcp_tool"
        ? antigravityProxiedMcpTool(call)
        : antigravityDirectMcpTool(call);
    return Effect.succeed(mcp?.server === ROOM_MCP_SERVER_NAME && mcp.tool === "room_diff");
  }
  const input = call.rawInput;
  if (
    call.name !== "read_file" ||
    call.kind !== "read" ||
    !input ||
    typeof input !== "object" ||
    !("Path" in input) ||
    typeof input.Path !== "string" ||
    !isAbsolute(input.Path) ||
    Object.entries(input).some((entry) => entry[0] !== "Path" && !isReadSetting(entry)) ||
    call.content?.some((part) => part.type === "diff" || part.type === "terminal")
  )
    return Effect.succeed(false);
  const file = input.Path;
  return Effect.tryPromise(() => resolveReviewPath(file)).pipe(
    // Antigravity can resolve a checkout link in locations but keep the
    // original spelling in Path. Both must name this same file.
    Effect.map(
      (resolved) =>
        resolved !== undefined &&
        !isWithin(review.root, resolved) &&
        [...review.readable, ...sealedFolders(review.root)].some((folder) =>
          isWithin(folder, resolved),
        ) &&
        !call.locations?.some(({ path }) => path !== file && path !== resolved),
    ),
    Effect.catch(() => Effect.succeed(false)),
  );
}

export const makeAntigravityReview = (input: {
  executable: string;
  checkout: string;
  /** Other folders the review may read. One that is missing or too wide is left out. */
  readRoots: ReadonlyArray<string>;
  profileDir: string;
  signIn: AntigravitySignInConfig;
  usage: AntigravityUsageReader | undefined;
}) =>
  Effect.gen(function* () {
    const root = yield* Effect.acquireRelease(makeSideRuntimeHome("antigravity"), (home) =>
      removeSideRuntimeHome(home).pipe(Effect.asVoid),
    );
    const temp = join(root, "home");
    const cwd = join(temp, "review");
    const profileDir = join(temp, ".gemini");
    const checkout = yield* Effect.tryPromise(() => fs.realpath(input.checkout));
    if (isWithin(checkout, homedir()) || isWithin(checkout, root)) {
      return yield* Effect.fail(
        new SideRuntimeHomeError(
          "Choose a project folder separate from the review's temporary home.",
        ),
      );
    }
    const others = yield* Effect.promise(() =>
      Promise.all(
        input.readRoots.map(async (folder) => {
          try {
            // One swapped for a link would open wherever that points.
            return (await fs.lstat(folder)).isDirectory() ? await fs.realpath(folder) : undefined;
          } catch {
            return undefined;
          }
        }),
      ),
    );
    const readRoots = [...new Set(others)].filter(
      (folder): folder is string =>
        folder !== undefined &&
        !isWithin(checkout, folder) &&
        !isWithin(folder, homedir()) &&
        !isWithin(folder, root),
    );
    const readable = [checkout, ...readRoots];
    yield* Effect.tryPromise(() => fs.mkdir(cwd, { recursive: true, mode: 0o700 }));
    // Run the installed CLI, never a copy of it: macOS checks a program the
    // first time it runs, which took about 2 seconds for each review's copy.
    const agent = yield* Effect.tryPromise(() => fs.realpath(input.executable));
    yield* writeAntigravityProfileSettings(profileDir, input.signIn);
    if (input.signIn.method === "oauth-personal" || input.signIn.method === "oauth-business") {
      const target = antigravityTokenPath(profileDir);
      const original = yield* Effect.tryPromise(async () => {
        const token = await fs.readFile(antigravityTokenPath(input.profileDir), "utf8");
        await fs.writeFile(target, token, { mode: 0o600 });
        return token;
      });
      const save = input.usage?.saveReviewRenewal;
      if (save)
        yield* Effect.addFinalizer(() =>
          Effect.tryPromise(() => fs.readFile(target, "utf8")).pipe(
            Effect.flatMap((next) => (next === original ? Effect.void : save(original, next))),
            Effect.ignore,
          ),
        );
    }
    const spawn = {
      command: launcher,
      args: [
        ...reviewSandboxArgs({ agent, root, readable }),
        ...antigravityLaunchArgs(profileDir),
        "--include-default-customizations=false",
      ],
      env: antigravityEnvironment({
        base: { HOME: temp, PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8" },
        profileDir,
        tempDir: temp,
        platform: "darwin",
        credentials: antigravityCredentialEnvironment(input.signIn, {}),
      }),
      cwd,
      inheritEnv: false,
      shell: false,
    } as const;
    return {
      spawn,
      readRoots,
      approvals: (call: ToolCallUpdate) => allowReviewRead({ root, readable }, call),
    };
  });
