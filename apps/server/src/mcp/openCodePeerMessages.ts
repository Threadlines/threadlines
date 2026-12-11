import { createHash, randomBytes } from "node:crypto";
import {
  PEER_MESSAGE_CHAR_LIMIT,
  peerMessageCharLimit,
  type ThreadId,
  type TurnId,
} from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import { mcpSessionRegistry, type McpInvocationScope } from "./McpSessionRegistry.ts";

type SendInput = {
  readonly threadId: string;
  readonly targetProjectId?: string | undefined;
  readonly message: string;
  readonly mode?: "wake" | "quiet" | undefined;
};
type Outcome = { readonly outcome: string; readonly detail: string };
type ConfirmSend = (turnId: TurnId) => Effect.Effect<Outcome>;

const staged = new Map<
  string,
  {
    sessionKey: ThreadId;
    generation: number;
    digest: string;
    expiresAt: number;
    expiry: ReturnType<typeof setTimeout>;
    confirm: ConfirmSend;
  }
>();
const TTL_MS = 60_000;
const unavailable: Outcome = {
  outcome: "refused",
  detail: "This send could not be verified for this turn. Request it again.",
};

function forget(receipt: string) {
  const item = staged.get(receipt);
  if (item) clearTimeout(item.expiry);
  staged.delete(receipt);
}

mcpSessionRegistry.onRevoke((sessionKey, generation) => {
  for (const [receipt, item] of staged) {
    if (item.sessionKey === sessionKey && item.generation === generation) forget(receipt);
  }
});

function digest(input: unknown) {
  if (
    !input ||
    typeof input !== "object" ||
    !("threadId" in input) ||
    !("message" in input) ||
    typeof input.threadId !== "string" ||
    typeof input.message !== "string"
  )
    return undefined;
  const mode = "mode" in input ? input.mode : undefined;
  if (mode !== undefined && mode !== "wake" && mode !== "quiet") return undefined;
  const targetProjectId = "targetProjectId" in input ? input.targetProjectId : undefined;
  if (
    targetProjectId !== undefined &&
    (typeof targetProjectId !== "string" ||
      !targetProjectId.trim() ||
      targetProjectId.length > PEER_MESSAGE_CHAR_LIMIT)
  )
    return undefined;
  return createHash("sha256")
    .update(
      JSON.stringify([
        input.threadId,
        input.message,
        mode ?? "wake",
        ...(targetProjectId === undefined ? [] : [targetProjectId]),
      ]),
    )
    .digest("hex");
}

/** Folder credentials stage only. The provider's own root tool completion supplies the sender. */
export function stageOpenCodePeerSend(
  scope: McpInvocationScope,
  input: SendInput,
  confirm: ConfirmSend,
): string | undefined {
  if (
    !scope.toolDirectory ||
    scope.side ||
    !scope.roomTools.has("thread_peer_send") ||
    !input.threadId.trim() ||
    input.threadId.length > PEER_MESSAGE_CHAR_LIMIT ||
    !input.message.trim() ||
    input.message.length > peerMessageCharLimit(input.mode ?? "wake") ||
    staged.size >= 256
  )
    return undefined;
  const forRuntime = Array.from(staged.values()).filter(
    (item) => item.generation === scope.generation,
  );
  if (forRuntime.length >= 8) return undefined;
  const argumentDigest = digest(input);
  if (!argumentDigest) return undefined;
  const receipt = randomBytes(24).toString("base64url");
  const expiry = setTimeout(() => forget(receipt), TTL_MS);
  expiry.unref();
  staged.set(receipt, {
    sessionKey: scope.sessionKey,
    generation: scope.generation,
    digest: argumentDigest,
    expiresAt: Date.now() + TTL_MS,
    expiry,
    confirm,
  });
  return receipt;
}

function readReceipt(content: readonly unknown[] | undefined) {
  if (content?.length !== 1) return undefined;
  const part = content[0];
  if (
    !part ||
    typeof part !== "object" ||
    !("type" in part) ||
    part.type !== "text" ||
    !("text" in part) ||
    typeof part.text !== "string" ||
    part.text.length > 1024
  )
    return undefined;
  try {
    const result: unknown = JSON.parse(part.text);
    if (
      result &&
      typeof result === "object" &&
      "outcome" in result &&
      result.outcome === "awaiting_provider" &&
      "receipt" in result &&
      typeof result.receipt === "string"
    )
      return result.receipt;
  } catch {
    // Other tool output is never proof of a matching send.
  }
  return undefined;
}

/** Only the adapter invokes this after matching the root session, turn, call ID and exact tool name. */
export function confirmOpenCodePeerSend(
  sessionKey: ThreadId,
  generation: number,
  turnId: TurnId,
  input: unknown,
  content: readonly unknown[] | undefined,
): Effect.Effect<Outcome> {
  return Effect.gen(function* () {
    const receipt = readReceipt(content);
    const item = receipt === undefined ? undefined : staged.get(receipt);
    if (
      !receipt ||
      !item ||
      item.generation !== generation ||
      item.sessionKey !== sessionKey ||
      item.digest !== digest(input) ||
      item.expiresAt <= Date.now()
    )
      return unavailable;
    forget(receipt);
    if (!(yield* mcpSessionRegistry.isLive(sessionKey, generation))) return unavailable;
    return yield* item.confirm(turnId);
  });
}
