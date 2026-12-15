// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { ProviderInstanceId, RUNTIME_MODES } from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";
import type * as EffectAcpSchema from "effect-acp/schema";

import {
  mcpRemoteServerUrlHash,
  resolveAntigravityMcpOAuthTarget,
  saveAntigravityMcpServer,
} from "../antigravity/AntigravityExtensions.ts";
import {
  antigravityAppDataDirArg,
  antigravityEnvironment,
  antigravityInstancePaths,
  readAntigravityCatalog,
  writeAntigravityCatalog,
} from "../antigravity/AntigravityProfile.ts";
import {
  ANTIGRAVITY_APP_DATA_DIR,
  antigravityLaunchArgs,
} from "../antigravity/AntigravityRelease.ts";
import { antigravityCredentialFingerprint } from "../antigravity/AntigravitySignInMethod.ts";
import { removeAntigravitySessionFiles } from "../antigravity/AntigravitySessionLog.ts";
import { supportedMcpServers } from "./AcpSessionRuntime.ts";
import {
  antigravityAgentMode,
  antigravityAgentProblem,
  antigravityModelsFromCatalog,
  antigravityModelsFromChoices,
  antigravitySupportsAutoReview,
  antigravitySupportsEmbeddedMedia,
  antigravitySupportsNativeLazyMcp,
  antigravitySupportsSystemPromptAppend,
  extractAntigravityElicitationForm,
  extractAntigravityPermissionMetadata,
  foldAntigravityOrchestratorModels,
  isAntigravityCatalogComplete,
  isAntigravityPlanFileEdit,
  isLegacyAntigravityServerPath,
  makeAntigravityDescriptor,
  nextAntigravityCatalog,
  parseAntigravitySignInUrl,
  probeAntigravityModelOptions,
  resolveAntigravityModelId,
} from "./AntigravityAcpSupport.ts";

// The model list a free-tier account got from agy-acp-server 1.3.0, which
// named the reasoning level in the model.
const RECORDED_CHOICES = [
  ["gemini-3.8-flash-high", "Gemini 3.8 Flash (High)"],
  ["gemini-3.8-flash-medium", "Gemini 3.8 Flash (Medium)"],
  ["gemini-3.8-flash-low", "Gemini 3.8 Flash (Low)"],
  ["gemini-3.7-flash-high", "Gemini 3.7 Flash (High)"],
  ["gemini-pro-agent", "Gemini 3.1 Pro (High)"],
  ["gemini-3.1-pro-low", "Gemini 3.1 Pro (Low)"],
].map(([value, name]) => ({ value: value!, name: name! }));

const configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> = [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "gemini-3.8-flash-high",
    options: RECORDED_CHOICES.map((choice) => ({ ...choice, description: choice.value })),
  },
];

describe("Antigravity models", () => {
  it("lists each family once, with its efforts as a Reasoning option", () => {
    const models = antigravityModelsFromChoices(RECORDED_CHOICES);
    expect(models.map((model) => [model.slug, model.name])).toEqual([
      ["gemini-3.8-flash", "Gemini 3.8 Flash"],
      ["gemini-3.7-flash", "Gemini 3.7 Flash"],
      ["gemini-3.1-pro", "Gemini 3.1 Pro"],
    ]);
    const efforts = models[0]?.capabilities?.optionDescriptors?.[0];
    // Lowest first, as the effort meter fills; High stays the default.
    expect(efforts?.type === "select" ? efforts.options.map((option) => option.id) : []).toEqual([
      "low",
      "medium",
      "high",
    ]);
    expect(efforts?.type === "select" ? efforts.currentValue : undefined).toBe("high");
  });

  it("sends the agent's own id for a family and effort, irregular ids included", () => {
    const resolve = (model: string, effort?: string) =>
      resolveAntigravityModelId(model, {
        selections: effort ? [{ id: "effort", value: effort }] : [],
        configOptions,
      });
    expect(resolve("gemini-3.8-flash", "medium")).toBe("gemini-3.8-flash-medium");
    expect(resolve("gemini-3.8-flash")).toBe("gemini-3.8-flash-high");
    expect(resolve("gemini-3.1-pro", "high")).toBe("gemini-pro-agent");
    expect(resolve("gemini-3.1-pro", "low")).toBe("gemini-3.1-pro-low");
    expect(resolve("gemini-3.7-flash-high")).toBe("gemini-3.7-flash-high");
  });
});

describe("antigravityAgentMode", () => {
  const CLI_MODES = ["default", "accept-edits", "plan", "auto"];

  it("maps each access level onto the CLI's modes, never to one it refuses", () => {
    expect(
      RUNTIME_MODES.map((mode) => [mode, antigravityAgentMode(mode, "default", CLI_MODES)]),
    ).toEqual([
      ["approval-required", "default"],
      ["auto-accept-edits", "accept-edits"],
      ["auto", "auto"],
      // Full access has no CLI mode: Threadlines answers each request.
      ["full-access", "default"],
    ]);
    expect(antigravityAgentMode("full-access", "plan", CLI_MODES)).toBe("default");
  });

  it("runs Auto as Auto-accept edits where the session offers no Auto", () => {
    const withoutAuto = CLI_MODES.filter((mode) => mode !== "auto");
    expect(antigravityAgentMode("auto", "default", withoutAuto)).toBe("accept-edits");
    for (const mode of RUNTIME_MODES) {
      expect(withoutAuto, mode).toContain(antigravityAgentMode(mode, "default", withoutAuto));
    }
  });
});

describe("antigravityAgentProblem", () => {
  const problem = (version: string | undefined) =>
    antigravityAgentProblem({
      agentInfo: version === undefined ? null : { name: "Antigravity ACP Server", version },
    });

  it("refuses an agent older than the minimum, or one that won't say its version", () => {
    expect(problem("1.5.24")).toBeUndefined();
    expect(problem("1.6.0")).toBeUndefined();
    expect(problem("1.5.23")).toContain("needs 1.5.24 or newer");
    expect(problem("1.5.2")).toContain("is 1.5.2");
    // Build tags and prereleases don't lift a version over the minimum.
    expect(problem("1.5.9+local")).toContain("needs 1.5.24 or newer");
    expect(problem("1.5.24-rc.1")).toContain("needs 1.5.24 or newer");
    expect(problem("1.5.24+build.7")).toBeUndefined();
    expect(problem(undefined)).toContain("doesn't say its version");
  });

  it("knows a path to Google's old server, which the CLI replaced", () => {
    expect(isLegacyAntigravityServerPath("/opt/agy/agy_acp_server.par")).toBe(true);
    expect(isLegacyAntigravityServerPath("C:\\agy\\agy_acp_server.exe")).toBe(true);
    expect(isLegacyAntigravityServerPath("/usr/local/bin/agy")).toBe(false);
  });
});

describe("Antigravity reasoning levels", () => {
  const thought = (current: string, values: ReadonlyArray<string>) =>
    ({
      id: "thought_level",
      name: "Thinking",
      category: "thought_level",
      type: "select",
      currentValue: current,
      options: values.map((value) => ({ value, name: value[0]!.toUpperCase() + value.slice(1) })),
    }) satisfies EffectAcpSchema.SessionConfigOption;
  const model = (current: string) =>
    ({
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: current,
      options: [
        { value: "gemini-4-argon", name: "Gemini 4 Argon" },
        { value: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
        { value: "gpt-6-1", name: "GPT-6.1" },
      ],
    }) satisfies EffectAcpSchema.SessionConfigOption;

  it("remembers each model's own levels as sessions report them", () => {
    const first = nextAntigravityCatalog(undefined, [
      model("gemini-4-argon"),
      thought("high", ["low", "medium", "high"]),
    ]);
    // Claude has no reasoning option of its own in this session.
    const second = nextAntigravityCatalog(first as never, [model("claude-sonnet-4-6")]);
    const models = antigravityModelsFromCatalog(second!);
    const levels = (slug: string) => {
      const descriptor = models.find((entry) => entry.slug === slug)?.capabilities
        ?.optionDescriptors?.[0];
      return descriptor?.type === "select"
        ? [descriptor.id, descriptor.options.map((option) => option.id)]
        : undefined;
    };
    // Models keep the agent's own ids, so they are sent back unchanged.
    expect(models.map((entry) => entry.slug)).toEqual([
      "gemini-4-argon",
      "claude-sonnet-4-6",
      "gpt-6-1",
    ]);
    expect(levels("gemini-4-argon")).toEqual(["thought_level", ["low", "medium", "high"]]);
    expect(levels("claude-sonnet-4-6")).toBeUndefined();
    // Not seen yet: the current model's levels stand in (here, none).
    expect(levels("gpt-6-1")).toBeUndefined();
  });

  it("does not mistake a single parenthesized model name like GPT-OSS 120B (Medium) for a legacy effort-in-name catalog", async () => {
    const choices = [
      { value: "gemini-4-neon", name: "Gemini 4 Neon" },
      { value: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium)" },
    ];
    expect(
      isAntigravityCatalogComplete({
        choices,
        currentValue: "gemini-4-neon",
        thoughtLevels: {
          "gemini-4-neon": {
            configId: "thought_level",
            name: "Thinking Level",
            currentValue: "high",
            options: [
              { value: "low", name: "Low" },
              { value: "high", name: "High" },
            ],
          },
        },
      }),
    ).toBe(false);

    let current = "gemini-4-neon";
    const optionsFor = (slug: string): ReadonlyArray<EffectAcpSchema.SessionConfigOption> => [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: slug,
        options: choices,
      },
      ...(slug === "gemini-4-neon" ? [thought("high", ["low", "high"])] : []),
    ];
    const probed = await Effect.runPromise(
      probeAntigravityModelOptions({
        getConfigOptions: Effect.sync(() => optionsFor(current)),
        setConfigOption: (_configId, value) =>
          Effect.sync(() => {
            current = String(value);
            return { configOptions: [...optionsFor(current)] };
          }),
      }),
    );
    expect(probed?.thoughtLevels["gemini-4-neon"]?.options.map((o) => o.value)).toEqual([
      "low",
      "high",
    ]);
    expect(probed?.thoughtLevels["gpt-oss-120b-medium"]).toBeNull();
  });

  it("falls back to folding names when the agent names the level in the model", () => {
    const next = nextAntigravityCatalog(undefined, configOptions);
    expect(next?.thoughtLevels).toBeUndefined();
    expect(antigravityModelsFromCatalog(next!).map((entry) => entry.slug)).toEqual([
      "gemini-3.8-flash",
      "gemini-3.7-flash",
      "gemini-3.1-pro",
    ]);
  });

  it("folds multiple Orchestrator presets into one Orchestrator row with a Planner selector", () => {
    const choices = [
      { value: "gemini-4-neon", name: "Gemini 4 Neon" },
      { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
      { value: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
      { value: "gemini-pro-orchestrator-argon", name: "Orchestrator (Argon)" },
      { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
    ];
    const models = antigravityModelsFromCatalog({
      choices,
      currentValue: "gemini-4-neon",
      thoughtLevels: {
        "gemini-4-neon": {
          configId: "thought_level",
          name: "Thinking Level",
          currentValue: "high",
          options: [
            { value: "low", name: "Low" },
            { value: "high", name: "High" },
          ],
        },
        "gemini-pro-orchestrator-neon": null,
        "gemini-pro-orchestrator": null,
        "gemini-pro-orchestrator-argon": null,
        "claude-opus-5-5": null,
      },
    });
    const visible = models.filter((entry) => entry.isHidden !== true);
    expect(visible.map((entry) => [entry.slug, entry.name])).toEqual([
      ["gemini-4-neon", "Gemini 4 Neon"],
      ["orchestrator", "Orchestrator"],
      ["claude-opus-5-5", "Claude Opus 5.5"],
    ]);
    const orchestrator = visible[1]!;
    expect(orchestrator.aliases).toBeUndefined();
    const kept = models.filter((entry) => entry.keptForExistingPicks === true);
    expect(kept.map((entry) => [entry.slug, entry.name, entry.isHidden])).toEqual([
      ["gemini-pro-orchestrator-neon", "Orchestrator (Neon)", true],
      ["gemini-pro-orchestrator", "Orchestrator (Carbon)", true],
      ["gemini-pro-orchestrator-argon", "Orchestrator (Argon)", true],
    ]);
    const planner = orchestrator.capabilities?.optionDescriptors?.[0];
    expect(planner).toEqual({
      id: "planner",
      label: "Planner",
      type: "select",
      options: [
        { id: "neon", label: "Neon", isDefault: true },
        { id: "carbon", label: "Carbon" },
        { id: "argon", label: "Argon" },
      ],
      currentValue: "neon",
    });
    // Idempotent when called again on an already-folded catalog.
    expect(foldAntigravityOrchestratorModels(models)).toEqual(models);

    // Partial probe: unprobed Orchestrator entries never inherit shared thought_level
    // from the currently selected non-Orchestrator model.
    const partial = antigravityModelsFromCatalog({
      choices,
      currentValue: "gemini-4-neon",
      thoughtLevels: {
        "gemini-4-neon": {
          configId: "thought_level",
          name: "Thinking Level",
          currentValue: "high",
          options: [
            { value: "low", name: "Low" },
            { value: "high", name: "High" },
          ],
        },
      },
    });
    expect(
      partial
        .find((entry) => entry.slug === "orchestrator")
        ?.capabilities?.optionDescriptors?.map((d) => d.id),
    ).toEqual(["planner"]);

    const sessionOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> = [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "gemini-4-neon",
        options: choices,
      },
    ];
    const resolve = (model: string, plannerChoice?: string) =>
      resolveAntigravityModelId(model, {
        selections: plannerChoice ? [{ id: "planner", value: plannerChoice }] : [],
        configOptions: sessionOptions,
      });
    expect(resolve("orchestrator")).toBe("gemini-pro-orchestrator-neon");
    expect(resolve("orchestrator", "carbon")).toBe("gemini-pro-orchestrator");
    expect(resolve("orchestrator", "argon")).toBe("gemini-pro-orchestrator-argon");
    // A retired or unknown planner falls back to the first available preset.
    expect(resolve("orchestrator", "retired")).toBe("gemini-pro-orchestrator-neon");
    // Raw legacy preset ids continue to pass through directly.
    expect(resolve("gemini-pro-orchestrator")).toBe("gemini-pro-orchestrator");
  });

  it("keeps a single Enterprise Orchestrator preset unfolded", () => {
    const models = antigravityModelsFromCatalog({
      choices: [
        { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
        { value: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
      ],
      currentValue: "gemini-4-carbon",
      thoughtLevels: {
        "gemini-4-carbon": {
          configId: "thought_level",
          name: "Thinking Level",
          currentValue: "high",
          options: [
            { value: "low", name: "Low" },
            { value: "high", name: "High" },
          ],
        },
        "gemini-pro-orchestrator": null,
      },
    });
    expect(models.map((entry) => [entry.slug, entry.name])).toEqual([
      ["gemini-4-carbon", "Gemini 4 Carbon"],
      ["gemini-pro-orchestrator", "Orchestrator (Carbon)"],
    ]);
    expect(models[1]?.capabilities?.optionDescriptors).toEqual([]);
  });

  it("keeps cached default reasoning levels when a resumed session reports a user-chosen level", () => {
    const probed = {
      choices: [
        { value: "gemini-4-neon", name: "Gemini 4 Neon" },
        { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
      ],
      currentValue: "gemini-4-neon",
      thoughtLevels: {
        "gemini-4-neon": {
          configId: "thought_level",
          name: "Thinking Level",
          currentValue: "high",
          options: [
            { value: "low", name: "Low" },
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
            { value: "xhigh", name: "Extra" },
          ],
        },
        "claude-opus-5-5": {
          configId: "thought_level",
          name: "Thinking Level",
          currentValue: "medium",
          options: [
            { value: "low", name: "Low" },
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
          ],
        },
      },
      probed: true,
    };

    const resumedOptions = (
      activeModel: string,
      activeThought: string,
      thoughtValues: ReadonlyArray<string>,
    ): ReadonlyArray<EffectAcpSchema.SessionConfigOption> => [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: activeModel,
        options: probed.choices,
      },
      thought(activeThought, thoughtValues),
    ];

    // Resuming a Neon conversation that ran at xhigh must keep "high" as the default.
    const afterNeonResume = nextAntigravityCatalog(
      probed,
      resumedOptions("gemini-4-neon", "xhigh", ["low", "medium", "high", "xhigh"]),
      { preserveDefaults: true },
    );
    expect(afterNeonResume?.currentValue).toBe("gemini-4-neon");
    expect(afterNeonResume?.thoughtLevels?.["gemini-4-neon"]?.currentValue).toBe("high");
    expect(afterNeonResume?.probed).toBe(true);

    // Resuming an Opus conversation that ran at high keeps both Neon's top-level default
    // and Opus's "medium" default intact.
    const afterOpusResume = nextAntigravityCatalog(
      probed,
      resumedOptions("claude-opus-5-5", "high", ["low", "medium", "high"]),
      { preserveDefaults: true },
    );
    expect(afterOpusResume?.currentValue).toBe("gemini-4-neon");
    expect(afterOpusResume?.thoughtLevels?.["claude-opus-5-5"]?.currentValue).toBe("medium");
    expect(afterOpusResume?.probed).toBe(true);

    // If a resumed session sees changed options (even when the old default is still
    // offered, e.g. Opus gained xhigh and may now default to high), drop that model's
    // entry and clear `probed` so the next check probes its fresh default cleanly.
    const afterAddedOption = nextAntigravityCatalog(
      probed,
      resumedOptions("claude-opus-5-5", "high", ["low", "medium", "high", "xhigh"]),
      { preserveDefaults: true },
    );
    expect(afterAddedOption?.thoughtLevels?.["claude-opus-5-5"]).toBeUndefined();
    expect(afterAddedOption?.probed).toBeUndefined();

    // Fresh session switched to Opus updates Opus's newly gained options and fresh
    // default while preserving Neon as the top-level default model.
    const afterFreshModelSwitch = nextAntigravityCatalog(
      probed,
      resumedOptions("claude-opus-5-5", "high", ["low", "medium", "high", "xhigh"]),
      { preserveDefaults: false, preserveDefaultModel: true },
    );
    expect(afterFreshModelSwitch?.currentValue).toBe("gemini-4-neon");
    expect(afterFreshModelSwitch?.thoughtLevels?.["claude-opus-5-5"]?.currentValue).toBe("high");
    expect(
      afterFreshModelSwitch?.thoughtLevels?.["claude-opus-5-5"]?.options.map((o) => o.value),
    ).toEqual(["low", "medium", "high", "xhigh"]);
    expect(afterFreshModelSwitch?.probed).toBe(true);

    // If a resumed session drops the previously cached default option, clear `probed`
    // and drop that model's entry so the next check re-probes cleanly.
    const afterDroppedDefault = nextAntigravityCatalog(
      probed,
      resumedOptions("gemini-4-neon", "xhigh", ["low", "xhigh"]),
      { preserveDefaults: true },
    );
    expect(afterDroppedDefault?.thoughtLevels?.["gemini-4-neon"]).toBeUndefined();
    expect(afterDroppedDefault?.probed).toBeUndefined();

    // Without a previous catalog, a resumed session must not seed its saved level as default.
    const withoutPrevious = nextAntigravityCatalog(
      undefined,
      resumedOptions("gemini-4-neon", "xhigh", ["low", "medium", "high", "xhigh"]),
      { preserveDefaults: true },
    );
    expect(withoutPrevious?.currentValue).toBeUndefined();
    expect(withoutPrevious?.thoughtLevels).toBeUndefined();
    expect(withoutPrevious?.probed).toBeUndefined();
  });

  it("keeps on-disk catalog defaults intact when descriptor onSessionConfigOptions runs on a resumed session", async () => {
    const root = await NodeFS.mkdtemp(path.join(os.tmpdir(), "agy-on-session-opts-"));
    try {
      const profileDir = path.join(root, "profile");
      const tempRoot = path.join(root, "tmp");
      const fakeBinary = path.join(root, "agy");
      await NodeFS.writeFile(fakeBinary, "#!/bin/sh\n", "utf8");
      const stat = await NodeFS.stat(fakeBinary);
      const tag = `custom:${path.resolve(fakeBinary)}:${stat.size}:${Math.trunc(stat.mtimeMs)}`;
      const signIn = { method: "oauth-personal" as const, project: "", location: "", key: "" };
      const fingerprint = antigravityCredentialFingerprint(signIn);
      const choices = [
        { value: "gemini-4-neon", name: "Gemini 4 Neon" },
        { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
      ];
      await Effect.runPromise(
        writeAntigravityCatalog(profileDir, {
          choices,
          currentValue: "gemini-4-neon",
          thoughtLevels: {
            "gemini-4-neon": {
              configId: "thought_level",
              name: "Thinking Level",
              currentValue: "high",
              options: [
                { value: "low", name: "Low" },
                { value: "medium", name: "Medium" },
                { value: "high", name: "High" },
                { value: "xhigh", name: "Extra" },
              ],
            },
            "claude-opus-5-5": {
              configId: "thought_level",
              name: "Thinking Level",
              currentValue: "medium",
              options: [
                { value: "low", name: "Low" },
                { value: "medium", name: "Medium" },
                { value: "high", name: "High" },
              ],
            },
          },
          probed: true,
          fingerprint,
          agentVersion: tag,
        }),
      );

      const descriptor = makeAntigravityDescriptor({
        paths: { profileDir, tempRoot },
        runtime: undefined,
        releases: undefined,
        signIn,
      });
      const settings = { ...descriptor.defaultSettings(), binaryPath: fakeBinary };
      await Effect.runPromise(
        descriptor.onSessionConfigOptions!(
          settings,
          [
            {
              id: "model",
              name: "Model",
              category: "model",
              type: "select",
              currentValue: "gemini-4-neon",
              options: choices,
            },
            thought("xhigh", ["low", "medium", "high", "xhigh"]),
          ],
          { preserveDefaults: true },
        ),
      );

      const saved = await Effect.runPromise(
        readAntigravityCatalog(profileDir, {
          fingerprint,
          isGoogleAccount: true,
          agentVersion: tag,
        }),
      );
      expect(saved?.thoughtLevels?.["gemini-4-neon"]?.currentValue).toBe("high");
      expect(saved?.probed).toBe(true);
    } finally {
      await NodeFS.rm(root, { recursive: true, force: true });
    }
  });
});

describe("parseAntigravitySignInUrl", () => {
  const url =
    "https://accounts.google.com/o/oauth2/v2/auth?response_type=code&redirect_uri=http%3A%2F%2F127.0.0.1%3A53789%2F&state=8Jy4kHH5&code_challenge_method=S256";

  it("takes Google's sign-in URL from the agent's stderr line", () => {
    expect(
      parseAntigravitySignInUrl(`Open the following link to authenticate the ACP server: ${url}`),
    ).toBe(url);
  });

  it("refuses a URL that is not Google's OAuth page with a loopback redirect", () => {
    const prefix = "Open the following link to authenticate the ACP server: ";
    expect(parseAntigravitySignInUrl(`${prefix}https://evil.example/o/oauth2/v2/auth?x=1`)).toBe(
      undefined,
    );
    expect(
      parseAntigravitySignInUrl(
        `${prefix}${url.replace("127.0.0.1%3A53789", "attacker.example%3A443")}`,
      ),
    ).toBe(undefined);
    expect(parseAntigravitySignInUrl("I1003 server.py] Starting AGY ACP Server...")).toBe(
      undefined,
    );
  });
});

describe("isAntigravityPlanFileEdit", () => {
  const brain = "/profile/antigravity-acp/brain";
  const edit = (path: string) => ({
    toolCallId: "call_plan",
    kind: "edit",
    data: {
      content: [{ type: "diff", path, oldText: "", newText: "# Plan" }],
      locations: [{ path }],
    },
  });

  it("takes only the asking session's own plan, never a path with dot steps", () => {
    expect(isAntigravityPlanFileEdit(edit(`${brain}/s1/plan.md`), brain, "s1")).toBe(true);
    // Through a link inside the session's folder these open another file.
    expect(isAntigravityPlanFileEdit(edit(`${brain}/s1/link/../plan.md`), brain, "s1")).toBe(false);
    expect(isAntigravityPlanFileEdit(edit(`${brain}/s1/./plan.md`), brain, "s1")).toBe(false);
    expect(isAntigravityPlanFileEdit(edit(`${brain}/s2/plan.md`), brain, "s1")).toBe(false);
  });

  // Windows path rules on any computer, so CI (Linux) checks them too.
  it("uses a drive URL pathname only to display a completed plan edit", () => {
    const brain = "C:\\Profile With Spaces\\brain";
    const target = path.win32.join(brain, "s1", "plan.md");
    const encoded = pathToFileURL(target, { windows: true }).pathname;
    const completed = (pathname: string, inputPath: string = target) => ({
      ...edit(pathname),
      status: "completed" as const,
      data: { ...edit(pathname).data, rawInput: { Path: inputPath } },
    });
    const check = (
      update: Parameters<typeof isAntigravityPlanFileEdit>[0],
      purpose: "approval" | "display",
      sessionId = "s1",
    ) => isAntigravityPlanFileEdit(update, brain, sessionId, purpose, "win32");
    // As the agent sends it, with spaces encoded or not, and the drive letter in either case.
    for (const pathname of [encoded, decodeURI(encoded), encoded.replace("/C:/", "/c:/")]) {
      const update = completed(pathname);
      expect(check(update, "display")).toBe(true);
      // Never for approval: a permission request names the native path.
      expect(check(update, "approval")).toBe(false);
      expect(check({ ...update, status: "failed" }, "display")).toBe(false);
      expect(check(update, "display", "s2")).toBe(false);
      expect(check(completed(pathname, path.win32.join(brain, "s2", "plan.md")), "display")).toBe(
        false,
      );
    }
    // The native path still passes for approval, exactly as written.
    expect(check(completed(target), "approval")).toBe(true);
    // An encoded `..` is still a dot step.
    expect(
      check(completed(encoded.replace("/s1/plan.md", "/s1/link/%2e%2e/plan.md")), "display"),
    ).toBe(false);
    // An encoded slash never joins two names into a folder step.
    const slashBrain = "C:\\profile\\brain";
    const slashCheck = (pathname: string) =>
      isAntigravityPlanFileEdit(
        { ...edit(pathname), status: "completed" as const },
        slashBrain,
        "s1",
        "display",
        "win32",
      );
    expect(slashCheck("/C:/profile/brain%2Fs1/plan.md")).toBe(false);
    expect(slashCheck("/C:/profile/brain/s1/plan.md")).toBe(true);
    // A real folder named with `%20` matches as written.
    const percentBrain = "C:\\Profile%20Name\\brain";
    expect(
      isAntigravityPlanFileEdit(
        { ...edit("/C:/Profile%20Name/brain/s1/plan.md"), status: "completed" as const },
        percentBrain,
        "s1",
        "display",
        "win32",
      ),
    ).toBe(true);
    // Another session's plan, spelled as a URL pathname, is not this one.
    const otherPlan = pathToFileURL(path.win32.join(brain, "s2", "plan.md"), {
      windows: true,
    }).pathname;
    expect(check(completed(otherPlan), "display")).toBe(false);
  });
});

describe("Antigravity audit improvements", () => {
  it("folds Extra High and XHigh effort names", () => {
    const models = antigravityModelsFromChoices([
      { value: "gemini-4-pro-xhigh", name: "Gemini 4 Pro (XHigh)" },
      { value: "gemini-4-pro-high", name: "Gemini 4 Pro (High)" },
      { value: "gemini-4-flash-extra", name: "Gemini 4 Flash (Extra High)" },
      { value: "gemini-4-flash-low", name: "Gemini 4 Flash (Low)" },
    ]);
    expect(models.map((model) => model.slug)).toEqual(["gemini-4-pro", "gemini-4-flash"]);
    const proEffort = models[0]?.capabilities?.optionDescriptors?.[0];
    expect(proEffort?.type === "select" ? proEffort.options.map((o) => o.id) : []).toEqual([
      "high",
      "xhigh",
    ]);
  });

  it("probes each model's thought_level options in one session and restores the initial model", async () => {
    const levelsByModel: Record<string, ReadonlyArray<string> | undefined> = {
      "gemini-4-argon": ["low", "high"],
      "claude-sonnet": undefined,
      "gpt-6": ["minimal", "medium", "xhigh"],
    };
    let current = "gemini-4-argon";
    const switched: Array<string> = [];
    const optionsFor = (slug: string): ReadonlyArray<EffectAcpSchema.SessionConfigOption> => [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: slug,
        options: Object.keys(levelsByModel).map((value) => ({ value, name: value })),
      },
      ...(levelsByModel[slug]
        ? [
            {
              id: "thought_level",
              name: "Thinking",
              category: "thought_level" as const,
              type: "select" as const,
              currentValue: levelsByModel[slug]![0]!,
              options: levelsByModel[slug]!.map((value) => ({ value, name: value })),
            },
          ]
        : []),
    ];
    const probed = await Effect.runPromise(
      probeAntigravityModelOptions({
        getConfigOptions: Effect.sync(() => optionsFor(current)),
        setConfigOption: (_configId, value) =>
          Effect.sync(() => {
            current = String(value);
            switched.push(current);
            return { configOptions: [...optionsFor(current)] };
          }),
      }),
    );
    expect(probed?.thoughtLevels["gemini-4-argon"]?.options.map((o) => o.value)).toEqual([
      "low",
      "high",
    ]);
    expect(probed?.thoughtLevels["claude-sonnet"]).toBeNull();
    expect(probed?.thoughtLevels["gpt-6"]?.options.map((o) => o.value)).toEqual([
      "minimal",
      "medium",
      "xhigh",
    ]);
    expect(switched).toEqual(["claude-sonnet", "gpt-6", "gemini-4-argon"]);
    expect(current).toBe("gemini-4-argon");
    expect(
      isAntigravityCatalogComplete({
        choices: probed!.choices,
        thoughtLevels: { "gemini-4-argon": probed!.thoughtLevels["gemini-4-argon"]! },
      }),
    ).toBe(false);
    expect(
      isAntigravityCatalogComplete({
        choices: probed!.choices,
        thoughtLevels: probed!.thoughtLevels,
        probed: true,
      }),
    ).toBe(true);
  });

  it("folds ask_question elicitations numerically and rejects non-ask_question forms", () => {
    const form = extractAntigravityElicitationForm({
      mode: "form",
      message: "The agent has 3 questions.",
      requestedSchema: {
        type: "object",
        properties: {
          q10: {
            type: "string",
            title: "Tenth?",
            oneOf: [{ const: "1", title: "Yes" }],
          },
          q10_other: { type: "string", title: "Other" },
          q2: {
            type: "array",
            title: "Pick many",
            items: {
              anyOf: [
                { const: "a", title: "Alpha" },
                { const: "b", title: "Beta" },
              ],
            },
          },
          q2_other: { type: "string", title: "Other" },
          q1: {
            type: "string",
            title: "First?",
            oneOf: [
              { const: "1", title: "One", description: "First choice" },
              { const: "2", title: "Two" },
            ],
          },
          q1_other: { type: "string", title: "Other" },
        },
      },
    });
    expect(form?.questions.map((q) => [q.id, q.header, q.multiSelect])).toEqual([
      ["q1", "Question 1", false],
      ["q2", "Question 2", true],
      ["q10", "Question 3", false],
    ]);
    expect(form?.responseForAnswers({ q1: "One", q2: ["Alpha", "Beta"], q10: "Maybe" })).toEqual({
      action: "accept",
      content: { q1: "1", q2: ["a", "b"], q10_other: "Maybe" },
    });
    expect(form?.responseForAnswers({})).toEqual({ action: "cancel" });
    // Required fields or extra keys fall back to the generic elicitation form.
    expect(
      extractAntigravityElicitationForm({
        mode: "form",
        message: "Login",
        requestedSchema: {
          type: "object",
          required: ["q1"],
          properties: {
            q1: { type: "string", title: "First?", oneOf: [{ const: "1", title: "One" }] },
            q1_other: { type: "string", title: "Other" },
          },
        },
      }),
    ).toBeUndefined();
  });

  it("keeps HTTP MCP servers when assumeHttpMcp is set, and falls back to stdio bridge otherwise", () => {
    const servers = [
      {
        type: "http" as const,
        name: "room",
        url: "http://127.0.0.1:9999/mcp",
        headers: [{ name: "Authorization", value: "Bearer secret-tok" }],
      },
    ];
    const fallback = supportedMcpServers(servers, undefined, false);
    expect(fallback).toHaveLength(1);
    expect(fallback[0]).toMatchObject({
      name: "room",
      command: process.execPath,
    });
    expect("type" in fallback[0]!).toBe(false);
    const stdio = fallback[0] as {
      readonly args: ReadonlyArray<string>;
      readonly env: ReadonlyArray<{ readonly name: string; readonly value: string }>;
    };
    expect(stdio.args.join(" ")).not.toContain("secret-tok");
    expect(stdio.env).toEqual(
      expect.arrayContaining([
        { name: "THREADLINES_MCP_URL", value: "http://127.0.0.1:9999/mcp" },
        { name: "THREADLINES_MCP_AUTHORIZATION", value: "Bearer secret-tok" },
      ]),
    );
    expect(supportedMcpServers(servers, undefined, true)).toEqual(servers);
  });

  it("hardens Antigravity child env and sets Linux SSL_CERT_FILE when unset", () => {
    const env = antigravityEnvironment({
      base: {
        PATH: "/usr/bin",
        ELECTRON_RUN_AS_NODE: "1",
        CHROME_CRASHPAD_PIPE_NAME: "/tmp/pipe",
        NIX_SSL_CERT_FILE: "/nix/ca-bundle.crt",
      },
      profileDir: "/tmp/profile",
      tempDir: "/tmp/run",
      platform: "linux",
      pathExists: (candidate) => candidate === "/nix/ca-bundle.crt",
    });
    expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect(env.CHROME_CRASHPAD_PIPE_NAME).toBeUndefined();
    expect(env.PAGER).toBe("cat");
    expect(env.GH_PAGER).toBe("cat");
    expect(env.GIT_PAGER).toBe("cat");
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
    expect(env.GIT_EDITOR).toBe(":");
    expect(env.GIT_SEQUENCE_EDITOR).toBe(":");
    expect(env.SSL_CERT_FILE).toBe("/nix/ca-bundle.crt");

    const customEnv = antigravityEnvironment({
      base: {
        PATH: "/usr/bin",
        GIT_TERMINAL_PROMPT: "1",
        GIT_EDITOR: "true",
        GIT_SEQUENCE_EDITOR: "true",
      },
      profileDir: "/tmp/profile",
      tempDir: "/tmp/run",
      platform: "darwin",
    });
    expect(customEnv.GIT_TERMINAL_PROMPT).toBe("1");
    expect(customEnv.GIT_EDITOR).toBe("true");
    expect(customEnv.GIT_SEQUENCE_EDITOR).toBe("true");
  });

  it("removes ephemeral session artifacts inside the profile without following symlinks", async () => {
    const dir = await NodeFS.mkdtemp(path.join(os.tmpdir(), "agy-cleanup-"));
    try {
      const appDir = path.join(dir, "antigravity-acp");
      await NodeFS.mkdir(path.join(appDir, "conversations"), { recursive: true });
      await NodeFS.mkdir(path.join(appDir, "brain", "ephemeral-1"), { recursive: true });
      await NodeFS.mkdir(path.join(appDir, "annotations"), { recursive: true });
      await NodeFS.writeFile(path.join(appDir, "conversations", "ephemeral-1.db"), "db");
      await NodeFS.writeFile(path.join(appDir, "conversations", "ephemeral-1.db-wal"), "wal");
      await NodeFS.writeFile(path.join(appDir, "conversations", "keep.db"), "keep");
      await NodeFS.writeFile(path.join(appDir, "brain", "ephemeral-1", "plan.md"), "plan");
      await NodeFS.writeFile(path.join(appDir, "annotations", "ephemeral-1.pbtxt"), "note");

      await Effect.runPromise(removeAntigravitySessionFiles(dir, "ephemeral-1"));

      expect(await NodeFS.readdir(path.join(appDir, "conversations"))).toEqual(["keep.db"]);
      expect(await NodeFS.readdir(path.join(appDir, "brain"))).toEqual([]);
      expect(await NodeFS.readdir(path.join(appDir, "annotations"))).toEqual([]);
    } finally {
      await NodeFS.rm(dir, { recursive: true, force: true });
    }
  });

  it("detects _meta.antigravity.systemPrompt.append and builds session setup _meta only when advertised", () => {
    const supported: EffectAcpSchema.InitializeResponse = {
      protocolVersion: 1,
      agentCapabilities: {
        _meta: {
          antigravity: {
            systemPrompt: { append: true },
          },
        },
      },
    };
    const unsupported: EffectAcpSchema.InitializeResponse = {
      protocolVersion: 1,
      agentCapabilities: {},
    };
    const disabled: EffectAcpSchema.InitializeResponse = {
      protocolVersion: 1,
      agentCapabilities: {
        _meta: {
          antigravity: {
            systemPrompt: { append: false },
          },
        },
      },
    };

    expect(antigravitySupportsSystemPromptAppend(supported)).toBe(true);
    expect(antigravitySupportsSystemPromptAppend(unsupported)).toBe(false);
    expect(antigravitySupportsSystemPromptAppend(disabled)).toBe(false);

    const descriptor = makeAntigravityDescriptor({
      paths: {
        profileDir: "/tmp/antigravity-profile",
        tempRoot: "/tmp/antigravity-temp",
      },
      runtime: undefined,
      releases: undefined,
      signIn: { method: "oauth-personal", project: "", location: "", key: "" },
    });
    expect(descriptor.resumeRequiresSameCwd).toBe(true);
    expect(descriptor.systemPromptAppend?.previewPanelProvider).toBe("antigravity");
    expect(descriptor.systemPromptAppend?.mcpToolPrefix?.("threadlines_browser")).toBe(
      "mcp_threadlines_browser_",
    );
    expect(descriptor.systemPromptAppend?.buildSessionMeta(supported, "Follow rules.")).toEqual({
      antigravity: { systemPrompt: { append: "Follow rules." } },
    });
    expect(descriptor.systemPromptAppend?.buildSessionMeta(supported, "   ")).toBeUndefined();
    expect(
      descriptor.systemPromptAppend?.buildSessionMeta(unsupported, "Follow rules."),
    ).toBeUndefined();
    expect(
      descriptor.systemPromptAppend?.buildSessionMeta(disabled, "Follow rules."),
    ).toBeUndefined();
    expect(descriptor.threadGoals?.capabilities).toEqual({
      pause: false,
      tokenBudget: false,
      progress: "tokens",
    });
  });

  it("enables native lazy MCP, drops compact dispatch, and builds eagerMcpServers only on Antigravity 1.5.26+", () => {
    const initWithVersion = (version?: string): EffectAcpSchema.InitializeResponse => ({
      protocolVersion: 1,
      ...(version !== undefined ? { agentInfo: { name: "agy", version } } : {}),
      agentCapabilities: {},
    });

    expect(antigravitySupportsNativeLazyMcp(initWithVersion("1.5.24"))).toBe(false);
    expect(antigravitySupportsNativeLazyMcp(initWithVersion("1.5.25"))).toBe(false);
    expect(antigravitySupportsNativeLazyMcp(initWithVersion("1.5.26-rc1"))).toBe(false);
    expect(antigravitySupportsNativeLazyMcp(initWithVersion("1.5.26"))).toBe(true);
    expect(antigravitySupportsNativeLazyMcp(initWithVersion("v1.5.26"))).toBe(true);
    expect(antigravitySupportsNativeLazyMcp(initWithVersion("1.5.27"))).toBe(true);
    expect(antigravitySupportsNativeLazyMcp(initWithVersion("1.6.0"))).toBe(true);
    expect(antigravitySupportsNativeLazyMcp(initWithVersion(undefined))).toBe(false);

    const descriptor = makeAntigravityDescriptor({
      paths: {
        profileDir: "/tmp/antigravity-profile",
        tempRoot: "/tmp/antigravity-temp",
      },
      runtime: undefined,
      releases: undefined,
      signIn: { method: "oauth-personal", project: "", location: "", key: "" },
    });

    const compactFn = descriptor.compactDeferredMcpTools;
    expect(typeof compactFn).toBe("function");
    if (typeof compactFn === "function") {
      expect(compactFn(initWithVersion("1.5.25"))).toBe(true);
      expect(compactFn(initWithVersion(undefined))).toBe(true);
      expect(compactFn(initWithVersion("1.5.26"))).toBe(false);
      expect(compactFn(initWithVersion("1.5.27"))).toBe(false);
    }

    expect(
      descriptor.buildEagerMcpSessionMeta?.(initWithVersion("1.5.25"), ["supabase"]),
    ).toBeUndefined();
    expect(descriptor.buildEagerMcpSessionMeta?.(initWithVersion("1.5.26"), [])).toBeUndefined();
    expect(
      descriptor.buildEagerMcpSessionMeta?.(initWithVersion("1.5.26"), ["linear", "supabase"]),
    ).toEqual({
      antigravity: { eagerMcpServers: ["linear", "supabase"] },
    });

    expect(antigravitySupportsEmbeddedMedia(initWithVersion("1.5.26"))).toBe(false);
    expect(antigravitySupportsEmbeddedMedia(initWithVersion("1.5.27-rc1"))).toBe(false);
    expect(antigravitySupportsEmbeddedMedia(initWithVersion("1.5.27"))).toBe(true);
    expect(antigravitySupportsEmbeddedMedia(initWithVersion("v1.5.27"))).toBe(true);
    expect(antigravitySupportsEmbeddedMedia(initWithVersion("1.5.28"))).toBe(true);
    expect(antigravitySupportsEmbeddedMedia(initWithVersion(undefined))).toBe(false);
  });

  it("detects autoReview capability and maps escalation triggers to approval metadata", () => {
    const supported: EffectAcpSchema.InitializeResponse = {
      protocolVersion: 1,
      agentCapabilities: {
        _meta: {
          antigravity: { autoReview: true },
        },
      },
    };
    const unsupported: EffectAcpSchema.InitializeResponse = {
      protocolVersion: 1,
      agentCapabilities: {},
    };
    const disabled: EffectAcpSchema.InitializeResponse = {
      protocolVersion: 1,
      agentCapabilities: {
        _meta: {
          antigravity: { autoReview: false },
        },
      },
    };
    expect(antigravitySupportsAutoReview(supported)).toBe(true);
    expect(antigravitySupportsAutoReview(unsupported)).toBe(false);
    expect(antigravitySupportsAutoReview(disabled)).toBe(false);

    const requestWithMeta = (
      meta?: EffectAcpSchema.RequestPermissionRequest["_meta"],
      toolCallMeta?: EffectAcpSchema.ToolCallUpdate["_meta"],
    ): EffectAcpSchema.RequestPermissionRequest => ({
      sessionId: "s-1",
      toolCall: {
        toolCallId: "call-1",
        title: "Run command",
        kind: "execute",
        ...(toolCallMeta !== undefined ? { _meta: toolCallMeta } : {}),
      },
      options: [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "deny", name: "Deny", kind: "reject_once" },
      ],
      ...(meta !== undefined ? { _meta: meta } : {}),
    });

    // Approved calls never produce escalation metadata.
    expect(
      extractAntigravityPermissionMetadata(
        requestWithMeta({
          antigravity: { autoReview: { decision: "approved", mode: "auto" } },
        }),
      ),
    ).toBeUndefined();

    // Strict triggers: defaultToNo + suppressSessionApproval (+ suppressImplicitAutoApproval except cross_project_isolation).
    expect(
      extractAntigravityPermissionMetadata(
        requestWithMeta({
          antigravity: {
            autoReview: {
              decision: "escalated",
              mode: "auto",
              trigger: { type: "force_ask_hook", detail: "Confirm prod deploy." },
            },
          },
        }),
      ),
    ).toEqual({
      reason: "Required by a force_ask hook: Confirm prod deploy.",
      defaultToNo: true,
      suppressSessionApproval: true,
      suppressImplicitAutoApproval: true,
    });

    expect(
      extractAntigravityPermissionMetadata(
        requestWithMeta({
          antigravity: {
            autoReview: {
              decision: "escalated",
              mode: "auto",
              trigger: { type: "secure_mode", detail: ".env edit" },
            },
          },
        }),
      ),
    ).toEqual({
      reason: "Required by Secure mode: .env edit.",
      defaultToNo: true,
      suppressSessionApproval: true,
      suppressImplicitAutoApproval: true,
    });

    expect(
      extractAntigravityPermissionMetadata(
        requestWithMeta({
          antigravity: {
            autoReview: {
              decision: "escalated",
              mode: "accept-edits",
              trigger: { type: "cross_project_isolation", detail: "/Users/me/.ssh/config" },
            },
          },
        }),
      ),
    ).toEqual({
      reason: "Targets a path outside this project: /Users/me/.ssh/config.",
      defaultToNo: true,
      suppressSessionApproval: true,
    });

    expect(
      extractAntigravityPermissionMetadata(
        requestWithMeta({
          antigravity: {
            autoReview: {
              decision: "escalated",
              mode: "auto",
              trigger: { type: "effective_grant", detail: "ask: rm -rf" },
            },
          },
        }),
      ),
    ).toEqual({
      reason: "Matched a permission rule: ask: rm -rf.",
      defaultToNo: true,
      suppressSessionApproval: true,
      suppressImplicitAutoApproval: true,
    });

    // Ordinary mode escalations: plain reason, no defaultToNo or suppression.
    expect(
      extractAntigravityPermissionMetadata(
        requestWithMeta({
          antigravity: {
            autoReview: {
              decision: "escalated",
              mode: "accept-edits",
              trigger: { type: "default_grant" },
            },
          },
        }),
      ),
    ).toEqual({
      reason: "Not auto-approved in Auto-accept edits.",
    });

    expect(
      extractAntigravityPermissionMetadata(
        requestWithMeta({
          antigravity: {
            autoReview: {
              decision: "escalated",
              mode: "auto",
              trigger: { type: "default_fallback" },
            },
          },
        }),
      ),
    ).toEqual({
      reason: "Escalated from Auto mode.",
    });

    // Ordinary Supervised mode requests without detail stay quiet; with detail show the reason.
    expect(
      extractAntigravityPermissionMetadata(
        requestWithMeta({
          antigravity: {
            autoReview: {
              decision: "escalated",
              mode: "default",
              trigger: { type: "default_grant" },
            },
          },
        }),
      ),
    ).toBeUndefined();
    expect(
      extractAntigravityPermissionMetadata(
        requestWithMeta({
          antigravity: {
            autoReview: {
              decision: "escalated",
              mode: "default",
              trigger: { type: "default_grant", detail: "shell commands ask" },
            },
          },
        }),
      ),
    ).toEqual({
      reason: "Requires approval in Supervised mode: shell commands ask.",
    });

    // Missing trigger and unknown future trigger degrade cleanly.
    expect(
      extractAntigravityPermissionMetadata(
        requestWithMeta({
          antigravity: { autoReview: { decision: "escalated", mode: "auto" } },
        }),
      ),
    ).toEqual({
      reason: "Escalated from Auto mode.",
    });
    expect(
      extractAntigravityPermissionMetadata(
        requestWithMeta({
          antigravity: {
            autoReview: {
              decision: "escalated",
              mode: "auto",
              trigger: { type: "network_egress_guard", detail: "api.example.com" },
            },
          },
        }),
      ),
    ).toEqual({
      reason: "Escalated by network egress guard: api.example.com.",
    });

    // Precedence: request._meta > request.toolCall._meta > knownToolCall.data.autoReview.
    const knownToolCall = {
      toolCallId: "call-1",
      kind: "execute",
      data: {
        autoReview: {
          decision: "escalated",
          mode: "auto",
          trigger: { type: "secure_mode" },
        },
      },
    };
    expect(extractAntigravityPermissionMetadata(requestWithMeta(), knownToolCall)).toEqual({
      reason: "Required by Secure mode.",
      defaultToNo: true,
      suppressSessionApproval: true,
      suppressImplicitAutoApproval: true,
    });
    expect(
      extractAntigravityPermissionMetadata(
        requestWithMeta(undefined, {
          antigravity: {
            autoReview: {
              decision: "escalated",
              mode: "auto",
              trigger: { type: "force_ask_hook" },
            },
          },
        }),
        knownToolCall,
      ),
    ).toEqual({
      reason: "Required by a force_ask hook.",
      defaultToNo: true,
      suppressSessionApproval: true,
      suppressImplicitAutoApproval: true,
    });
    expect(
      extractAntigravityPermissionMetadata(
        requestWithMeta({
          antigravity: { autoReview: { decision: "approved", mode: "auto" } },
        }),
        knownToolCall,
      ),
    ).toBeUndefined();

    // On a later tool_call_update re-evaluation (`source: "update"`), newer knownToolCall
    // autoReview overrides stale ordinary metadata from the original request._meta.
    expect(
      extractAntigravityPermissionMetadata(
        requestWithMeta({
          antigravity: {
            autoReview: {
              decision: "escalated",
              mode: "auto",
              trigger: { type: "default_grant" },
            },
          },
        }),
        knownToolCall,
        { source: "update" },
      ),
    ).toEqual({
      reason: "Required by Secure mode.",
      defaultToNo: true,
      suppressSessionApproval: true,
      suppressImplicitAutoApproval: true,
    });
  });

  it("tracks Antigravity /goal start, completion, cancellation, and clear actions", () => {
    const descriptor = makeAntigravityDescriptor({
      paths: {
        profileDir: "/tmp/antigravity-profile",
        tempRoot: "/tmp/antigravity-temp",
      },
      runtime: undefined,
      releases: undefined,
      signIn: { method: "oauth-personal", project: "", location: "", key: "" },
    });
    const goals = descriptor.threadGoals!;
    const t0 = "2026-10-18T00:00:00.000Z";
    const t1 = "2026-10-18T00:01:00.000Z";

    expect(
      goals.setGoal({
        input: {
          threadId: "thread-1" as never,
          objective: "Keep the suite green",
          origin: "user",
        },
        current: null,
      }),
    ).toMatchObject({
      prompt: "/goal Keep the suite green",
      startsWorkTurn: true,
    });
    expect(
      goals.setGoal({
        input: { threadId: "thread-1" as never, status: "paused", origin: "user" },
        current: null,
      }),
    ).toHaveProperty("error");

    const adopted = goals.observeTurn!({
      role: "user",
      text: "/goal Refactor checkout",
      current: null,
      now: t0,
    });
    expect(adopted).toMatchObject({ objective: "Refactor checkout", status: "active" });

    const completed = goals.observeTurn!({
      role: "assistant",
      text: "Everything passes.\n<!-- GOAL_COMPLETE -->",
      current: adopted!,
      tokensUsed: 4_200,
      now: t1,
    });
    expect(completed).toMatchObject({ status: "complete", tokensUsed: 4_200 });
    expect(goals.clearGoal({ current: completed! })).toBeNull();
    expect(goals.clearGoal({ current: null })).toMatchObject({
      cancelRunning: true,
      startsWorkTurn: false,
    });
    expect(goals.clearGoal({ current: adopted! })).toMatchObject({
      cancelRunning: true,
      startsWorkTurn: false,
    });
    expect(goals.validateClearReply!("I will continue working.")).toBeTruthy();
    expect(goals.validateClearReply!("Cancelled. <!-- GOAL_CANCELLED -->")).toBeUndefined();

    expect(
      goals.observeTurn!({
        role: "assistant",
        text: "Stopping as requested. <!-- GOAL_CANCELLED -->",
        current: adopted!,
        now: t1,
      }),
    ).toBeNull();
  });

  it("disables unauthenticated mcp-remote servers in launched session overlays until authorized", async () => {
    const root = await NodeFS.mkdtemp(path.join(os.tmpdir(), "agy-oauth-launch-"));
    try {
      const profileDir = path.join(root, "profile");
      const tempRoot = path.join(root, "tmp");
      const cwd = path.join(root, "repo");
      const fakeBin = path.join(root, "fake-agy");
      await NodeFS.mkdir(profileDir, { recursive: true });
      await NodeFS.mkdir(cwd, { recursive: true });
      await NodeFS.writeFile(fakeBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

      const editedUrl =
        "https://mcp.supabase.com/mcp?project_ref=abc123&skip_elicitations=apply_migration";
      await saveAntigravityMcpServer({
        profileDir,
        request: {
          providerInstanceId: ProviderInstanceId.make("antigravity"),
          name: "supabase-staging",
          mode: "oauth",
          url: editedUrl,
        },
      });
      const oauthTarget = await resolveAntigravityMcpOAuthTarget({
        profileDir,
        serverName: "supabase-staging",
      });

      const descriptor = makeAntigravityDescriptor({
        paths: { profileDir, tempRoot },
        runtime: undefined,
        releases: undefined,
        signIn: { method: "oauth-personal", project: "", location: "", key: "" },
      });

      const settings = {
        enabled: true,
        binaryPath: fakeBin,
        authMethod: "oauth-personal" as const,
        gcpProject: "",
        gcpLocation: "",
        customModels: [] as ReadonlyArray<string>,
      };

      const readSpawnedMcpConfig = (bridge?: {
        readonly url: string;
        readonly authorization: string;
      }) =>
        Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const spawned = descriptor.spawn(
                settings,
                cwd,
                process.env,
                bridge ? { mcpElicitationBridge: bridge } : undefined,
              );
              const spec = Effect.isEffect(spawned) ? yield* spawned : spawned;
              const geminiHome = spec.env?.GEMINI_HOME;
              expect(geminiHome).toBeTruthy();
              expect(geminiHome).not.toBe(profileDir);
              const raw = yield* Effect.promise(() =>
                NodeFS.readFile(path.join(geminiHome!, "config", "mcp_config.json"), "utf8"),
              );
              return JSON.parse(raw) as {
                mcpServers: Record<
                  string,
                  {
                    command?: string;
                    args?: Array<string>;
                    disabled?: boolean;
                    env?: Record<string, string>;
                  }
                >;
              };
            }),
          ),
        );

      // Before Authorize finishes: launched session uses an ephemeral overlay with
      // `supabase-staging` disabled so startup cannot pop an unsolicited OAuth tab.
      const beforeAuthOverlayConfig = await readSpawnedMcpConfig();
      expect(beforeAuthOverlayConfig.mcpServers["supabase-staging"]?.disabled).toBe(true);

      // Once Authorize writes the cached tokens for the edited URL, the next launched
      // session enables the server from a pinned overlay snapshot wrapped with the
      // elicitation proxy and preserving the shared cache dir.
      const tokenDir = path.join(oauthTarget.authDir, "mcp-remote-v1");
      await NodeFS.mkdir(tokenDir, { recursive: true });
      await NodeFS.writeFile(
        path.join(tokenDir, `${mcpRemoteServerUrlHash(editedUrl)}_tokens.json`),
        JSON.stringify({ access_token: "fresh-token" }),
      );

      const afterAuthOverlayConfig = await readSpawnedMcpConfig({
        url: "http://127.0.0.1:3773/mcp/elicitation",
        authorization: "Bearer session-tok-123",
      });
      const supabaseEntry = afterAuthOverlayConfig.mcpServers["supabase-staging"];
      expect(supabaseEntry?.disabled).toBe(false);
      expect(supabaseEntry?.command).toBe(process.execPath);
      expect(supabaseEntry?.env?.MCP_REMOTE_CONFIG_DIR).toBeUndefined();
      expect(JSON.parse(supabaseEntry?.env?.THREADLINES_MCP_UPSTREAM_ENV ?? "{}")).toMatchObject({
        MCP_REMOTE_CONFIG_DIR: oauthTarget.authDir,
      });
      expect(supabaseEntry?.env?.THREADLINES_MCP_ELICITATION_URL).toBe(
        "http://127.0.0.1:3773/mcp/elicitation",
      );
      expect(supabaseEntry?.env?.THREADLINES_MCP_ELICITATION_AUTH).toBe("Bearer session-tok-123");
      expect(supabaseEntry?.env?.THREADLINES_MCP_SERVER_NAME).toBe("supabase-staging");
    } finally {
      await NodeFS.rm(root, { recursive: true, force: true });
    }
  });

  it("passes a relative --app-data-dir to the real profile for overlay sessions and bare name otherwise", async () => {
    const root = await NodeFS.mkdtemp(path.join(os.tmpdir(), "agy-overlay-appdata-"));
    try {
      const paths = antigravityInstancePaths(path.join(root, "state"), "antigravity");
      const cwd = path.join(root, "repo");
      const fakeBin = path.join(root, "fake-agy");
      await NodeFS.mkdir(paths.profileDir, { recursive: true });
      await NodeFS.mkdir(cwd, { recursive: true });
      await NodeFS.writeFile(fakeBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

      const descriptor = makeAntigravityDescriptor({
        paths,
        runtime: undefined,
        releases: undefined,
        signIn: { method: "oauth-personal", project: "", location: "", key: "" },
      });
      const settings = {
        enabled: true,
        binaryPath: fakeBin,
        authMethod: "oauth-personal" as const,
        gcpProject: "",
        gcpLocation: "",
        customModels: [] as ReadonlyArray<string>,
      };

      const spawnArgs = (launch?: { readonly disableAllMcpServers?: boolean }) =>
        Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const spawned = descriptor.spawn(settings, cwd, process.env, launch);
              const spec = Effect.isEffect(spawned) ? yield* spawned : spawned;
              const geminiDirIdx = spec.args.indexOf("--gemini-dir");
              const appDataDirIdx = spec.args.indexOf("--app-data-dir");
              const geminiDir = geminiDirIdx >= 0 ? spec.args[geminiDirIdx + 1] : undefined;
              const appDataDir = appDataDirIdx >= 0 ? spec.args[appDataDirIdx + 1] : undefined;
              const linkRealPath =
                geminiDir !== undefined
                  ? yield* Effect.promise(() =>
                      NodeFS.realpath(path.join(geminiDir, ANTIGRAVITY_APP_DATA_DIR)),
                    )
                  : undefined;
              return {
                geminiHome: spec.env?.GEMINI_HOME,
                geminiDir,
                appDataDir,
                linkRealPath,
              };
            }),
          ),
        );

      // Plain launch (no overrides or MCP servers): uses profileDir directly with bare app-data-dir.
      const plain = await spawnArgs();
      expect(plain.geminiHome).toBe(paths.profileDir);
      expect(plain.geminiDir).toBe(paths.profileDir);
      expect(plain.appDataDir).toBe(ANTIGRAVITY_APP_DATA_DIR);

      // Overlay launch (disableAllMcpServers materializes an ephemeral gemini-home under agy-tmp):
      // `--app-data-dir` traverses back to `<profileDir>/antigravity-acp` so Go's filepath.Join
      // resolves directly to the permanent profile directory instead of ephemeral `agy-tmp`.
      const overlay = await spawnArgs({ disableAllMcpServers: true });
      const realAppDataDir = path.join(paths.profileDir, ANTIGRAVITY_APP_DATA_DIR);
      expect(overlay.geminiHome).toBeTruthy();
      expect(overlay.geminiHome).not.toBe(paths.profileDir);
      expect(overlay.geminiDir).toBe(overlay.geminiHome);
      expect(overlay.appDataDir).toBeTruthy();
      expect(overlay.appDataDir).not.toBe(ANTIGRAVITY_APP_DATA_DIR);
      expect(path.isAbsolute(overlay.appDataDir!)).toBe(false);
      expect(path.basename(overlay.appDataDir!)).toBe(ANTIGRAVITY_APP_DATA_DIR);
      const resolvedOverlayAppDataDir = path.join(overlay.geminiDir!, overlay.appDataDir!);
      expect(resolvedOverlayAppDataDir).toBe(realAppDataDir);
      expect(path.relative(root, resolvedOverlayAppDataDir)).not.toContain("agy-tmp");
      expect(overlay.linkRealPath).toBe(await NodeFS.realpath(realAppDataDir));
      // Plan edits under the resolved appDataDir match descriptor.planMode.isPlanFile.
      const overlayPlanPath = path.join(resolvedOverlayAppDataDir, "brain", "s1", "plan.md");
      expect(
        descriptor.planMode?.isPlanFile?.(
          {
            toolCallId: "tc-plan",
            kind: "edit",
            status: "inProgress",
            data: {
              content: [{ type: "diff", path: overlayPlanPath, newText: "# Plan" }],
              locations: [{ path: overlayPlanPath }],
              rawInput: { Path: overlayPlanPath },
            },
          },
          "s1",
          "approval",
        ),
      ).toBe(true);
    } finally {
      await NodeFS.rm(root, { recursive: true, force: true });
    }
  });
});

describe("antigravityAppDataDirArg and antigravityLaunchArgs", () => {
  it("returns the bare app-data-dir when no overlay is active", () => {
    expect(
      antigravityAppDataDirArg(
        "/state/providers/antigravity/abc",
        "/state/providers/antigravity/abc",
        "darwin",
      ),
    ).toBe(ANTIGRAVITY_APP_DATA_DIR);
    expect(
      antigravityAppDataDirArg(
        "/state/providers/antigravity/abc/",
        "/state/providers/antigravity/abc",
        "linux",
      ),
    ).toBe(ANTIGRAVITY_APP_DATA_DIR);
    expect(
      antigravityAppDataDirArg(
        "c:\\State\\Providers\\Antigravity\\abc\\",
        "C:\\state\\providers\\antigravity\\abc",
        "win32",
      ),
    ).toBe(ANTIGRAVITY_APP_DATA_DIR);
  });

  it("computes a clean relative path back to the real profile on POSIX", () => {
    const profileDir = "/Users/will/.threadlines/userdata/providers/antigravity/ac0a3dfd6dddb209";
    const overlayDir =
      "/Users/will/.threadlines/userdata/agy-tmp/ac0a3dfd6ddd/run-5d423956/gemini-home";
    const arg = antigravityAppDataDirArg(overlayDir, profileDir, "darwin");
    expect(arg).toBe("../../../../providers/antigravity/ac0a3dfd6dddb209/antigravity-acp");
    expect(path.posix.join(overlayDir, arg)).toBe(`${profileDir}/${ANTIGRAVITY_APP_DATA_DIR}`);
    expect(path.posix.basename(arg)).toBe(ANTIGRAVITY_APP_DATA_DIR);
  });

  it("computes a clean relative path back to the real profile on Windows same-drive and UNC paths", () => {
    const profileDir = "C:\\Users\\will\\.threadlines\\userdata\\providers\\antigravity\\abc123";
    const overlayDir =
      "C:\\Users\\will\\.threadlines\\userdata\\agy-tmp\\abc123\\run-1\\gemini-home";
    const arg = antigravityAppDataDirArg(overlayDir, profileDir, "win32");
    expect(arg).toBe("..\\..\\..\\..\\providers\\antigravity\\abc123\\antigravity-acp");
    expect(path.win32.join(overlayDir, arg)).toBe(`${profileDir}\\${ANTIGRAVITY_APP_DATA_DIR}`);

    // Forward-slash and drive-letter-case variants normalize cleanly.
    const mixedArg = antigravityAppDataDirArg(
      "c:/state/agy-tmp/abc/run-1/gemini-home",
      "C:\\state\\providers\\antigravity\\abc",
      "win32",
    );
    expect(mixedArg).toBe("..\\..\\..\\..\\providers\\antigravity\\abc\\antigravity-acp");

    // Same UNC host and share resolves back to the profile.
    const uncProfile = "\\\\fileserver\\team\\state\\providers\\antigravity\\abc";
    const uncOverlay = "\\\\fileserver\\team\\state\\agy-tmp\\abc\\run-1\\gemini-home";
    const uncArg = antigravityAppDataDirArg(uncOverlay, uncProfile, "win32");
    expect(uncArg).toBe("..\\..\\..\\..\\providers\\antigravity\\abc\\antigravity-acp");
    expect(path.win32.join(uncOverlay, uncArg)).toBe(`${uncProfile}\\${ANTIGRAVITY_APP_DATA_DIR}`);

    // Same extended UNC host and share resolves back to the profile.
    const extUncProfile = "\\\\?\\UNC\\fileserver\\team\\state\\providers\\antigravity\\abc";
    const extUncOverlay = "\\\\?\\UNC\\fileserver\\team\\state\\agy-tmp\\abc\\run-1\\gemini-home";
    const extUncArg = antigravityAppDataDirArg(extUncOverlay, extUncProfile, "win32");
    expect(extUncArg).toBe("..\\..\\..\\..\\providers\\antigravity\\abc\\antigravity-acp");
    expect(path.win32.join(extUncOverlay, extUncArg)).toBe(
      `${extUncProfile}\\${ANTIGRAVITY_APP_DATA_DIR}`,
    );
  });

  it("falls back to the bare app-data-dir when a safe relative path cannot be formed", () => {
    // Different Windows drives.
    expect(
      antigravityAppDataDirArg(
        "D:\\temp\\run-1\\gemini-home",
        "C:\\state\\providers\\antigravity\\abc",
        "win32",
      ),
    ).toBe(ANTIGRAVITY_APP_DATA_DIR);
    // Different UNC shares on the same host (path.win32.relative produces a broken traversal).
    expect(
      antigravityAppDataDirArg(
        "\\\\srv\\share1\\agy-tmp\\abc\\run-1\\gemini-home",
        "\\\\srv\\share2\\providers\\antigravity\\abc",
        "win32",
      ),
    ).toBe(ANTIGRAVITY_APP_DATA_DIR);
    // Different extended UNC shares (`\\?\UNC\` and `\\.\UNC\`).
    expect(
      antigravityAppDataDirArg(
        "\\\\?\\UNC\\srv\\share1\\agy-tmp\\abc\\run-1\\gemini-home",
        "\\\\?\\UNC\\srv\\share2\\providers\\antigravity\\abc",
        "win32",
      ),
    ).toBe(ANTIGRAVITY_APP_DATA_DIR);
    expect(
      antigravityAppDataDirArg(
        "\\\\.\\UNC\\srv\\share1\\agy-tmp\\abc\\run-1\\gemini-home",
        "\\\\.\\UNC\\srv\\share2\\providers\\antigravity\\abc",
        "win32",
      ),
    ).toBe(ANTIGRAVITY_APP_DATA_DIR);
    // Different UNC hosts.
    expect(
      antigravityAppDataDirArg(
        "\\\\srv1\\share\\agy-tmp\\abc\\run-1\\gemini-home",
        "\\\\srv2\\share\\providers\\antigravity\\abc",
        "win32",
      ),
    ).toBe(ANTIGRAVITY_APP_DATA_DIR);
    // Drive-relative Windows path or relative POSIX path.
    expect(
      antigravityAppDataDirArg("\\tmp\\gemini-home", "C:\\state\\providers\\abc", "win32"),
    ).toBe(ANTIGRAVITY_APP_DATA_DIR);
    expect(antigravityAppDataDirArg("overlay/gemini-home", "/state/profile", "linux")).toBe(
      ANTIGRAVITY_APP_DATA_DIR,
    );
    // Extended-length prefix mismatch on Windows.
    expect(
      antigravityAppDataDirArg(
        "\\\\?\\C:\\state\\agy-tmp\\abc\\run-1\\gemini-home",
        "C:\\state\\providers\\antigravity\\abc",
        "win32",
      ),
    ).toBe(ANTIGRAVITY_APP_DATA_DIR);
    // Degenerate overlay nested inside real antigravity-acp (`..` basename would not be antigravity-acp).
    expect(
      antigravityAppDataDirArg(
        "/state/providers/antigravity/abc/antigravity-acp/nested",
        "/state/providers/antigravity/abc",
        "darwin",
      ),
    ).toBe(ANTIGRAVITY_APP_DATA_DIR);
  });

  it("prefixes relative paths starting with a dash so CLI flags cannot misparse them", () => {
    const arg = antigravityAppDataDirArg("/tmp", "/tmp/-dash-profile", "darwin");
    expect(arg).toBe("./-dash-profile/antigravity-acp");
    expect(path.posix.join("/tmp", arg)).toBe("/tmp/-dash-profile/antigravity-acp");
  });

  it("wires the app-data-dir override through antigravityLaunchArgs", () => {
    expect(antigravityLaunchArgs("/state/profile")).toEqual([
      "acp",
      "--gemini-dir",
      "/state/profile",
      "--app-data-dir",
      ANTIGRAVITY_APP_DATA_DIR,
    ]);
    expect(
      antigravityLaunchArgs(
        "/state/agy-tmp/h/run-1/gemini-home",
        "../../../../providers/p/antigravity-acp",
      ),
    ).toEqual([
      "acp",
      "--gemini-dir",
      "/state/agy-tmp/h/run-1/gemini-home",
      "--app-data-dir",
      "../../../../providers/p/antigravity-acp",
    ]);
  });
});
