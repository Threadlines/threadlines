// @effect-diagnostics nodeBuiltinImport:off
/**
 * Where Claude and Codex keep the history of their own conversations.
 *
 * @module workspace/agentHistoryDirs
 */
import * as NodeOS from "node:os";

import {
  ClaudeSettings,
  CodexSettings,
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  type ProviderInstanceConfig,
  type ServerSettings,
} from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { expandHomePath } from "../pathExpansion.ts";
import { resolveClaudeMainConfigDir } from "../provider/Drivers/ClaudeHome.ts";
import {
  mergeProviderInstanceEnvironment,
  readEnvVar,
} from "../provider/ProviderInstanceEnvironment.ts";

const decodeClaudeSettings = Schema.decodeUnknownOption(ClaudeSettings);
const decodeCodexSettings = Schema.decodeUnknownOption(CodexSettings);

/** An agent as set up in Threadlines. An empty one is the agent as the terminal runs it. */
export type AgentSetup = Pick<ProviderInstanceConfig, "config" | "environment">;

/** The `HOME` a Claude was given in its settings, or "". */
export function claudeHomePath(agent: AgentSetup): string {
  return Option.getOrUndefined(decodeClaudeSettings(agent.config ?? {}))?.homePath ?? "";
}

/**
 * Where a Claude keeps its conversations. That is the main folder: an extra
 * account links its history back to it.
 */
export const resolveClaudeProjectsDir = Effect.fn("resolveClaudeProjectsDir")(function* (
  agent: AgentSetup,
  serverEnvironment: NodeJS.ProcessEnv = process.env,
) {
  const path = yield* Path.Path;
  const configDir = yield* resolveClaudeMainConfigDir(
    { homePath: claudeHomePath(agent) },
    mergeProviderInstanceEnvironment(agent.environment, serverEnvironment),
  );
  return path.join(configDir, "projects");
});

/**
 * Where a Codex keeps its conversations. That is the shared home: a shadow
 * home links its history back to it.
 */
export const resolveCodexSessionsDir = Effect.fn("resolveCodexSessionsDir")(function* (
  agent: AgentSetup,
  serverEnvironment: NodeJS.ProcessEnv = process.env,
) {
  const path = yield* Path.Path;
  const settings = Option.getOrUndefined(decodeCodexSettings(agent.config ?? {}));
  const environment = mergeProviderInstanceEnvironment(agent.environment, serverEnvironment);
  const home =
    settings?.homePath ||
    // A shadow home without a home of its own shares the usual one.
    (settings?.shadowHomePath ? "" : readEnvVar(environment, "CODEX_HOME")?.trim()) ||
    path.join(NodeOS.homedir(), ".codex");
  return path.join(path.resolve(expandHomePath(home)), "sessions");
});

/**
 * The history folder in an extra account's own folder, or null for an agent
 * without one. Usually a link to the main one, but an account that already had
 * conversations keeps them there.
 */
export const resolveAccountHistoryDir = Effect.fn("resolveAccountHistoryDir")(function* (
  driver: "claudeAgent" | "codex",
  agent: AgentSetup,
) {
  const path = yield* Path.Path;
  const [folder, history] =
    driver === "codex"
      ? [Option.getOrUndefined(decodeCodexSettings(agent.config ?? {}))?.shadowHomePath, "sessions"]
      : [
          Option.getOrUndefined(decodeClaudeSettings(agent.config ?? {}))?.accountFolder,
          "projects",
        ];
  return folder ? path.join(path.resolve(expandHomePath(folder)), history) : null;
});

/** The history folders of the Claude and Codex that are there by default. */
export const resolveAgentHistoryDirs = Effect.fn("resolveAgentHistoryDirs")(function* (
  settings: ServerSettings,
  serverEnvironment: NodeJS.ProcessEnv = process.env,
) {
  // An agent nobody has changed has no entry of its own yet.
  const saved = (driver: "claudeAgent" | "codex"): AgentSetup =>
    settings.providerInstances[defaultInstanceIdForDriver(ProviderDriverKind.make(driver))] ?? {
      config: settings.providers[driver],
    };
  return {
    claudeProjectsDir: yield* resolveClaudeProjectsDir(saved("claudeAgent"), serverEnvironment),
    codexSessionsDir: yield* resolveCodexSessionsDir(saved("codex"), serverEnvironment),
  };
});
