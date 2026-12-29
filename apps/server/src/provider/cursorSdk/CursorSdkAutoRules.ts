// @effect-diagnostics nodeBuiltinImport:off - reads one small project file and fingerprints it
/**
 * Rules a project gives Smart Auto in `.cursor/permissions.json`.
 *
 * Grok reads the file itself. We read it only to say in the chat that the project steers which
 * actions Smart Auto allows or blocks, since a cloned repo can bring such a file along.
 *
 * @module provider/cursorSdk/CursorSdkAutoRules
 */
import { createHash } from "node:crypto";
import * as NodeFS from "node:fs/promises";
import * as NodePath from "node:path";

import { fromLenientJson } from "@threadlines/shared/schemaJson";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const MAX_RULES_FILE_BYTES = 1024 * 1024;
export const CURSOR_AUTO_RULES_FILE = ".cursor/permissions.json";

export interface CursorAutoRules {
  readonly allow: number;
  readonly block: number;
  /** Changes whenever a rule does. */
  readonly fingerprint: string;
}

const decodeRulesFile = Schema.decodeUnknownOption(fromLenientJson(Schema.Unknown));

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const uniqueStrings = (value: unknown): ReadonlyArray<string> =>
  Array.isArray(value)
    ? [...new Set(value.filter((item): item is string => typeof item === "string"))]
    : [];

/** The rules as Cursor reads them, or `undefined` when the file sets none. */
export function parseCursorAutoRules(text: string): CursorAutoRules | undefined {
  const file = Option.getOrUndefined(decodeRulesFile(text));
  if (!isRecord(file)) return undefined;
  const rules = file.autoReview ?? file.autoRun;
  if (!isRecord(rules)) return undefined;
  const allow = uniqueStrings(rules.allow_instructions);
  const block = uniqueStrings(rules.block_instructions);
  if (allow.length === 0 && block.length === 0) return undefined;
  return {
    allow: allow.length,
    block: block.length,
    fingerprint: createHash("sha256")
      .update(JSON.stringify([allow, block]))
      .digest("hex")
      .slice(0, 16),
  };
}

export const readCursorAutoRules = (
  directory: string,
): Effect.Effect<CursorAutoRules | undefined> =>
  Effect.tryPromise(async () => {
    const path = NodePath.join(directory, CURSOR_AUTO_RULES_FILE);
    const info = await NodeFS.stat(path);
    if (!info.isFile() || info.size > MAX_RULES_FILE_BYTES) return undefined;
    return parseCursorAutoRules(await NodeFS.readFile(path, "utf8"));
  }).pipe(Effect.orElseSucceed(() => undefined));

export function cursorAutoRulesNotice(rules: CursorAutoRules): string {
  const counted = (count: number, kind: "allow" | "block") =>
    count > 0 ? [`${count} ${kind} ${count === 1 ? "rule" : "rules"}`] : [];
  const parts = [...counted(rules.allow, "allow"), ...counted(rules.block, "block")];
  // What the file says, not what is in effect: a Cursor team's own rules can replace these.
  return `This project's ${CURSOR_AUTO_RULES_FILE} has ${parts.join(" and ")} for Smart Auto.`;
}
