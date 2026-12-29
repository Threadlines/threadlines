/** Exercise settings cards from an agent's request through the recorded command. */
import {
  DEFAULT_SERVER_SETTINGS,
  type OrchestrationCommand,
  type OrchestrationThread,
  ProjectId,
  ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
  SideTurnId,
  type ThemeEntrySummary,
  ThreadId,
  TurnId,
} from "@threadlines/contracts";
import { settingsChangeStateOn } from "@threadlines/shared/settingsChangeState";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Tool } from "effect/ai";
import { describe, expect, it } from "vite-plus/test";

import type { McpInvocationScope } from "./McpSessionRegistry.ts";
import { roomToolsFor } from "./roomToolAccess.ts";
import { makeSettingsChangeToolHandler } from "./settingsChangeToolHandlers.ts";
import { SettingsChangeTool } from "./settingsChangeTools.ts";

const THREAD = ThreadId.make("thread-settings");
const TURN = TurnId.make("turn-1");
const AT = "2026-11-02T10:00:00.000Z";

// Only the identity and version belong on the card, even when the entry includes a preview.
const nightSky = {
  entryId: "saved-1",
  name: "Night Sky",
  hash: "a".repeat(64),
  base: "dark",
  revision: 3,
  revisedBy: "computer-1",
} as const;
const saved: ThemeEntrySummary = {
  ...nightSky,
  deleted: false,
  createdAt: AT,
  updatedAt: AT,
  background: "#112233",
  foreground: "#ffffff",
  accent: "#ff9900",
  backdropMode: null,
  thumbnail: "preview",
};

// Use the MCP server's decoding policy, including the tool's actual strictness.
const decodeChanges = Schema.decodeUnknownSync(SettingsChangeTool.parametersSchema, {
  onExcessProperty: Tool.getStrictMode(SettingsChangeTool) ? "error" : "ignore",
});

const makeThread = (): OrchestrationThread =>
  ({
    id: THREAD,
    projectId: ProjectId.make("project-1"),
    title: "Settings",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.1-sol" },
    session: {
      threadId: THREAD,
      status: "running",
      providerName: "codex",
      runtimeMode: "auto-accept-edits",
      participantId: null,
      activeTurnId: TURN,
      lastError: null,
      updatedAt: AT,
    },
    archivedAt: null,
    deletedAt: null,
    settingsRequests: [],
  }) as unknown as OrchestrationThread;

const mainCaller = (): McpInvocationScope => ({
  threadId: THREAD,
  sessionKey: THREAD,
  participantId: null,
  generation: 1,
  agentId: "agent-test",
  browser: true,
  pages: true,
  commands: false,
  device: false,
  computer: false,
  roomTools: new Set(roomToolsFor(undefined)),
});

const provider = (
  instanceId: string,
  driver: string,
  authType: string,
  ...slugs: ReadonlyArray<string>
) =>
  ({
    instanceId,
    driver,
    enabled: true,
    installed: true,
    status: "ready",
    availability: "available",
    auth: { status: "authenticated", type: authType },
    models: slugs.map((slug) => ({ slug, name: slug.toUpperCase() })),
  }) as unknown as ServerProvider;

const providers: ReadonlyArray<ServerProvider> = [
  provider("codex", "codex", "chatgpt", "gpt-test"),
  provider("claudeAgent", "claudeAgent", "oauth", "opus-test"),
  provider("claude-api", "claudeAgent", "apiKey", "opus-test"),
  provider("grok-key", "grok", "api_key", "grok-test"),
  provider("pi", "pi", "piProviders", "pi-test"),
  provider("community", "acpRegistry", "none", "their-model"),
];

/** The tool over an engine that keeps receipts by command id and records requests as the decider would. */
function harness(
  settings: Partial<ServerSettings> = {},
  themeEntries: ReadonlyArray<ThemeEntrySummary> | null = [],
) {
  let thread = makeThread();
  const dispatched: OrchestrationCommand[] = [];
  const receipts = new Set<string>();
  const handler = makeSettingsChangeToolHandler({
    engine: {
      dispatch: (command) =>
        Effect.sync(() => {
          if (receipts.has(command.commandId)) return { sequence: 1 };
          receipts.add(command.commandId);
          dispatched.push(command);
          if (command.type === "thread.settings-change.request") {
            thread = {
              ...thread,
              settingsRequests: settingsChangeStateOn.requested(thread.settingsRequests ?? [], {
                requestId: command.requestId,
                participantId: command.participantId,
                turnId: command.turnId,
                changes: command.changes,
                status: "waiting",
                createdAt: command.createdAt,
                noted: false,
              }),
            };
          }
          return { sequence: dispatched.length };
        }),
    },
    readThread: () => Effect.sync(() => thread),
    settings: Effect.succeed({
      ...DEFAULT_SERVER_SETTINGS,
      enableAssistantStreaming: true,
      ...settings,
    }),
    providers: Effect.succeed(providers),
    themeEntries: Effect.succeed(themeEntries ?? undefined),
  });
  return { handler, dispatched, thread: () => thread };
}

describe("settings_change", () => {
  it("puts a card on the thread with each change, from what to what and where it lands", async () => {
    const { handler, dispatched } = harness();
    const result = await Effect.runPromise(
      handler(mainCaller(), {
        changes: [
          { place: "general.streamReplies", value: false },
          { place: "appearance.theme", value: "light" },
        ],
      }),
    );
    expect(result.outcome).toBe("asked_user");
    expect(result.changes).toEqual([
      expect.objectContaining({
        place: "general.streamReplies",
        from: "On",
        to: "Off",
        lands: "computer",
      }),
      expect.objectContaining({ place: "appearance.theme", to: "Light", lands: "device" }),
    ]);
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]).toMatchObject({
      type: "thread.settings-change.request",
      turnId: TURN,
      changes: [
        { place: "general.streamReplies", value: false, from: true },
        { place: "appearance.theme", value: "light" },
      ],
    });
  });

  it("switches to a theme by name only when this computer has one by that name", async () => {
    const { handler, dispatched } = harness({}, [saved]);
    for (const value of ["night sky", "Aurora", "system"]) {
      const asked = await Effect.runPromise(
        handler(mainCaller(), { changes: [{ place: "appearance.theme", value }] }),
      );
      expect(asked.outcome).toBe("asked_user");
    }
    const refused = await Effect.runPromise(
      handler(mainCaller(), { changes: [{ place: "appearance.theme", value: "Sepia" }] }),
    );
    expect(refused).toMatchObject({ outcome: "refused" });
    expect(refused.detail).toContain('"Night Sky"');
    expect(dispatched).toHaveLength(3);
  });

  it("records the starter id and exact saved revision for a System pair", async () => {
    const { handler, thread } = harness({}, [saved]);
    const input = decodeChanges({
      changes: [
        { place: "appearance.systemThemes", value: { light: " MEADOW ", dark: "night sky" } },
      ],
    });

    const result = await Effect.runPromise(handler(mainCaller(), input));

    expect(result.outcome).toBe("asked_user");
    expect(thread().settingsRequests?.[0]?.changes).toEqual([
      {
        place: "appearance.systemThemes",
        value: "Meadow (light) and Night Sky (dark)",
        themeAction: {
          kind: "pair",
          light: { kind: "starter", id: "meadow" },
          dark: { kind: "library", ...nightSky },
        },
      },
    ]);
  });

  it("targets one saved copy for deletion and ignores a namesake tombstone", async () => {
    const { handler, thread } = harness({}, [saved, { ...saved, entryId: "old", deleted: true }]);
    const input = decodeChanges({
      changes: [{ place: "appearance.themes", value: { deleteSavedTheme: " night SKY " } }],
    });

    const result = await Effect.runPromise(handler(mainCaller(), input));

    // An app older than theme actions shows only this value, after "Themes to".
    const value = "delete “Night Sky” from the library on every computer";
    expect(result.changes).toMatchObject([{ to: value, lands: "library" }]);
    expect(thread().settingsRequests?.[0]?.changes).toEqual([
      {
        place: "appearance.themes",
        value,
        themeAction: { kind: "delete", theme: { kind: "library", ...nightSky } },
      },
    ]);
  });

  it("keeps ignoring unrelated metadata on ordinary scalar changes", () => {
    const change = { place: "appearance.theme", value: "dark" };

    const input = decodeChanges({ changes: [{ ...change, label: "Theme" }] });

    expect(input.changes).toEqual([change]);
  });

  it("targets only a saved copy even if a starter has its name", async () => {
    const { handler, thread } = harness({}, [{ ...saved, name: "Aurora" }]);
    const input = {
      changes: [{ place: "appearance.themes", value: { deleteSavedTheme: "Aurora" } }],
    };

    await Effect.runPromise(handler(mainCaller(), input));

    expect(thread().settingsRequests?.[0]?.changes[0]?.themeAction).toMatchObject({
      kind: "delete",
      theme: { kind: "library", name: "Aurora", entryId: saved.entryId },
    });
  });

  it("still refuses a pair when a saved copy and a starter have the same name", async () => {
    const { handler, dispatched } = harness({}, [{ ...saved, name: "Aurora" }]);
    const input = {
      changes: [{ place: "appearance.systemThemes", value: { light: "Light", dark: "Aurora" } }],
    };

    const result = await Effect.runPromise(handler(mainCaller(), input));

    expect(result.outcome).toBe("refused");
    expect(dispatched).toHaveLength(0);
  });

  // A malformed value must not become a valid but narrower action during decoding.
  it.each([
    { light: "Light", dark: "Dark", deleteSavedTheme: "Night Sky" },
    { deleteSavedTheme: "Night Sky", entryId: "other" },
    { light: "Light" },
  ])("refuses incomplete or extra theme fields at the tool boundary (%j)", (value) => {
    expect(() => decodeChanges({ changes: [{ place: "appearance.themes", value }] })).toThrow();
  });

  // These requests decode, but no safe target or action exists for them.
  it.each([
    { why: "missing", place: "appearance.themes", value: { deleteSavedTheme: "Gone" } },
    { why: "duplicate", place: "appearance.themes", value: { deleteSavedTheme: "Night Sky" } },
    { why: "starter", place: "appearance.themes", value: { deleteSavedTheme: "Aurora" } },
    { why: "built-in", place: "appearance.themes", value: { deleteSavedTheme: "Light" } },
    {
      why: "wrong mode",
      place: "appearance.systemThemes",
      value: { light: "Aurora", dark: "Dark" },
    },
    { why: "wrong place", place: "appearance.theme", value: { deleteSavedTheme: "Night Sky" } },
    { why: "plain name", place: "appearance.themes", value: "Night Sky" },
    { why: "plain pair", place: "appearance.systemThemes", value: "Meadow and Aurora" },
  ])("refuses a theme action without dispatching ($why)", async ({ why, place, value }) => {
    const { handler, dispatched } = harness({}, [
      saved,
      { ...saved, entryId: "copy", name: "NIGHT SKY" },
    ]);

    const result = await Effect.runPromise(handler(mainCaller(), { changes: [{ place, value }] }));

    expect(result.outcome).toBe("refused");
    if (why === "starter" || why === "built-in") {
      expect(result.detail).toContain("Only a saved theme can be deleted");
    }
    expect(dispatched).toHaveLength(0);
  });

  it("refuses a deletion mixed with an ordinary change even if that change is a no-op", async () => {
    const { handler, dispatched } = harness({}, [saved]);
    const changes = [
      { place: "general.streamReplies", value: true },
      { place: "appearance.themes", value: { deleteSavedTheme: "Night Sky" } },
    ];

    const result = await Effect.runPromise(handler(mainCaller(), { changes }));

    expect(result.outcome).toBe("refused");
    expect(dispatched).toHaveLength(0);
  });

  it("refuses even a starter pair if the library cannot be checked for duplicates", async () => {
    const { handler, dispatched } = harness({}, null);
    const changes = [
      { place: "appearance.systemThemes", value: { light: "Meadow", dark: "Aurora" } },
    ];

    const result = await Effect.runPromise(handler(mainCaller(), { changes }));

    expect(result.outcome).toBe("refused");
    expect(dispatched).toHaveLength(0);
  });

  it("keeps a retried pair on its first revision when names and key order vary", async () => {
    const entries = [saved];
    const { handler, dispatched } = harness({}, entries);
    const place = "appearance.systemThemes";
    await Effect.runPromise(
      handler(mainCaller(), {
        changes: [{ place, value: { light: "Light", dark: "Night Sky" } }],
      }),
    );
    entries.length = 0;

    const result = await Effect.runPromise(
      handler(mainCaller(), {
        changes: [{ place, value: { dark: " night SKY ", light: "light" } }],
      }),
    );

    expect(result.outcome).toBe("asked_user");
    expect(dispatched).toHaveLength(1);
  });

  it("makes one card for a retried call", async () => {
    const { handler, dispatched, thread } = harness();
    const call = { changes: [{ place: "appearance.theme", value: "dark" }] };
    await Effect.runPromise(handler(mainCaller(), call));
    const again = await Effect.runPromise(handler(mainCaller(), call));
    expect(again.outcome).toBe("asked_user");
    expect(dispatched).toHaveLength(1);
    expect(thread().settingsRequests).toHaveLength(1);
  });

  it("leaves a computer setting already at its value off, and asks nothing when that's all", async () => {
    const { handler, dispatched } = harness();
    const result = await Effect.runPromise(
      handler(mainCaller(), { changes: [{ place: "general.streamReplies", value: true }] }),
    );
    expect(result.outcome).toBe("unchanged");
    expect(result.detail).toContain("Stream replies is already On");
    expect(dispatched).toHaveLength(0);
  });

  it("refuses a setting that widens agents' reach, linking it for the user", async () => {
    const { handler, dispatched } = harness();
    const result = await Effect.runPromise(
      handler(mainCaller(), { changes: [{ place: "threads.agentThreads", value: "auto" }] }),
    );
    expect(result.outcome).toBe("refused");
    expect(result.detail).toContain("Only the user can change");
    expect(result.detail).toContain("(threadlines-place:threads.agentThreads)");
    expect(dispatched).toHaveLength(0);
  });

  it("is not for a side answer", async () => {
    const { handler } = harness();
    const result = await Effect.runPromise(
      handler(
        {
          ...mainCaller(),
          side: { sideTurnId: SideTurnId.make("side-1"), kind: "ask" },
          roomTools: new Set(roomToolsFor("ask")),
        },
        { changes: [{ place: "appearance.theme", value: "dark" }] },
      ),
    );
    expect(result.outcome).toBe("not_allowed");
  });

  const askFor = (changes: ReadonlyArray<{ place: string; value: string }>) => {
    const { handler } = harness();
    return Effect.runPromise(handler(mainCaller(), { changes }));
  };

  it("offers only models this computer can run on a plan it knows about", async () => {
    const picked = await askFor([{ place: "threads.agent", value: "claudeAgent/opus-test" }]);
    expect(picked.outcome).toBe("asked_user");
    expect(picked.changes?.[0]).toMatchObject({ from: "Last used", to: "opus-test" });
    // A card can't move someone's default onto per-use billing, nor where we can't tell.
    for (const value of [
      "claude-api/opus-test",
      "grok-key/grok-test",
      "pi/pi-test",
      "community/their-model",
    ]) {
      const refused = await askFor([{ place: "threads.agent", value }]);
      expect(refused.outcome, value).toBe("refused");
      expect(refused.detail, value).toContain("billed per use");
    }
    for (const value of ["nowhere/gpt-test", "codex/not-a-model"]) {
      expect((await askFor([{ place: "threads.agent", value }])).outcome, value).toBe("refused");
    }
  });

  it("keeps the writing model and its backup on different providers", async () => {
    const writing = { place: "threads.writingModel", value: "codex/gpt-test" };
    const onCodex = { place: "threads.backupWritingModel", value: "codex/gpt-test" };
    const onClaude = { place: "threads.backupWritingModel", value: "claudeAgent/opus-test" };
    expect((await askFor([writing, onCodex])).outcome).toBe("refused");
    expect((await askFor([writing, onClaude])).outcome).toBe("asked_user");
  });

  it("won't let a writing model change quietly swap a backup that's turned off", async () => {
    const { handler } = harness({
      textGenerationBackupModelSelection: {
        instanceId: ProviderInstanceId.make("gone"),
        model: "gone-model",
      },
    });
    const writing = { place: "threads.writingModel", value: "codex/gpt-test" };
    const asked = (changes: ReadonlyArray<{ place: string; value: string }>) =>
      Effect.runPromise(handler(mainCaller(), { changes }));
    expect((await asked([writing])).outcome).toBe("refused");
    expect(
      (await asked([writing, { place: "threads.backupWritingModel", value: "none" }])).outcome,
    ).toBe("asked_user");
  });

  it("won't turn off a source control model when that leaves a per-use writing model", async () => {
    const { handler } = harness({
      textGenerationModelSelection: {
        instanceId: ProviderInstanceId.make("claude-api"),
        model: "opus-test",
      },
      sourceControlWriterModelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-test",
      },
    });
    const result = await Effect.runPromise(
      handler(mainCaller(), {
        changes: [{ place: "sourceControl.writerModel", value: "none" }],
      }),
    );
    expect(result.outcome).toBe("refused");
  });
});
