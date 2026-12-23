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

/**
 * The history folders of the Claude and Codex that are there by default,
 * wherever their home was moved to. Claude's is the main one: extra accounts
 * link their history back to it.
 */
export const resolveAgentHistoryDirs = Effect.fn("resolveAgentHistoryDirs")(function* (
  settings: ServerSettings,
  serverEnvironment: NodeJS.ProcessEnv = process.env,
) {
  const path = yield* Path.Path;
  // An agent nobody has changed has no entry of its own yet.
  const saved = (driver: "claudeAgent" | "codex") => {
    const instance =
      settings.providerInstances[defaultInstanceIdForDriver(ProviderDriverKind.make(driver))];
    return {
      config: instance ? (instance.config ?? {}) : settings.providers[driver],
      environment: mergeProviderInstanceEnvironment(instance?.environment, serverEnvironment),
    };
  };
  const claude = saved("claudeAgent");
  const codex = saved("codex");
  const claudeHome = Option.getOrUndefined(decodeClaudeSettings(claude.config))?.homePath ?? "";
  const codexHome =
    Option.getOrUndefined(decodeCodexSettings(codex.config))?.homePath ||
    readEnvVar(codex.environment, "CODEX_HOME")?.trim() ||
    path.join(NodeOS.homedir(), ".codex");
  return {
    claudeProjectsDir: path.join(
      yield* resolveClaudeMainConfigDir({ homePath: claudeHome }, claude.environment),
      "projects",
    ),
    codexSessionsDir: path.join(path.resolve(expandHomePath(codexHome)), "sessions"),
  };
});
