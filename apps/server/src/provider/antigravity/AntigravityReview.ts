import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, sep } from "node:path";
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

// The CLI starts outside the project. Deny child commands even if the agent
// would run them without an ACP permission request. Only its own temporary
// profile is writable. Paths are parameters, never sandbox source.
const policy = `(version 1)
(allow default)
(deny file-write* process-exec appleevent-send)
(deny file-read* (subpath (param "USER")))
(allow file-read* (subpath (param "CHECKOUT")) (literal (param "AGENT")))
(allow file-read* file-write* (subpath (param "TEMP")))
(allow file-write* (literal "/dev/null"))
(allow process-exec (literal (param "AGENT")))`;

export function reviewSandboxArgs(input: { agent: string; checkout: string; temp: string }) {
  return [
    "-D",
    "AGENT=" + input.agent,
    "-D",
    "CHECKOUT=" + input.checkout,
    "-D",
    "USER=" + homedir(),
    "-D",
    "TEMP=" + input.temp,
    "-p",
    policy,
    input.agent,
  ];
}

// The checkout is outside the CLI's temporary workspace. Antigravity can
// end the entire review when a single permission request is declined.
function allowReviewRead(checkout: string, call: ToolCallUpdate): Effect.Effect<boolean> {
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
    Object.keys(input).some((key) => !["Path", "StartLine", "EndLine"].includes(key)) ||
    call.locations?.some(({ path }) => path !== input.Path) ||
    call.content?.some((part) => part.type === "diff" || part.type === "terminal")
  )
    return Effect.succeed(false);
  const file = input.Path;
  return Effect.tryPromise(() => fs.realpath(file)).pipe(
    Effect.map((resolved) => resolved.startsWith(checkout + sep)),
    Effect.catch(() => Effect.succeed(false)),
  );
}

export const makeAntigravityReview = (input: {
  executable: string;
  checkout: string;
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
    if (checkout === sep || checkout === homedir() || root.startsWith(checkout + sep)) {
      return yield* Effect.fail(
        new SideRuntimeHomeError(
          "Choose a project folder separate from the review's temporary home.",
        ),
      );
    }
    // On macOS the CLI can fail TLS verification when it runs from the
    // sandboxed user home. Clone it outside the review's writable directory.
    const agent = join(root, "antigravity");
    yield* Effect.tryPromise(async () => {
      await fs.mkdir(cwd, { recursive: true, mode: 0o700 });
      await fs.copyFile(input.executable, agent, fs.constants.COPYFILE_FICLONE);
    });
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
        ...reviewSandboxArgs({ temp, checkout, agent }),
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
    return { spawn, approvals: (call: ToolCallUpdate) => allowReviewRead(checkout, call) };
  });
