import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";
import { createModelSelection } from "./model.ts";
import {
  agentInvitesChoice,
  agentInvitesMode,
  applyServerSettingsPatch,
  buildSourceControlProjectOverridePatch,
  countSourceControlProjectOverrides,
  roomsEnabled,
  extractPersistedServerObservabilitySettings,
  normalizePersistedServerSettingString,
  parsePersistedServerObservabilitySettings,
  resolveEffectiveSourceControlSettings,
} from "./serverSettings.ts";

it("defaults to asking and keeps Chrome and app choices independent", () => {
  expect(DEFAULT_SERVER_SETTINGS).toMatchObject({
    computerAppApprovalMode: "ask",
    chromeApprovalMode: "ask",
  });
  const apps = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
    computerAppApprovalMode: "always",
  });
  expect(apps).toMatchObject({
    computerAppApprovalMode: "always",
    chromeApprovalMode: "ask",
    enableComputerUse: false,
    enableWindowsAppInspection: false,
  });
  expect(
    applyServerSettingsPatch(apps, {
      chromeApprovalMode: "always",
      computerAppApprovalMode: "ask",
    }),
  ).toMatchObject({
    computerAppApprovalMode: "ask",
    chromeApprovalMode: "always",
    enableChromeControl: false,
  });
});

it("requires both Windows prerequisites and never restores foreground on re-enable", () => {
  expect(DEFAULT_SERVER_SETTINGS.enableWindowsForegroundControl).toBe(false);
  for (const name of ["enableWindowsAppInteraction", "enableWindowsAppInspection"] as const) {
    const active = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      enableWindowsAppInspection: true,
      enableWindowsAppInteraction: true,
      enableWindowsForegroundControl: true,
    });
    expect(active.enableWindowsForegroundControl).toBe(true);
    const off = applyServerSettingsPatch(active, { [name]: false });
    expect(off.enableWindowsForegroundControl).toBe(false);
    expect(
      applyServerSettingsPatch(off, { enableWindowsForegroundControl: true })
        .enableWindowsForegroundControl,
    ).toBe(false);
    expect(applyServerSettingsPatch(off, { [name]: true }).enableWindowsForegroundControl).toBe(
      false,
    );
  }
});
it("allows launch without interaction and clears it when inspection stops", () => {
  const on = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
    enableWindowsAppInspection: true,
    enableWindowsAppLaunch: true,
  });
  expect(on).toMatchObject({ enableWindowsAppLaunch: true, enableWindowsAppInteraction: false });
  const off = applyServerSettingsPatch(on, { enableWindowsAppInspection: false });
  expect(off.enableWindowsAppLaunch).toBe(false);
  expect(
    applyServerSettingsPatch(off, { enableWindowsAppLaunch: true }).enableWindowsAppLaunch,
  ).toBe(false);
});

it("turns off interaction when Windows inspection is disabled", () => {
  expect(DEFAULT_SERVER_SETTINGS.enableWindowsAppInteraction).toBe(false);
  const both = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
    enableWindowsAppInspection: true,
    enableWindowsAppInteraction: true,
  });
  expect(both.enableWindowsAppInteraction).toBe(true);
  const off = applyServerSettingsPatch(both, { enableWindowsAppInspection: false });
  expect(off.enableWindowsAppInteraction).toBe(false);
  expect(
    applyServerSettingsPatch(off, { enableWindowsAppInteraction: true })
      .enableWindowsAppInteraction,
  ).toBe(false);
});

describe("serverSettings helpers", () => {
  it("normalizes optional persisted strings", () => {
    expect(normalizePersistedServerSettingString(undefined)).toBeUndefined();
    expect(normalizePersistedServerSettingString("   ")).toBeUndefined();
    expect(normalizePersistedServerSettingString("  http://localhost:4318/v1/traces  ")).toBe(
      "http://localhost:4318/v1/traces",
    );
  });

  it("extracts persisted observability settings", () => {
    expect(
      extractPersistedServerObservabilitySettings({
        observability: {
          otlpTracesUrl: "  http://localhost:4318/v1/traces  ",
          otlpMetricsUrl: "  http://localhost:4318/v1/metrics  ",
        },
      }),
    ).toEqual({
      otlpTracesUrl: "http://localhost:4318/v1/traces",
      otlpMetricsUrl: "http://localhost:4318/v1/metrics",
    });
  });

  it("parses lenient persisted settings JSON", () => {
    expect(
      parsePersistedServerObservabilitySettings(
        JSON.stringify({
          observability: {
            otlpTracesUrl: "http://localhost:4318/v1/traces",
            otlpMetricsUrl: "http://localhost:4318/v1/metrics",
          },
        }),
      ),
    ).toEqual({
      otlpTracesUrl: "http://localhost:4318/v1/traces",
      otlpMetricsUrl: "http://localhost:4318/v1/metrics",
    });
  });

  it("falls back cleanly when persisted settings are invalid", () => {
    expect(parsePersistedServerObservabilitySettings("{")).toEqual({
      otlpTracesUrl: undefined,
      otlpMetricsUrl: undefined,
    });
  });

  it("replaces text generation selection when provider/model are provided", () => {
    const current = {
      ...DEFAULT_SERVER_SETTINGS,
      textGenerationModelSelection: createModelSelection(
        ProviderInstanceId.make("codex"),
        "gpt-5.4-mini",
        [
          { id: "reasoningEffort", value: "high" },
          { id: "fastMode", value: true },
        ],
      ),
    };

    expect(
      applyServerSettingsPatch(current, {
        textGenerationModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4-mini",
        },
      }).textGenerationModelSelection,
    ).toEqual({
      instanceId: "codex",
      model: "gpt-5.4-mini",
    });
  });

  it("still deep merges text generation selection when only options are provided", () => {
    const current = {
      ...DEFAULT_SERVER_SETTINGS,
      textGenerationModelSelection: createModelSelection(
        ProviderInstanceId.make("codex"),
        "gpt-5.4-mini",
        [
          { id: "reasoningEffort", value: "high" },
          { id: "fastMode", value: true },
        ],
      ),
    };

    expect(
      applyServerSettingsPatch(current, {
        textGenerationModelSelection: {
          options: [{ id: "fastMode", value: false }],
        },
      }).textGenerationModelSelection,
    ).toEqual({
      instanceId: "codex",
      model: "gpt-5.4-mini",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "fastMode", value: false },
      ],
    });
  });

  it("replaces text generation selection across providers without leaking stale options", () => {
    const current = {
      ...DEFAULT_SERVER_SETTINGS,
      textGenerationModelSelection: createModelSelection(
        ProviderInstanceId.make("codex"),
        "gpt-5.4-mini",
        [
          { id: "reasoningEffort", value: "high" },
          { id: "fastMode", value: true },
        ],
      ),
    };

    expect(
      applyServerSettingsPatch(current, {
        textGenerationModelSelection: {
          instanceId: ProviderInstanceId.make("opencode"),
          model: "openai/gpt-5",
        },
      }).textGenerationModelSelection,
    ).toEqual({
      instanceId: "opencode",
      model: "openai/gpt-5",
    });
  });

  it("accepts array-based text generation selection patches", () => {
    expect(
      applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
        textGenerationModelSelection: {
          instanceId: ProviderInstanceId.make("opencode"),
          model: "openai/gpt-5",
          options: [
            { id: "variant", value: "prod" },
            { id: "agent", value: "build" },
          ],
        },
      }).textGenerationModelSelection,
    ).toEqual({
      instanceId: "opencode",
      model: "openai/gpt-5",
      options: [
        { id: "variant", value: "prod" },
        { id: "agent", value: "build" },
      ],
    });
  });

  it("replaces backup text generation selection without leaking stale options", () => {
    const current = {
      ...DEFAULT_SERVER_SETTINGS,
      textGenerationBackupModelSelection: createModelSelection(
        ProviderInstanceId.make("claudeAgent"),
        "claude-haiku-4-5",
        [{ id: "effort", value: "low" }],
      ),
    };

    expect(
      applyServerSettingsPatch(current, {
        textGenerationBackupModelSelection: {
          instanceId: ProviderInstanceId.make("opencode"),
          model: "openai/gpt-5",
        },
      }).textGenerationBackupModelSelection,
    ).toEqual({
      instanceId: "opencode",
      model: "openai/gpt-5",
    });
  });

  it("merges backup text generation options when only options are provided", () => {
    const current = {
      ...DEFAULT_SERVER_SETTINGS,
      textGenerationBackupModelSelection: createModelSelection(
        ProviderInstanceId.make("claudeAgent"),
        "claude-haiku-4-5",
        [
          { id: "effort", value: "low" },
          { id: "fastMode", value: true },
        ],
      ),
    };

    expect(
      applyServerSettingsPatch(current, {
        textGenerationBackupModelSelection: {
          options: [{ id: "fastMode", value: false }],
        },
      }).textGenerationBackupModelSelection,
    ).toEqual({
      instanceId: "claudeAgent",
      model: "claude-haiku-4-5",
      options: [
        { id: "effort", value: "low" },
        { id: "fastMode", value: false },
      ],
    });
  });

  it("clears backup text generation selection with null", () => {
    const current = {
      ...DEFAULT_SERVER_SETTINGS,
      textGenerationBackupModelSelection: createModelSelection(
        ProviderInstanceId.make("claudeAgent"),
        "claude-haiku-4-5",
      ),
    };

    expect(
      applyServerSettingsPatch(current, {
        textGenerationBackupModelSelection: null,
      }).textGenerationBackupModelSelection,
    ).toBeNull();
  });

  it("has Rooms on and agents asking first until someone chooses, and no invites with Rooms off", () => {
    expect(roomsEnabled(DEFAULT_SERVER_SETTINGS)).toBe(true);
    expect(agentInvitesMode(DEFAULT_SERVER_SETTINGS)).toBe("ask");

    const roomsOff = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      enableRooms: false,
      agentInvites: "auto",
    });
    expect(roomsEnabled(roomsOff)).toBe(false);
    expect(agentInvitesMode(roomsOff)).toBe("off");
    // The choice is kept for when Rooms comes back on.
    expect(agentInvitesChoice(roomsOff)).toBe("auto");
    expect(agentInvitesMode(applyServerSettingsPatch(roomsOff, { enableRooms: true }))).toBe(
      "auto",
    );
  });

  it("merges source control writing style field by field", () => {
    const current = {
      ...DEFAULT_SERVER_SETTINGS,
      sourceControlWritingStyle: {
        mode: "custom" as const,
        customInstructions: "Keep titles short.",
        followPrTemplates: false,
      },
    };

    expect(
      applyServerSettingsPatch(current, {
        sourceControlWritingStyle: { followPrTemplates: true },
      }).sourceControlWritingStyle,
    ).toEqual({
      mode: "custom",
      customInstructions: "Keep titles short.",
      followPrTemplates: true,
    });
  });

  it("replaces and clears the source control writer selection", () => {
    const current = {
      ...DEFAULT_SERVER_SETTINGS,
      sourceControlWriterModelSelection: createModelSelection(
        ProviderInstanceId.make("claudeAgent"),
        "claude-haiku-4-5",
        [{ id: "effort", value: "low" }],
      ),
    };

    expect(
      applyServerSettingsPatch(current, {
        sourceControlWriterModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4-mini",
        },
      }).sourceControlWriterModelSelection,
    ).toEqual({
      instanceId: "codex",
      model: "gpt-5.4-mini",
    });

    expect(
      applyServerSettingsPatch(current, { sourceControlWriterModelSelection: null })
        .sourceControlWriterModelSelection,
    ).toBeNull();
  });

  it("replaces providerInstances maps so omitted instance fields are cleared", () => {
    const codexId = ProviderInstanceId.make("codex");
    const current = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [codexId]: {
          driver: ProviderDriverKind.make("codex"),
          displayName: "Codex Work",
          accentColor: "#7c3aed",
          enabled: true,
          config: { homePath: "~/.codex" },
        },
      },
    };

    expect(
      applyServerSettingsPatch(current, {
        providerInstances: {
          [codexId]: {
            driver: ProviderDriverKind.make("codex"),
            displayName: "Codex Work",
            enabled: true,
            config: { homePath: "~/.codex" },
          },
        },
      }).providerInstances[codexId],
    ).toEqual({
      driver: ProviderDriverKind.make("codex"),
      displayName: "Codex Work",
      enabled: true,
      config: { homePath: "~/.codex" },
    });
  });
  it("replaces new-thread defaults whole, so no old reasoning or agent survives", () => {
    const claude = ProviderInstanceId.make("claudeAgent");
    const codex = ProviderInstanceId.make("codex");
    const current = {
      ...DEFAULT_SERVER_SETTINGS,
      newThreadModelSelection: createModelSelection(claude, "claude-opus-5-5", [
        { id: "effort", value: "max" },
      ]),
      newThreadRoomAgents: [
        { modelSelection: createModelSelection(codex, "gpt-6-astra"), role: "Reviewer" },
        { modelSelection: createModelSelection(claude, "claude-sonnet-5-5") },
      ],
    };

    const next = applyServerSettingsPatch(current, {
      newThreadModelSelection: { instanceId: claude, model: "claude-fable-5-1" },
      newThreadRoomAgents: [{ modelSelection: { instanceId: codex, model: "gpt-6.1-sol" } }],
    });
    expect(next.newThreadModelSelection).toEqual({ instanceId: claude, model: "claude-fable-5-1" });
    expect(next.newThreadRoomAgents).toEqual([
      { modelSelection: { instanceId: codex, model: "gpt-6.1-sol" } },
    ]);

    const cleared = applyServerSettingsPatch(next, {
      newThreadModelSelection: null,
      newThreadRoomAgents: [],
    });
    expect(cleared.newThreadModelSelection).toBeNull();
    expect(cleared.newThreadRoomAgents).toEqual([]);
  });

  it("merges per-project Source Control overrides per field without clobbering concurrent edits or explicit nulls", () => {
    const projectA = ProjectId.make("project-a");
    const projectB = ProjectId.make("project-b");
    const claude = ProviderInstanceId.make("claudeAgent");
    const base = {
      ...DEFAULT_SERVER_SETTINGS,
      sourceControlBranchPrefix: "will/",
      sourceControlReviewModelSelection: createModelSelection(claude, "claude-opus-5-5"),
      sourceControlWriterModelSelection: createModelSelection(claude, "claude-sonnet-5-5"),
      sourceControlWritingStyle: {
        mode: "conventional_commits" as const,
        customInstructions: "",
        followPrTemplates: true,
      },
    };

    // Device 1 edits branchPrefix on Project A; Device 2 edits followPrTemplates on Project A and policy on Project B.
    const afterEdit1 = applyServerSettingsPatch(
      base,
      buildSourceControlProjectOverridePatch(projectA, { branchPrefix: "" }),
    );
    const afterEdit2 = applyServerSettingsPatch(
      afterEdit1,
      buildSourceControlProjectOverridePatch(projectA, { followPrTemplates: false }),
    );
    const afterEdit3 = applyServerSettingsPatch(
      afterEdit2,
      buildSourceControlProjectOverridePatch(projectB, {
        defaultBranchPushPolicy: "feature_branch",
      }),
    );

    expect(afterEdit3.sourceControlProjectOverrides[projectA]).toEqual({
      branchPrefix: "",
      followPrTemplates: false,
    });
    expect(afterEdit3.sourceControlProjectOverrides[projectB]).toEqual({
      defaultBranchPushPolicy: "feature_branch",
    });
    expect(
      countSourceControlProjectOverrides(afterEdit3.sourceControlProjectOverrides[projectA]),
    ).toBe(2);

    // Explicit null overrides reviewModelSelection and writerModelSelection without being confused with inherit.
    const withExplicitNull = applyServerSettingsPatch(
      afterEdit3,
      buildSourceControlProjectOverridePatch(projectA, {
        reviewModelSelection: null,
        writerModelSelection: null,
        writingStyle: { mode: "custom", customInstructions: "Use LINEAR-123" },
      }),
    );
    const effectiveA = resolveEffectiveSourceControlSettings(withExplicitNull, projectA);
    expect(effectiveA.branchPrefix).toBe("");
    expect(effectiveA.reviewModelSelection).toBeNull();
    expect(effectiveA.writerModelSelection).toBeNull();
    expect(effectiveA.writingStyle).toEqual({
      mode: "custom",
      customInstructions: "Use LINEAR-123",
      followPrTemplates: false,
    });

    // Clearing individual fields restores inheritance while leaving remaining overrides intact.
    const afterFieldClear = applyServerSettingsPatch(
      withExplicitNull,
      buildSourceControlProjectOverridePatch(projectA, {
        clear: ["reviewModelSelection", "writingStyle"],
      }),
    );
    const effectiveAfterClear = resolveEffectiveSourceControlSettings(afterFieldClear, projectA);
    expect(effectiveAfterClear.reviewModelSelection).toEqual(
      base.sourceControlReviewModelSelection,
    );
    expect(effectiveAfterClear.writingStyle).toEqual({
      mode: "conventional_commits",
      customInstructions: "",
      followPrTemplates: false,
    });
    expect(effectiveAfterClear.branchPrefix).toBe("");

    // Clearing the remaining fields prunes the empty project entry completely, while Project B remains.
    const prunedA = applyServerSettingsPatch(
      afterFieldClear,
      buildSourceControlProjectOverridePatch(projectA, {
        clear: ["branchPrefix", "followPrTemplates", "writerModelSelection"],
      }),
    );
    expect(prunedA.sourceControlProjectOverrides[projectA]).toBeUndefined();
    expect(prunedA.sourceControlProjectOverrides[projectB]).toEqual({
      defaultBranchPushPolicy: "feature_branch",
    });

    // Passing null for a project removes all overrides for that project.
    const clearedB = applyServerSettingsPatch(
      prunedA,
      buildSourceControlProjectOverridePatch(projectB, null),
    );
    expect(clearedB.sourceControlProjectOverrides).toEqual({});
  });

  it("normalizes Agent Git rules and preserves explicit empty/false project overrides", () => {
    const projectA = ProjectId.make("project-agent-git-a");
    const computerRestricted = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      agentGitBlockPushIn: ["scheduledTasks", "childThreads", "scheduledTasks"],
      agentGitBlockForcePushIn: ["chats", "childThreads", "goals", "scheduledTasks"],
      agentGitBlockAiTrailers: true,
    });
    expect(computerRestricted.agentGitBlockPushIn).toEqual(["childThreads", "scheduledTasks"]);
    expect(computerRestricted.agentGitBlockAiTrailers).toBe(true);

    // An unrelated patch must not clear or reset existing Agent Git rules.
    const afterUnrelatedPatch = applyServerSettingsPatch(computerRestricted, {
      sourceControlBranchPrefix: "feat/",
    });
    expect(afterUnrelatedPatch.agentGitBlockPushIn).toEqual(["childThreads", "scheduledTasks"]);
    expect(afterUnrelatedPatch.agentGitBlockAiTrailers).toBe(true);

    // Explicit `[]` and `false` project overrides relax stricter computer defaults.
    const relaxedProject = applyServerSettingsPatch(
      afterUnrelatedPatch,
      buildSourceControlProjectOverridePatch(projectA, {
        agentGitBlockPushIn: [],
        agentGitBlockForcePushIn: ["goals", "chats", "goals"],
        agentGitBlockAiTrailers: false,
      }),
    );
    const effectiveRelaxed = resolveEffectiveSourceControlSettings(relaxedProject, projectA);
    expect(effectiveRelaxed.agentGitBlockPushIn).toEqual([]);
    expect(effectiveRelaxed.agentGitBlockForcePushIn).toEqual(["chats", "goals"]);
    expect(effectiveRelaxed.agentGitBlockAiTrailers).toBe(false);

    // Clearing project override restores computer defaults.
    const restoredProject = applyServerSettingsPatch(
      relaxedProject,
      buildSourceControlProjectOverridePatch(projectA, {
        clear: ["agentGitBlockPushIn", "agentGitBlockAiTrailers"],
      }),
    );
    const effectiveRestored = resolveEffectiveSourceControlSettings(restoredProject, projectA);
    expect(effectiveRestored.agentGitBlockPushIn).toEqual(["childThreads", "scheduledTasks"]);
    expect(effectiveRestored.agentGitBlockForcePushIn).toEqual(["chats", "goals"]);
    expect(effectiveRestored.agentGitBlockAiTrailers).toBe(true);
  });
});

it("deduplicates signed Windows approvals and gives blocks priority", () => {
  const signed = {
    bundleId: "win:exe:" + "a".repeat(64),
    appName: "Notes",
    publisher: "Example",
    access: "foreground" as const,
  };
  const allowed = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
    windowsAllowedApps: [
      signed,
      signed,
      { ...signed, bundleId: "win:session:unsigned" },
      { ...signed, publisher: " " },
    ],
  });
  expect(allowed.windowsAllowedApps).toEqual([signed]);
  const newer = { ...signed, bundleId: "win:package:Example!Mail", appName: "Mail" };
  const removed = applyServerSettingsPatch(
    { ...allowed, windowsAllowedApps: [signed, newer] },
    {
      removeWindowsAllowedApp: signed.bundleId,
    },
  );
  expect(removed.windowsAllowedApps).toEqual([newer]);
  expect(removed).not.toHaveProperty("removeWindowsAllowedApp");
  const block = { bundleId: signed.bundleId, appName: "Notes" };
  const blocked = applyServerSettingsPatch(allowed, { windowsBlockedApps: [block, block] });
  expect(blocked.windowsBlockedApps).toEqual([block]);
  expect(blocked.windowsAllowedApps).toEqual([]);
  expect(applyServerSettingsPatch(blocked, { windowsBlockedApps: [] }).windowsAllowedApps).toEqual(
    [],
  );
});
