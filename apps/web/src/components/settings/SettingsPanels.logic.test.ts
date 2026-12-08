import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfig,
} from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  buildArchivedThreadBulkDeleteConfirmationMessage,
  buildProviderInstanceUpdatePatch,
  buildRestoreDefaultsConfirmationMessage,
  deriveProviderSettingsRows,
  deriveRetiredProviderSettingsRows,
  filterArchivedThreads,
  formatArchivedThreadDeleteAgeLabel,
  formatAutoArchiveCandidateSummary,
  formatAutoArchiveDaysLabel,
  formatDiagnosticsDescription,
  isArchivedThreadOlderThan,
  parseArchivedThreadDeleteAgeDays,
  parseAutoArchiveDays,
} from "./SettingsPanels.logic";

const MAINTAINED_DRIVER_KINDS = [
  ProviderDriverKind.make("codex"),
  ProviderDriverKind.make("claudeAgent"),
] as const;

describe("buildRestoreDefaultsConfirmationMessage", () => {
  it("names what it gives agents back apart from the rest", () => {
    expect(
      buildRestoreDefaultsConfirmationMessage({
        changedSettingLabels: [
          "Theme",
          "Rooms",
          "Agents bringing in other agents",
          "Agents can start threads",
        ],
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          enableRooms: false,
          agentThreads: "off",
          // Off while Rooms is off, whatever its own choice: restoring Rooms brings it back.
          agentInvites: "auto",
        },
      }),
    ).toBe(
      [
        "Restore default settings?",
        "",
        "Agents get these abilities back:",
        "Rooms: On",
        "Agents bringing in other agents: Ask me first",
        "Agents can start threads: Ask me first",
        "",
        "This will also reset: Theme.",
      ].join("\n"),
    );
  });

  it("doesn't call a change that takes reach away an ability back", () => {
    expect(
      buildRestoreDefaultsConfirmationMessage({
        changedSettingLabels: ["Agents bringing in other agents"],
        settings: { ...DEFAULT_SERVER_SETTINGS, agentInvites: "auto" },
      }),
    ).toBe(
      ["Restore default settings?", "", "This will reset: Agents bringing in other agents."].join(
        "\n",
      ),
    );
  });

  it("only lists what resets when agents get nothing back", () => {
    expect(
      buildRestoreDefaultsConfirmationMessage({
        changedSettingLabels: ["Theme", "Time format"],
        settings: DEFAULT_SERVER_SETTINGS,
      }),
    ).toBe("Restore default settings?\n\nThis will reset: Theme, Time format.");
  });
});

describe("formatDiagnosticsDescription", () => {
  it("collapses trace and metric URLs that share the same OTEL base path", () => {
    expect(
      formatDiagnosticsDescription({
        localTracingEnabled: true,
        otlpTracesEnabled: true,
        otlpTracesUrl: "http://localhost:4318/v1/traces",
        otlpMetricsEnabled: true,
        otlpMetricsUrl: "http://localhost:4318/v1/metrics",
      }),
    ).toBe("Local trace file. Exporting OTEL to http://localhost:4318/v1/{traces,metrics}.");
  });

  it("keeps separate trace and metric URLs when their base paths differ", () => {
    expect(
      formatDiagnosticsDescription({
        localTracingEnabled: true,
        otlpTracesEnabled: true,
        otlpTracesUrl: "http://localhost:4318/v1/traces",
        otlpMetricsEnabled: true,
        otlpMetricsUrl: "http://localhost:9000/v1/metrics",
      }),
    ).toBe(
      "Local trace file. Exporting OTEL traces to http://localhost:4318/v1/traces and metrics to http://localhost:9000/v1/metrics.",
    );
  });

  it("omits OTEL text when no exporter is enabled", () => {
    expect(
      formatDiagnosticsDescription({
        localTracingEnabled: true,
        otlpTracesEnabled: false,
        otlpMetricsEnabled: false,
      }),
    ).toBe("Local trace file.");
  });
});

describe("archived thread delete helpers", () => {
  it("parses and formats supported archived-thread delete ages", () => {
    expect(parseArchivedThreadDeleteAgeDays("90")).toBe(90);
    expect(parseArchivedThreadDeleteAgeDays("7")).toBeNull();
    expect(formatArchivedThreadDeleteAgeLabel(180)).toBe("180+ days");
  });

  it("parses and formats supported auto-archive inactive day options including 7 and 14 days", () => {
    expect(parseAutoArchiveDays("0")).toBe(0);
    expect(parseAutoArchiveDays("7")).toBe(7);
    expect(parseAutoArchiveDays("14")).toBe(14);
    expect(parseAutoArchiveDays("30")).toBe(30);
    expect(parseAutoArchiveDays("15")).toBeNull();
    expect(formatAutoArchiveDaysLabel(0)).toBe("Off");
    expect(formatAutoArchiveDaysLabel(7)).toBe("7 days");
    expect(formatAutoArchiveDaysLabel(14)).toBe("14 days");
    expect(formatAutoArchiveCandidateSummary(2, 7)).toBe("2 threads inactive for 7+ days.");
    expect(formatAutoArchiveCandidateSummary(1, 14)).toBe("1 thread inactive for 14+ days.");
  });

  it("selects only threads archived at least the requested number of days ago", () => {
    const nowMs = Date.parse("2026-06-21T00:00:00.000Z");

    expect(
      isArchivedThreadOlderThan({
        archivedAt: "2026-03-23T00:00:00.000Z",
        olderThanDays: 90,
        nowMs,
      }),
    ).toBe(true);
    expect(
      isArchivedThreadOlderThan({
        archivedAt: "2026-03-24T00:00:00.000Z",
        olderThanDays: 90,
        nowMs,
      }),
    ).toBe(false);
    expect(
      isArchivedThreadOlderThan({
        archivedAt: null,
        olderThanDays: 90,
        nowMs,
      }),
    ).toBe(false);
  });

  it("builds count-based confirmation copy for bulk archive deletion", () => {
    const message = buildArchivedThreadBulkDeleteConfirmationMessage({
      days: 90,
      groups: [
        { projectName: "Alpha", count: 2 },
        { projectName: "Beta", count: 1 },
      ],
    });

    expect(message).toContain("Delete 3 threads archived for 90+ days?");
    expect(message).toContain("This cannot be undone.");
    expect(message).toContain("- Alpha: 2 threads");
    expect(message).toContain("- Beta: 1 thread");
  });
});

describe("filterArchivedThreads", () => {
  const alpha = { key: "env:alpha", name: "Alpha site" };
  const beta = { key: "env:beta", name: "Beta" };
  const threads = [
    { title: "Fix login redirect", project: alpha },
    { title: "Add dark mode toggle", project: beta },
    { title: "Login page copy", project: beta },
  ];

  it("requires every search word in the title or project name, ignoring case", () => {
    expect(
      filterArchivedThreads(threads, { query: "LOGIN beta", projectKey: null }).map(
        (thread) => thread.title,
      ),
    ).toEqual(["Login page copy"]);
    expect(
      filterArchivedThreads(threads, { query: "  alpha  ", projectKey: null }).map(
        (thread) => thread.title,
      ),
    ).toEqual(["Fix login redirect"]);
  });

  it("combines the project filter with the search text", () => {
    expect(
      filterArchivedThreads(threads, { query: "", projectKey: beta.key }).map(
        (thread) => thread.title,
      ),
    ).toEqual(["Add dark mode toggle", "Login page copy"]);
    expect(filterArchivedThreads(threads, { query: "redirect", projectKey: beta.key })).toEqual([]);
  });
});

describe("buildProviderInstanceUpdatePatch", () => {
  it("promotes an edited default provider into providerInstances and resets the legacy provider", () => {
    const instanceId = ProviderInstanceId.make("codex");
    const nextInstance = {
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      config: {
        binaryPath: "/opt/t3/codex",
      },
    } satisfies ProviderInstanceConfig;

    const patch = buildProviderInstanceUpdatePatch({
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        providers: {
          ...DEFAULT_SERVER_SETTINGS.providers,
          codex: {
            ...DEFAULT_SERVER_SETTINGS.providers.codex,
            binaryPath: "/legacy/codex",
          },
        },
      },
      instanceId,
      instance: nextInstance,
      driver: ProviderDriverKind.make("codex"),
      isDefault: true,
    });

    expect(patch.providerInstances?.[instanceId]).toEqual(nextInstance);
    expect(patch.providers?.codex).toEqual(DEFAULT_SERVER_SETTINGS.providers.codex);
  });

  it("updates custom instances without touching legacy provider settings", () => {
    const instanceId = ProviderInstanceId.make("codex_personal");
    const nextInstance = {
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      config: {
        homePath: "/Users/example/.codex-personal",
      },
    } satisfies ProviderInstanceConfig;

    const patch = buildProviderInstanceUpdatePatch({
      settings: DEFAULT_SERVER_SETTINGS,
      instanceId,
      instance: nextInstance,
      driver: ProviderDriverKind.make("codex"),
      isDefault: false,
    });

    expect(patch.providerInstances?.[instanceId]).toEqual(nextInstance);
    expect(patch.providers).toBeUndefined();
  });

  it("can include backup text generation cleanup with provider instance updates", () => {
    const instanceId = ProviderInstanceId.make("claudeAgent");
    const nextInstance = {
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: false,
      config: {},
    } satisfies ProviderInstanceConfig;

    const patch = buildProviderInstanceUpdatePatch({
      settings: DEFAULT_SERVER_SETTINGS,
      instanceId,
      instance: nextInstance,
      driver: ProviderDriverKind.make("claudeAgent"),
      isDefault: true,
      textGenerationBackupModelSelection: null,
    });

    expect(patch.providerInstances?.[instanceId]).toEqual(nextInstance);
    expect(patch.textGenerationBackupModelSelection).toBeNull();
  });
});

describe("deriveProviderSettingsRows", () => {
  it("renders maintained provider defaults without advertising deprecated defaults", () => {
    const rows = deriveProviderSettingsRows({
      settings: DEFAULT_SERVER_SETTINGS,
      maintainedDriverKinds: MAINTAINED_DRIVER_KINDS,
    });

    expect(rows.map((row) => row.instanceId)).toEqual([
      ProviderInstanceId.make("codex"),
      ProviderInstanceId.make("claudeAgent"),
    ]);
  });

  it("lists the instances of a driver that has no row of its own", () => {
    // Community agents: one instance per agent, and no "community agent" row.
    const community = ProviderDriverKind.make("acpRegistry");
    const goose = ProviderInstanceId.make("acp_goose");
    const rows = deriveProviderSettingsRows({
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: {
          [goose]: {
            driver: community,
            displayName: "goose",
            enabled: true,
            config: { agentId: "goose" },
          },
        },
      },
      maintainedDriverKinds: [ProviderDriverKind.make("codex"), community],
    });

    expect(rows.map((row) => [row.instanceId, row.isDefault])).toEqual([
      [ProviderInstanceId.make("codex"), true],
      [goose, false],
    ]);
  });

  it("offers reset for real setting changes, not for the on/off switch alone", () => {
    const fx = ProviderDriverKind.make("fx");
    const fxId = ProviderInstanceId.make("fx");
    const rowFor = (instance: ProviderInstanceConfig) =>
      deriveProviderSettingsRows({
        settings: { ...DEFAULT_SERVER_SETTINGS, providerInstances: { [fxId]: instance } },
        maintainedDriverKinds: [fx],
      }).find((row) => row.instanceId === fxId);

    // Switching opt-in fx on saves an instance that otherwise matches the defaults.
    expect(
      rowFor({ driver: fx, enabled: true, config: DEFAULT_SERVER_SETTINGS.providers.fx })?.isDirty,
    ).toBe(false);
    expect(
      rowFor({
        driver: fx,
        enabled: true,
        config: { ...DEFAULT_SERVER_SETTINGS.providers.fx, binaryPath: "/opt/fx/bin/fx" },
      })?.isDirty,
    ).toBe(true);
  });

  it("omits dirty legacy Cursor and OpenCode defaults", () => {
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      providers: {
        ...DEFAULT_SERVER_SETTINGS.providers,
        cursor: {
          ...DEFAULT_SERVER_SETTINGS.providers.cursor,
          enabled: true,
        },
        opencode: {
          ...DEFAULT_SERVER_SETTINGS.providers.opencode,
          serverUrl: "http://127.0.0.1:4096",
        },
      },
    };

    const rows = deriveProviderSettingsRows({
      settings,
      maintainedDriverKinds: MAINTAINED_DRIVER_KINDS,
    });

    expect(rows.map((row) => row.instanceId)).toEqual([
      ProviderInstanceId.make("codex"),
      ProviderInstanceId.make("claudeAgent"),
    ]);
  });

  it("omits explicit deprecated default provider instances", () => {
    const cursorId = ProviderInstanceId.make("cursor");
    const cursorInstance = {
      driver: ProviderDriverKind.make("cursor"),
      enabled: false,
      displayName: "Old Cursor",
    } satisfies ProviderInstanceConfig;

    const rows = deriveProviderSettingsRows({
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: {
          [cursorId]: cursorInstance,
        },
      },
      maintainedDriverKinds: MAINTAINED_DRIVER_KINDS,
    });

    expect(rows.map((row) => row.instanceId)).toEqual([
      ProviderInstanceId.make("codex"),
      ProviderInstanceId.make("claudeAgent"),
    ]);
  });

  it("omits custom deprecated instances", () => {
    const cursorWorkId = ProviderInstanceId.make("cursor_work");
    const rows = deriveProviderSettingsRows({
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: {
          [cursorWorkId]: {
            driver: ProviderDriverKind.make("cursor"),
            displayName: "Cursor Work",
          },
        },
      },
      maintainedDriverKinds: MAINTAINED_DRIVER_KINDS,
    });

    expect(rows.map((row) => row.instanceId)).toEqual([
      ProviderInstanceId.make("codex"),
      ProviderInstanceId.make("claudeAgent"),
    ]);
  });

  it("surfaces only explicit retired Grok providerInstances entries and never synthesizes from legacy providers.grok", () => {
    const legacyOnly = deriveRetiredProviderSettingsRows({
      ...DEFAULT_SERVER_SETTINGS,
      providers: {
        ...DEFAULT_SERVER_SETTINGS.providers,
        grok: {
          ...DEFAULT_SERVER_SETTINGS.providers.grok,
          enabled: true,
        },
      },
    });
    expect(legacyOnly).toEqual([]);

    const defaultGrokId = ProviderInstanceId.make("grok");
    const extraGrokId = ProviderInstanceId.make("grok_work_123456");
    const explicitRows = deriveRetiredProviderSettingsRows({
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [defaultGrokId]: {
          driver: ProviderDriverKind.make("grok"),
          displayName: "Grok",
          enabled: true,
        },
        [extraGrokId]: {
          driver: ProviderDriverKind.make("grok"),
          displayName: "Work",
          enabled: true,
        },
      },
    });
    expect(explicitRows.map((row) => ({ id: row.instanceId, isDefault: row.isDefault }))).toEqual([
      { id: defaultGrokId, isDefault: false },
      { id: extraGrokId, isDefault: false },
    ]);
  });
});
