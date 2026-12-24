import * as Schema from "effect/Schema";

import { AcpRegistryRecipeDigest } from "./acpRegistry.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
import { EnvironmentId, AuthSessionId, TrimmedNonEmptyString } from "./baseSchemas.ts";

const Id = TrimmedNonEmptyString.check(Schema.isMaxLength(80));
const Offer = { offerId: Id, version: Id };

export const FleetDesktopCommand = Schema.Union([
  Schema.Struct({ action: Schema.Literal("status") }),
  Schema.Struct({ action: Schema.Literal("check") }),
  Schema.Struct({ action: Schema.Literal("download"), ...Offer }),
  Schema.Struct({ action: Schema.Literal("restart"), ...Offer, requestId: Id }),
]);
export type FleetDesktopCommand = typeof FleetDesktopCommand.Type;

export const FleetIdleTarget = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("app"), ...Offer, currentVersion: Id }),
  Schema.Struct({
    kind: Schema.Literal("agent"),
    provider: ProviderDriverKind,
    instanceId: ProviderInstanceId,
    currentVersion: Id,
    version: Id,
  }),
]);
export type FleetIdleTarget = typeof FleetIdleTarget.Type;

export const FleetIdleUpdate = Schema.Struct({
  requestId: Id,
  target: FleetIdleTarget,
  expiresAt: Schema.Number,
  canCancel: Schema.Boolean,
  waitingFor: Schema.optionalKey(Schema.String),
  /** Asked to wait for agents only: busy terminals don't hold it up. */
  stopTerminals: Schema.optionalKey(Schema.Boolean),
  phase: Schema.Literals([
    "waiting",
    "downloading",
    "installing",
    "expired",
    "revoked",
    "changed",
    "failed",
    "updated",
  ]),
});
export type FleetIdleUpdate = typeof FleetIdleUpdate.Type;

export function hasPendingIdleUpdate(update: FleetIdleUpdate | undefined) {
  return (
    update?.phase === "waiting" || update?.phase === "downloading" || update?.phase === "installing"
  );
}

export const FleetUpdateRequest = Schema.Struct({
  environmentId: EnvironmentId,
  reviewId: Schema.optionalKey(Id),
  keepThreads: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  /** Opt-in to bypass soft active-work blockers (active threads, terminals, approvals, scheduled work). */
  force: Schema.optionalKey(Schema.Boolean),
  /** Refuse a forced restart if Continue after a restart was turned off after review. */
  expectContinueAfterRestart: Schema.optionalKey(Schema.Boolean),
  command: Schema.Union([
    FleetDesktopCommand,
    Schema.Struct({
      action: Schema.Literal("schedule"),
      target: FleetIdleTarget,
      hours: Schema.Literals([1, 4, 8]),
      /**
       * Wait for agents, not for commands in terminals. The requester was told
       * the restart stops them. A dev server would hold it up for good.
       */
      stopTerminals: Schema.optionalKey(Schema.Boolean),
    }),
    Schema.Struct({ action: Schema.Literal("cancelIdle"), requestId: Id }),
    Schema.Struct({ action: Schema.Literal("inspect") }),
    Schema.Struct({
      action: Schema.Literal("agent"),
      provider: ProviderDriverKind,
      instanceId: ProviderInstanceId,
      currentVersion: Schema.NullOr(Schema.String),
      version: TrimmedNonEmptyString,
      recipeDigest: Schema.optionalKey(AcpRegistryRecipeDigest),
    }),
    Schema.Struct({
      action: Schema.Literal("access"),
      sessionId: AuthSessionId,
      allowed: Schema.optionalKey(Schema.Boolean),
      forceAllowed: Schema.optionalKey(Schema.Boolean),
    }),
  ]),
});
export type FleetUpdateRequest = typeof FleetUpdateRequest.Type;

// Only the desktop can choose the channel and offer. No feed URLs, paths or updater logs cross the bridge.
export const FleetDesktopStatus = Schema.Struct({
  currentVersion: Id,
  channel: Schema.Literals(["latest", "nightly"]),
  offerId: Schema.NullOr(Id),
  version: Schema.NullOr(Id),
  stage: Schema.Literals([
    "idle",
    "checking",
    "current",
    "available",
    "downloading",
    "downloaded",
    "restarting",
    "error",
  ]),
  checking: Schema.optionalKey(Schema.Boolean),
  /** The desktop rejected the command before dispatch because a check began. */
  deferredByCheck: Schema.optionalKey(Schema.Literal(true)),
  downloadedAt: Schema.NullOr(Schema.String),
  percent: Schema.NullOr(Schema.Number),
  error: Schema.NullOr(Schema.Literals(["check", "download", "install"])),
});
export type FleetDesktopStatus = typeof FleetDesktopStatus.Type;

export const FleetUpdateStatus = Schema.Struct({
  desktop: Schema.NullOr(FleetDesktopStatus),
  idleUpdate: Schema.optionalKey(FleetIdleUpdate),
  /** Bound to the authenticated session and server that supplied the idle check. */
  reviewId: Schema.optionalKey(Id),
  agentVersion: Schema.optionalKey(TrimmedNonEmptyString),
  failedMoves: Schema.optionalKey(
    Schema.Array(Schema.Struct({ key: Schema.String, title: Schema.String })),
  ),
  allowed: Schema.Boolean,
  /** Whether this session may force a desktop restart while soft work is active. */
  forceAllowed: Schema.optionalKey(Schema.Boolean),
  grants: Schema.optionalKey(Schema.Array(AuthSessionId)),
  /** Paired client sessions allowed to force desktop restarts while busy. */
  forceGrants: Schema.optionalKey(Schema.Array(AuthSessionId)),
  blockers: Schema.Array(Schema.String),
  /** Subset of blockers that cannot be bypassed even when forcing (transfers, agent updates, unknown state). */
  hardBlockers: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Whether the host currently has Continue after a restart turned on. */
  continueAfterRestart: Schema.optionalKey(Schema.Boolean),
  lastRestart: Schema.NullOr(
    Schema.Struct({
      requestId: Id,
      version: Id,
      outcome: Schema.Literals(["restarting", "verified", "unconfirmed"]),
    }),
  ),
});
export type FleetUpdateStatus = typeof FleetUpdateStatus.Type;

export class FleetUpdateError extends Schema.TaggedError<FleetUpdateError>()("FleetUpdateError", {
  message: Schema.String,
  /** The host declined the action before starting it. */
  refused: Schema.optionalKey(Schema.Boolean),
}) {}
