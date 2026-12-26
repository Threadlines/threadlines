import { DEFAULT_SERVER_SETTINGS, ProjectId, ProviderInstanceId } from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";
import { createModelSelection } from "./model.ts";
import {
  applyServerSettingsPatch,
  buildSourceControlProjectOverridePatch,
  countSourceControlProjectOverrides,
  resolveEffectiveSourceControlSettings,
} from "./serverSettings.ts";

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

describe("serverSettings helpers", () => {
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
