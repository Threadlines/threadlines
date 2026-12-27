/**
 * Antigravity for evals: its own copy of Google's CLI, its own signed-in
 * profile and its own stand-in for `~/.gemini`, all under the eval home.
 * Nothing here reads or changes the developer's Antigravity in Threadlines
 * or their `~/.gemini`.
 */
// @effect-diagnostics nodeBuiltinImport:off
import * as fs from "node:fs";
import * as nodePath from "node:path";

import type { AntigravitySettings } from "@threadlines/contracts";
import { compareSemverVersions } from "@threadlines/shared/semver";
import * as Effect from "effect/Effect";

import type { AcpProviderDescriptor } from "../../src/provider/acp/AcpProviderDescriptor.ts";
import {
  makeAntigravityDescriptor,
  validateAntigravityRuntime,
} from "../../src/provider/acp/AntigravityAcpSupport.ts";
import {
  antigravityInstancePaths,
  antigravityTokenPath,
  readAntigravitySavedSignIn,
} from "../../src/provider/antigravity/AntigravityProfile.ts";
import { antigravityReleaseFor } from "../../src/provider/antigravity/AntigravityRelease.ts";
import { makeAntigravityReleaseSource } from "../../src/provider/antigravity/AntigravityReleaseSource.ts";
import { makeAntigravityRuntime } from "../../src/provider/antigravity/AntigravityRuntime.ts";
import {
  antigravitySettingsPath,
  type AntigravitySignInConfig,
  writeAntigravityProfileSettings,
} from "../../src/provider/antigravity/AntigravitySignInMethod.ts";
import type { EventNdjsonLogger } from "../../src/provider/Layers/EventNdjsonLogger.ts";
import { EVAL_HOME, EvalSetupError } from "./isolation.ts";

/** Laid out like a Threadlines data folder, which is what the provider's own code expects. */
export const EVAL_ANTIGRAVITY_HOME = nodePath.join(EVAL_HOME, "antigravity");
export const EVAL_ANTIGRAVITY_PATHS = antigravityInstancePaths(
  EVAL_ANTIGRAVITY_HOME,
  "antigravity",
);
/**
 * Where the agent finds `.gemini`, the user's own rules and skills, in place
 * of the real home. It sits beside the data folder because Threadlines never
 * shares rules or skills from inside its own data.
 */
export const EVAL_ANTIGRAVITY_USER_HOME = nodePath.join(EVAL_HOME, "antigravity-home");

/** The only sign-in evals use: a personal Google account's plan, never a key or a Cloud project. */
export const EVAL_ANTIGRAVITY_SIGN_IN: AntigravitySignInConfig = {
  method: "oauth-personal",
  project: "",
  location: "",
  key: "",
};

const platformRelease = antigravityReleaseFor(process.platform, process.arch);

const releases =
  platformRelease === undefined
    ? undefined
    : makeAntigravityReleaseSource({
        builtIn: platformRelease,
        assetKey: platformRelease.assetKey,
      });

const runtime =
  platformRelease === undefined
    ? undefined
    : makeAntigravityRuntime({
        root: nodePath.join(EVAL_ANTIGRAVITY_HOME, "tools", "agy", platformRelease.assetKey),
        validate: validateAntigravityRuntime,
      });

/** The eval's own copy of Google's CLI. Installs the newest when there is none, or to update it. */
export const evalAntigravityProgram = (options: { readonly update: boolean }) =>
  Effect.gen(function* () {
    if (runtime === undefined || releases === undefined) {
      return yield* Effect.fail(new EvalSetupError("Google has no Antigravity for this computer."));
    }
    const installed = yield* runtime.installed;
    if (installed === undefined || options.update) {
      const newest = yield* releases.newest;
      if (installed === undefined || compareSemverVersions(installed.version, newest.version) < 0) {
        yield* runtime.install(newest);
      }
    }
    const ready = yield* runtime.installed;
    if (ready === undefined) {
      return yield* Effect.fail(new EvalSetupError("Antigravity didn't install."));
    }
    return ready;
  });

/** Whether the eval profile holds a Google sign-in of its own. */
export const evalAntigravitySignedIn = readAntigravitySavedSignIn(
  EVAL_ANTIGRAVITY_PATHS.profileDir,
).pipe(Effect.map((saved) => saved.cli));

const readJson = (file: string): Record<string, unknown> => {
  if (!fs.existsSync(file)) return {};
  const text = fs.readFileSync(file, "utf8").trim();
  return text.length === 0 ? {} : (JSON.parse(text) as Record<string, unknown>);
};

/** Why a session must not start, or null: a personal account's plan, and no tool servers but ours. */
export const evalAntigravityProblem = Effect.gen(function* () {
  if (!(yield* evalAntigravitySignedIn)) {
    return `Antigravity isn't signed in at ${EVAL_ANTIGRAVITY_HOME}. Sign in once: node scripts/eval-antigravity-sign-in.ts`;
  }
  const { profileDir } = EVAL_ANTIGRAVITY_PATHS;
  const { auth } = readJson(antigravitySettingsPath(profileDir)) as { auth?: { type?: unknown } };
  if (auth?.type !== EVAL_ANTIGRAVITY_SIGN_IN.method) {
    return `Antigravity in the eval folder uses the sign-in ${String(auth?.type)}, not a Google account's plan.`;
  }
  // Google's sign-in page offers a business account too, which a Cloud project pays for.
  const token = antigravityTokenPath(profileDir);
  if (readJson(token).auth_method !== "consumer") {
    return `The eval's Antigravity isn't signed in with a personal Google account. Delete ${token}, sign in again and choose Continue with Google.`;
  }
  const { mcpServers } = readJson(nodePath.join(profileDir, "config", "mcp_config.json"));
  const plugins = nodePath.join(profileDir, "config", "plugins");
  const added = [
    ...Object.keys((mcpServers ?? {}) as Record<string, unknown>),
    ...(fs.existsSync(plugins) ? fs.readdirSync(plugins) : []),
  ];
  return added.length > 0
    ? `Antigravity in the eval folder has MCP servers or plugins of its own (${added.join(", ")}).`
    : null;
});

/** Checks the eval's Antigravity before a run, to fail early with a clear reason. */
export async function checkAntigravityEvalSetup(): Promise<void> {
  await Effect.runPromise(evalAntigravityProgram({ update: false }));
  await Effect.runPromise(
    writeAntigravityProfileSettings(EVAL_ANTIGRAVITY_PATHS.profileDir, EVAL_ANTIGRAVITY_SIGN_IN),
  );
  const problem = await Effect.runPromise(evalAntigravityProblem);
  if (problem !== null) throw new EvalSetupError(problem);
}

/** What an eval may change about an Antigravity session. */
export interface AntigravitySessionChanges {
  /** Rewrites what Threadlines adds to Antigravity's system prompt. */
  readonly editAntigravityPrompt?: (text: string) => string;
}

/**
 * Production's Antigravity on the eval profile. Each process is checked right
 * before it starts, and `onBlocked` hears why one was stopped.
 */
export function makeEvalAntigravityDescriptor(
  onBlocked: (reason: string) => void,
  changes: AntigravitySessionChanges = {},
): AcpProviderDescriptor<AntigravitySettings> {
  const real = makeAntigravityDescriptor({
    paths: EVAL_ANTIGRAVITY_PATHS,
    runtime,
    releases,
    signIn: EVAL_ANTIGRAVITY_SIGN_IN,
  });
  const { spawn, systemPromptAppend, ...rest } = real;
  const edit = changes.editAntigravityPrompt ?? ((text: string) => text);
  return {
    ...rest,
    spawn: (settings, cwd, environment = process.env, launch) =>
      Effect.gen(function* () {
        const problem = yield* evalAntigravityProblem;
        if (problem !== null) {
          onBlocked(problem);
          return yield* Effect.die(new EvalSetupError(problem));
        }
        // The user's rules and skills are looked up under HOME while the
        // process is prepared; the agent itself keeps the real one.
        const planned = spawn(
          settings,
          cwd,
          { ...environment, HOME: EVAL_ANTIGRAVITY_USER_HOME },
          launch,
        );
        const plan = Effect.isEffect(planned) ? yield* planned : planned;
        return { ...plan, env: { ...plan.env, HOME: environment.HOME } };
      }),
    ...(systemPromptAppend === undefined
      ? {}
      : {
          systemPromptAppend: {
            ...systemPromptAppend,
            buildSessionMeta: (initialized, append) =>
              systemPromptAppend.buildSessionMeta(initialized, edit(append)),
          },
        }),
  };
}

/** What a run's agent did, one JSON message per line, in the run's own folder. */
export const antigravityTranscriptFile = (rootDir: string) =>
  nodePath.join(rootDir, "antigravity-transcript.jsonl");

/**
 * Keeps each message sent to the agent and each tool call it reports, whole,
 * as they cross the wire. The app's own activities keep only part of a result.
 */
export function antigravityTranscriptLogger(rootDir: string): EventNdjsonLogger {
  const file = antigravityTranscriptFile(rootDir);
  let rest = "";
  const keep = (line: string) => {
    if (/"method":"session\/prompt"|"sessionUpdate":"tool_call(_update)?"/.test(line)) {
      fs.appendFileSync(file, `${line}\n`);
    }
  };
  return {
    filePath: file,
    write: (record) =>
      Effect.sync(() => {
        const { payload } = (record as { event: { payload: unknown } }).event;
        const { direction, stage, payload: text } = payload as Record<string, unknown>;
        if (stage !== "raw" || typeof text !== "string") return;
        if (direction === "outgoing") return text.split("\n").forEach(keep);
        const lines = (rest + text).split("\n");
        rest = lines.pop()!;
        lines.forEach(keep);
      }),
    close: () => Effect.void,
  };
}
