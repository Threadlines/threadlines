/**
 * ComputerLinks: what the `links.*` client methods do.
 * It makes this computer's single-use link invites,
 * accepts another computer's invite as that computer's `peer` device, lists
 * both directions with their live state, and changes or removes them.
 *
 * Removing an outbound link unlinks (Rev 4 "Unlink"): the other computer is
 * told (`peer.unlink`), and only once it has its half done is the link
 * deleted here. One it can't reach stays `unlinking`, unusable, and is told
 * again at startup and every minute until it hears.
 */
import {
  type AuthSessionId,
  type ComputerLinkAccess,
  ComputerLinkError,
  ComputerLinkId,
  type ComputerLinkInvite,
  type ComputerLinksSnapshot,
  DEFAULT_COMPUTER_LINK_ACCESS,
  EnvironmentId,
  type InboundComputerLink,
  type LinksCreateInviteInput,
  type LinksRemoveInput,
  type LinksRemoveResult,
  type LinksRespondRequestInput,
  type LinksSetAccessInput,
  type MessageDeviceKind,
  type OutboundComputerLink,
  type PeerRpcError,
  type PeerUnlinkInput,
  type RelayAccessError,
} from "@threadlines/contracts";
import {
  cancelRelayRequest,
  claimRelayInvite,
  getRelayRequestStatus,
  RelayInviteInvalidError,
  RelayRequestError,
} from "@threadlines/shared/relayJoin";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import { ServerSecretStore } from "../auth/Services/ServerSecretStore.ts";
import { SessionCredentialService } from "../auth/Services/SessionCredentialService.ts";
import { ServerEnvironment } from "../environment/Services/ServerEnvironment.ts";
import { directRouteAt } from "../relay/directRoutes.ts";
import { ChatReadGate } from "../chatReads/ChatReadGate.ts";
import { ALLOW_FROM_ANOTHER_APP, loosensChatReads } from "../chatReads/trustedReadClient.ts";
import {
  linkReadAccess,
  RelayDeviceRepository,
  type RelayDeviceRow,
} from "../relay/RelayDeviceRepository.ts";
import { RelayHost } from "../relay/RelayHost.ts";
import {
  ComputerLinkClient,
  computerLinkSecretName,
  type ComputerLinkLiveStatus,
  type ComputerLinkUnavailableError,
} from "./ComputerLinkClient.ts";
import {
  ComputerLinkRepository,
  type ComputerLinkRow,
  isUsableLink,
} from "./ComputerLinkRepository.ts";
import { makeKeyedLock } from "./keyedLock.ts";
import { OutsideAgentLinks } from "../outsideAgents/OutsideAgentLinks.ts";
import { linkAgeBucket, normalizeDevicePlatform } from "../telemetry/AnalyticsProperties.ts";
import { makeDailyAnalyticsCounter } from "../telemetry/DailyCounter.ts";
import { AnalyticsService } from "../telemetry/Services/AnalyticsService.ts";
import { LinkMoves } from "./LinkMoves.ts";
import {
  DEFAULT_LINK_MAX_RUNTIME_MODE,
  LinkRequests,
  PEER_LINK_REMOVED,
  type PeerLink,
  peerLinkOf,
} from "./LinkRequests.ts";

const APPROVAL_WAIT_MS = 30_000;
const APPROVAL_POLL_MS = 500;
/** The most a link can take to be made: a claim, its approval, one connection. */
const ACCEPT_TIMEOUT = Duration.minutes(2);
/** How often links still unlinking tell the other computer again. */
export const UNLINK_RETRY_EVERY = Duration.seconds(60);
/** How long a refused connection takes to mark its link revoked. */
const REFUSAL_SETTLE = Duration.millis(1_500);
/**
 * How long after it was made a link never used counts as abandoned (its
 * computer stopped while making it, then went on with its older link).
 * Making one takes a minute at most.
 */
const ABANDONED_LINK_AFTER = Duration.minutes(10);

/**
 * An unlink as the other computer hears it: it stops what this computer's
 * link started there and forgets its own link back to this one.
 */
const UNLINK: PeerUnlinkInput = { stopRunning: true, reverse: true };

/** Whether a failed peer.unlink means the link is already gone there. */
const goneThere = (error: PeerRpcError | ComputerLinkUnavailableError) =>
  error._tag === "ComputerLinkUnavailableError"
    ? error.revoked
    : error.detail === PEER_LINK_REMOVED;

const PLATFORM_NAMES: Record<string, string> = {
  darwin: "macOS",
  windows: "Windows",
  linux: "Linux",
};

export interface ComputerLinksShape {
  /** An invite for `joinerEnvironmentId` only: its link here is recorded as that computer's. */
  readonly createInvite: (
    input: LinksCreateInviteInput,
  ) => Effect.Effect<ComputerLinkInvite, ComputerLinkError>;
  readonly accept: (
    invite: ComputerLinkInvite,
  ) => Effect.Effect<OutboundComputerLink, ComputerLinkError>;
  readonly snapshot: Effect.Effect<ComputerLinksSnapshot, ComputerLinkError>;
  /** The snapshot now, then again whenever something in it changes. */
  readonly changes: Stream.Stream<ComputerLinksSnapshot, ComputerLinkError>;
  /** `mayLoosenReading`: the app that asks may let agents read more (mayAllowChatReads). */
  readonly setAccess: (
    input: LinksSetAccessInput,
    options: { readonly mayLoosenReading: boolean },
  ) => Effect.Effect<InboundComputerLink, ComputerLinkError>;
  /** See LinksRemoveResult: a half the other computer didn't confirm is never reported done. */
  readonly remove: (input: LinksRemoveInput) => Effect.Effect<LinksRemoveResult, ComputerLinkError>;
  readonly respondRequest: (
    input: LinksRespondRequestInput,
  ) => Effect.Effect<void, ComputerLinkError>;
  /**
   * `peer.unlink` from a computer linked to this one: its link here ends
   * (stopping what it started with `stopRunning`), and with `reverseTo` this
   * computer's own link back is dropped once that computer refuses it.
   */
  readonly unlinkedByPeer: (input: {
    readonly deviceId: string;
    readonly sessionId: AuthSessionId;
    readonly stopRunning: boolean;
    readonly reverseTo: EnvironmentId | null;
  }) => Effect.Effect<void, ComputerLinkError>;
  /**
   * A linked computer called over `link`: it uses that link now, so its
   * older links here (from the same computer, confirmed by the invite made
   * for it) are ones it dropped, and end, as does a newer one it never used
   * long after it was made. One live link per computer, so its settings
   * here are the ones in effect.
   */
  readonly linkInUse: (link: PeerLink) => Effect.Effect<void>;
  /**
   * The name a linked computer called with, kept on both halves this
   * computer holds for it: its link here and this computer's link to it.
   * It is renamed on that computer; this one only follows.
   */
  readonly noteRemoteLabel: (input: {
    readonly deviceId: string;
    /** The computer the link is confirmed to be; null names only the link here. */
    readonly environmentId: string | null;
    readonly label: string;
  }) => Effect.Effect<void>;
  /** Records an anonymous Fleet screen visit for daily usage analytics. */
  readonly noteFleetViewed: (input: {
    readonly clientKind: MessageDeviceKind | "unknown";
    readonly clientPlace: "here" | "elsewhere" | "unknown";
  }) => Effect.Effect<void>;
}

export class ComputerLinks extends Context.Service<ComputerLinks, ComputerLinksShape>()(
  "threadlines/links/ComputerLinks",
) {}

const linkError = (detail: string) => new ComputerLinkError({ detail });

const make = Effect.gen(function* () {
  const repo = yield* ComputerLinkRepository;
  const client = yield* ComputerLinkClient;
  const relayHost = yield* RelayHost;
  const devices = yield* RelayDeviceRepository;
  const secrets = yield* ServerSecretStore;
  const sessions = yield* SessionCredentialService;
  const environment = yield* ServerEnvironment;
  const linkRequests = yield* LinkRequests;
  const linkMoves = yield* LinkMoves;
  // What linked computers' agents may read of the chats here.
  const chatReads = yield* Effect.serviceOption(ChatReadGate);
  // Outside agents from linked computers, when this server takes them.
  const outsideAgentLinks = yield* Effect.serviceOption(OutsideAgentLinks);
  const analytics = yield* Effect.serviceOption(AnalyticsService);
  const fleetViewCounter = yield* makeDailyAnalyticsCounter<{
    readonly clientKind: MessageDeviceKind | "unknown";
    readonly clientPlace: "here" | "elsewhere" | "unknown";
  }>({
    event: "fleet.screen.viewed",
    keyOf: ({ clientKind, clientPlace }) => `${clientKind}\u0000${clientPlace}`,
  });
  const sql = yield* SqlClient.SqlClient;
  const descriptor = yield* environment.getDescriptor;
  const changed = yield* PubSub.sliding<void>(1);
  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
  const notify = PubSub.publish(changed, undefined).pipe(Effect.asVoid);

  /**
   * Counts a link somebody removed, once per direction on each computer that
   * had it. Links a newer one replaced don't count: nobody unlinked those.
   */
  const noteUnlinked = (link: {
    readonly direction: "inbound" | "outbound";
    readonly removedFrom: "this_computer" | "other_computer";
    readonly createdAt: string;
    /** An outbound link only: whether the other computer has heard. */
    readonly otherComputer?: "confirmed" | "pending";
  }) =>
    Option.isNone(analytics)
      ? Effect.void
      : Effect.flatMap(Clock.currentTimeMillis, (now) =>
          analytics.value.record("fleet.link.removed", {
            direction: link.direction,
            removedFrom: link.removedFrom,
            linkAge: linkAgeBucket(now - Date.parse(link.createdAt)),
            ...(link.otherComputer !== undefined ? { otherComputer: link.otherComputer } : {}),
          }),
        );

  const outboundOf = (
    row: ComputerLinkRow,
    statuses: ReadonlyMap<string, ComputerLinkLiveStatus>,
  ): OutboundComputerLink => {
    const live = statuses.get(row.linkId);
    // A revoked or unlinking link carries nothing, so it reads offline (an
    // unlink's last call to the other computer isn't the link working).
    const unusable = !isUsableLink(row);
    return {
      linkId: row.linkId,
      remoteEnvironmentId: row.remoteEnvironmentId,
      remoteLabel: row.remoteLabel,
      remotePlatform: row.remotePlatform,
      state: row.state,
      connection: unusable ? "offline" : (live?.connection ?? "idle"),
      route: unusable ? null : (live?.route ?? null),
      remoteDeviceId: row.deviceId,
      createdAt: row.createdAt,
      lastConnectedAt: row.lastConnectedAt,
      lastError: row.lastError,
    };
  };

  const inboundOf = (row: RelayDeviceRow): InboundComputerLink => {
    const link = peerLinkOf(row);
    return {
      deviceId: row.deviceId,
      environmentId:
        row.linkEnvironmentId === null ? null : EnvironmentId.make(row.linkEnvironmentId),
      label: row.label,
      platform: row.platform,
      sessionId: row.sessionId,
      environmentPinned: row.linkEnvironmentPinned,
      access: link.access,
      readAccess: link.readAccess,
      maxRuntimeMode: link.maxRuntimeMode,
      createdAt: row.createdAt,
      lastUsedAt: row.linkLastUsedAt,
    };
  };

  const isInboundLink = (row: RelayDeviceRow) =>
    row.grant === "peer" && (row.state === "active" || row.state === "approving");

  const snapshot: ComputerLinksShape["snapshot"] = Effect.gen(function* () {
    const outbound = yield* repo.list;
    const statuses = yield* client.currentStatuses;
    const inbound = (yield* devices.listDevices).filter(isInboundLink);
    return {
      outbound: outbound.map((row) => outboundOf(row, statuses)),
      inbound: inbound.map(inboundOf),
      pending: [...(yield* linkRequests.pending), ...(yield* linkMoves.pending)],
    };
  }).pipe(Effect.mapError(() => linkError("This computer's links couldn't be read.")));

  const changes: ComputerLinksShape["changes"] = Stream.concat(
    Stream.make(undefined),
    Stream.mergeAll(
      [
        client.statuses.pipe(Stream.map(() => undefined)),
        client.remoteLabelChanges.pipe(Stream.map(() => undefined)),
        linkRequests.pendingChanges,
        linkMoves.pendingChanges,
        Stream.fromPubSub(changed),
        sessions.streamChanges.pipe(Stream.map(() => undefined)),
      ],
      { concurrency: "unbounded" },
    ),
  ).pipe(
    Stream.debounce(Duration.millis(100)),
    Stream.mapEffect(() => snapshot),
  );

  const createInvite: ComputerLinksShape["createInvite"] = (input) =>
    Effect.gen(function* () {
      if (input.joinerEnvironmentId === descriptor.environmentId) {
        return yield* linkError("A computer can't link to itself.");
      }
      const made = yield* relayHost
        .createLinkInvite(input.joinerEnvironmentId)
        .pipe(Effect.mapError((error: RelayAccessError) => linkError(error.detail)));
      return {
        hostId: made.invite.hostId,
        relayOrigin: made.invite.relayOrigin,
        inviteId: made.invite.inviteId,
        inviteSecret: made.invite.inviteSecret,
        hostPublicKey: made.invite.hostPublicKey,
        directOrigins: [...made.directOrigins],
        environmentId: descriptor.environmentId,
        label: environment.currentLabel(),
        expiresAt: made.invite.expiresAt,
      } satisfies ComputerLinkInvite;
    });

  /** Waits for the other computer to approve this server's claim (it does so on its own). */
  const awaitApproval = (input: {
    readonly relayOrigin: string;
    readonly hostId: string;
    readonly requestId: string;
    readonly requestSecret: string;
  }) =>
    Effect.gen(function* () {
      const deadline = Date.now() + APPROVAL_WAIT_MS;
      while (Date.now() < deadline) {
        const status = yield* Effect.tryPromise({
          try: () => getRelayRequestStatus(input),
          catch: () => linkError("Couldn't reach the relay."),
        }).pipe(Effect.option);
        if (Option.isSome(status) && status.value.state !== "pending") {
          return status.value.state;
        }
        yield* Effect.sleep(Duration.millis(APPROVAL_POLL_MS));
      }
      return "expired" as const;
    });

  /**
   * One change to this computer's links to a given computer at a time:
   * making one (accept) and unlinking one (removeOutbound) wait for each
   * other, so neither acts on a link the other is replacing or removing.
   */
  const computerLock = makeKeyedLock();
  /**
   * One change to another computer's link here at a time (settings, its
   * removal), so a settings change read before an unlink can't land after it.
   */
  const inboundLock = makeKeyedLock();

  /**
   * Links this computer to the invite's computer. Calls for the same
   * computer run one after another, so the second finds the first's link
   * working and keeps it: two claims finishing out of order would leave this
   * computer using one link and the other computer's newest setting on the
   * other. A link to it that is still unlinking is finished first (the other
   * computer drops what that link started then), or nothing is claimed.
   * Older links give way to the new one, and the other computer ends its
   * halves of them once the new one is used (linkInUse there).
   */
  const accept: ComputerLinksShape["accept"] = (invite) =>
    computerLock(invite.environmentId)(
      Effect.gen(function* () {
        if (invite.environmentId === descriptor.environmentId) {
          return yield* linkError("That invite is for this computer.");
        }
        // Already linked and working: that link stands.
        const existing = yield* repo
          .getByEnvironment(invite.environmentId)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        if (Option.isSome(existing) && existing.value.state === "active") {
          const works = yield* client
            .describe(invite.environmentId, { fresh: true })
            .pipe(Effect.option);
          if (Option.isSome(works)) {
            const fresh = yield* repo
              .get(existing.value.linkId)
              .pipe(Effect.orElseSucceed(Option.none));
            return outboundOf(
              Option.getOrElse(fresh, () => existing.value),
              yield* client.currentStatuses,
            );
          }
        }
        for (const old of yield* repo.list.pipe(Effect.orElseSucceed(() => []))) {
          if (old.remoteEnvironmentId !== invite.environmentId || old.state !== "unlinking") {
            continue;
          }
          const told = yield* tellUnlinkedResult(old);
          if (told !== null) {
            return yield* linkError(
              told.reached
                ? told.detail
                : `Couldn't reach ${invite.label} to finish unlinking it first. Try again.`,
            );
          }
          yield* forgetLink(old.linkId);
        }
        const claim = yield* Effect.tryPromise({
          try: () =>
            claimRelayInvite({
              invite: {
                relayOrigin: invite.relayOrigin,
                hostId: invite.hostId,
                inviteId: invite.inviteId,
                inviteSecret: invite.inviteSecret,
                hostPublicKey: invite.hostPublicKey,
              },
              joiner: {
                label: environment.currentLabel(),
                platform: PLATFORM_NAMES[descriptor.platform.os] ?? descriptor.platform.os,
                kind: "computer",
              },
            }),
          catch: (cause) =>
            linkError(
              cause instanceof RelayInviteInvalidError || cause instanceof RelayRequestError
                ? cause.message
                : "Couldn't reach the relay to link the computers.",
            ),
        });
        if (claim.accepted.hostEnvironmentId !== invite.environmentId) {
          return yield* linkError("The relay answered for a different computer.");
        }
        const linkId = ComputerLinkId.make(crypto.randomUUID());
        const secretName = computerLinkSecretName(linkId);
        yield* secrets
          .set(
            secretName,
            new TextEncoder().encode(
              JSON.stringify({
                deviceSecret: claim.credentials.deviceSecret,
                deviceKey: claim.credentials.deviceKey,
              }),
            ),
          )
          .pipe(Effect.mapError(() => linkError("This computer couldn't store the link's keys.")));
        const decided = yield* awaitApproval({
          relayOrigin: invite.relayOrigin,
          hostId: invite.hostId,
          requestId: claim.accepted.requestId,
          requestSecret: claim.requestSecret,
        });
        if (decided !== "approved") {
          yield* secrets.remove(secretName).pipe(Effect.ignore);
          yield* Effect.promise(() =>
            cancelRelayRequest({
              relayOrigin: invite.relayOrigin,
              hostId: invite.hostId,
              requestId: claim.accepted.requestId,
              requestSecret: claim.requestSecret,
            }).catch(() => undefined),
          );
          return yield* linkError(
            decided === "denied"
              ? `${invite.label} refused the link.`
              : `${invite.label} didn't accept the link in time. Try again.`,
          );
        }
        // Older links to that computer give way to this one. (One unlinked
        // meanwhile is finished if that computer hears it now, or else kept
        // for the retrier.)
        for (const old of yield* repo.list.pipe(Effect.orElseSucceed(() => []))) {
          if (old.remoteEnvironmentId !== invite.environmentId) continue;
          if (old.state === "unlinking" && !(yield* tellUnlinked(old))) continue;
          yield* client.forget(old.linkId).pipe(Effect.ignore);
        }
        const row: ComputerLinkRow = {
          linkId,
          remoteEnvironmentId: invite.environmentId,
          remoteLabel: invite.label,
          remotePlatform: null,
          relayOrigin: invite.relayOrigin,
          hostId: invite.hostId,
          deviceId: claim.accepted.deviceId,
          hostPublicKey: invite.hostPublicKey,
          directRoutes: invite.directOrigins.map((origin) =>
            directRouteAt(origin, claim.accepted.deviceId),
          ),
          state: "active",
          createdAt: yield* nowIso,
          lastConnectedAt: null,
          lastError: null,
        };
        yield* repo
          .insert(row)
          .pipe(Effect.mapError(() => linkError("This computer couldn't save the link.")));
        yield* notify;
        // One connection to confirm it works end to end. A failure marks it
        // failed only while it is still active: never one unlinked meanwhile.
        const confirmed = yield* client
          .describe(invite.environmentId, { fresh: true })
          .pipe(Effect.result);
        if (confirmed._tag === "Failure") {
          yield* repo
            .update({
              linkId,
              state: "failed",
              lastError: confirmed.failure.message.slice(0, 300),
              onlyFrom: ["active"],
            })
            .pipe(Effect.ignore);
        }
        yield* notify;
        const saved = yield* repo.get(linkId).pipe(Effect.orElseSucceed(Option.none));
        if (Option.isNone(saved) || saved.value.state === "unlinking") {
          return yield* linkError(`${invite.label} was unlinked while the link was being made.`);
        }
        if (Option.isSome(analytics)) {
          yield* analytics.value.record("fleet.link.created", {
            confirmed: confirmed._tag === "Success",
            remotePlatform: normalizeDevicePlatform(
              confirmed._tag === "Success"
                ? confirmed.success.platform
                : saved.value.remotePlatform,
            ),
          });
        }
        return outboundOf(saved.value, yield* client.currentStatuses);
      }).pipe(
        // The relay calls don't time out on their own: a stalled one mustn't
        // hold up this computer's other changes to its links there.
        Effect.timeoutOrElse({
          duration: ACCEPT_TIMEOUT,
          orElse: () => Effect.fail(linkError("Linking took too long. Try again.")),
        }),
      ),
    );

  const inboundRow = (deviceId: string) =>
    devices.getDevice(deviceId).pipe(
      Effect.mapError(() => linkError("This computer's links couldn't be read.")),
      Effect.flatMap((row) =>
        Option.isSome(row) && isInboundLink(row.value)
          ? Effect.succeed(row.value)
          : Effect.fail(linkError("That computer isn't linked to this one.")),
      ),
    );

  /** Ends what a link's agents were allowed to read here, and what they still ask for. */
  const dropChatReads = (deviceId: string) =>
    Option.isSome(chatReads) ? chatReads.value.dropLink(deviceId) : Effect.void;

  const setAccess: ComputerLinksShape["setAccess"] = (input, options) =>
    inboundLock(input.deviceId)(
      Effect.gen(function* () {
        const before = yield* inboundRow(input.deviceId);
        const reading = linkReadAccess(before);
        if (!options.mayLoosenReading && loosensChatReads(reading, input.readAccess)) {
          return yield* linkError(ALLOW_FROM_ANOTHER_APP);
        }
        // Reading that follows the link's work setting would open up with it.
        const follows =
          input.readAccess === undefined &&
          !options.mayLoosenReading &&
          loosensChatReads(
            reading,
            linkReadAccess({ ...before, linkAccess: input.access ?? before.linkAccess }),
          );
        const readAccess = follows ? reading : input.readAccess;
        // An unlink under way finishes; nothing turns its link back on.
        const unlinking = (yield* linkRequests.drainsOwed).some(
          (owed) => owed.linkDeviceId === input.deviceId,
        );
        if (unlinking) return yield* linkError("That link is being unlinked.");
        yield* devices
          .setLinkSettings({
            deviceId: input.deviceId,
            ...(input.access !== undefined ? { access: input.access as ComputerLinkAccess } : {}),
            ...(input.maxRuntimeMode !== undefined ? { maxRuntimeMode: input.maxRuntimeMode } : {}),
            ...(readAccess !== undefined ? { readAccess } : {}),
            now: yield* nowIso,
          })
          .pipe(Effect.mapError(() => linkError("The link's settings couldn't be saved.")));
        const row = yield* inboundRow(input.deviceId);
        if (linkReadAccess(row) === "off") yield* dropChatReads(input.deviceId);
        yield* notify;
        if (Option.isSome(analytics)) {
          const permissionsOf = (link: typeof row) => ({
            access: link.linkAccess ?? DEFAULT_COMPUTER_LINK_ACCESS,
            maxRuntimeMode: link.linkMaxRuntimeMode ?? DEFAULT_LINK_MAX_RUNTIME_MODE,
            readAccess: linkReadAccess(link),
          });
          const was = permissionsOf(before);
          const is = permissionsOf(row);
          const changes = {
            ...(is.access !== was.access ? { access: is.access } : {}),
            ...(is.maxRuntimeMode !== was.maxRuntimeMode
              ? { maxRuntimeMode: is.maxRuntimeMode }
              : {}),
            ...(is.readAccess !== was.readAccess ? { readAccess: is.readAccess } : {}),
          };
          if (Object.keys(changes).length > 0) {
            yield* analytics.value.record("fleet.link.access_changed", changes);
          }
        }
        return inboundOf(row);
      }),
    );

  /**
   * Tells the other computer about an unlink: null once its half is done
   * (now or before), else why not, and whether it answered at all.
   */
  const tellUnlinkedResult = (row: ComputerLinkRow, options?: { readonly bypassHold?: boolean }) =>
    client.unlinkPeer(row.linkId, UNLINK, options).pipe(
      Effect.as(null),
      Effect.catch((error) =>
        Effect.succeed(
          goneThere(error)
            ? null
            : { reached: error._tag === "PeerRpcError", detail: error.detail },
        ),
      ),
    );

  /** Tells the other computer about an unlink; true once its half is done (now or before). */
  const tellUnlinked = (row: ComputerLinkRow, options?: { readonly bypassHold?: boolean }) =>
    Effect.map(tellUnlinkedResult(row, options), (failure) => failure === null);

  /** Deletes a link here, its other half done. */
  const forgetLink = (linkId: ComputerLinkId) =>
    client.forget(linkId).pipe(
      Effect.mapError(() => linkError("The link couldn't be removed.")),
      Effect.andThen(notify),
    );

  const outboundRow = (linkId: ComputerLinkId) =>
    repo.get(linkId).pipe(
      Effect.mapError(() => linkError("This computer's links couldn't be read.")),
      Effect.flatMap((found) =>
        Option.isSome(found)
          ? Effect.succeed(found.value)
          : Effect.fail(linkError("That link is already gone.")),
      ),
    );

  const removeOutbound = (input: Extract<LinksRemoveInput, { readonly direction: "outbound" }>) =>
    Effect.flatMap(outboundRow(input.linkId), ({ remoteEnvironmentId }) =>
      computerLock(remoteEnvironmentId)(
        Effect.gen(function* () {
          const row = yield* outboundRow(input.linkId);
          const removed = yield* unlinkOutbound(input);
          // One already being unlinked was counted when that began.
          if (row.state !== "unlinking") {
            yield* noteUnlinked({
              direction: "outbound",
              removedFrom: row.state === "revoked" ? "other_computer" : "this_computer",
              createdAt: row.createdAt,
              otherComputer: removed.otherComputer,
            });
          }
          return removed;
        }),
      ),
    );

  const unlinkOutbound = (input: Extract<LinksRemoveInput, { readonly direction: "outbound" }>) =>
    Effect.gen(function* () {
      const row = yield* outboundRow(input.linkId);
      // Nothing to tell when the app already removed the other halves, or
      // the other computer removed this link first.
      if (
        input.otherHalfRemoved === true ||
        row.state === "revoked" ||
        (yield* tellUnlinked(row))
      ) {
        yield* forgetLink(row.linkId);
        return { otherComputer: "confirmed" } as const;
      }
      // It couldn't be reached: the link is kept, unusable, until it hears.
      yield* repo
        .update({ linkId: row.linkId, state: "unlinking", onlyFrom: ["active", "failed"] })
        .pipe(Effect.mapError(() => linkError("The link couldn't be removed.")));
      const now = yield* repo
        .get(row.linkId)
        .pipe(Effect.mapError(() => linkError("This computer's links couldn't be read.")));
      // Refused meanwhile (marked revoked as its connection closed): done there.
      if (Option.isNone(now) || now.value.state === "revoked") {
        yield* forgetLink(row.linkId);
        return { otherComputer: "confirmed" } as const;
      }
      yield* client.disconnect(row.linkId);
      yield* notify;
      return { otherComputer: "pending" } as const;
    });

  /**
   * Ends another computer's link to this one. With `stopRunning` (an
   * unlink) its access goes off and the pass it owes is recorded in one
   * write, so nothing new starts or runs from then on and a restart finds
   * it; then what it started is cancelled and stopped (each thread owes its
   * stop until it is seen stopped), and only then does its session end. A
   * pass after that settles the owed pass. Until then (the first pass or
   * ending the session failed, or the process stopped) the unlink fails and
   * is finished later on its own (finishOwedUnlinks), as well as by the
   * caller trying again; the link stays off meanwhile.
   */
  const removeInbound = (link: {
    readonly deviceId: string;
    readonly sessionId: AuthSessionId | null;
    readonly stopRunning: boolean;
    /** Who unlinked it, for the anonymous count. Absent: a newer link replaced it. */
    readonly removedFrom?: "this_computer" | "other_computer";
  }) =>
    inboundLock(link.deviceId)(
      Effect.gen(function* () {
        // Gone already when two removals overlapped: the first one counted it.
        const row = yield* inboundRow(link.deviceId).pipe(Effect.option);
        yield* endInbound(link);
        if (Option.isSome(row) && link.removedFrom !== undefined) {
          yield* noteUnlinked({
            direction: "inbound",
            removedFrom: link.removedFrom,
            createdAt: row.value.createdAt,
          });
        }
      }),
    );

  /** removeInbound, for a caller already holding the link's lock. */
  const endInbound = (link: {
    readonly deviceId: string;
    readonly sessionId: AuthSessionId | null;
    readonly stopRunning: boolean;
  }) =>
    Effect.gen(function* () {
      const owed = link.stopRunning
        ? yield* Effect.gen(function* () {
            yield* devices
              .setLinkSettings({
                deviceId: link.deviceId,
                access: "off",
                readAccess: "off",
                now: yield* nowIso,
              })
              .pipe(Effect.mapError(() => linkError("The link couldn't be turned off.")));
            return yield* linkRequests.oweDrain(link.deviceId);
          }).pipe(
            sql.withTransaction,
            Effect.mapError((error) =>
              error._tag === "ComputerLinkError"
                ? error
                : linkError("The link couldn't be turned off."),
            ),
          )
        : null;
      yield* dropChatReads(link.deviceId);
      const turnsBefore = owed === null ? {} : { turnsBefore: owed.since };
      yield* linkRequests.dropLink(link.deviceId, {
        stopRunning: link.stopRunning,
        ...turnsBefore,
      });
      yield* linkMoves.dropLink(link.deviceId);
      // Outside agents that link brought here go with it (docs/design/assistants.md, "Other computers").
      if (Option.isSome(outsideAgentLinks)) yield* outsideAgentLinks.value.dropLink(link.deviceId);
      // Revoking the session takes it off the relay and closes its connection.
      if (link.sessionId !== null) {
        yield* sessions
          .revoke(link.sessionId)
          .pipe(
            Effect.mapError(() => linkError("The link's session couldn't be ended. Try again.")),
          );
      }
      if (owed !== null) {
        const last = yield* linkRequests
          .dropLink(link.deviceId, { stopRunning: true, ...turnsBefore })
          .pipe(Effect.result);
        if (last._tag === "Success") {
          yield* linkRequests.drainDone(link.deviceId, owed.generation);
        } else {
          yield* Effect.logWarning("links.unlink.pass-owed", { detail: last.failure.detail });
          yield* linkRequests.oweDrain(link.deviceId, last.failure.detail).pipe(Effect.ignore);
        }
      }
      yield* notify;
    });

  /**
   * Unlinks that still owe a pass: one cut off before it ended the link's
   * session (the process stopped, or a step failed) is finished; for one
   * whose link is already gone, the pass is tried again.
   */
  const finishOwedUnlinks = Effect.gen(function* () {
    for (const owed of yield* linkRequests.drainsOwed) {
      yield* inboundLock(owed.linkDeviceId)(
        Effect.gen(function* () {
          const device = Option.getOrNull(yield* devices.getDevice(owed.linkDeviceId));
          if (device !== null && isInboundLink(device)) {
            yield* endInbound({
              deviceId: device.deviceId,
              sessionId: device.sessionId,
              stopRunning: true,
            });
            yield* Effect.logInfo("links.unlink.finished-later", { deviceId: device.deviceId });
            return;
          }
          const pass = yield* linkRequests
            .dropLink(owed.linkDeviceId, { stopRunning: true, turnsBefore: owed.since })
            .pipe(Effect.result);
          if (pass._tag === "Success") {
            yield* linkRequests.drainDone(owed.linkDeviceId, owed.generation);
          } else {
            yield* linkRequests
              .oweDrain(owed.linkDeviceId, pass.failure.detail)
              .pipe(Effect.ignore);
          }
        }).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("links.unlink.finish-later-failed", {
                  deviceId: owed.linkDeviceId,
                  cause: Cause.pretty(cause),
                }),
          ),
        ),
      );
    }
  });

  const remove: ComputerLinksShape["remove"] = (input) =>
    Effect.gen(function* () {
      if (input.direction === "outbound") return yield* removeOutbound(input);
      const row = yield* inboundRow(input.deviceId);
      yield* removeInbound({
        deviceId: row.deviceId,
        sessionId: row.sessionId,
        stopRunning: input.stopRunning === true,
        removedFrom: "this_computer",
      });
      return { otherComputer: "not_asked" } as const;
    });

  // A waiting move answers to its transfer id, a waiting start to its request id.
  const respondRequest: ComputerLinksShape["respondRequest"] = (input) =>
    linkMoves
      .respond(input)
      .pipe(Effect.flatMap((handled) => (handled ? Effect.void : linkRequests.respond(input))));

  /**
   * The other computer unlinked both ways: this computer drops its own links
   * back, each only once that computer refuses that very link (or already
   * did: revoked). The name it went by is its own claim, so a linked
   * computer could name any other; asking the named computer over this
   * computer's own link (keys pinned when it was made) means only that
   * computer can end it, and a refusal of one link says nothing of another.
   * A link it can't settle now is refused at its next use anyway.
   */
  const dropLinksBackTo = (environmentId: EnvironmentId) =>
    Effect.gen(function* () {
      for (const row of yield* repo.list) {
        if (row.remoteEnvironmentId !== environmentId || row.state === "unlinking") continue;
        const refused =
          row.state === "revoked" ||
          (yield* client.describeOver(row.linkId).pipe(
            Effect.as(false),
            Effect.catch((error) => Effect.succeed(goneThere(error))),
          ));
        // A refusal can also arrive as the connection's close code, which
        // marks the link revoked a moment after the call failed.
        const gone =
          refused ||
          (yield* Effect.sleep(REFUSAL_SETTLE).pipe(
            Effect.andThen(repo.get(row.linkId)),
            Effect.map((now) => Option.isSome(now) && now.value.state === "revoked"),
          ));
        if (!gone) continue;
        yield* forgetLink(row.linkId);
        yield* noteUnlinked({
          direction: "outbound",
          removedFrom: "other_computer",
          createdAt: row.createdAt,
          otherComputer: "confirmed",
        });
        yield* Effect.logInfo("links.unlinked-by-peer", { linkId: row.linkId });
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("links.unlinked-by-peer.failed", { cause: Cause.pretty(cause) }),
      ),
    );

  const serviceScope = yield* Effect.scope;

  const unlinkedByPeer: ComputerLinksShape["unlinkedByPeer"] = (input) =>
    Effect.gen(function* () {
      yield* removeInbound({
        deviceId: input.deviceId,
        sessionId: input.sessionId,
        stopRunning: input.stopRunning,
        removedFrom: "other_computer",
      });
      // Its answer can take a moment (a refusal settling): the call doesn't wait for it.
      if (input.reverseTo !== null) {
        yield* dropLinksBackTo(input.reverseTo).pipe(Effect.forkIn(serviceScope));
      }
    }).pipe(
      // Ending the session closes the very connection this call came over,
      // which ends the call: the unlink runs on its own, so it finishes its
      // stops and starts its link back's cleanup all the same.
      Effect.forkIn(serviceScope),
      Effect.flatMap(Fiber.join),
    );

  const linkInUse: ComputerLinksShape["linkInUse"] = (link) =>
    Effect.gen(function* () {
      if (!link.environmentPinned || link.environmentId === null) return;
      const all = yield* devices.listDevices;
      const current = all.find((row) => row.deviceId === link.deviceId);
      if (current === undefined) return;
      const abandonedBefore = DateTime.formatIso(
        DateTime.subtractDuration(yield* DateTime.now, ABANDONED_LINK_AFTER),
      );
      for (const other of all) {
        if (
          other.deviceId === current.deviceId ||
          !isInboundLink(other) ||
          other.linkEnvironmentId !== link.environmentId
        ) {
          continue;
        }
        // Older links it dropped; and a newer one it never used, long after
        // it was made (that computer stopped before it saved that link).
        const dropped =
          other.createdAt < current.createdAt ||
          (other.linkLastUsedAt === null && other.createdAt < abandonedBefore);
        if (!dropped) continue;
        yield* removeInbound({
          deviceId: other.deviceId,
          sessionId: other.sessionId,
          stopRunning: false,
        });
        yield* Effect.logInfo("links.superseded", {
          deviceId: other.deviceId,
          by: current.deviceId,
        });
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("links.supersede.failed", { cause: Cause.pretty(cause) }),
      ),
    );

  // Links removed while the other computer couldn't be reached: it is told
  // at startup and every minute, and the link goes once it has heard (or
  // turns out to have dropped it already).
  yield* Effect.gen(function* () {
    for (const listed of yield* repo.list) {
      if (listed.state !== "unlinking") continue;
      yield* computerLock(listed.remoteEnvironmentId)(
        Effect.gen(function* () {
          // As it is now: a link being made meanwhile may have finished it.
          const row = yield* repo.get(listed.linkId);
          if (Option.isNone(row) || row.value.state !== "unlinking") return;
          if (yield* tellUnlinked(row.value, { bypassHold: false })) {
            yield* forgetLink(row.value.linkId);
            yield* Effect.logInfo("links.unlink.finished", { linkId: row.value.linkId });
          }
        }),
      );
    }
  }).pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.failCause(cause)
        : Effect.logWarning("links.unlink.retry-failed", { cause: Cause.pretty(cause) }),
    ),
    Effect.repeat(Schedule.spaced(UNLINK_RETRY_EVERY)),
    Effect.forkScoped,
  );

  // Inbound unlinks cut off part way: finished at startup and every minute.
  yield* finishOwedUnlinks.pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.failCause(cause)
        : Effect.logWarning("links.unlink.finish-later-failed", { cause: Cause.pretty(cause) }),
    ),
    Effect.repeat(Schedule.spaced(UNLINK_RETRY_EVERY)),
    Effect.forkScoped,
  );

  // A linked computer's session ended anywhere (Remove in the device list,
  // expiry): what it still had open here is cancelled.
  yield* sessions.streamChanges.pipe(
    Stream.runForEach((change) =>
      change.type === "clientRemoved"
        ? Effect.gen(function* () {
            const row = yield* devices.getDeviceBySession(change.sessionId);
            if (Option.isSome(row) && row.value.grant === "peer") {
              yield* dropChatReads(row.value.deviceId);
              yield* linkRequests.dropLink(row.value.deviceId);
              yield* linkMoves.dropLink(row.value.deviceId);
              yield* notify;
            }
          }).pipe(Effect.catchCause((cause) => Effect.logWarning("links.drop.failed", { cause })))
        : Effect.void,
    ),
    Effect.forkScoped,
  );

  const noteRemoteLabel: ComputerLinksShape["noteRemoteLabel"] = (input) =>
    Effect.gen(function* () {
      let changed = yield* devices.setLinkLabel({ deviceId: input.deviceId, label: input.label });
      if (input.environmentId !== null) {
        const environmentId = EnvironmentId.make(input.environmentId);
        const outbound = yield* repo.getByEnvironment(environmentId);
        if (Option.isSome(outbound) && outbound.value.remoteLabel !== input.label) {
          yield* repo.update({ linkId: outbound.value.linkId, remoteLabel: input.label });
          changed = true;
        }
        client.noteRemoteLabel(environmentId, input.label);
      }
      if (changed) yield* notify;
    }).pipe(Effect.catch((error) => Effect.logWarning("links.remote-label.failed", { error })));

  // This computer's name as the computers it links to have it. A description
  // carries it, so renamed, it describes itself to each of them now. One it
  // couldn't reach (and, after a restart, each of them, since a rename may
  // not have reached them before) hears it once its link is up again.
  // Computers that only link here hear it the next time they call.
  const nameOwed = new Set<string>(
    (yield* repo.list.pipe(Effect.orElseSucceed(() => [])))
      .filter(isUsableLink)
      .map((row) => row.linkId),
  );
  const announceName = (row: Pick<ComputerLinkRow, "linkId" | "remoteEnvironmentId">) =>
    client.describe(row.remoteEnvironmentId, { fresh: true }).pipe(
      Effect.tap(() => Effect.sync(() => nameOwed.delete(row.linkId))),
      Effect.catch(() => Effect.sync(() => nameOwed.add(row.linkId))),
      Effect.asVoid,
    );
  yield* environment.labelChanges.pipe(
    Stream.runForEach(() =>
      repo.list.pipe(
        Effect.flatMap((rows) =>
          Effect.forEach(rows.filter(isUsableLink), announceName, {
            concurrency: "unbounded",
            discard: true,
          }),
        ),
        Effect.catch((error) => Effect.logWarning("links.rename.announce-failed", { error })),
      ),
    ),
    Effect.forkScoped,
  );
  // Once per connection: a link whose connection comes up, not every status
  // change while it stays up, so a peer that keeps refusing isn't asked again
  // and again.
  let connectedLinks = new Set<string>();
  yield* client.statuses.pipe(
    Stream.runForEach((statuses) => {
      const connected = [...statuses.values()].filter(
        (status) => status.connection === "connected",
      );
      const cameUp: Array<ComputerLinkLiveStatus> = connected.filter(
        (status) => !connectedLinks.has(status.linkId) && nameOwed.delete(status.linkId),
      );
      connectedLinks = new Set(connected.map((status) => status.linkId));
      return Effect.forEach(
        cameUp,
        (status) =>
          announceName({ linkId: status.linkId, remoteEnvironmentId: status.environmentId }).pipe(
            Effect.forkScoped,
          ),
        { discard: true },
      );
    }),
    Effect.forkScoped,
  );

  // Whatever way this computer hears another's name (it said so when it
  // called, or a description of it), both halves this computer holds for it
  // follow: the link from it is named here, the link to it where it's heard.
  yield* client.remoteLabelChanges.pipe(
    Stream.runForEach(({ environmentId, label }) =>
      devices.listDevices.pipe(
        Effect.flatMap((rows) =>
          Effect.forEach(
            rows.filter(
              (row) =>
                isInboundLink(row) &&
                row.linkEnvironmentPinned &&
                row.linkEnvironmentId === environmentId,
            ),
            (row) => devices.setLinkLabel({ deviceId: row.deviceId, label }),
          ),
        ),
        Effect.flatMap((changed) => (changed.some(Boolean) ? notify : Effect.void)),
        Effect.catch((error) => Effect.logWarning("links.remote-label.failed", { error })),
      ),
    ),
    Effect.forkScoped,
  );

  const noteFleetViewed: ComputerLinksShape["noteFleetViewed"] = (input) =>
    Effect.sync(() => {
      fleetViewCounter.increment(input);
    });

  return ComputerLinks.of({
    createInvite,
    accept,
    snapshot,
    changes,
    setAccess,
    remove,
    respondRequest,
    unlinkedByPeer,
    linkInUse,
    noteRemoteLabel,
    noteFleetViewed,
  });
});

export const ComputerLinksLive = Layer.effect(ComputerLinks, make);
