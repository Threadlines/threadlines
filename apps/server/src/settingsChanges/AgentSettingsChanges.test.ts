import {
  DEFAULT_SERVER_SETTINGS,
  type OrchestrationSettingsChangeRequest,
  type ServerProvider,
  type ServerSettings,
  type ServerSettingsError,
  SettingsChangeRequestId,
  type ThemeEntrySummary,
  ThemeError,
  ThreadId,
  TurnId,
} from "@threadlines/contracts";
import { settingsChangeStateOn } from "@threadlines/shared/settingsChangeState";
import { themeActionValue } from "@threadlines/shared/settingsEdits";
import * as Duration from "effect/Duration";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import { describe, expect, it } from "vite-plus/test";

import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ServerSettingsService, type ServerSettingsShape } from "../serverSettings.ts";
import { type AgentSettingsChangesReads, make } from "./AgentSettingsChanges.ts";
import { settingsChangeNote } from "./settingsChangeNotes.ts";

const THREAD = ThreadId.make("thread-settings");
const REQUEST = SettingsChangeRequestId.make("request-1");
const AT = "2026-11-02T10:00:00.000Z";

const waiting = (
  changes: OrchestrationSettingsChangeRequest["changes"],
): OrchestrationSettingsChangeRequest => ({
  requestId: REQUEST,
  participantId: null,
  turnId: TurnId.make("turn-1"),
  changes,
  status: "waiting",
  createdAt: AT,
  noted: false,
});

const STREAM_OFF = { place: "general.streamReplies", value: false, from: true } as const;
const THEME_LIGHT = { place: "appearance.theme", value: "light" } as const;

/** Codex, since switched to an API key: billed per use by the time the user answers. */
const PROVIDERS = [
  {
    instanceId: "codex",
    driver: "codex",
    enabled: true,
    installed: true,
    status: "ready",
    availability: "available",
    auth: { status: "authenticated", type: "apiKey" },
    models: [{ slug: "gpt-test", name: "GPT Test" }],
  },
] as unknown as ReadonlyArray<ServerProvider>;

/**
 * The service over one thread's requests, an engine that keeps them the way
 * the projections do (a command the reducer can't apply is refused), and the
 * given settings service.
 */
function run<A, E>(
  requests: ReadonlyArray<OrchestrationSettingsChangeRequest>,
  settingsLayer: Layer.Layer<ServerSettingsService, ServerSettingsError>,
  body: (
    service: Effect.Success<ReturnType<typeof make>>,
    state: () => ReadonlyArray<OrchestrationSettingsChangeRequest>,
  ) => Effect.Effect<A, E, ServerSettingsService>,
  themes?: AgentSettingsChangesReads["themes"],
) {
  let state = requests;
  const engine = Layer.mock(OrchestrationEngineService)({
    dispatch: (command) =>
      Effect.suspend(() => {
        const before = state;
        if (command.type === "thread.settings-change.claim") {
          state = settingsChangeStateOn.claimed(state, {
            threadId: THREAD,
            requestId: command.requestId,
            claim: command.claim,
            claimedAt: command.createdAt,
          });
        } else if (command.type === "thread.settings-change.settle") {
          const request = state.find((entry) => entry.requestId === command.requestId);
          const allowed =
            command.ending === "declined"
              ? request?.status === "waiting"
              : request?.status === "claimed" && request.claim?.claimId === command.claimId;
          if (allowed) {
            state = settingsChangeStateOn.settled(state, {
              threadId: THREAD,
              requestId: command.requestId,
              ending: command.ending,
              ...(command.detail !== undefined ? { detail: command.detail } : {}),
              settledAt: command.createdAt,
            });
          }
        } else if (command.type === "thread.settings-change.report-device") {
          state = settingsChangeStateOn.deviceReported(state, {
            threadId: THREAD,
            requestId: command.requestId,
            device: command.device,
            reportedAt: command.createdAt,
          });
        }
        return state === before
          ? Effect.fail({ _tag: "OrchestrationCommandInvariantError", message: "refused" } as never)
          : Effect.succeed({ sequence: 1 });
      }),
  });
  const program = Effect.gen(function* () {
    const service = yield* make({
      ...(themes ? { themes } : {}),
      providers: Effect.succeed(PROVIDERS),
      request: (_threadId, requestId) =>
        Effect.sync(() => state.find((entry) => entry.requestId === requestId)),
      claimed: Effect.sync(() =>
        state
          .filter((request) => request.status === "claimed")
          .map((request) => ({ threadId: THREAD, request })),
      ),
    });
    return yield* body(service, () => state);
  });
  return Effect.runPromise(
    program.pipe(Effect.scoped, Effect.provide(Layer.merge(engine, settingsLayer))),
  );
}

const claim = { claimId: "claim-a", deviceLabel: "iPhone" };

const dusk = {
  kind: "library",
  entryId: "saved-dusk",
  hash: "a".repeat(64),
  name: "Dusk",
  revision: 4,
  revisedBy: "desk",
  base: "dark",
} as const;
const saved: ThemeEntrySummary = {
  ...dusk,
  deleted: false,
  createdAt: AT,
  updatedAt: AT,
  backdropMode: null,
  background: "#111111",
  foreground: "#eeeeee",
  accent: "#99aaff",
  thumbnail: null,
};
const deletion = waiting([
  {
    place: "appearance.themes",
    value: themeActionValue({ kind: "delete", theme: dusk }),
    themeAction: { kind: "delete", theme: dusk },
  },
]);
const confirmDelete = { ...claim, deleteThemeEntryId: dusk.entryId };
const accept = { threadId: THREAD, requestId: REQUEST, allow: true, claim: confirmDelete };
const pairAction = {
  kind: "pair",
  light: { kind: "builtin", id: "light" },
  dark: dusk,
} as const;
const pairPlace = "appearance.systemThemes";
const pair = waiting([
  { place: pairPlace, value: themeActionValue(pairAction), themeAction: pairAction },
]);

/** The library may have changed between the request and the user's approval. */
const approvePair = (entry: ThemeEntrySummary) =>
  run(
    [pair],
    ServerSettingsService.layerTest(),
    (service) => service.respond({ ...accept, claim }),
    {
      snapshot: Effect.succeed({ entries: [entry] }),
      delete: () => Effect.die("A pair must never delete a theme"),
    },
  );

describe("theme approval cards", () => {
  it("a retry returns the result without deleting again", async () => {
    const removed: string[] = [];
    const answer = await run(
      [deletion],
      ServerSettingsService.layerTest(),
      (service, state) =>
        Effect.gen(function* () {
          yield* service.respond(accept);
          const retry = yield* service.respond(accept);
          return { retry, note: settingsChangeNote(state()[0]!) };
        }),
      {
        snapshot: Effect.succeed({ entries: [saved] }),
        delete: (input, expected) =>
          Effect.sync(() => {
            expect(expected).toEqual(dusk);
            removed.push(input.entryId);
            return { ...saved, deleted: true };
          }),
      },
    );
    expect(removed).toEqual([dusk.entryId]);
    expect(answer.retry.outcome).toBe("changed");
    expect(answer.note).toContain("It was deleted");
  });

  it.each([claim, { ...claim, deleteThemeEntryId: "another" }])(
    "refuses a generic Change or confirmation for another theme (%j)",
    async (other) => {
      const result = await run([deletion], ServerSettingsService.layerTest(), (service) =>
        service.respond({ ...accept, claim: other }),
      );
      expect(result).toMatchObject({
        outcome: "failed",
        makeDeviceChanges: false,
        detail: expect.stringContaining("confirmation"),
      });
    },
  );

  it("settles a refused library deletion without applying a device fallback", async () => {
    const detail = "The saved copy changed.";
    const answer = await run(
      [deletion],
      ServerSettingsService.layerTest(),
      (service, state) =>
        Effect.gen(function* () {
          const result = yield* service.respond(accept);
          return { result, request: state()[0] };
        }),
      {
        snapshot: Effect.succeed({ entries: [saved] }),
        delete: () => Effect.fail(new ThemeError({ detail })),
      },
    );

    expect(answer.result).toMatchObject({ outcome: "failed", detail, makeDeviceChanges: false });
    expect(answer.request).toMatchObject({ status: "failed", detail });
  });

  it("doesn't replay a library deletion after an interrupted claim", async () => {
    const result = await run(
      [{ ...deletion, status: "claimed", claim: confirmDelete }],
      ServerSettingsService.layerTest(),
      (service) => service.respond(accept),
    );
    expect(result).toMatchObject({ outcome: "uncertain", makeDeviceChanges: false });
  });

  it("lets the claiming app apply both sides when the saved theme still matches", async () => {
    const result = await approvePair(saved);

    expect(result).toEqual({ outcome: "changed", makeDeviceChanges: true });
  });

  it("refuses both sides when a saved side changed before approval", async () => {
    const result = await approvePair({ ...saved, revisedBy: "phone" });

    expect(result).toMatchObject({
      outcome: "failed",
      makeDeviceChanges: false,
      detail: expect.stringContaining("changed"),
    });
  });
});

describe("theme approval notes", () => {
  it.each([claim, { ...claim, deleteThemeEntryId: "another" }])(
    "reports failure without claiming approval when Delete lacks confirmation (%j)",
    (other) => {
      const note = settingsChangeNote({ ...deletion, status: "failed", claim: other });

      expect(note).toContain("no matching Delete confirmation");
      expect(note).toContain(dusk.name);
      expect(note).toContain("the change failed");
      expect(note).not.toContain("approved");
    },
  );

  // The outcome must be explicit even when the server supplies no explanation.
  it.each([
    { request: { ...pair, claim }, status: "failed", expected: "the change failed" },
    {
      request: { ...deletion, claim: confirmDelete },
      status: "failed",
      expected: "the change failed",
    },
    {
      request: { ...deletion, claim: confirmDelete },
      status: "uncertain",
      expected: "couldn't confirm the outcome",
    },
  ] as const)("reports an approved but $status action (%#)", ({ request, status, expected }) => {
    const note = settingsChangeNote({ ...request, status });

    expect(note).toContain("The user approved");
    expect(note).toContain(expected);
    expect(note).toContain(dusk.name);
  });

  it("reports a System pair only after the device applies it", () => {
    const device = { applied: [pairPlace], failed: [] };
    const note = settingsChangeNote({ ...pair, status: "changed", claim, device });

    expect(note).toContain("is now Light (light) and Dusk (dark)");
  });

  it("reports the device failure even if the pair is also listed as applied", () => {
    const device = {
      applied: [pairPlace],
      failed: [{ place: pairPlace, detail: "The saved copy changed." }],
    };
    const note = settingsChangeNote({ ...pair, status: "changed", claim, device });

    expect(note).toContain("The saved copy changed.");
    expect(note).not.toContain("is now");
  });

  it("leaves the pair unconfirmed when the device report is empty", () => {
    const device = { applied: [], failed: [] };
    const note = settingsChangeNote({ ...pair, status: "changed", claim, device });

    expect(note).toContain("didn't confirm the change");
  });

  it("separates a completed library deletion from a failed local fallback", () => {
    const device = {
      applied: [],
      failed: [{ place: "appearance.themes", detail: "Couldn't switch themes." }],
    };
    const note = settingsChangeNote({
      ...deletion,
      status: "changed",
      claim: confirmDelete,
      device,
    });

    expect(note).toContain("It was deleted.");
    expect(note).toContain("Couldn't switch themes.");
  });
});

describe("answering an agent's settings change", () => {
  it("Change claims it, writes the computer's changes once and says the app makes the device ones", async () => {
    const answer = await run(
      [waiting([STREAM_OFF, THEME_LIGHT])],
      ServerSettingsService.layerTest(),
      (service, state) =>
        Effect.gen(function* () {
          const result = yield* service.respond({
            threadId: THREAD,
            requestId: REQUEST,
            allow: true,
            claim,
          });
          const settings = yield* ServerSettingsService;
          return { result, settings: yield* settings.readStored, request: state()[0] };
        }),
    );
    expect(answer.result).toEqual({ outcome: "changed", makeDeviceChanges: true });
    expect(answer.settings.enableAssistantStreaming).toBe(false);
    expect(answer.request).toMatchObject({ status: "changed", claim });
  });

  it("writes nothing when a computer setting moved since the agent asked", async () => {
    const answer = await run(
      [waiting([STREAM_OFF])],
      ServerSettingsService.layerTest({ enableAssistantStreaming: false }),
      (service, state) =>
        Effect.gen(function* () {
          const result = yield* service.respond({
            threadId: THREAD,
            requestId: REQUEST,
            allow: true,
            claim,
          });
          return { result, request: state()[0] };
        }),
    );
    expect(answer.result.outcome).toBe("failed");
    expect(answer.result.detail).toContain(
      "Stream replies was changed to Off since the agent asked",
    );
    expect(answer.result.makeDeviceChanges).toBe(true);
    expect(answer.request?.status).toBe("failed");
  });

  it("settles changed when the file landed but a later step failed", async () => {
    const landed = Layer.effect(
      ServerSettingsService,
      Effect.gen(function* () {
        const stored = yield* Ref.make<ServerSettings>(DEFAULT_SERVER_SETTINGS);
        return {
          readStored: Ref.get(stored),
          updateSettingsChecked: () =>
            Ref.set(stored, { ...DEFAULT_SERVER_SETTINGS, enableAssistantStreaming: false }).pipe(
              Effect.andThen(Effect.fail({ cause: new Error("secret store"), written: true })),
            ),
        } as unknown as ServerSettingsShape;
      }),
    );
    const answer = await run([waiting([STREAM_OFF])], landed, (service, state) =>
      Effect.gen(function* () {
        const result = yield* service.respond({
          threadId: THREAD,
          requestId: REQUEST,
          allow: true,
          claim,
        });
        return { result, request: state()[0] };
      }),
    );
    expect(answer.result.outcome).toBe("changed");
    expect(answer.request?.status).toBe("changed");
  });

  it("finishes an accepted change when the app that pressed Change goes away mid-way", async () => {
    const release = Effect.runSync(Deferred.make<void>());
    const writing = Effect.runSync(Deferred.make<void>());
    const slow = Layer.effect(
      ServerSettingsService,
      Effect.gen(function* () {
        const stored = yield* Ref.make<ServerSettings>(DEFAULT_SERVER_SETTINGS);
        return {
          readStored: Ref.get(stored),
          updateSettingsChecked: () =>
            Deferred.succeed(writing, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.andThen(
                Ref.updateAndGet(stored, (current) => ({
                  ...current,
                  enableAssistantStreaming: false,
                })),
              ),
            ),
        } as unknown as ServerSettingsShape;
      }),
    );
    const request = await run([waiting([STREAM_OFF])], slow, (service, state) =>
      Effect.gen(function* () {
        const caller = yield* service
          .respond({ threadId: THREAD, requestId: REQUEST, allow: true, claim })
          .pipe(Effect.forkChild);
        yield* Deferred.await(writing);
        // The app's request ends (its connection dropped) while the write is under way.
        yield* Fiber.interrupt(caller);
        yield* Deferred.succeed(release, undefined);
        // The next answer waits its turn behind the first, so after it the first is done.
        yield* service.respond({ threadId: THREAD, requestId: REQUEST, allow: false });
        return state()[0];
      }),
    );
    expect(request).toMatchObject({ status: "changed", claim });
  });

  it("answers a retry from the same app with how it went, and anyone else with who answered", async () => {
    const answer = await run(
      [waiting([STREAM_OFF])],
      ServerSettingsService.layerTest(),
      (service) =>
        Effect.gen(function* () {
          const input = { threadId: THREAD, requestId: REQUEST, allow: true, claim };
          yield* service.respond(input);
          const retry = yield* service.respond(input);
          const other = yield* service.respond({
            ...input,
            claim: { claimId: "claim-b", deviceLabel: "Mac" },
          });
          const notNow = yield* service.respond({ ...input, allow: false });
          return { retry, other, notNow };
        }),
    );
    expect(answer.retry).toEqual({ outcome: "changed", makeDeviceChanges: true });
    expect(answer.other).toMatchObject({ outcome: "already_answered", makeDeviceChanges: false });
    expect(answer.other.detail).toContain("iPhone");
    expect(answer.notNow.outcome).toBe("already_answered");
  });

  it("Not now changes nothing", async () => {
    const answer = await run(
      [waiting([STREAM_OFF, THEME_LIGHT])],
      ServerSettingsService.layerTest(),
      (service, state) =>
        Effect.gen(function* () {
          const result = yield* service.respond({
            threadId: THREAD,
            requestId: REQUEST,
            allow: false,
          });
          const settings = yield* ServerSettingsService;
          return { result, settings: yield* settings.readStored, request: state()[0] };
        }),
    );
    expect(answer.result).toEqual({ outcome: "declined", makeDeviceChanges: false });
    expect(answer.settings.enableAssistantStreaming).toBe(true);
    expect(answer.request?.status).toBe("declined");
  });

  it("settles a claim a previous run stopped in the middle of from what the settings hold", async () => {
    const claimed = (
      changes: OrchestrationSettingsChangeRequest["changes"],
    ): OrchestrationSettingsChangeRequest => ({ ...waiting(changes), status: "claimed", claim });
    const FETCH = { place: "sourceControl.fetchInterval", value: 60, from: 120 } as const;
    const outcome = (settings: Parameters<typeof ServerSettingsService.layerTest>[0]) =>
      run(
        [claimed([STREAM_OFF, FETCH])],
        ServerSettingsService.layerTest(settings),
        (service, state) =>
          // An answer waits for recovery, so after it the claim is settled.
          service
            .respond({ threadId: THREAD, requestId: REQUEST, allow: true, claim })
            .pipe(Effect.map(() => state()[0])),
      );
    const all = await outcome({
      enableAssistantStreaming: false,
      automaticGitFetchInterval: Duration.seconds(60),
    });
    expect(all?.status).toBe("changed");
    const none = await outcome({});
    expect(none?.status).toBe("failed");
    expect(none?.detail).toContain("Stream replies is On (asked: Off)");
    const mix = await outcome({ enableAssistantStreaming: false });
    expect(mix?.status).toBe("uncertain");
  });

  it("checks a model again when the user accepts: its provider may bill per use by now", () =>
    run(
      [waiting([{ place: "threads.agent", value: "codex/gpt-test", from: "none" }])],
      ServerSettingsService.layerTest(),
      (service) =>
        Effect.gen(function* () {
          const answer = yield* service.respond({
            threadId: THREAD,
            requestId: REQUEST,
            allow: true,
            claim,
          });
          expect(answer.outcome).toBe("failed");
          expect(answer.detail).toContain("billed per use");
          const settings = yield* ServerSettingsService;
          expect((yield* settings.getSettings).newThreadModelSelection).toBeNull();
        }),
    ));
});
