import {
  type EnvironmentId,
  ProviderDriverKind,
  type ProviderExtensionProviderInventory,
  ProviderInstanceId,
} from "@threadlines/contracts";
import { formatTokenCount } from "../../lib/formatTokenCount";
import { describe, expect, it } from "vite-plus/test";

import {
  buildExtensionJsonSchemaFormArguments,
  createExtensionInventoryMemoryCache,
  deriveDetectedProviderThreadId,
  deriveExtensionScopeGroups,
  resolveExtensionScope,
  deriveExtensionJsonSchemaFormFields,
  deriveExtensionPluginGroupLabel,
  deriveExtensionSkillBundleKey,
  deriveExtensionSkillBundleLabel,
  extensionMcpNeedsAuthStatus,
  extensionMcpOAuthActionIntent,
  extensionMcpOAuthActionLabel,
  extensionBrowserStatusLine,
  extensionTextMatchesFilter,
  extensionProviderDriverSortRank,
  formatExtensionGroupLabel,
  isExtensionInventoryProviderActive,
  isLikelyLocalPath,
  isProviderCoverageMissing,
  makeExtensionInventoryCacheKey,
  mergeRefreshedProviders,
  providerSupportsApps,
  providerSupportsHooks,
  providerSupportsMcpServerManage,
  providerSupportsMcpServers,
  providerSupportsPluginMarketplaces,
  providerSupportsPluginSourceInstall,
  providerSupportsPlugins,
  providerSupportsSkillCreate,
  formatSkillDisplayName,
  groupExtensionSkills,
  bucketSkillsByPlugin,
  dedupeShadowedSkills,
  groupPluginComponents,
  makeExtensionJsonSchemaFormDefaults,
  resolvePluginComponentTarget,
  selectCuratedPlugins,
  shouldCuratePluginBrowse,
  shouldRenderExtensionBrowserGroups,
  summarizePluginDetail,
} from "./ExtensionsSettings.logic";
import { parseExtensionsSettingsTab, resolveExtensionsSettingsTab } from "./extensionsSettingsTabs";

describe("ExtensionsSettings logic", () => {
  it("takes the tab from the URL and falls back to the remembered one", () => {
    expect(parseExtensionsSettingsTab("skills")).toBe("skills");
    expect(parseExtensionsSettingsTab("nonsense")).toBeUndefined();
    expect(parseExtensionsSettingsTab(undefined)).toBeUndefined();

    // An explicit link wins over whatever the last visit left behind.
    expect(resolveExtensionsSettingsTab("plugins", "skills")).toBe("plugins");
    expect(resolveExtensionsSettingsTab(undefined, "skills")).toBe("skills");
    expect(resolveExtensionsSettingsTab(undefined, undefined)).toBe("plugins");
  });

  it("groups skills by origin and sorts each group by name", () => {
    const skills = [
      { name: "zebra", scope: "user" },
      { name: "shipped", scope: "system" },
      { name: "alpha", scope: "user" },
      { name: "repo-check", scope: "project" },
      { name: "bundled", scope: "user", bundleId: "helper@market" },
    ];

    const groups = groupExtensionSkills(skills, (skill) => ({
      scope: skill.scope,
      bundleId: skill.bundleId,
      sortKey: skill.name,
    }));

    expect(groups.map((group) => group.label)).toEqual([
      "Project skills",
      "Personal skills",
      "From plugins",
      "Built in",
    ]);
    expect(groups[1]?.items.map((skill) => skill.name)).toEqual(["alpha", "zebra"]);
    // A bundled skill belongs to its plugin no matter which root it was found in.
    expect(groups[2]?.items.map((skill) => skill.name)).toEqual(["bundled"]);
  });

  it("hides a Codex built-in skill that the user has their own copy of", () => {
    const skills = [
      { id: "user-imagegen", providerId: "codex", name: "imagegen", scope: "user" },
      { id: "system-imagegen", providerId: "codex", name: "imagegen", scope: "system" },
      { id: "system-openai-docs", providerId: "codex", name: "openai-docs", scope: "system" },
      // Same name, different provider: not a collision, both stay.
      { id: "claude-imagegen", providerId: "claudeAgent", name: "imagegen", scope: "user" },
    ];

    const visible = dedupeShadowedSkills(skills, (skill) => ({
      providerId: skill.providerId,
      name: skill.name,
      scope: skill.scope,
    }));

    expect(visible.map((skill) => skill.id)).toEqual([
      "user-imagegen",
      "system-openai-docs",
      "claude-imagegen",
    ]);
  });

  it("buckets bundled skills per plugin and opens only the narrowed ones", () => {
    const skills = [
      { id: "a", bundle: "posthog@official", label: "PostHog", name: "alpha", matches: true },
      { id: "b", bundle: "posthog@official", label: "PostHog", name: "beta", matches: false },
      { id: "c", bundle: "figma@official", label: "Figma", name: "gamma", matches: true },
      { id: "d", bundle: "figma@official", label: "Figma", name: "delta", matches: true },
      { id: "e", bundle: "stripe@official", label: "Stripe", name: "eps", matches: false },
    ];

    const buckets = bucketSkillsByPlugin(skills, (skill) => ({
      bundleId: skill.bundle,
      label: skill.label,
      sortKey: skill.name,
      matches: skill.matches,
    }));

    // Sorted by plugin name; the plugin with nothing matching drops out.
    expect(buckets.map((bucket) => bucket.label)).toEqual(["Figma", "PostHog"]);
    // Every Figma skill matched, so the query was about the plugin, not a skill inside it.
    expect(buckets[0]?.autoExpand).toBe(false);
    expect(buckets[0]?.matching.map((skill) => skill.name)).toEqual(["delta", "gamma"]);
    // PostHog matched one of two, so the match is the point and the group opens.
    expect(buckets[1]?.autoExpand).toBe(true);
    expect(buckets[1]?.total).toBe(2);
    expect(buckets[1]?.matching.map((skill) => skill.id)).toEqual(["a"]);
  });

  it("folds a one-provider reload into the page without blanking connections it skipped", () => {
    const provider = (
      instanceId: string,
      overrides: Partial<ProviderExtensionProviderInventory> = {},
    ): ProviderExtensionProviderInventory => ({
      instanceId: ProviderInstanceId.make(instanceId),
      driver: ProviderDriverKind.make(instanceId),
      status: "ready",
      plugins: [],
      marketplaces: [],
      skills: [],
      mcpServers: [],
      apps: [],
      ...overrides,
    });
    const inventory = (providers: ReadonlyArray<ProviderExtensionProviderInventory>) => ({
      generatedAt: "2026-09-27T00:00:00.000Z",
      providers,
      instructionFiles: [],
    });
    const connection = { name: "github", status: "Connected" };
    const current = inventory([
      provider("codex", { mcpServers: [connection], mcpServersStatus: "ready" }),
      provider("claudeAgent", { mcpServers: [connection], mcpServersStatus: "ready" }),
    ]);

    // A skill toggle reloads Codex alone and skips the MCP check it could not have affected.
    const merged = mergeRefreshedProviders(
      current,
      inventory([
        provider("codex", {
          skills: [{ name: "review", path: "/skills/review/SKILL.md", enabled: false }],
          mcpServersStatus: "deferred",
        }),
      ]),
    );

    expect(merged.providers.map((entry) => String(entry.instanceId))).toEqual([
      "codex",
      "claudeAgent",
    ]);
    expect(merged.providers[0]?.skills[0]?.enabled).toBe(false);
    expect(merged.providers[0]?.mcpServers).toEqual([connection]);
    expect(merged.providers[0]?.mcpServersStatus).toBe("ready");
    expect(merged.providers[1]).toBe(current.providers[1]);
  });

  it("knows when the loaded inventory cannot answer for the selected provider", () => {
    const base = {
      providerInstanceId: "codex",
      hasInventory: true,
      hasError: false,
    };

    // The bug: a Claude-scoped fetch leaves an inventory with no Codex entry, so selecting the
    // Codex chip filtered to nothing and every section claimed to be empty.
    expect(
      isProviderCoverageMissing({ ...base, inventoryProviderInstanceIds: ["claudeAgent"] }),
    ).toBe(true);

    expect(
      isProviderCoverageMissing({
        ...base,
        inventoryProviderInstanceIds: ["codex", "claudeAgent"],
      }),
    ).toBe(false);
    // No filter means the inventory covers whatever it returned.
    expect(
      isProviderCoverageMissing({
        ...base,
        providerInstanceId: "",
        inventoryProviderInstanceIds: ["claudeAgent"],
      }),
    ).toBe(false);
    // Nothing loaded yet is the ordinary initial load, not a coverage gap.
    expect(
      isProviderCoverageMissing({ ...base, hasInventory: false, inventoryProviderInstanceIds: [] }),
    ).toBe(false);
    // A failed fetch keeps its own error presentation rather than pretending to load.
    expect(
      isProviderCoverageMissing({ ...base, hasError: true, inventoryProviderInstanceIds: [] }),
    ).toBe(false);
  });

  it("says the browse catalog is still loading even when rows are already showing", () => {
    const base = {
      providerLabel: "Codex",
      sectionTitle: "Apps",
      visibleCount: 9,
      totalCount: 9,
      isCurated: false,
    };

    // The bug: 9 connected apps render immediately, so a plain count read as finished for the
    // ~12s the directory took to arrive.
    const loading = extensionBrowserStatusLine({ ...base, isLoading: true, hasError: false });
    expect(loading.state).toBe("loading");
    expect(loading.text).toBe("Codex - 9 shown, loading all apps");

    const failed = extensionBrowserStatusLine({ ...base, isLoading: false, hasError: true });
    expect(failed.state).toBe("error");
    expect(failed.text).toBe("Codex - 9 shown, could not load all apps");

    const ready = extensionBrowserStatusLine({
      ...base,
      totalCount: 109,
      isLoading: false,
      hasError: false,
    });
    expect(ready.state).toBe("ready");
    expect(ready.text).toBe("Codex - 9 visible from 109 total");

    // Loading wins over an error left from a previous attempt.
    expect(extensionBrowserStatusLine({ ...base, isLoading: true, hasError: true }).state).toBe(
      "loading",
    );
  });

  it("drops skill groups that have no members", () => {
    const groups = groupExtensionSkills([{ name: "solo", scope: "user" }], (skill) => ({
      scope: skill.scope,
      sortKey: skill.name,
    }));

    expect(groups.map((group) => group.key)).toEqual(["personal"]);
  });

  it("matches extension records case-insensitively across provided fields", () => {
    expect(extensionTextMatchesFilter(["Browser", "Control the in-app browser"], "BROW")).toBe(
      true,
    );
    expect(extensionTextMatchesFilter(["GitHub", "Triages PRs"], "browser")).toBe(false);
  });

  it("treats empty filters as a match", () => {
    expect(extensionTextMatchesFilter([], "   ")).toBe(true);
  });

  it("groups plugin components by kind in display order with counted labels", () => {
    const groups = groupPluginComponents([
      { kind: "mcpServer", name: "supabase", detail: "http" },
      { kind: "skill", name: "supabase-postgres-best-practices" },
      { kind: "hook", name: "pre-commit", detail: "preToolUse" },
      { kind: "skill", name: "supabase" },
    ]);

    expect(groups.map((group) => [group.label, group.components.length])).toEqual([
      ["Skills", 2],
      ["MCP server", 1],
      ["Hook", 1],
    ]);
    expect(groups[0]?.components.map((component) => component.name)).toEqual([
      "supabase-postgres-best-practices",
      "supabase",
    ]);
  });

  it("curates an unsearched plugin catalog and steps aside once you search", () => {
    expect(shouldCuratePluginBrowse(2227, "  ")).toBe(true);
    expect(shouldCuratePluginBrowse(2227, "supa")).toBe(false);
    expect(shouldCuratePluginBrowse(12, "")).toBe(false);

    const catalog = [
      { name: "codex-featured", providerId: "codex", featured: true },
      { name: "codex-plain", providerId: "codex" },
      { name: "claude-popular", providerId: "claude", installCount: 9000 },
      { name: "claude-installed", providerId: "claude", installed: true, installCount: 50_000 },
      { name: "claude-quiet", providerId: "claude", installCount: 5 },
    ];

    // Providers publish incomparable signals, so rank within each and interleave rather than
    // concatenating one provider's list after the other. Installed plugins still rank.
    expect(selectCuratedPlugins(catalog, (entry) => entry).map((entry) => entry.name)).toEqual([
      "codex-featured",
      "claude-installed",
      "codex-plain",
      "claude-popular",
      "claude-quiet",
    ]);
  });

  it("drops a plugin prefix from a bundled skill name without mangling others", () => {
    expect(formatSkillDisplayName("chrome:control-chrome", "chrome")).toBe("control-chrome");
    expect(formatSkillDisplayName("computer-use:computer-use", "computer-use")).toBe(
      "computer-use",
    );
    expect(formatSkillDisplayName("supabase", "supabase")).toBe("supabase");
    expect(formatSkillDisplayName("a:b", "other")).toBe("a:b");
    expect(formatSkillDisplayName("chrome:", "chrome")).toBe("chrome:");
    expect(formatSkillDisplayName("review:pr", undefined)).toBe("review:pr");
  });

  it("formats token counts compactly across magnitudes", () => {
    expect(formatTokenCount(298)).toBe("298");
    expect(formatTokenCount(4100)).toBe("4.1k");
    expect(formatTokenCount(2000)).toBe("2k");
    expect(formatTokenCount(1_200_000)).toBe("1.2m");
  });

  it("resolves plugin components to inventory entries by path, name, and server suffix", () => {
    const provider = {
      skills: [
        { name: "supabase", path: "/plugins/supabase/skills/supabase/SKILL.md" },
        { name: "renamed-on-disk", path: "/plugins/supabase/skills/postgres/SKILL.md" },
      ],
      mcpServers: [{ name: "plugin:supabase:supabase" }],
      apps: [{ id: "app-1", name: "Notion" }],
    };

    expect(
      resolvePluginComponentTarget(
        { kind: "skill", name: "postgres", path: "/plugins/supabase/skills/postgres/SKILL.md" },
        provider,
      ),
    ).toEqual({ kind: "skill", skill: provider.skills[1] });

    expect(resolvePluginComponentTarget({ kind: "skill", name: "Supabase" }, provider)).toEqual({
      kind: "skill",
      skill: provider.skills[0],
    });

    expect(resolvePluginComponentTarget({ kind: "mcpServer", name: "supabase" }, provider)).toEqual(
      {
        kind: "mcp",
        server: provider.mcpServers[0],
      },
    );

    expect(resolvePluginComponentTarget({ kind: "hook", name: "pre-commit" }, provider)).toBeNull();
    expect(resolvePluginComponentTarget({ kind: "skill", name: "absent" }, provider)).toBeNull();
  });

  it("summarizes a plugin detail as readable text rather than JSON", () => {
    expect(
      summarizePluginDetail({
        pluginId: "supabase@claude-plugins-official",
        name: "supabase",
        version: "0.1.12",
        description: "Official Supabase plugin.",
        components: [
          { kind: "skill", name: "supabase" },
          { kind: "mcpServer", name: "supabase", detail: "http" },
        ],
        tokenCost: { alwaysOnTokens: 298, components: [] },
      }),
    ).toBe(
      [
        "supabase 0.1.12",
        "Official Supabase plugin.",
        "Skill (1): supabase",
        "MCP server (1): supabase",
        "Always-on cost: ~298 tok per session",
      ].join("\n"),
    );
  });

  it("detects local file paths without treating URLs as paths", () => {
    expect(isLikelyLocalPath("C:\\Users\\wilfr\\.codex\\skills\\foo\\SKILL.md")).toBe(true);
    expect(isLikelyLocalPath("/Users/wilfr/.codex/skills/foo/SKILL.md")).toBe(true);
    expect(isLikelyLocalPath("https://example.com/plugin")).toBe(false);
  });

  it("sorts Codex providers before Claude providers", () => {
    const providers = ["claudeAgent", "codex", "other"].toSorted(
      (left, right) =>
        extensionProviderDriverSortRank(left) - extensionProviderDriverSortRank(right),
    );

    expect(providers).toEqual(["codex", "claudeAgent", "other"]);
  });

  it("derives plugin browser groups from stable metadata instead of descriptions", () => {
    const longMarketplaceDescription =
      "Automate API security directly in Claude Code with 42Crunch";

    expect(formatExtensionGroupLabel("project-local")).toBe("Project Local");
    expect(
      deriveExtensionPluginGroupLabel({
        scope: "user",
        isOfficial: true,
        isLocal: true,
      }),
    ).toBe("User");
    expect(
      deriveExtensionPluginGroupLabel({
        isOfficial: true,
        isLocal: false,
        availability: longMarketplaceDescription,
      }),
    ).toBe("Official catalog");
    expect(
      deriveExtensionPluginGroupLabel({
        marketplaceName: "team-marketplace",
        isOfficial: false,
        isLocal: false,
      }),
    ).toBe("Team Marketplace");
  });

  it("renders browser group headers only when grouping is meaningfully dense", () => {
    expect(
      shouldRenderExtensionBrowserGroups(
        [{ items: ["a"] }, { items: ["b"] }, { items: ["c"] }, { items: ["d"] }],
        "category",
      ),
    ).toBe(false);
    expect(
      shouldRenderExtensionBrowserGroups(
        [{ items: ["user-plugin"] }, { items: ["official-a", "official-b", "official-c"] }],
        "category",
      ),
    ).toBe(true);
    expect(
      shouldRenderExtensionBrowserGroups([{ items: ["official-a", "official-b"] }], "category"),
    ).toBe(false);
    expect(
      shouldRenderExtensionBrowserGroups(
        [{ items: ["user-plugin"] }, { items: ["official-a", "official-b", "official-c"] }],
        "recommended",
      ),
    ).toBe(false);
  });

  it("derives stable skill bundle labels and keys", () => {
    expect(
      deriveExtensionSkillBundleLabel({
        bundleId: "cloudflare@openai-curated",
        bundleName: "cloudflare",
      }),
    ).toBe("Cloudflare (openai-curated)");
    expect(
      deriveExtensionSkillBundleLabel({
        bundleId: "vercel@openai-curated",
        bundleDisplayName: "Vercel",
      }),
    ).toBe("Vercel (openai-curated)");
    expect(deriveExtensionSkillBundleLabel({ scope: "user" })).toBe("User");
    expect(
      deriveExtensionSkillBundleKey({
        bundleId: "Cloudflare@OpenAI-Curated",
        scope: "user",
      }),
    ).toBe("bundle:cloudflare@openai-curated");
  });

  it("builds stable extension inventory cache keys from machine, project, provider, and context", () => {
    expect(
      makeExtensionInventoryCacheKey({
        environmentId: "env-local",
        cwd: "C:\\Repo\\BadCode",
        providerInstanceId: "codex",
        providerThreadId: "thread-1",
      }),
    ).toBe(
      makeExtensionInventoryCacheKey({
        environmentId: "env-local",
        cwd: "c:/repo/badcode",
        providerInstanceId: "codex",
        providerThreadId: "thread-1",
      }),
    );

    // Same path on two machines is two inventories.
    expect(
      makeExtensionInventoryCacheKey({
        environmentId: "env-remote",
        cwd: "/srv/app",
        providerInstanceId: "codex",
      }),
    ).not.toBe(
      makeExtensionInventoryCacheKey({
        environmentId: "env-local",
        cwd: "/srv/app",
        providerInstanceId: "codex",
      }),
    );

    // A machine-wide scope is cacheable; a missing provider is not.
    expect(
      makeExtensionInventoryCacheKey({
        environmentId: "env-local",
        cwd: null,
        providerInstanceId: "codex",
      }),
    ).not.toBeNull();
    expect(
      makeExtensionInventoryCacheKey({
        environmentId: "env-local",
        cwd: "/Users/demo/project",
        providerInstanceId: "",
      }),
    ).toBeNull();
    expect(
      makeExtensionInventoryCacheKey({
        environmentId: "",
        cwd: "/Users/demo/project",
        providerInstanceId: "codex",
      }),
    ).toBeNull();
  });

  it("keeps extension inventory cache entries fresh by ttl", () => {
    let nowMs = 1_000;
    const cache = createExtensionInventoryMemoryCache<string>({
      maxEntries: 2,
      ttlMs: 500,
      nowMs: () => nowMs,
    });

    cache.set("codex", "inventory", 10);
    expect(cache.get("codex")?.value).toBe("inventory");

    nowMs = 1_501;
    expect(cache.get("codex")).toBeNull();
    expect(cache.size()).toBe(0);
  });

  it("evicts least recently used extension inventory cache entries", () => {
    let nowMs = 1_000;
    const cache = createExtensionInventoryMemoryCache<string>({
      maxEntries: 2,
      ttlMs: 10_000,
      nowMs: () => nowMs,
    });

    cache.set("first", "one", 1);
    nowMs += 1;
    cache.set("second", "two", 2);
    expect(cache.get("first")?.value).toBe("one");
    nowMs += 1;
    cache.set("third", "three", 3);

    expect(cache.get("first")?.value).toBe("one");
    expect(cache.get("second")).toBeNull();
    expect(cache.get("third")?.value).toBe("three");
  });

  it("treats OAuth as an auth mechanism instead of a missing-auth state", () => {
    const readyOAuthServer = {
      authStatus: "OAuth",
      status: "Ready",
    };

    expect(extensionMcpNeedsAuthStatus(readyOAuthServer)).toBe(false);
    expect(extensionMcpOAuthActionIntent(readyOAuthServer)).toBe("reauth");
    expect(extensionMcpOAuthActionLabel(extensionMcpOAuthActionIntent(readyOAuthServer))).toBe(
      "Re-auth",
    );
  });

  it("marks missing or expired MCP auth as an authorize action", () => {
    for (const server of [
      { authStatus: "Not logged in", status: "Needs auth" },
      { authStatus: "Not authenticated", status: "Failed" },
      { authStatus: "OAuth", detail: "Token expired" },
    ]) {
      expect(extensionMcpNeedsAuthStatus(server)).toBe(true);
      expect(extensionMcpOAuthActionIntent(server)).toBe("authorize");
      expect(extensionMcpOAuthActionLabel(extensionMcpOAuthActionIntent(server))).toBe("Authorize");
    }
  });

  it("hides OAuth actions for MCP servers that do not support OAuth login", () => {
    expect(
      extensionMcpOAuthActionIntent({
        authStatus: "No auth required",
        status: "Ready",
      }),
    ).toBeNull();
    expect(
      extensionMcpOAuthActionIntent({
        authStatus: "Bearer token",
        status: "Ready",
      }),
    ).toBeNull();
  });

  it("detects the most recently visited matching provider thread", () => {
    expect(
      deriveDetectedProviderThreadId({
        cwd: "C:\\Repo\\BadCode",
        providerDriver: "codex",
        providerInstanceId: "codex",
        projects: [
          {
            environmentId: "local",
            id: "project-a",
            cwd: "c:/repo/badcode",
          },
        ],
        threads: [
          {
            key: "local:thread-old",
            environmentId: "local",
            id: "thread-old",
            projectId: "project-a",
            provider: "codex",
            providerInstanceId: "codex",
            providerThreadId: "codex-thread-old",
            updatedAt: "2026-05-30T10:00:00.000Z",
          },
          {
            key: "local:thread-new",
            environmentId: "local",
            id: "thread-new",
            projectId: "project-a",
            provider: "codex",
            providerInstanceId: "codex",
            providerThreadId: "codex-thread-new",
            updatedAt: "2026-05-30T09:00:00.000Z",
            lastSeenAt: "2026-05-30T11:00:00.000Z",
          },
        ],
      }),
    ).toBe("codex-thread-new");
  });

  it("prefers exact provider instance matches over legacy unscoped thread sessions", () => {
    expect(
      deriveDetectedProviderThreadId({
        cwd: "C:\\Repo\\BadCode",
        providerDriver: "codex",
        providerInstanceId: "codex-personal",
        projects: [
          {
            environmentId: "local",
            id: "project-a",
            cwd: "C:\\Repo\\BadCode",
          },
        ],
        threads: [
          {
            key: "local:thread-legacy",
            environmentId: "local",
            id: "thread-legacy",
            projectId: "project-a",
            provider: "codex",
            providerThreadId: "legacy-thread",
            updatedAt: "2026-05-30T12:00:00.000Z",
          },
          {
            key: "local:thread-exact",
            environmentId: "local",
            id: "thread-exact",
            projectId: "project-a",
            provider: "codex",
            providerInstanceId: "codex-personal",
            providerThreadId: "exact-thread",
            updatedAt: "2026-05-30T10:00:00.000Z",
          },
        ],
      }),
    ).toBe("exact-thread");
  });

  it("ignores mismatched projects and providers", () => {
    expect(
      deriveDetectedProviderThreadId({
        cwd: "C:\\Repo\\BadCode",
        providerDriver: "codex",
        providerInstanceId: "codex",
        projects: [
          {
            environmentId: "local",
            id: "project-a",
            cwd: "C:\\Repo\\BadCode",
          },
        ],
        threads: [
          {
            key: "local:thread-other-project",
            environmentId: "local",
            id: "thread-other-project",
            projectId: "project-b",
            provider: "codex",
            providerInstanceId: "codex",
            providerThreadId: "other-project-thread",
          },
          {
            key: "local:thread-other-provider",
            environmentId: "local",
            id: "thread-other-provider",
            projectId: "project-a",
            provider: "claudeAgent",
            providerInstanceId: "claude",
            providerThreadId: "other-provider-thread",
          },
        ],
      }),
    ).toBe("");
  });

  it("derives a compact form from simple JSON object schemas", () => {
    const fields = deriveExtensionJsonSchemaFormFields({
      type: "object",
      required: ["projectId", "dryRun"],
      properties: {
        projectId: {
          type: "string",
          description: "Supabase project ref",
        },
        limit: {
          type: "integer",
          default: 25,
        },
        dryRun: {
          type: "boolean",
          default: true,
        },
        filter: {
          type: "object",
          default: { schema: "public" },
        },
      },
    });

    expect(fields?.map((field) => [field.name, field.type, field.required])).toEqual([
      ["projectId", "string", true],
      ["limit", "number", false],
      ["dryRun", "boolean", true],
      ["filter", "json", false],
    ]);
    expect(makeExtensionJsonSchemaFormDefaults(fields ?? [])).toEqual({
      projectId: "",
      limit: "25",
      dryRun: true,
      filter: '{\n  "schema": "public"\n}',
    });
  });

  it("builds MCP tool arguments from schema form values", () => {
    const fields = deriveExtensionJsonSchemaFormFields({
      type: "object",
      required: ["name"],
      properties: {
        name: { type: "string" },
        count: { type: "number" },
        enabled: { type: "boolean" },
        options: { type: "object" },
      },
    });

    expect(
      buildExtensionJsonSchemaFormArguments(fields ?? [], {
        name: "demo",
        count: "2",
        enabled: false,
        options: '{"safe":true}',
      }),
    ).toEqual({
      name: "demo",
      count: 2,
      enabled: false,
      options: { safe: true },
    });
  });

  it("falls back to raw JSON for schemas that are too large for the inline form", () => {
    expect(
      deriveExtensionJsonSchemaFormFields({
        type: "object",
        properties: Object.fromEntries(
          Array.from({ length: 25 }, (_, index) => [`field${index}`, { type: "string" }]),
        ),
      }),
    ).toBeNull();
  });
});

describe("ExtensionsSettings scope", () => {
  const environmentId = (value: string) => value as EnvironmentId;
  const machines = [
    { environmentId: environmentId("env-local"), label: "This device", isPrimary: true },
    { environmentId: environmentId("env-remote"), label: "Studio", isPrimary: false },
  ];
  const projects = [
    {
      id: "p1",
      environmentId: environmentId("env-local"),
      cwd: "/repo/alpha",
      name: "Alpha",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
    {
      id: "p2",
      environmentId: environmentId("env-local"),
      cwd: "/repo/beta",
      name: "Beta",
      updatedAt: "2026-03-01T00:00:00.000Z",
    },
    // Same path as a local project, on a different machine: a distinct scope.
    {
      id: "p3",
      environmentId: environmentId("env-remote"),
      cwd: "/repo/alpha",
      name: "Alpha (studio)",
      updatedAt: "2026-02-01T00:00:00.000Z",
    },
  ];

  it("lists projects A to Z within each machine and keeps the most recent default", () => {
    const groups = deriveExtensionScopeGroups(projects, [], machines);

    expect(
      groups.map((group) => [group.label, group.projects.map((project) => project.label)]),
    ).toEqual([
      ["This device", ["Alpha", "Beta"]],
      ["Studio", ["Alpha (studio)"]],
    ]);
    expect(groups[0]?.mostRecentProject?.label).toBe("Beta");
    expect(groups[0]?.projects[0]?.key).not.toBe(groups[1]?.projects[0]?.key);
    expect(groups[0]?.machineKey).not.toBe(groups[1]?.machineKey);
  });

  it("keeps the latest name for a duplicate path before sorting the list", () => {
    const groups = deriveExtensionScopeGroups(
      [
        ...projects,
        {
          id: "p4",
          environmentId: environmentId("env-local"),
          cwd: "/repo/alpha",
          name: "Zebra",
          updatedAt: "2026-04-01T00:00:00.000Z",
        },
      ],
      [],
      machines,
    );
    expect(groups[0]?.projects.map((project) => project.label)).toEqual(["Beta", "Zebra"]);
  });

  it("keeps a machine group for a machine with no projects", () => {
    const groups = deriveExtensionScopeGroups([], [], machines);

    expect(groups.map((group) => group.projects.length)).toEqual([0, 0]);
  });

  it("restores a remembered scope and falls back when it stops existing", () => {
    const groups = deriveExtensionScopeGroups(projects, [], machines);

    expect(
      resolveExtensionScope(groups, {
        environmentId: environmentId("env-remote"),
        cwd: "/repo/alpha",
      }),
    ).toEqual({ environmentId: "env-remote", cwd: "/repo/alpha" });
    expect(
      resolveExtensionScope(groups, { environmentId: environmentId("env-remote"), cwd: null }),
    ).toEqual({ environmentId: "env-remote", cwd: null });

    // Project removed from that machine: fall back to this device, all projects.
    expect(
      resolveExtensionScope(groups, {
        environmentId: environmentId("env-local"),
        cwd: "/repo/gone",
      }),
    ).toEqual({ environmentId: "env-local", cwd: null });
    // Machine gone entirely.
    expect(
      resolveExtensionScope(groups, { environmentId: environmentId("env-gone"), cwd: null }),
    ).toEqual({ environmentId: "env-local", cwd: null });
  });

  it("defaults to the primary machine's all-projects view", () => {
    expect(resolveExtensionScope(deriveExtensionScopeGroups(projects, [], machines), null)).toEqual(
      {
        environmentId: "env-local",
        cwd: null,
      },
    );
    expect(resolveExtensionScope(deriveExtensionScopeGroups([], [], []), null)).toBeNull();
  });

  it("derives provider extension capabilities with safe defaults for older servers", () => {
    const legacyCodex = { driver: ProviderDriverKind.make("codex") };
    const legacyClaude = { driver: ProviderDriverKind.make("claudeAgent") };
    const legacyAntigravity = { driver: ProviderDriverKind.make("antigravity") };
    const cursor = {
      driver: ProviderDriverKind.make("cursor"),
      capabilities: {
        plugins: false,
        mcpServers: true,
        apps: false,
        hooks: false,
        skillCreate: true,
      },
    };

    const antigravity = {
      driver: ProviderDriverKind.make("antigravity"),
      capabilities: {
        plugins: true,
        mcpServers: true,
        mcpServerManage: true,
        pluginMarketplaces: false,
        pluginSourceInstall: true,
        apps: false,
        hooks: false,
        skillCreate: true,
      },
    };

    expect(providerSupportsPlugins(legacyCodex)).toBe(true);
    expect(providerSupportsApps(legacyCodex)).toBe(true);
    expect(providerSupportsPluginMarketplaces(legacyCodex)).toBe(true);
    expect(providerSupportsMcpServerManage(legacyCodex)).toBe(false);
    expect(providerSupportsPlugins(legacyClaude)).toBe(true);
    expect(providerSupportsApps(legacyClaude)).toBe(false);
    expect(providerSupportsHooks(legacyClaude)).toBe(true);
    expect(providerSupportsPluginMarketplaces(legacyClaude)).toBe(true);
    expect(providerSupportsPlugins(legacyAntigravity)).toBe(false);
    expect(providerSupportsMcpServers(legacyAntigravity)).toBe(false);
    expect(providerSupportsSkillCreate(legacyAntigravity)).toBe(false);
    expect(providerSupportsMcpServerManage(legacyAntigravity)).toBe(false);
    expect(providerSupportsPluginMarketplaces(legacyAntigravity)).toBe(false);
    expect(providerSupportsPluginSourceInstall(legacyAntigravity)).toBe(false);

    expect(providerSupportsPlugins(antigravity)).toBe(true);
    expect(providerSupportsMcpServers(antigravity)).toBe(true);
    expect(providerSupportsMcpServerManage(antigravity)).toBe(true);
    expect(providerSupportsPluginMarketplaces(antigravity)).toBe(false);
    expect(providerSupportsPluginSourceInstall(antigravity)).toBe(true);

    expect(providerSupportsPlugins(cursor)).toBe(false);
    expect(providerSupportsMcpServers(cursor)).toBe(true);
    expect(providerSupportsSkillCreate(cursor)).toBe(true);

    expect(isExtensionInventoryProviderActive({ status: "ready" })).toBe(true);
    expect(isExtensionInventoryProviderActive({ status: "disabled" })).toBe(false);
    expect(isExtensionInventoryProviderActive({ status: "unsupported" })).toBe(false);
    expect(extensionProviderDriverSortRank("codex")).toBeLessThan(
      extensionProviderDriverSortRank("antigravity"),
    );
    expect(extensionProviderDriverSortRank("antigravity")).toBeLessThan(
      extensionProviderDriverSortRank("cursor"),
    );
  });
});
