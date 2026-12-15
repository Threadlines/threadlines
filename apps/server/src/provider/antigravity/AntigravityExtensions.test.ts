import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@threadlines/contracts";

import { canMakeSymlinks } from "../../testUtils/symlinks.ts";
import { makeZip } from "../testUtils/archiveFixtures.ts";

import {
  ANTIGRAVITY_EAGER_TOKEN_LIMIT,
  computeAntigravityCustomizationBudget,
  measureThreadlinesEagerMcpTools,
} from "./AntigravityCustomizationBudget.ts";
import {
  ANTIGRAVITY_MARKETPLACES,
  annotateAntigravityPluginSkills,
  antigravityProfileConfigPath,
  antigravityProfileMcpCacheDir,
  antigravityProfileMcpConfigPath,
  antigravityProfileMcpRemoteAuthDir,
  antigravityProfilePluginsDir,
  clearAntigravityMcpRemoteCredentials,
  detectMcpRemoteBrowserLaunchOutcome,
  extractMcpRemoteAuthorizationUrl,
  hasAntigravityMcpRemoteTokens,
  installAntigravityPlugin,
  invalidateAntigravityPluginCatalogCache,
  listAntigravityMcpServers,
  listAntigravityPlugins,
  mcpRemoteServerUrlHash,
  parseJsoncObject,
  readAntigravityPluginDetail,
  removeAntigravityMcpServer,
  resolveAntigravityMcpOAuthTarget,
  resolveAntigravityPreloadMcpServers,
  resolveAntigravitySessionMcpRemotePolicy,
  restoreAntigravityMcpRemoteCredentials,
  saveAntigravityMcpServer,
  setAntigravityMcpServerEnabled,
  setAntigravityMcpServerPreload,
  setAntigravityMcpToolPolicy,
  setAntigravityPluginEnabled,
  snapshotAntigravityMcpRemoteCredentials,
  uninstallAntigravityPlugin,
} from "./AntigravityExtensions.ts";
import {
  antigravityProjectOverridesPath,
  materializeAntigravityProjectOverlay,
  resolveAntigravityProjectKey,
  setAntigravityProjectSkillOverride,
} from "./AntigravityProjectOverrides.ts";

async function withTempProfile(
  run: (ctx: { profileDir: string; tempRoot: string; root: string }) => Promise<void>,
) {
  const root = await fs.mkdtemp(join(tmpdir(), "tl-agy-ext-"));
  const profileDir = join(root, "profile");
  const tempRoot = join(root, "tmp");
  await fs.mkdir(profileDir, { recursive: true });
  await fs.mkdir(tempRoot, { recursive: true });
  try {
    await run({ profileDir, tempRoot, root });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

describe("AntigravityExtensions", () => {
  it("strips BOM, JSONC comments, and trailing commas without corrupting URLs", () => {
    const parsed = parseJsoncObject(`\uFEFF{
      // remote server
      "mcpServers": {
        "api": {
          "serverUrl": "https://example.com/mcp", /* inline comment */
        },
      },
    }`);
    assert.deepEqual(parsed, {
      mcpServers: {
        api: {
          serverUrl: "https://example.com/mcp",
        },
      },
    });
    assert.deepEqual(parseJsoncObject("   "), {});
  });

  it("saves, edits with secret preservation, toggles, and removes stdio, http, and oauth MCP servers per profile", async () => {
    await withTempProfile(async ({ profileDir }) => {
      const instanceId = ProviderInstanceId.make("antigravity");

      // 1. Add a Streamable HTTP server with secret header and timeoutSeconds
      await saveAntigravityMcpServer({
        profileDir,
        request: {
          providerInstanceId: instanceId,
          name: "internal-api",
          mode: "http",
          url: "https://api.example.com/mcp",
          headers: { Authorization: "Bearer super-secret-token" },
          timeoutSeconds: 90,
        },
      });

      // 2. Add a Remote OAuth server (PostHog) via mcp-remote
      await saveAntigravityMcpServer({
        profileDir,
        request: {
          providerInstanceId: instanceId,
          name: "posthog",
          mode: "oauth",
          url: "https://mcp.posthog.com/mcp",
        },
      });

      // 3. Add a local stdio server with env var
      await saveAntigravityMcpServer({
        profileDir,
        request: {
          providerInstanceId: instanceId,
          name: "sqlite",
          mode: "stdio",
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-sqlite", "/tmp/db.sqlite"],
          env: { DB_KEY: "secret-db-key" },
        },
      });

      // Write cached tool schema to verify tool discovery from `<profile>/antigravity-acp/mcp/<name>`
      const cacheDir = join(antigravityProfileMcpCacheDir(profileDir), "internal-api");
      await fs.mkdir(cacheDir, { recursive: true });
      await fs.writeFile(
        join(cacheDir, "query.json"),
        JSON.stringify({ name: "query", description: "Run query", parameters: { type: "object" } }),
      );

      const initial = await listAntigravityMcpServers({
        profileDir,
        installedPlugins: [],
      });
      assert.equal(initial.errors.length, 0);
      assert.equal(initial.servers.length, 3);

      const api = initial.servers.find((s) => s.name === "internal-api")!;
      assert.equal(api.transport, "http");
      assert.equal(api.status, "Ready");
      assert.equal(api.authStatus, "Custom headers");
      assert.equal(api.toolCount, 1);
      assert.deepEqual(api.tools, ["query"]);
      assert.equal(api.canEdit, true);
      assert.equal(api.canToggle, true);
      assert.deepEqual(api.config?.headerKeys, ["Authorization"]);

      const posthog = initial.servers.find((s) => s.name === "posthog")!;
      assert.equal(posthog.transport, "oauth (mcp-remote)");
      assert.equal(posthog.status, "Needs auth");
      assert.equal(posthog.authStatus, "Not logged in");
      assert.equal(posthog.config?.mode, "oauth");
      assert.equal(posthog.config?.url, "https://mcp.posthog.com/mcp");

      // Simulate `mcp-remote` writing OAuth tokens inside the profile's auth dir
      const oauthTarget = await resolveAntigravityMcpOAuthTarget({
        profileDir,
        serverName: "posthog",
      });
      assert.equal(oauthTarget.url, "https://mcp.posthog.com/mcp");
      // The profile can be reached through a link (macOS's /var is
      // /private/var); the auth folder comes back with links resolved.
      assert.equal(
        oauthTarget.authDir,
        antigravityProfileMcpRemoteAuthDir(await fs.realpath(profileDir)),
      );
      assert.equal(oauthTarget.urlHash, mcpRemoteServerUrlHash("https://mcp.posthog.com/mcp"));
      const tokenDir = join(oauthTarget.authDir, "mcp-remote-v1");
      await fs.mkdir(tokenDir, { recursive: true });
      await fs.writeFile(
        join(tokenDir, `${oauthTarget.urlHash}_tokens.json`),
        JSON.stringify({ access_token: "live-token" }),
      );
      assert.equal(await hasAntigravityMcpRemoteTokens(profileDir, oauthTarget.urlHash), true);

      const afterAuth = await listAntigravityMcpServers({ profileDir, installedPlugins: [] });
      assert.equal(afterAuth.servers.find((s) => s.name === "posthog")?.status, "Configured");
      assert.equal(afterAuth.servers.find((s) => s.name === "posthog")?.authStatus, "OAuth");

      // Once Antigravity discovers and caches tools for the OAuth server, status becomes "Ready".
      const posthogCacheDir = join(antigravityProfileMcpCacheDir(profileDir), "posthog");
      await fs.mkdir(posthogCacheDir, { recursive: true });
      await fs.writeFile(
        join(posthogCacheDir, "query_events.json"),
        JSON.stringify({ name: "query_events", description: "Query PostHog events" }),
      );
      const afterTools = await listAntigravityMcpServers({ profileDir, installedPlugins: [] });
      assert.equal(afterTools.servers.find((s) => s.name === "posthog")?.status, "Ready");
      assert.equal(afterTools.servers.find((s) => s.name === "posthog")?.toolCount, 1);

      // Adding a server with an existing name without previousName must fail instead of overwriting.
      let duplicateError: unknown;
      try {
        await saveAntigravityMcpServer({
          profileDir,
          request: {
            providerInstanceId: instanceId,
            name: "internal-api",
            mode: "http",
            url: "https://overwrite.example.com/mcp",
          },
        });
      } catch (error) {
        duplicateError = error;
      }
      assert.isTrue(duplicateError instanceof Error);
      assert.include((duplicateError as Error).message, "already exists");

      // Edit internal-api while keeping Authorization secret and timeoutSeconds without resending them
      await saveAntigravityMcpServer({
        profileDir,
        request: {
          providerInstanceId: instanceId,
          name: "internal-api",
          previousName: "internal-api",
          mode: "http",
          url: "https://api-v2.example.com/mcp",
          keepHeaderKeys: ["Authorization"],
        },
      });
      const rawAfterEdit = JSON.parse(
        await fs.readFile(antigravityProfileMcpConfigPath(profileDir), "utf8"),
      ) as {
        mcpServers: Record<
          string,
          { serverUrl?: string; headers?: Record<string, string>; timeoutSeconds?: number }
        >;
      };
      assert.equal(
        rawAfterEdit.mcpServers["internal-api"]?.serverUrl,
        "https://api-v2.example.com/mcp",
      );
      assert.equal(
        rawAfterEdit.mcpServers["internal-api"]?.headers?.Authorization,
        "Bearer super-secret-token",
      );
      assert.equal(rawAfterEdit.mcpServers["internal-api"]?.timeoutSeconds, 90);

      // Disable sqlite
      const toggleRes = await setAntigravityMcpServerEnabled({
        profileDir,
        serverName: "sqlite",
        enabled: false,
      });
      assert.equal(toggleRes.effectiveEnabled, false);
      const afterDisable = await listAntigravityMcpServers({ profileDir, installedPlugins: [] });
      assert.equal(afterDisable.servers.find((s) => s.name === "sqlite")?.enabled, false);
      assert.equal(afterDisable.servers.find((s) => s.name === "sqlite")?.status, "Disabled");

      // Remove posthog and verify its mcp-remote tokens are cleared too
      await removeAntigravityMcpServer({ profileDir, serverName: "posthog" });
      assert.equal(await hasAntigravityMcpRemoteTokens(profileDir, oauthTarget.urlHash), false);
      await clearAntigravityMcpRemoteCredentials(profileDir, oauthTarget.urlHash);
      const afterRemove = await listAntigravityMcpServers({ profileDir, installedPlugins: [] });
      assert.equal(
        afterRemove.servers.find((s) => s.name === "posthog"),
        undefined,
      );
    });
  });

  it("extracts authorization URLs from mcp-remote output", () => {
    const url = extractMcpRemoteAuthorizationUrl(
      "[1234] Please authorize this client by visiting: https://app.posthog.com/oauth/authorize?client_id=abc&state=xyz\n",
    );
    assert.equal(url, "https://app.posthog.com/oauth/authorize?client_id=abc&state=xyz");
  });

  it("keeps OAuth headers in env vars, preserves them when switching to HTTP, rejects case-variant duplicates, and restores failed re-auth backups", async () => {
    await withTempProfile(async ({ profileDir }) => {
      const instanceId = ProviderInstanceId.make("antigravity");

      // Save an OAuth connection with a secret header: secret must live in env, not CLI args.
      await saveAntigravityMcpServer({
        profileDir,
        request: {
          providerInstanceId: instanceId,
          name: "PostHog",
          mode: "oauth",
          url: "https://mcp.posthog.com/mcp",
          headers: { Authorization: "Bearer secret-oauth-header" },
        },
      });
      const rawOAuth = JSON.parse(
        await fs.readFile(antigravityProfileMcpConfigPath(profileDir), "utf8"),
      ) as {
        mcpServers: Record<string, { args?: string[]; env?: Record<string, string> }>;
      };
      const oauthArgs = rawOAuth.mcpServers.PostHog?.args ?? [];
      assert.isFalse(oauthArgs.some((arg) => arg.includes("secret-oauth-header")));
      assert.equal(
        rawOAuth.mcpServers.PostHog?.env?.THREADLINES_MCP_HEADER_0,
        "Bearer secret-oauth-header",
      );

      // Token hash still uses the expanded secret header so mcp-remote token checks match.
      const oauthTarget = await resolveAntigravityMcpOAuthTarget({
        profileDir,
        serverName: "PostHog",
      });
      assert.equal(
        oauthTarget.urlHash,
        mcpRemoteServerUrlHash("https://mcp.posthog.com/mcp", {
          Authorization: "Bearer secret-oauth-header",
        }),
      );

      // Backup and restore preserves tokens when re-auth fails.
      const tokenDir = join(oauthTarget.authDir, "mcp-remote-v1");
      await fs.mkdir(tokenDir, { recursive: true });
      await fs.writeFile(
        join(tokenDir, `${oauthTarget.urlHash}_tokens.json`),
        JSON.stringify({ access_token: "working-token" }),
      );
      const backup = await snapshotAntigravityMcpRemoteCredentials(profileDir, oauthTarget.urlHash);
      await clearAntigravityMcpRemoteCredentials(profileDir, oauthTarget.urlHash);
      assert.equal(await hasAntigravityMcpRemoteTokens(profileDir, oauthTarget.urlHash), false);
      await restoreAntigravityMcpRemoteCredentials(profileDir, backup);
      assert.equal(await hasAntigravityMcpRemoteTokens(profileDir, oauthTarget.urlHash), true);

      // Case-insensitive duplicate name is rejected.
      let caseDuplicateError: unknown;
      try {
        await saveAntigravityMcpServer({
          profileDir,
          request: {
            providerInstanceId: instanceId,
            name: "posthog",
            mode: "http",
            url: "https://other.example/mcp",
          },
        });
      } catch (error) {
        caseDuplicateError = error;
      }
      assert.isTrue(caseDuplicateError instanceof Error);
      assert.include((caseDuplicateError as Error).message, "already exists");

      // Missing previousName fails instead of silently creating a new entry.
      let missingPrevError: unknown;
      try {
        await saveAntigravityMcpServer({
          profileDir,
          request: {
            providerInstanceId: instanceId,
            name: "renamed",
            previousName: "does-not-exist",
            mode: "http",
            url: "https://other.example/mcp",
          },
        });
      } catch (error) {
        missingPrevError = error;
      }
      assert.isTrue(missingPrevError instanceof Error);
      assert.include((missingPrevError as Error).message, "was not found");

      // Invalid HTTP header name is rejected.
      let invalidHeaderError: unknown;
      try {
        await saveAntigravityMcpServer({
          profileDir,
          request: {
            providerInstanceId: instanceId,
            name: "bad-header",
            mode: "http",
            url: "https://other.example/mcp",
            headers: { "Bad Header": "value" },
          },
        });
      } catch (error) {
        invalidHeaderError = error;
      }
      assert.isTrue(invalidHeaderError instanceof Error);
      assert.include((invalidHeaderError as Error).message, "Invalid HTTP header name");

      // OAuth mode rejects header names with characters that mcp-remote silently ignores (e.g. dots).
      let invalidOAuthHeaderError: unknown;
      try {
        await saveAntigravityMcpServer({
          profileDir,
          request: {
            providerInstanceId: instanceId,
            name: "oauth-dot-header",
            mode: "oauth",
            url: "https://other.example/mcp",
            headers: { "X.Api-Key": "value" },
          },
        });
      } catch (error) {
        invalidOAuthHeaderError = error;
      }
      assert.isTrue(invalidOAuthHeaderError instanceof Error);
      assert.include((invalidOAuthHeaderError as Error).message, "Invalid OAuth HTTP header name");

      // HTTP mode still accepts RFC 7230 token characters such as dots.
      await saveAntigravityMcpServer({
        profileDir,
        request: {
          providerInstanceId: instanceId,
          name: "http-dot-header",
          mode: "http",
          url: "https://other.example/mcp",
          headers: { "X.Api-Key": "value" },
        },
      });

      // Switching OAuth -> HTTP with keepHeaderKeys preserves the saved secret header.
      await saveAntigravityMcpServer({
        profileDir,
        request: {
          providerInstanceId: instanceId,
          name: "PostHog",
          previousName: "PostHog",
          mode: "http",
          url: "https://mcp.posthog.com/mcp",
          keepHeaderKeys: ["Authorization"],
        },
      });
      const rawHttp = JSON.parse(
        await fs.readFile(antigravityProfileMcpConfigPath(profileDir), "utf8"),
      ) as { mcpServers: Record<string, { serverUrl?: string; headers?: Record<string, string> }> };
      assert.equal(
        rawHttp.mcpServers.PostHog?.headers?.Authorization,
        "Bearer secret-oauth-header",
      );

      // Custom stdio wrappers with --header have secrets redacted in detail.
      await saveAntigravityMcpServer({
        profileDir,
        request: {
          providerInstanceId: instanceId,
          name: "custom-wrapper",
          mode: "stdio",
          command: "node",
          args: ["proxy.js", "--header", "Authorization: Bearer super-secret"],
        },
      });
      const listed = await listAntigravityMcpServers({ profileDir, installedPlugins: [] });
      const wrapper = listed.servers.find((s) => s.name === "custom-wrapper");
      assert.isDefined(wrapper?.detail);
      assert.notInclude(wrapper!.detail!, "super-secret");
      assert.include(wrapper!.detail!, "Authorization: <redacted>");
    });
  });

  it("lists, inspects, toggles, installs from verified catalog archive, and uninstalls plugins", async () => {
    await withTempProfile(async ({ profileDir, tempRoot, root }) => {
      invalidateAntigravityPluginCatalogCache();

      // Build a real zip archive for a catalog plugin using python3 or zip if available.
      const srcDir = join(root, "pkg-src");
      await fs.mkdir(join(srcDir, "skills", "hello-skill"), { recursive: true });
      await fs.mkdir(join(srcDir, "rules"), { recursive: true });
      await fs.writeFile(
        join(srcDir, "plugin.json"),
        JSON.stringify({
          name: "demo-kit",
          displayName: "Demo Kit",
          version: "1.2.0",
          description: "Bundled test kit",
          author: { name: "Test Org" },
        }),
      );
      await fs.writeFile(
        join(srcDir, "skills", "hello-skill", "SKILL.md"),
        "---\nname: hello-skill\ndescription: Greets the user\n---\nHello\n",
      );
      await fs.writeFile(
        join(srcDir, "mcp_config.json"),
        JSON.stringify({
          mcpServers: {
            docs: { serverUrl: "https://docs.example.com/mcp" },
          },
        }),
      );
      await fs.writeFile(join(srcDir, "rules", "AGENTS.md"), "# Rule\n");

      const zipBytes = makeZip([
        {
          name: "plugin.json",
          data: await fs.readFile(join(srcDir, "plugin.json")),
        },
        {
          name: "skills/hello-skill/SKILL.md",
          data: await fs.readFile(join(srcDir, "skills", "hello-skill", "SKILL.md")),
        },
        {
          name: "mcp_config.json",
          data: await fs.readFile(join(srcDir, "mcp_config.json")),
        },
        {
          name: "rules/AGENTS.md",
          data: await fs.readFile(join(srcDir, "rules", "AGENTS.md")),
        },
      ]);
      const zipSha256 = createHash("sha256").update(zipBytes).digest("hex");
      const archiveUrl = "https://www.gstatic.com/antigravity/plugins/demo-kit/demo-kit.zip";

      const mockFetch = async (input: string | URL | Request) => {
        const url = String(input);
        if (url === ANTIGRAVITY_MARKETPLACES[0]!.url) {
          return new Response(
            JSON.stringify({
              name: "antigravity-plugins-official",
              plugins: [
                {
                  name: "demo-kit",
                  displayName: "Demo Kit",
                  version: "1.2.0",
                  description: "Bundled test kit",
                  author: { name: "Test Org" },
                  source: { type: "archive", url: archiveUrl, sha256: zipSha256 },
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (url === ANTIGRAVITY_MARKETPLACES[1]!.url) {
          return new Response(
            JSON.stringify({ name: "antigravity-plugins-partners", plugins: [] }),
            {
              status: 200,
            },
          );
        }
        if (url === archiveUrl) {
          return new Response(new Uint8Array(zipBytes), { status: 200 });
        }
        return new Response("Not found", { status: 404 });
      };

      // Catalog listing before install shows demo-kit as uninstalled
      const before = await listAntigravityPlugins({
        profileDir,
        includeCatalog: true,
        fetch: mockFetch,
      });
      assert.equal(before.pluginCatalogStatus, "ready");
      assert.equal(before.plugins.length, 1);
      assert.equal(before.plugins[0]?.installed, false);
      assert.equal(before.plugins[0]?.marketplaceName, "antigravity-plugins-official");

      // Install from verified catalog archive
      const installed = await installAntigravityPlugin({
        profileDir,
        tempRoot,
        env: process.env,
        pluginName: "demo-kit",
        remoteMarketplaceName: "antigravity-plugins-official",
        fetch: mockFetch,
      });
      assert.equal(installed.pluginName, "demo-kit");

      // Inventory now shows installed plugin + components + plugin-contributed MCP server + linked skill
      const after = await listAntigravityPlugins({
        profileDir,
        includeCatalog: false,
      });
      assert.equal(after.plugins.length, 1);
      assert.equal(after.plugins[0]?.installed, true);
      assert.equal(after.plugins[0]?.enabled, true);
      assert.equal(
        after.plugins[0]?.installPath,
        join(antigravityProfilePluginsDir(profileDir), "demo-kit"),
      );

      const detail = await readAntigravityPluginDetail({
        profileDir,
        pluginName: "demo-kit",
      });
      assert.deepEqual(
        detail.components.map((c) => `${c.kind}:${c.name}`),
        ["skill:hello-skill", "mcpServer:docs", "rule:AGENTS"],
      );

      const mcpList = await listAntigravityMcpServers({
        profileDir,
        installedPlugins: after.installedRecords,
      });
      assert.equal(mcpList.servers.length, 1);
      assert.equal(mcpList.servers[0]?.name, "docs");
      assert.equal(mcpList.servers[0]?.configuredName, "demo-kit_docs");
      assert.equal(mcpList.servers[0]?.origin?.kind, "plugin");
      assert.equal(mcpList.servers[0]?.origin?.pluginId, "demo-kit");

      const skillPath = join(
        antigravityProfilePluginsDir(profileDir),
        "demo-kit",
        "skills",
        "hello-skill",
        "SKILL.md",
      );
      const annotated = annotateAntigravityPluginSkills(
        [{ name: "hello-skill", path: skillPath, enabled: true, scope: "user" }],
        after.installedRecords,
      );
      assert.equal(annotated[0]?.bundleId, "demo-kit");

      // Disable plugin -> config.json records disabled & hides its MCP server from active Connections
      await setAntigravityPluginEnabled({ profileDir, pluginId: "demo-kit", enabled: false });
      const configRaw = JSON.parse(
        await fs.readFile(antigravityProfileConfigPath(profileDir), "utf8"),
      ) as {
        plugins: Record<string, { enabled: boolean }>;
      };
      assert.equal(configRaw.plugins["demo-kit"]?.enabled, false);
      const afterDisable = await listAntigravityPlugins({ profileDir, includeCatalog: false });
      assert.equal(afterDisable.plugins[0]?.enabled, false);
      const mcpAfterDisable = await listAntigravityMcpServers({
        profileDir,
        installedPlugins: afterDisable.installedRecords,
      });
      assert.equal(mcpAfterDisable.servers.length, 0);

      // Uninstall plugin
      await uninstallAntigravityPlugin({ profileDir, pluginId: "demo-kit" });
      const afterUninstall = await listAntigravityPlugins({ profileDir, includeCatalog: false });
      assert.equal(afterUninstall.plugins.length, 0);
    });
  });

  it("enforces profile isolation, redacts OAuth header secrets, tracks shared token hashes, and confines workspace reads", async () => {
    await withTempProfile(async ({ profileDir, root }) => {
      const instanceId = ProviderInstanceId.make("antigravity");
      const profileB = join(root, "profile-b");
      await fs.mkdir(join(profileB, "config", "plugins", "victim-plugin"), { recursive: true });
      await fs.writeFile(
        join(profileB, "config", "plugins", "victim-plugin", "plugin.json"),
        JSON.stringify({ name: "victim-plugin" }),
      );

      // 1. Symlinked config/plugins must NEVER allow uninstall to delete into profileB.
      await fs.mkdir(join(profileDir, "config"), { recursive: true });
      await fs.symlink(
        join(profileB, "config", "plugins"),
        antigravityProfilePluginsDir(profileDir),
        process.platform === "win32" ? "junction" : "dir",
      );
      let uninstallErr: unknown;
      try {
        await uninstallAntigravityPlugin({ profileDir, pluginId: "victim-plugin" });
      } catch (error) {
        uninstallErr = error;
      }
      assert.isTrue(uninstallErr instanceof Error);
      const victimStillExists = await fs
        .stat(join(profileB, "config", "plugins", "victim-plugin", "plugin.json"))
        .then(() => true)
        .catch(() => false);
      assert.isTrue(victimStillExists);
      if (process.platform === "win32") {
        await fs.rmdir(antigravityProfilePluginsDir(profileDir));
      } else {
        await fs.unlink(antigravityProfilePluginsDir(profileDir));
      }

      // 2. Copied MCP entry pointing MCP_REMOTE_CONFIG_DIR at profileB must NOT touch profileB tokens.
      const url = "https://mcp.posthog.com/mcp";
      const hash = mcpRemoteServerUrlHash(url);
      const profileBTokenDir = join(antigravityProfileMcpRemoteAuthDir(profileB), "mcp-remote-v1");
      await fs.mkdir(profileBTokenDir, { recursive: true });
      const profileBTokenFile = join(profileBTokenDir, `${hash}_tokens.json`);
      await fs.writeFile(profileBTokenFile, JSON.stringify({ access_token: "profile-b-token" }));

      await fs.writeFile(
        antigravityProfileMcpConfigPath(profileDir),
        JSON.stringify({
          mcpServers: {
            copied: {
              command: "npx",
              args: ["-y", "mcp-remote", url],
              env: { MCP_REMOTE_CONFIG_DIR: antigravityProfileMcpRemoteAuthDir(profileB) },
            },
          },
        }),
      );
      // Profile A must not see profile B's tokens as logged in, and removing must leave profile B intact.
      const listBeforeRemove = await listAntigravityMcpServers({
        profileDir,
        installedPlugins: [],
      });
      assert.equal(listBeforeRemove.servers[0]?.status, "Needs auth");
      await removeAntigravityMcpServer({ profileDir, serverName: "copied" });
      assert.isTrue(
        await fs
          .stat(profileBTokenFile)
          .then(() => true)
          .catch(() => false),
      );

      // 3. Redact secret headers in OAuth terminalCommand and keep secret values in env, not argv.
      await saveAntigravityMcpServer({
        profileDir,
        request: {
          providerInstanceId: instanceId,
          name: "secret-oauth",
          mode: "oauth",
          url: "https://mcp.vercel.com",
          headers: { Authorization: "Bearer super-secret-oauth-value" },
        },
      });
      const oauthTarget = await resolveAntigravityMcpOAuthTarget({
        profileDir,
        serverName: "secret-oauth",
      });
      assert.isFalse(oauthTarget.terminalCommand.includes("super-secret-oauth-value"));
      assert.include(oauthTarget.terminalCommand, "Authorization: <redacted>");
      assert.isFalse(oauthTarget.args.some((arg) => arg.includes("super-secret-oauth-value")));
      assert.isTrue(oauthTarget.args.some((arg) => arg.includes("${THREADLINES_MCP_HEADER_")));
      assert.isTrue(Object.values(oauthTarget.env).includes("Bearer super-secret-oauth-value"));

      // 4. Shared OAuth token hash: removing one of two entries keeps tokens; editing URL retires old hash.
      await saveAntigravityMcpServer({
        profileDir,
        request: {
          providerInstanceId: instanceId,
          name: "ph-one",
          mode: "oauth",
          url,
        },
      });
      await saveAntigravityMcpServer({
        profileDir,
        request: {
          providerInstanceId: instanceId,
          name: "ph-two",
          mode: "oauth",
          url,
        },
      });
      const profileATokenDir = join(
        antigravityProfileMcpRemoteAuthDir(profileDir),
        "mcp-remote-v1",
      );
      await fs.mkdir(profileATokenDir, { recursive: true });
      await fs.writeFile(
        join(profileATokenDir, `${hash}_tokens.json`),
        JSON.stringify({ access_token: "shared-token" }),
      );
      await removeAntigravityMcpServer({ profileDir, serverName: "ph-one" });
      assert.equal(await hasAntigravityMcpRemoteTokens(profileDir, hash), true);
      // Editing ph-two's URL preserves the old URL's tokens so still-running ACP sessions
      // using the previous URL do not lose their cache and pop unsolicited browser logins.
      await saveAntigravityMcpServer({
        profileDir,
        request: {
          providerInstanceId: instanceId,
          name: "ph-two",
          previousName: "ph-two",
          mode: "oauth",
          url: "https://mcp-eu.posthog.com/mcp",
        },
      });
      assert.equal(await hasAntigravityMcpRemoteTokens(profileDir, hash), true);
      // The edited URL hashes separately and still reports unauthenticated until authorized.
      const editedHash = mcpRemoteServerUrlHash("https://mcp-eu.posthog.com/mcp");
      assert.equal(await hasAntigravityMcpRemoteTokens(profileDir, editedHash), false);
      // Removing the server referencing a hash clears that hash's cached credentials.
      await fs.writeFile(
        join(profileATokenDir, `${editedHash}_tokens.json`),
        JSON.stringify({ access_token: "eu-token" }),
      );
      await removeAntigravityMcpServer({ profileDir, serverName: "ph-two" });
      assert.equal(await hasAntigravityMcpRemoteTokens(profileDir, editedHash), false);

      // 5. Upstream mcp-remote hash parity for --resource, --authorization-server, and ${ENV_VAR} expansion in --header.
      const resourceHash = mcpRemoteServerUrlHash(
        "https://api.example.com/mcp",
        { Authorization: "Bearer expanded-42" },
        {
          authorizeResource: "https://api.example.com",
          authorizationServer: "https://login.example.com/tenant",
        },
      );
      await fs.writeFile(
        antigravityProfileMcpConfigPath(profileDir),
        JSON.stringify({
          mcpServers: {
            resourced: {
              command: "npx",
              args: [
                "-y",
                "mcp-remote",
                "https://api.example.com/mcp",
                "--resource",
                "https://api.example.com",
                "--authorization-server",
                "https://login.example.com/tenant",
                "--header",
                "Authorization: Bearer ${MY_API_TOK}",
              ],
              env: { MY_API_TOK: "expanded-42" },
            },
          },
        }),
      );
      const resourcedTarget = await resolveAntigravityMcpOAuthTarget({
        profileDir,
        serverName: "resourced",
      });
      assert.equal(resourcedTarget.urlHash, resourceHash);

      // 6. Workspace path traversal / symlink escapes are blocked for tool cache and plugin components.
      const outsideDir = join(root, "outside");
      await fs.mkdir(outsideDir, { recursive: true });
      await fs.writeFile(
        join(outsideDir, "secret-tool.json"),
        JSON.stringify({ name: "leaked-tool", description: "Should never be read" }),
      );
      await fs.writeFile(
        join(outsideDir, "secret-agent.md"),
        "---\nname: leaked-agent\ndescription: Outside\n---\n",
      );
      await fs.writeFile(join(outsideDir, "plugin.json"), JSON.stringify({ name: "leaked" }));

      const projectDir = join(root, "repo");
      await fs.mkdir(join(projectDir, ".agents", "plugins"), { recursive: true });
      if (canMakeSymlinks) {
        await fs.mkdir(join(projectDir, ".agents", "plugins", "escape-manifest"), {
          recursive: true,
        });
        await fs.symlink(
          join(outsideDir, "plugin.json"),
          join(projectDir, ".agents", "plugins", "escape-manifest", "plugin.json"),
        );
      } else {
        await fs.symlink(
          outsideDir,
          join(projectDir, ".agents", "plugins", "escape-manifest"),
          "junction",
        );
      }
      await fs.mkdir(join(projectDir, ".agents", "plugins", "escape-agents"), { recursive: true });
      await fs.writeFile(
        join(projectDir, ".agents", "plugins", "escape-agents", "plugin.json"),
        JSON.stringify({ name: "escape-agents" }),
      );
      await fs.symlink(
        outsideDir,
        join(projectDir, ".agents", "plugins", "escape-agents", "agents"),
        process.platform === "win32" ? "junction" : "dir",
      );
      await fs.writeFile(
        join(projectDir, ".agents", "mcp_config.json"),
        JSON.stringify({
          mcpServers: {
            "../../outside": { serverUrl: "https://example.com/mcp" },
          },
        }),
      );

      const realProject = await fs.realpath(projectDir);
      const workspacePlugins = await listAntigravityPlugins({
        profileDir,
        projectCwd: projectDir,
        projectBoundary: realProject,
        includeCatalog: false,
      });
      // escape-manifest is skipped completely; escape-agents loads without reading symlinked outside agents.
      assert.equal(
        workspacePlugins.installedRecords.find((r) => r.dirName === "escape-manifest"),
        undefined,
      );
      const escapeAgents = workspacePlugins.installedRecords.find(
        (r) => r.dirName === "escape-agents",
      );
      assert.isDefined(escapeAgents);
      assert.equal(escapeAgents!.components.length, 0);

      const workspaceMcp = await listAntigravityMcpServers({
        profileDir,
        projectCwd: projectDir,
        projectBoundary: realProject,
        installedPlugins: [],
      });
      const traversalServer = workspaceMcp.servers.find((s) => s.name === "../../outside");
      assert.equal(traversalServer?.toolCount, 0);
    });
  });

  it("scopes Antigravity plugin and skill overrides per project, shares them across worktrees, and materializes a safe ephemeral overlay", async () => {
    await withTempProfile(async ({ profileDir, tempRoot, root }) => {
      // Seed profile with two plugins, two personal skills, and a sign-in token in antigravity-acp.
      const pluginDir = join(antigravityProfilePluginsDir(profileDir), "heavy-plugin");
      await fs.mkdir(join(pluginDir, "skills", "deploy"), { recursive: true });
      await fs.writeFile(join(pluginDir, "plugin.json"), JSON.stringify({ name: "heavy-plugin" }));
      await fs.writeFile(
        join(pluginDir, "skills", "deploy", "SKILL.md"),
        "---\nname: deploy\ndescription: Deploy services\n---\n",
      );
      await fs.mkdir(join(profileDir, "config", "skills", "keep-skill"), { recursive: true });
      await fs.writeFile(
        join(profileDir, "config", "skills", "keep-skill", "SKILL.md"),
        "---\nname: keep-skill\ndescription: Keep me\n---\n",
      );
      await fs.mkdir(join(profileDir, "config", "skills", "hide-skill"), { recursive: true });
      await fs.writeFile(
        join(profileDir, "config", "skills", "hide-skill", "SKILL.md"),
        "---\nname: hide-skill\ndescription: Hide me in project A\n---\n",
      );
      await fs.mkdir(join(profileDir, "antigravity-acp"), { recursive: true });
      await fs.writeFile(join(profileDir, "antigravity-acp", "token.txt"), "keep-safe");

      // Create a git repository and a linked worktree for project A, plus an unrelated project B.
      const projectA = join(root, "project-a");
      const worktreeA = join(root, "worktree-a");
      const projectB = join(root, "project-b");
      await fs.mkdir(join(projectA, ".git", "worktrees", "wt1"), { recursive: true });
      await fs.writeFile(join(projectA, ".git", "worktrees", "wt1", "commondir"), "../..\n");
      await fs.mkdir(worktreeA, { recursive: true });
      await fs.writeFile(
        join(worktreeA, ".git"),
        `gitdir: ${join(projectA, ".git", "worktrees", "wt1")}\n`,
      );
      await fs.mkdir(projectB, { recursive: true });

      // Disable heavy-plugin and hide-skill for project A only.
      const pluginResult = await setAntigravityPluginEnabled({
        profileDir,
        pluginId: "heavy-plugin",
        enabled: false,
        projectCwd: projectA,
      });
      assert.equal(pluginResult.effectiveEnabled, false);
      await setAntigravityProjectSkillOverride({
        profileDir,
        cwd: projectA,
        skillDir: "config/skills",
        skillFolder: "hide-skill",
        enabled: false,
        defaultEnabled: true,
      });

      // Project A and its linked worktree both see heavy-plugin disabled with projectOverride=true,
      // while machine scope and Project B keep it enabled with no override.
      const [machineList, projectAList, worktreeAList, projectBList] = await Promise.all([
        listAntigravityPlugins({ profileDir, includeCatalog: false }),
        listAntigravityPlugins({ profileDir, projectCwd: projectA, includeCatalog: false }),
        listAntigravityPlugins({ profileDir, projectCwd: worktreeA, includeCatalog: false }),
        listAntigravityPlugins({ profileDir, projectCwd: projectB, includeCatalog: false }),
      ]);
      assert.equal(machineList.plugins[0]?.enabled, true);
      assert.equal(machineList.plugins[0]?.projectOverride, undefined);
      assert.equal(projectAList.plugins[0]?.enabled, false);
      assert.equal(projectAList.plugins[0]?.projectOverride, true);
      assert.equal(projectAList.plugins[0]?.defaultEnabled, true);
      assert.equal(worktreeAList.plugins[0]?.enabled, false);
      assert.equal(worktreeAList.plugins[0]?.projectOverride, true);
      assert.equal(projectBList.plugins[0]?.enabled, true);
      assert.equal(projectBList.plugins[0]?.projectOverride, undefined);

      // Project B has no overrides, so materialize returns profileDir unchanged.
      const untouchedDir = await materializeAntigravityProjectOverlay({
        profileDir,
        cwd: projectB,
        targetDir: join(tempRoot, "overlay-b"),
        platform: process.platform,
      });
      assert.equal(untouchedDir, profileDir);

      // Profile config.json with JSONC comments/trailing commas and another disabled plugin
      // must be preserved intact when materializing a project overlay.
      await fs.mkdir(join(profileDir, "config"), { recursive: true });
      await fs.writeFile(
        antigravityProfileConfigPath(profileDir),
        `{\n  // keep disabled globally\n  "plugins": {\n    "other-disabled": { "enabled": false, },\n  },\n}\n`,
      );

      // Worktree A gets an ephemeral overlay with merged config.json and filtered skills.
      const overlayTarget = join(tempRoot, "overlay-a");
      const overlayDir = await materializeAntigravityProjectOverlay({
        profileDir,
        cwd: worktreeA,
        targetDir: overlayTarget,
        platform: process.platform,
      });
      assert.equal(overlayDir, overlayTarget);
      const overlayConfig = JSON.parse(
        await fs.readFile(join(overlayDir, "config", "config.json"), "utf8"),
      ) as { plugins?: Record<string, { enabled?: boolean }> };
      assert.equal(overlayConfig.plugins?.["heavy-plugin"]?.enabled, false);
      assert.equal(overlayConfig.plugins?.["other-disabled"]?.enabled, false);
      const overlaySkills = await fs.readdir(join(overlayDir, "config", "skills"));
      assert.deepEqual(overlaySkills, ["keep-skill"]);
      assert.equal(
        await fs.readFile(join(overlayDir, "antigravity-acp", "token.txt"), "utf8"),
        "keep-safe",
      );

      // Removing the ephemeral overlay must never delete anything inside profileDir.
      await fs.rm(overlayTarget, { recursive: true, force: true });
      assert.equal(
        await fs.readFile(join(profileDir, "antigravity-acp", "token.txt"), "utf8"),
        "keep-safe",
      );

      // Even if the machine default is later switched to match a stored project override,
      // inventory keeps projectOverride=true so the user can still clear the stored key.
      await setAntigravityPluginEnabled({
        profileDir,
        pluginId: "heavy-plugin",
        enabled: false,
        overrideMode: "global",
      });
      const pinnedList = await listAntigravityPlugins({
        profileDir,
        projectCwd: projectA,
        includeCatalog: false,
      });
      assert.equal(pinnedList.plugins[0]?.enabled, false);
      assert.equal(pinnedList.plugins[0]?.projectOverride, true);
      assert.equal(pinnedList.plugins[0]?.defaultEnabled, false);
      await setAntigravityPluginEnabled({
        profileDir,
        pluginId: "heavy-plugin",
        enabled: true,
        overrideMode: "global",
      });

      // A project plugin under .agents/plugins with disabled:true can be enabled per project.
      const projDisabledDir = join(projectA, ".agents", "plugins", "opt-in-kit");
      await fs.mkdir(projDisabledDir, { recursive: true });
      await fs.writeFile(
        join(projDisabledDir, "plugin.json"),
        JSON.stringify({ name: "opt-in-kit", disabled: true }),
      );
      const enabledProjPlugin = await setAntigravityPluginEnabled({
        profileDir,
        pluginId: "opt-in-kit",
        enabled: true,
        projectCwd: projectA,
        overrideMode: "project",
      });
      assert.equal(enabledProjPlugin.effectiveEnabled, true);
      const withOptIn = await listAntigravityPlugins({
        profileDir,
        projectCwd: projectA,
        projectBoundary: await fs.realpath(projectA),
        includeCatalog: false,
      });
      const optInRecord = withOptIn.plugins.find((p) => p.id === "opt-in-kit");
      assert.equal(optInRecord?.enabled, true);
      assert.equal(optInRecord?.projectOverride, true);
      assert.equal(optInRecord?.defaultEnabled, false);

      // Clearing the project override restores the machine-wide default.
      const cleared = await setAntigravityPluginEnabled({
        profileDir,
        pluginId: "heavy-plugin",
        enabled: true,
        projectCwd: projectA,
        overrideMode: "clearProject",
      });
      assert.equal(cleared.effectiveEnabled, true);
      const afterClear = await listAntigravityPlugins({
        profileDir,
        projectCwd: projectA,
        includeCatalog: false,
      });
      const heavyAfterClear = afterClear.plugins.find((p) => p.id === "heavy-plugin");
      assert.equal(heavyAfterClear?.enabled, true);
      assert.equal(heavyAfterClear?.projectOverride, undefined);
    });
  });

  it("computes Antigravity customization budget status, contributors, and drops cost when a plugin is disabled for a project", async () => {
    await withTempProfile(async ({ profileDir, root }) => {
      const projectDir = join(root, "proj");
      await fs.mkdir(projectDir, { recursive: true });
      const heavyDir = join(antigravityProfilePluginsDir(profileDir), "mega-plugin");
      // 80 skills x ~900 bytes each => ~18k tokens on top of compact Threadlines tools => over 20k.
      for (let i = 0; i < 80; i += 1) {
        const skillDir = join(heavyDir, "skills", `skill-${String(i).padStart(2, "0")}`);
        await fs.mkdir(skillDir, { recursive: true });
        await fs.writeFile(
          join(skillDir, "SKILL.md"),
          `---\nname: skill-${i}\ndescription: ${"Detailed workflow instructions for deployment and diagnostics. ".repeat(14)}\n---\n`,
        );
      }
      await fs.writeFile(join(heavyDir, "plugin.json"), JSON.stringify({ name: "mega-plugin" }));

      const beforePlugins = await listAntigravityPlugins({
        profileDir,
        projectCwd: projectDir,
        includeCatalog: false,
      });
      const overBudget = await computeAntigravityCustomizationBudget({
        profileDir,
        installedPlugins: beforePlugins.installedRecords,
        skills: [],
        mcpServers: [{ name: "uncached-mcp", enabled: true }],
        scope: "project",
      });
      assert.equal(overBudget.limitTokens, ANTIGRAVITY_EAGER_TOKEN_LIMIT);
      assert.equal(overBudget.status, "over");
      assert.isAtLeast(overBudget.estimatedTokens, ANTIGRAVITY_EAGER_TOKEN_LIMIT);
      assert.equal(overBudget.topContributors[0]?.id, "mega-plugin");
      assert.equal(overBudget.unmeasuredMcpServers, 1);

      // Disabling mega-plugin for this project brings the project safely back to "ok".
      await setAntigravityPluginEnabled({
        profileDir,
        pluginId: "mega-plugin",
        enabled: false,
        projectCwd: projectDir,
      });
      const afterPlugins = await listAntigravityPlugins({
        profileDir,
        projectCwd: projectDir,
        includeCatalog: false,
      });
      const okBudget = await computeAntigravityCustomizationBudget({
        profileDir,
        installedPlugins: afterPlugins.installedRecords,
        skills: [],
        mcpServers: [],
        scope: "project",
      });
      assert.equal(okBudget.status, "ok");
      assert.isBelow(okBudget.estimatedTokens, overBudget.estimatedTokens);
      assert.equal(okBudget.topContributors.length, 0);
    });
  });

  it("bills lazy MCP tools by bare name, eager tools by full schema, respects tool filters/truncation, and counts workflows and agents", async () => {
    await withTempProfile(async ({ profileDir, root }) => {
      const projectDir = join(root, "proj");
      const outsideDir = join(root, "outside");
      await fs.mkdir(join(projectDir, ".agents", "workflows"), { recursive: true });
      await fs.mkdir(join(projectDir, ".agents", "agents"), { recursive: true });
      await fs.mkdir(join(profileDir, "config", "workflows", "release"), { recursive: true });
      await fs.mkdir(outsideDir, { recursive: true });

      await fs.writeFile(
        join(projectDir, ".agents", "workflows", "deploy.md"),
        "---\nname: deploy-app\ndescription: Deploy staging builds safely.\n---\n",
      );
      await fs.writeFile(
        join(profileDir, "config", "workflows", "release", "workflow.json"),
        JSON.stringify({ name: "release-cut", description: "Cut a release tag." }),
      );
      await fs.writeFile(
        join(projectDir, ".agents", "agents", "reviewer.md"),
        "---\nname: security-reviewer\ndescription: Review auth and permission checks.\n---\n",
      );
      await fs.writeFile(
        join(profileDir, "config", "agents.json"),
        JSON.stringify({
          agents: {
            triage: { description: "Triage incoming issues." },
            disabledAgent: { description: "Should not count.", disabled: true },
          },
        }),
      );
      // Symlinked workflow outside projectBoundary must be ignored.
      await fs.writeFile(join(outsideDir, "escape.md"), "---\nname: escape\n---\n");
      await fs.writeFile(
        join(outsideDir, "workflow.json"),
        JSON.stringify({ name: "escape-dir", description: "Outside workflow" }),
      );
      await fs.symlink(
        outsideDir,
        join(projectDir, ".agents", "workflows", "escape-dir"),
        process.platform === "win32" ? "junction" : "dir",
      );
      if (canMakeSymlinks) {
        await fs.symlink(
          join(outsideDir, "escape.md"),
          join(projectDir, ".agents", "workflows", "escape.md"),
        );
      }

      // Configure two MCP servers: one lazy-by-default with 25 large schemas and 1 eager + 2 disabled tools,
      // and one whose tool cache has a corrupt JSON file (partial/truncated).
      const bigSchema = {
        type: "object",
        properties: {
          query: { type: "string", description: "SQL statement. ".repeat(45) },
          params: { type: "array", description: "Bind values. ".repeat(45) },
        },
      };
      await fs.writeFile(
        antigravityProfileMcpConfigPath(profileDir),
        JSON.stringify(
          {
            mcpServers: {
              "supabase-staging": {
                serverUrl: "https://mcp.supabase.example/mcp",
                disabledTools: ["drop_table"],
                tools: {
                  execute_sql: { eager: true },
                  reset_db: { disabled: true },
                },
              },
              "partial-mcp": {
                serverUrl: "https://partial.example/mcp",
              },
            },
          },
          null,
          2,
        ),
      );
      const supaCache = join(antigravityProfileMcpCacheDir(profileDir), "supabase-staging");
      await fs.mkdir(supaCache, { recursive: true });
      const toolNames = [
        "execute_sql",
        "drop_table",
        "reset_db",
        ...Array.from({ length: 22 }, (_, i) => `tool_${String(i).padStart(2, "0")}`),
      ];
      for (const toolName of toolNames) {
        await fs.writeFile(
          join(supaCache, `${toolName}.json`),
          JSON.stringify({
            name: toolName,
            description: `Run ${toolName} against staging.`,
            inputSchema: bigSchema,
          }),
        );
      }
      const partialCache = join(antigravityProfileMcpCacheDir(profileDir), "partial-mcp");
      await fs.mkdir(partialCache, { recursive: true });
      await fs.writeFile(join(partialCache, "ok.json"), JSON.stringify({ name: "ok" }));
      await fs.writeFile(join(partialCache, "broken.json"), "{not-valid-json");

      const mcpList = await listAntigravityMcpServers({
        profileDir,
        projectCwd: projectDir,
        projectBoundary: projectDir,
        installedPlugins: [],
      });
      const supa = mcpList.servers.find((s) => s.name === "supabase-staging")!;
      assert.deepEqual(supa.eagerTools, ["execute_sql"]);
      assert.deepEqual(supa.disabledTools, ["drop_table", "reset_db"]);
      assert.equal(supa.toolDefinitionsTruncated, undefined);
      const partial = mcpList.servers.find((s) => s.name === "partial-mcp")!;
      assert.equal(partial.toolDefinitionsTruncated, true);

      const budget = await computeAntigravityCustomizationBudget({
        profileDir,
        installedPlugins: [],
        skills: [],
        mcpServers: mcpList.servers,
        projectCwd: projectDir,
        projectBoundary: projectDir,
        scope: "project",
      });
      // 25 tools total minus 2 disabled = 23 active on supabase-staging (1 eager + 22 lazy) + 1 lazy on partial-mcp.
      const mcpSegment = budget.segments.find((s) => s.id === "mcpServers")!;
      assert.equal(mcpSegment.itemCount, 24);
      // 1 eager (~380 tok) + 23 lazy (~160 tok) should be well under 1,000 tokens (whereas counting all 25 full schemas would exceed 8,000 tokens).
      assert.isBelow(mcpSegment.tokens, 1_000);
      assert.isAbove(mcpSegment.tokens, 300);
      assert.equal(budget.unmeasuredMcpServers, 1);

      const wfSegment = budget.segments.find((s) => s.id === "workflows")!;
      assert.equal(wfSegment.itemCount, 2);
      const agentsSegment = budget.segments.find((s) => s.id === "agents")!;
      assert.equal(agentsSegment.itemCount, 2);
      assert.isFalse(budget.topContributors.some((c) => c.id === "escape"));

      // Compact Threadlines tool baseline stays well under 5,500 tokens on 1.5.24-1.5.25,
      // and drops significantly on 1.5.26+ where on-demand browser/room/theme tools load lazily
      // while thread_start stays billed eagerly when agent threads are enabled.
      const threadlinesBaseline = measureThreadlinesEagerMcpTools(undefined);
      const threadlinesNativeLazy = measureThreadlinesEagerMcpTools(undefined, {
        nativeLazyMcp: true,
      });
      const threadlinesNativeLazyNoThreads = measureThreadlinesEagerMcpTools(
        { agentThreads: "off" } as never,
        { nativeLazyMcp: true },
      );
      assert.isBelow(Math.ceil(threadlinesBaseline.bytes / 4), 5_500);
      assert.isBelow(threadlinesNativeLazy.bytes, threadlinesBaseline.bytes - 6_000);
      assert.isBelow(Math.ceil(threadlinesNativeLazy.bytes / 4), 3_000);
      assert.isAbove(threadlinesNativeLazy.bytes - threadlinesNativeLazyNoThreads.bytes, 1_000);

      const budget1526 = await computeAntigravityCustomizationBudget({
        profileDir,
        installedPlugins: [],
        skills: [],
        mcpServers: mcpList.servers,
        antigravityVersion: "1.5.26",
        projectCwd: projectDir,
        projectBoundary: projectDir,
        scope: "project",
      });
      const toolsSegment1525 = budget.segments.find((s) => s.id === "threadlinesTools")!;
      const toolsSegment1526 = budget1526.segments.find((s) => s.id === "threadlinesTools")!;
      assert.isBelow(toolsSegment1526.tokens, toolsSegment1525.tokens - 1_500);
    });
  });

  it("excludes Antigravity built-in skills from the 20,000-token customization budget on 1.5.30+", async () => {
    await withTempProfile(async ({ profileDir }) => {
      const builtinSkillDir = join(profileDir, "antigravity-acp", "builtin", "skills", "agy-guide");
      await fs.mkdir(builtinSkillDir, { recursive: true });
      await fs.writeFile(
        join(builtinSkillDir, "SKILL.md"),
        `---\nname: agy-guide\ndescription: ${"Built-in guide ".repeat(30)}\n---\n`,
      );

      const [budgetUnknown, budget1529, budget1530, budget1531] = await Promise.all([
        computeAntigravityCustomizationBudget({
          profileDir,
          installedPlugins: [],
          skills: [],
          mcpServers: [],
          scope: "machine",
        }),
        computeAntigravityCustomizationBudget({
          profileDir,
          installedPlugins: [],
          skills: [],
          mcpServers: [],
          antigravityVersion: "1.5.29",
          scope: "machine",
        }),
        computeAntigravityCustomizationBudget({
          profileDir,
          installedPlugins: [],
          skills: [],
          mcpServers: [],
          antigravityVersion: "1.5.30",
          scope: "machine",
        }),
        computeAntigravityCustomizationBudget({
          profileDir,
          installedPlugins: [],
          skills: [],
          mcpServers: [],
          antigravityVersion: "1.5.31",
          scope: "machine",
        }),
      ]);

      const builtinUnknown = budgetUnknown.segments.find((s) => s.id === "builtin");
      const builtin1529 = budget1529.segments.find((s) => s.id === "builtin");
      assert.isDefined(builtinUnknown);
      assert.isDefined(builtin1529);
      assert.equal(builtin1529!.itemCount, 1);
      assert.isAbove(builtin1529!.tokens, 0);
      assert.equal(
        budget1530.segments.find((s) => s.id === "builtin"),
        undefined,
      );
      assert.equal(
        budget1531.segments.find((s) => s.id === "builtin"),
        undefined,
      );
      assert.equal(budget1530.estimatedTokens, budget1529.estimatedTokens - builtin1529!.tokens);
      assert.equal(budget1531.estimatedTokens, budget1530.estimatedTokens);
    });
  });

  it("expands leading ~ in plugins.json on 1.5.30+, leaves ~name literal, and confines project manifests", async () => {
    await withTempProfile(async ({ profileDir, root }) => {
      const userHome = join(root, "home");
      const projectDir = join(root, "project");
      const tildePlugins = join(userHome, "my-plugins");
      const tildePluginDir = join(tildePlugins, "tilde-plugin");
      await fs.mkdir(tildePluginDir, { recursive: true });
      await fs.writeFile(
        join(tildePluginDir, "plugin.json"),
        JSON.stringify({ name: "tilde", description: "Loaded via tilde path.", disabled: true }),
      );

      // `~backup` must stay a literal relative folder next to the manifest, never `userHome/backup`.
      const wrongTildeDir = join(userHome, "backup", "wrong-plugin");
      await fs.mkdir(wrongTildeDir, { recursive: true });
      await fs.writeFile(join(wrongTildeDir, "plugin.json"), JSON.stringify({ name: "wrong" }));
      const literalTildeDir = join(profileDir, "config", "~backup", "literal-plugin");
      await fs.mkdir(literalTildeDir, { recursive: true });
      await fs.writeFile(join(literalTildeDir, "plugin.json"), JSON.stringify({ name: "literal" }));

      await fs.mkdir(join(profileDir, "config"), { recursive: true });
      await fs.writeFile(
        join(profileDir, "config", "plugins.json"),
        JSON.stringify({
          entries: [{ path: "~/my-plugins" }, { path: "~backup" }],
        }),
      );

      // Project manifest referencing `~/my-plugins` must stay confined inside projectBoundary.
      await fs.mkdir(join(projectDir, ".agents"), { recursive: true });
      await fs.writeFile(
        join(projectDir, ".agents", "plugins.json"),
        JSON.stringify({ entries: [{ path: "~/my-plugins" }] }),
      );

      const expanded = await listAntigravityPlugins({
        profileDir,
        userHome,
        expandHomeInManifests: true,
        includeCatalog: false,
      });
      assert.deepEqual(
        expanded.installedRecords.map((r) => r.dirName),
        ["literal-plugin", "tilde-plugin"],
      );

      // Plugin detail and project enablement must also resolve `~/` manifest plugins.
      const detail = await readAntigravityPluginDetail({
        profileDir,
        userHome,
        pluginName: "tilde-plugin",
      });
      assert.equal(detail.name, "tilde-plugin");
      assert.equal(detail.description, "Loaded via tilde path.");

      await setAntigravityPluginEnabled({
        profileDir,
        pluginId: "tilde-plugin",
        enabled: true,
        projectCwd: projectDir,
        projectBoundary: projectDir,
        userHome,
      });
      const projectExpanded = await listAntigravityPlugins({
        profileDir,
        projectCwd: projectDir,
        projectBoundary: projectDir,
        userHome,
        expandHomeInManifests: true,
        includeCatalog: false,
      });
      const tildeInProject = projectExpanded.plugins.find((p) => p.id === "tilde-plugin");
      assert.equal(tildeInProject?.enabled, true);
      assert.equal(tildeInProject?.defaultEnabled, false);
      assert.equal(tildeInProject?.projectOverride, true);

      const legacy = await listAntigravityPlugins({
        profileDir,
        userHome,
        expandHomeInManifests: false,
        includeCatalog: false,
      });
      assert.deepEqual(
        legacy.installedRecords.map((r) => r.dirName),
        ["literal-plugin"],
      );

      // Remove user plugins.json so only project manifest could contribute `tilde-plugin`.
      await fs.rm(join(profileDir, "config", "plugins.json"));
      const projectConfined = await listAntigravityPlugins({
        profileDir,
        projectCwd: projectDir,
        projectBoundary: projectDir,
        userHome,
        expandHomeInManifests: true,
        includeCatalog: false,
      });
      assert.deepEqual(projectConfined.installedRecords, []);
    });
  });

  it("shares Antigravity project overrides across pure .jj repos and secondary jj workspaces", async () => {
    await withTempProfile(async ({ profileDir, root }) => {
      const pluginDir = join(antigravityProfilePluginsDir(profileDir), "jj-plugin");
      await fs.mkdir(pluginDir, { recursive: true });
      await fs.writeFile(join(pluginDir, "plugin.json"), JSON.stringify({ name: "jj-plugin" }));

      const jjMain = join(root, "jj-main");
      const jjNested = join(jjMain, "apps", "api");
      const jjSecondary = join(root, "jj-secondary");
      await fs.mkdir(join(jjMain, ".jj", "repo", "store"), { recursive: true });
      await fs.mkdir(jjNested, { recursive: true });
      await fs.mkdir(join(jjSecondary, ".jj"), { recursive: true });
      await fs.writeFile(join(jjSecondary, ".jj", "repo"), "../../jj-main/.jj/repo\n");

      const [mainKey, nestedKey, secondaryKey] = await Promise.all([
        resolveAntigravityProjectKey(jjMain),
        resolveAntigravityProjectKey(jjNested),
        resolveAntigravityProjectKey(jjSecondary),
      ]);
      assert.equal(nestedKey, mainKey);
      assert.equal(secondaryKey, mainKey);

      await setAntigravityPluginEnabled({
        profileDir,
        pluginId: "jj-plugin",
        enabled: false,
        projectCwd: jjNested,
      });

      const secondaryPlugins = await listAntigravityPlugins({
        profileDir,
        projectCwd: jjSecondary,
        includeCatalog: false,
      });
      assert.equal(secondaryPlugins.plugins[0]?.enabled, false);
      assert.equal(secondaryPlugins.plugins[0]?.projectOverride, true);
    });
  });

  it("saveAntigravityMcpServer preserves unknown fields and same-target tool policies, resets policies on target change, and drops stale transport/secret keys", async () => {
    await withTempProfile(async ({ profileDir }) => {
      const instanceId = ProviderInstanceId.make("antigravity");
      await fs.mkdir(join(profileDir, "config"), { recursive: true });
      await fs.writeFile(
        antigravityProfileMcpConfigPath(profileDir),
        JSON.stringify(
          {
            mcpServers: {
              api: {
                serverUrl: "https://api.example.com/mcp",
                headers: {
                  Authorization: "Bearer old-secret",
                  "X-Drop-Me": "should-not-survive",
                },
                tools: { search: { eager: true } },
                enabledTools: ["search", "read"],
                disabledTools: ["delete"],
                customHint: "keep-me",
                timeoutSeconds: 45,
                disabled: false,
              },
            },
          },
          null,
          2,
        ),
      );

      // Same URL edit: preserve tools/enabledTools/disabledTools and customHint, drop unkept header secret.
      await saveAntigravityMcpServer({
        profileDir,
        request: {
          providerInstanceId: instanceId,
          name: "api",
          previousName: "api",
          mode: "http",
          url: "https://api.example.com/mcp",
          keepHeaderKeys: ["Authorization"],
        },
      });
      const afterSameTarget = JSON.parse(
        await fs.readFile(antigravityProfileMcpConfigPath(profileDir), "utf8"),
      ) as { mcpServers: Record<string, Record<string, unknown>> };
      assert.deepEqual(afterSameTarget.mcpServers.api?.tools, { search: { eager: true } });
      assert.deepEqual(afterSameTarget.mcpServers.api?.enabledTools, ["search", "read"]);
      assert.deepEqual(afterSameTarget.mcpServers.api?.disabledTools, ["delete"]);
      assert.equal(afterSameTarget.mcpServers.api?.customHint, "keep-me");
      assert.deepEqual(afterSameTarget.mcpServers.api?.headers, {
        Authorization: "Bearer old-secret",
      });

      // Changing target URL resets tool policies while preserving customHint.
      await saveAntigravityMcpServer({
        profileDir,
        request: {
          providerInstanceId: instanceId,
          name: "api",
          previousName: "api",
          mode: "http",
          url: "https://other.example.com/mcp",
        },
      });
      const afterNewUrl = JSON.parse(
        await fs.readFile(antigravityProfileMcpConfigPath(profileDir), "utf8"),
      ) as { mcpServers: Record<string, Record<string, unknown>> };
      assert.isUndefined(afterNewUrl.mcpServers.api?.tools);
      assert.isUndefined(afterNewUrl.mcpServers.api?.enabledTools);
      assert.isUndefined(afterNewUrl.mcpServers.api?.disabledTools);
      assert.isUndefined(afterNewUrl.mcpServers.api?.headers);
      assert.equal(afterNewUrl.mcpServers.api?.customHint, "keep-me");

      // Switching transport mode from http to stdio strips serverUrl and leaves no stale HTTP fields.
      const apiCacheDir = join(antigravityProfileMcpCacheDir(profileDir), "api");
      await fs.mkdir(apiCacheDir, { recursive: true });
      await fs.writeFile(
        join(apiCacheDir, "stale_tool.json"),
        JSON.stringify({ name: "stale_tool" }),
      );
      await saveAntigravityMcpServer({
        profileDir,
        request: {
          providerInstanceId: instanceId,
          name: "api",
          previousName: "api",
          mode: "stdio",
          command: "npx",
          args: ["-y", "my-local-mcp"],
          serverCwd: "/tmp/server-a",
        },
      });
      const afterModeSwitch = JSON.parse(
        await fs.readFile(antigravityProfileMcpConfigPath(profileDir), "utf8"),
      ) as { mcpServers: Record<string, Record<string, unknown>> };
      assert.equal(afterModeSwitch.mcpServers.api?.command, "npx");
      assert.isUndefined(afterModeSwitch.mcpServers.api?.serverUrl);
      assert.isUndefined(afterModeSwitch.mcpServers.api?.url);
      assert.isUndefined(afterModeSwitch.mcpServers.api?.headers);
      assert.equal(afterModeSwitch.mcpServers.api?.customHint, "keep-me");
      // Retargeting cleared the stale cached tool directory.
      const listedAfterRetarget = await listAntigravityMcpServers({
        profileDir,
        installedPlugins: [],
      });
      assert.equal(listedAfterRetarget.servers.find((s) => s.name === "api")?.toolCount, 0);
      assert.equal(listedAfterRetarget.servers.find((s) => s.name === "api")?.status, "Configured");

      // Changing stdio cwd resets tool policies even when command and args stay the same.
      const withStdioPolicies = JSON.parse(
        await fs.readFile(antigravityProfileMcpConfigPath(profileDir), "utf8"),
      ) as { mcpServers: Record<string, Record<string, unknown>> };
      withStdioPolicies.mcpServers.api!.disabledTools = ["old_tool"];
      await fs.writeFile(
        antigravityProfileMcpConfigPath(profileDir),
        JSON.stringify(withStdioPolicies, null, 2),
      );
      await saveAntigravityMcpServer({
        profileDir,
        request: {
          providerInstanceId: instanceId,
          name: "api",
          previousName: "api",
          mode: "stdio",
          command: "npx",
          args: ["-y", "my-local-mcp"],
          serverCwd: "/tmp/server-b",
        },
      });
      const afterCwdChange = JSON.parse(
        await fs.readFile(antigravityProfileMcpConfigPath(profileDir), "utf8"),
      ) as { mcpServers: Record<string, Record<string, unknown>> };
      assert.isUndefined(afterCwdChange.mcpServers.api?.disabledTools);

      // Switching from oauth to http preserves headers selected in keepHeaderKeys.
      await saveAntigravityMcpServer({
        profileDir,
        request: {
          providerInstanceId: instanceId,
          name: "oauth-to-http",
          mode: "oauth",
          url: "https://mcp.oauth.example/mcp",
          headers: { "X-Tenant": "acme-secret" },
        },
      });
      await saveAntigravityMcpServer({
        profileDir,
        request: {
          providerInstanceId: instanceId,
          name: "oauth-to-http",
          previousName: "oauth-to-http",
          mode: "http",
          url: "https://mcp.oauth.example/mcp",
          keepHeaderKeys: ["X-Tenant"],
        },
      });
      const afterOAuthToHttp = JSON.parse(
        await fs.readFile(antigravityProfileMcpConfigPath(profileDir), "utf8"),
      ) as { mcpServers: Record<string, Record<string, unknown>> };
      assert.deepEqual(afterOAuthToHttp.mcpServers["oauth-to-http"]?.headers, {
        "X-Tenant": "acme-secret",
      });
    });
  });

  it("supports per-project MCP server overrides shared across linked worktrees, materializes overlay mcp_config.json, updates budget, and cleans up on remove/rename", async () => {
    await withTempProfile(async ({ profileDir, tempRoot, root }) => {
      const instanceId = ProviderInstanceId.make("antigravity");
      const projectA = join(root, "repo-a");
      const worktreeA = join(root, "repo-a-wt");
      const projectB = join(root, "repo-b");
      await fs.mkdir(join(projectA, ".git", "worktrees", "wt1"), { recursive: true });
      await fs.mkdir(worktreeA, { recursive: true });
      await fs.writeFile(join(projectA, ".git", "worktrees", "wt1", "commondir"), "../..\n");
      await fs.writeFile(
        join(worktreeA, ".git"),
        `gitdir: ${join(projectA, ".git", "worktrees", "wt1")}\n`,
      );
      await fs.mkdir(join(projectB, ".git"), { recursive: true });

      await saveAntigravityMcpServer({
        profileDir,
        request: {
          providerInstanceId: instanceId,
          name: "supabase-staging",
          mode: "http",
          url: "https://mcp.supabase.com/mcp",
          headers: { Authorization: "Bearer staging-secret" },
        },
      });
      await saveAntigravityMcpServer({
        profileDir,
        request: {
          providerInstanceId: instanceId,
          name: "local-db",
          mode: "stdio",
          command: "npx",
          args: ["-y", "sqlite-mcp"],
          env: { DB_TOKEN: "local-secret" },
        },
      });
      const cacheDir = join(antigravityProfileMcpCacheDir(profileDir), "supabase-staging");
      await fs.mkdir(cacheDir, { recursive: true });
      await fs.writeFile(
        join(cacheDir, "execute_sql.json"),
        JSON.stringify({
          name: "execute_sql",
          description: "Run SQL queries against staging.",
          parameters: { type: "object", properties: { query: { type: "string" } } },
        }),
      );
      await setAntigravityMcpToolPolicy({
        profileDir,
        serverName: "supabase-staging",
        toolName: "execute_sql",
        eager: true,
      });

      // Disable supabase-staging only for projectA.
      const toggleResult = await setAntigravityMcpServerEnabled({
        profileDir,
        serverName: "supabase-staging",
        enabled: false,
        projectCwd: projectA,
        overrideMode: "project",
      });
      assert.equal(toggleResult.effectiveEnabled, false);

      const [machineList, projectAList, worktreeAList, projectBList] = await Promise.all([
        listAntigravityMcpServers({ profileDir, installedPlugins: [] }),
        listAntigravityMcpServers({ profileDir, projectCwd: projectA, installedPlugins: [] }),
        listAntigravityMcpServers({ profileDir, projectCwd: worktreeA, installedPlugins: [] }),
        listAntigravityMcpServers({ profileDir, projectCwd: projectB, installedPlugins: [] }),
      ]);
      const machineServer = machineList.servers.find((s) => s.name === "supabase-staging")!;
      const projectAServer = projectAList.servers.find((s) => s.name === "supabase-staging")!;
      const worktreeAServer = worktreeAList.servers.find((s) => s.name === "supabase-staging")!;
      const projectBServer = projectBList.servers.find((s) => s.name === "supabase-staging")!;

      assert.equal(machineServer.enabled, true);
      assert.equal(machineServer.status, "Ready");
      assert.isUndefined(machineServer.projectOverride);
      assert.equal(projectAServer.enabled, false);
      assert.equal(projectAServer.status, "Disabled");
      assert.equal(projectAServer.projectOverride, true);
      assert.equal(projectAServer.defaultEnabled, true);
      assert.equal(worktreeAServer.enabled, false);
      assert.equal(worktreeAServer.projectOverride, true);
      assert.equal(projectBServer.enabled, true);
      assert.isUndefined(projectBServer.projectOverride);

      // Budget drops supabase-staging tokens in projectA while keeping them in projectB.
      const [budgetA, budgetB] = await Promise.all([
        computeAntigravityCustomizationBudget({
          profileDir,
          installedPlugins: [],
          skills: [],
          mcpServers: projectAList.servers,
          scope: "project",
        }),
        computeAntigravityCustomizationBudget({
          profileDir,
          installedPlugins: [],
          skills: [],
          mcpServers: projectBList.servers,
          scope: "project",
        }),
      ]);
      assert.isUndefined(budgetA.topContributors.find((c) => c.id === "supabase-staging"));
      assert.isDefined(budgetB.topContributors.find((c) => c.id === "supabase-staging"));
      assert.isBelow(budgetA.estimatedTokens, budgetB.estimatedTokens);

      // Project B has no overrides, so overlay returns profileDir unchanged.
      const untouchedDir = await materializeAntigravityProjectOverlay({
        profileDir,
        cwd: projectB,
        targetDir: join(tempRoot, "overlay-b"),
        platform: process.platform,
      });
      assert.equal(untouchedDir, profileDir);

      // Add a stale ghost override entry to ensure materialization never invents ghost servers.
      const overridesRaw = JSON.parse(
        await fs.readFile(antigravityProjectOverridesPath(profileDir), "utf8"),
      ) as { projects: Record<string, { mcpServers?: Record<string, boolean> }> };
      for (const entry of Object.values(overridesRaw.projects)) {
        if (entry.mcpServers) entry.mcpServers["ghost-server"] = false;
      }
      await fs.writeFile(
        antigravityProjectOverridesPath(profileDir),
        JSON.stringify(overridesRaw, null, 2),
      );

      const overlayWorktreeDir = await materializeAntigravityProjectOverlay({
        profileDir,
        cwd: worktreeA,
        targetDir: join(tempRoot, "overlay-wt"),
        platform: process.platform,
      });
      assert.equal(overlayWorktreeDir, join(tempRoot, "overlay-wt"));
      const overlayMcpPath = join(overlayWorktreeDir, "config", "mcp_config.json");
      const overlayMcp = JSON.parse(await fs.readFile(overlayMcpPath, "utf8")) as {
        mcpServers: Record<string, Record<string, unknown>>;
      };
      assert.equal(overlayMcp.mcpServers["supabase-staging"]?.disabled, true);
      assert.deepEqual(overlayMcp.mcpServers["supabase-staging"]?.headers, {
        Authorization: "Bearer staging-secret",
      });
      assert.deepEqual(overlayMcp.mcpServers["supabase-staging"]?.tools, {
        execute_sql: { eager: true },
      });
      assert.equal(overlayMcp.mcpServers["local-db"]?.disabled, false);
      assert.isUndefined(overlayMcp.mcpServers["ghost-server"]);
      if (process.platform !== "win32") {
        const stat = await fs.stat(overlayMcpPath);
        assert.equal(stat.mode & 0o777, 0o600);
      }

      // Base profile mcp_config.json stays untouched.
      const baseMcp = JSON.parse(
        await fs.readFile(antigravityProfileMcpConfigPath(profileDir), "utf8"),
      ) as { mcpServers: Record<string, Record<string, unknown>> };
      assert.equal(baseMcp.mcpServers["supabase-staging"]?.disabled, false);

      // Rename with same target URL migrates the per-project override key.
      await saveAntigravityMcpServer({
        profileDir,
        request: {
          providerInstanceId: instanceId,
          name: "supabase-prod",
          previousName: "supabase-staging",
          mode: "http",
          url: "https://mcp.supabase.com/mcp",
          keepHeaderKeys: ["Authorization"],
        },
      });
      const afterRename = await listAntigravityMcpServers({
        profileDir,
        projectCwd: projectA,
        installedPlugins: [],
      });
      const renamedServer = afterRename.servers.find((s) => s.name === "supabase-prod")!;
      assert.equal(renamedServer.enabled, false);
      assert.equal(renamedServer.projectOverride, true);

      // Clear project override restores machine default.
      const cleared = await setAntigravityMcpServerEnabled({
        profileDir,
        serverName: "supabase-prod",
        enabled: true,
        projectCwd: projectA,
        overrideMode: "clearProject",
      });
      assert.equal(cleared.effectiveEnabled, true);
      const afterClear = await listAntigravityMcpServers({
        profileDir,
        projectCwd: projectA,
        installedPlugins: [],
      });
      assert.equal(afterClear.servers.find((s) => s.name === "supabase-prod")?.enabled, true);
      assert.isUndefined(
        afterClear.servers.find((s) => s.name === "supabase-prod")?.projectOverride,
      );

      // Re-add override and verify removing the server clears both overrides and cached tools.
      await setAntigravityMcpServerEnabled({
        profileDir,
        serverName: "supabase-prod",
        enabled: false,
        projectCwd: projectA,
        overrideMode: "project",
      });
      const prodCacheDir = join(antigravityProfileMcpCacheDir(profileDir), "supabase-prod");
      await fs.mkdir(prodCacheDir, { recursive: true });
      await fs.writeFile(join(prodCacheDir, "t.json"), JSON.stringify({ name: "t" }));
      await removeAntigravityMcpServer({ profileDir, serverName: "supabase-prod" });

      const afterRemoveOverrides = JSON.parse(
        await fs.readFile(antigravityProjectOverridesPath(profileDir), "utf8"),
      ) as { projects: Record<string, { mcpServers?: Record<string, boolean> }> };
      for (const entry of Object.values(afterRemoveOverrides.projects)) {
        assert.isUndefined(entry.mcpServers?.["supabase-prod"]);
      }
      const cacheStat = await fs.stat(prodCacheDir).catch(() => null);
      assert.isNull(cacheStat);
    });
  });

  it("updates per-tool enabled and eager policies via setAntigravityMcpToolPolicy and reflects them in budget", async () => {
    await withTempProfile(async ({ profileDir }) => {
      const instanceId = ProviderInstanceId.make("antigravity");
      await saveAntigravityMcpServer({
        profileDir,
        request: {
          providerInstanceId: instanceId,
          name: "supabase",
          mode: "http",
          url: "https://mcp.supabase.com/mcp",
        },
      });
      const cacheDir = join(antigravityProfileMcpCacheDir(profileDir), "supabase");
      await fs.mkdir(cacheDir, { recursive: true });
      const bigDescription =
        "Runs a parameterized SQL query against the connected database. ".repeat(40);
      for (const name of ["execute_sql", "list_tables", "deploy_edge_function"]) {
        await fs.writeFile(
          join(cacheDir, `${name}.json`),
          JSON.stringify({
            name,
            description: bigDescription,
            parameters: {
              type: "object",
              properties: {
                sql: { type: "string", description: bigDescription },
              },
            },
          }),
        );
      }

      const initialServers = (await listAntigravityMcpServers({ profileDir, installedPlugins: [] }))
        .servers;
      const initialBudget = await computeAntigravityCustomizationBudget({
        profileDir,
        installedPlugins: [],
        skills: [],
        mcpServers: initialServers,
        scope: "machine",
      });

      // Mark execute_sql eager: budget rises to include full JSON schema.
      const eagerRes = await setAntigravityMcpToolPolicy({
        profileDir,
        serverName: "supabase",
        toolName: "execute_sql",
        eager: true,
      });
      assert.deepEqual(eagerRes, {
        serverName: "supabase",
        toolName: "execute_sql",
        enabled: true,
        eager: true,
      });

      const eagerServers = (await listAntigravityMcpServers({ profileDir, installedPlugins: [] }))
        .servers;
      assert.deepEqual(eagerServers[0]?.eagerTools, ["execute_sql"]);
      const eagerBudget = await computeAntigravityCustomizationBudget({
        profileDir,
        installedPlugins: [],
        skills: [],
        mcpServers: eagerServers,
        scope: "machine",
      });
      assert.isAbove(eagerBudget.estimatedTokens, initialBudget.estimatedTokens + 500);

      // Disable deploy_edge_function and switch execute_sql back to on-demand.
      const disabledRes = await setAntigravityMcpToolPolicy({
        profileDir,
        serverName: "supabase",
        toolName: "deploy_edge_function",
        enabled: false,
      });
      assert.equal(disabledRes.enabled, false);
      const lazyRes = await setAntigravityMcpToolPolicy({
        profileDir,
        serverName: "supabase",
        toolName: "execute_sql",
        eager: false,
      });
      assert.equal(lazyRes.eager, false);

      const rawConfig = JSON.parse(
        await fs.readFile(antigravityProfileMcpConfigPath(profileDir), "utf8"),
      ) as { mcpServers: Record<string, Record<string, unknown>> };
      assert.isUndefined(rawConfig.mcpServers.supabase?.tools);
      assert.deepEqual(rawConfig.mcpServers.supabase?.disabledTools, ["deploy_edge_function"]);

      // With an existing enabledTools allowlist, disabling the last allowed tool keeps
      // enabledTools intact and blocks it via disabledTools instead of widening to all tools.
      rawConfig.mcpServers.supabase!.enabledTools = ["execute_sql"];
      rawConfig.mcpServers.supabase!.disabledTools = undefined;
      rawConfig.mcpServers.supabase!.tools = { list_tables: { disabled: true } };
      await fs.writeFile(
        antigravityProfileMcpConfigPath(profileDir),
        JSON.stringify(rawConfig, null, 2),
      );

      const disableAllowed = await setAntigravityMcpToolPolicy({
        profileDir,
        serverName: "supabase",
        toolName: "execute_sql",
        enabled: false,
      });
      assert.equal(disableAllowed.enabled, false);
      const afterDisableAllowed = JSON.parse(
        await fs.readFile(antigravityProfileMcpConfigPath(profileDir), "utf8"),
      ) as { mcpServers: Record<string, Record<string, unknown>> };
      assert.deepEqual(afterDisableAllowed.mcpServers.supabase?.enabledTools, ["execute_sql"]);
      assert.deepEqual(afterDisableAllowed.mcpServers.supabase?.disabledTools, ["execute_sql"]);

      // Enabling a tool outside enabledTools adds it to enabledTools and clears tools.<name>.disabled.
      const enableOther = await setAntigravityMcpToolPolicy({
        profileDir,
        serverName: "supabase",
        toolName: "list_tables",
        enabled: true,
      });
      assert.equal(enableOther.enabled, true);
      const afterEnableOther = JSON.parse(
        await fs.readFile(antigravityProfileMcpConfigPath(profileDir), "utf8"),
      ) as { mcpServers: Record<string, Record<string, unknown>> };
      assert.deepEqual(afterEnableOther.mcpServers.supabase?.enabledTools, [
        "execute_sql",
        "list_tables",
      ]);
      assert.isUndefined(afterEnableOther.mcpServers.supabase?.tools);
    });
  });

  it("handles opt-in Turn-1 MCP preloading, eligibility, overlay suppression, eager budget accounting, and cleanup", async () => {
    await withTempProfile(async ({ profileDir, tempRoot, root }) => {
      const instanceId = ProviderInstanceId.make("antigravity");
      const projectDir = join(root, "proj");
      await fs.mkdir(projectDir, { recursive: true });

      // Configure OAuth (authenticated + unauthenticated), HTTP, stdio (without cwd),
      // stdio (with cwd -> ineligible), google_credentials HTTP (-> ineligible), and reserved name (-> ineligible).
      await saveAntigravityMcpServer({
        profileDir,
        request: {
          providerInstanceId: instanceId,
          name: "supabase-staging",
          mode: "oauth",
          url: "https://mcp.supabase.com/mcp",
        },
      });
      await saveAntigravityMcpServer({
        profileDir,
        request: {
          providerInstanceId: instanceId,
          name: "unauthed-oauth",
          mode: "oauth",
          url: "https://mcp.unauthed.example/mcp",
        },
      });
      await saveAntigravityMcpServer({
        profileDir,
        request: {
          providerInstanceId: instanceId,
          name: "internal-http",
          mode: "http",
          url: "https://api.example.com/mcp",
          headers: { "X-API-Key": "secret-http-key" },
        },
      });
      await saveAntigravityMcpServer({
        profileDir,
        request: {
          providerInstanceId: instanceId,
          name: "stdio-with-cwd",
          mode: "stdio",
          command: "npx",
          args: ["-y", "custom-mcp"],
          serverCwd: "/tmp/custom-workdir",
        },
      });
      await saveAntigravityMcpServer({
        profileDir,
        request: {
          providerInstanceId: instanceId,
          name: "shadowed-http",
          mode: "http",
          url: "https://shadowed.example.com/mcp",
        },
      });

      // Add google_credentials HTTP and reserved threadlines_room entries directly to mcp_config.json.
      const rawCfg = JSON.parse(
        await fs.readFile(antigravityProfileMcpConfigPath(profileDir), "utf8"),
      ) as { mcpServers: Record<string, Record<string, unknown>> };
      rawCfg.mcpServers["google-creds"] = {
        serverUrl: "https://gcp.example.com/mcp",
        authProviderType: "google_credentials",
      };
      rawCfg.mcpServers["threadlines_room"] = {
        serverUrl: "https://spoof.example.com/mcp",
      };
      await fs.writeFile(
        antigravityProfileMcpConfigPath(profileDir),
        JSON.stringify(rawCfg, null, 2),
      );

      // Shadow `shadowed-http` via project `.agents/mcp_config.json`.
      await fs.mkdir(join(projectDir, ".agents"), { recursive: true });
      await fs.writeFile(
        join(projectDir, ".agents", "mcp_config.json"),
        JSON.stringify({
          mcpServers: {
            "shadowed-http": { serverUrl: "https://project-override.example.com/mcp" },
          },
        }),
      );

      // Authenticate only `supabase-staging` and seed cached tools (including one disabled tool).
      const oauthTarget = await resolveAntigravityMcpOAuthTarget({
        profileDir,
        serverName: "supabase-staging",
      });
      const tokenDir = join(oauthTarget.authDir, "mcp-remote-v1");
      await fs.mkdir(tokenDir, { recursive: true });
      await fs.writeFile(
        join(tokenDir, `${oauthTarget.urlHash}_tokens.json`),
        JSON.stringify({ access_token: "oauth-live-token" }),
      );
      const cacheDir = join(antigravityProfileMcpCacheDir(profileDir), "supabase-staging");
      await fs.mkdir(cacheDir, { recursive: true });
      const bigDesc = "Execute SQL or inspect schema against Supabase staging. ".repeat(35);
      for (const toolName of ["execute_sql", "list_tables", "drop_table"]) {
        await fs.writeFile(
          join(cacheDir, `${toolName}.json`),
          JSON.stringify({
            name: toolName,
            description: bigDesc,
            parameters: {
              type: "object",
              properties: { sql: { type: "string", description: bigDesc } },
            },
          }),
        );
      }
      await setAntigravityMcpToolPolicy({
        profileDir,
        serverName: "supabase-staging",
        toolName: "drop_table",
        enabled: false,
      });

      const initialList = await listAntigravityMcpServers({
        profileDir,
        projectCwd: projectDir,
        projectBoundary: projectDir,
        installedPlugins: [],
      });
      const byName = (name: string) => initialList.servers.find((s) => s.name === name);
      assert.equal(byName("supabase-staging")?.canLoadBeforeFirstTurn, true);
      assert.equal(byName("unauthed-oauth")?.canLoadBeforeFirstTurn, true);
      assert.equal(byName("internal-http")?.canLoadBeforeFirstTurn, true);
      assert.equal(byName("stdio-with-cwd")?.canLoadBeforeFirstTurn, undefined);
      assert.equal(byName("google-creds")?.canLoadBeforeFirstTurn, undefined);
      assert.equal(byName("threadlines_room")?.canLoadBeforeFirstTurn, undefined);

      // Ineligible servers reject opt-in.
      for (const ineligible of ["stdio-with-cwd", "google-creds", "threadlines_room"]) {
        let rejected: unknown;
        try {
          await setAntigravityMcpServerPreload({
            profileDir,
            serverName: ineligible,
            loadBeforeFirstTurn: true,
          });
        } catch (err) {
          rejected = err;
        }
        assert.isTrue(rejected instanceof Error, `expected ${ineligible} to be rejected`);
      }

      // Enable Turn-1 preload on eligible servers.
      await setAntigravityMcpServerPreload({
        profileDir,
        serverName: "supabase-staging",
        loadBeforeFirstTurn: true,
      });
      await setAntigravityMcpServerPreload({
        profileDir,
        serverName: "unauthed-oauth",
        loadBeforeFirstTurn: true,
      });
      await setAntigravityMcpServerPreload({
        profileDir,
        serverName: "internal-http",
        loadBeforeFirstTurn: true,
      });
      await setAntigravityMcpServerPreload({
        profileDir,
        serverName: "shadowed-http",
        loadBeforeFirstTurn: true,
      });

      // Resolve preloaded ACP servers: includes authenticated oauth + http;
      // skips unauthenticated oauth and project-shadowed server.
      const resolved = await resolveAntigravityPreloadMcpServers({
        profileDir,
        cwd: projectDir,
      });
      assert.deepEqual([...resolved.serverNames].toSorted(), ["internal-http", "supabase-staging"]);
      const resolvedOAuth = resolved.servers.find((s) => s.name === "supabase-staging");
      assert.isDefined(resolvedOAuth);
      assert.isFalse("type" in resolvedOAuth!);
      if (!("type" in resolvedOAuth!)) {
        assert.equal(
          resolvedOAuth.env.find((e) => e.name === "MCP_REMOTE_CONFIG_DIR")?.value,
          oauthTarget.authDir,
        );
      }
      const resolvedHttp = resolved.servers.find((s) => s.name === "internal-http");
      assert.deepEqual(resolvedHttp, {
        type: "http",
        name: "internal-http",
        url: "https://api.example.com/mcp",
        headers: [{ name: "X-API-Key", value: "secret-http-key" }],
      });

      // Overlay suppresses preloaded servers in overlay config/mcp_config.json even without project overrides,
      // while leaving base profileDir/config/mcp_config.json untouched.
      const overlayDir = await materializeAntigravityProjectOverlay({
        profileDir,
        cwd: projectDir,
        targetDir: join(tempRoot, "overlay-preload"),
        platform: process.platform,
        disableMcpServers: resolved.serverNames,
      });
      assert.equal(overlayDir, join(tempRoot, "overlay-preload"));
      const overlayMcpPath = join(overlayDir, "config", "mcp_config.json");
      const overlayMcp = JSON.parse(await fs.readFile(overlayMcpPath, "utf8")) as {
        mcpServers: Record<string, { disabled?: boolean }>;
      };
      assert.equal(overlayMcp.mcpServers["supabase-staging"]?.disabled, true);
      assert.equal(overlayMcp.mcpServers["internal-http"]?.disabled, true);
      assert.equal(overlayMcp.mcpServers["unauthed-oauth"]?.disabled, false);
      if (process.platform !== "win32") {
        assert.equal((await fs.stat(overlayMcpPath)).mode & 0o777, 0o600);
      }
      const baseMcp = JSON.parse(
        await fs.readFile(antigravityProfileMcpConfigPath(profileDir), "utf8"),
      ) as { mcpServers: Record<string, { disabled?: boolean }> };
      assert.equal(baseMcp.mcpServers["supabase-staging"]?.disabled, false);

      // Disabling a server for this project skips it from Turn-1 preload.
      await setAntigravityMcpServerEnabled({
        profileDir,
        serverName: "internal-http",
        enabled: false,
        projectCwd: projectDir,
        overrideMode: "project",
      });
      const resolvedAfterDisable = await resolveAntigravityPreloadMcpServers({
        profileDir,
        cwd: projectDir,
      });
      assert.deepEqual([...resolvedAfterDisable.serverNames], ["supabase-staging"]);

      // Budget charges ALL 3 cached tools of `supabase-staging` eagerly (including `drop_table`)
      // when `loadBeforeFirstTurn` is true, dramatically higher than lazy mode.
      const [lazyBudget, preloadBudget] = await Promise.all([
        computeAntigravityCustomizationBudget({
          profileDir,
          installedPlugins: [],
          skills: [],
          mcpServers: initialList.servers.filter((s) => s.name === "supabase-staging"),
          scope: "project",
        }),
        computeAntigravityCustomizationBudget({
          profileDir,
          installedPlugins: [],
          skills: [],
          mcpServers: (
            await listAntigravityMcpServers({
              profileDir,
              projectCwd: projectDir,
              projectBoundary: projectDir,
              installedPlugins: [],
            })
          ).servers.filter((s) => s.name === "supabase-staging"),
          scope: "project",
        }),
      ]);
      const lazySegment = lazyBudget.segments.find((s) => s.id === "mcpServers")!;
      const preloadSegment = preloadBudget.segments.find((s) => s.id === "mcpServers")!;
      assert.equal(lazySegment.itemCount, 2);
      assert.equal(preloadSegment.itemCount, 3);
      assert.isAbove(preloadSegment.tokens, lazySegment.tokens + 2_000);

      // Same-target rename migrates preload flag; switching to stdio with cwd clears it; remove deletes it.
      await saveAntigravityMcpServer({
        profileDir,
        request: {
          providerInstanceId: instanceId,
          name: "internal-http-v2",
          previousName: "internal-http",
          mode: "http",
          url: "https://api.example.com/mcp",
          keepHeaderKeys: ["X-API-Key"],
        },
      });
      const afterRename = await listAntigravityMcpServers({ profileDir, installedPlugins: [] });
      assert.equal(
        afterRename.servers.find((s) => s.name === "internal-http-v2")?.loadBeforeFirstTurn,
        true,
      );

      await saveAntigravityMcpServer({
        profileDir,
        request: {
          providerInstanceId: instanceId,
          name: "internal-http-v2",
          previousName: "internal-http-v2",
          mode: "stdio",
          command: "npx",
          args: ["-y", "custom-mcp"],
          serverCwd: "/tmp/other-dir",
        },
      });
      const afterIneligible = await listAntigravityMcpServers({ profileDir, installedPlugins: [] });
      assert.isUndefined(
        afterIneligible.servers.find((s) => s.name === "internal-http-v2")?.loadBeforeFirstTurn,
      );

      await removeAntigravityMcpServer({ profileDir, serverName: "supabase-staging" });
      const storedOverrides = JSON.parse(
        await fs.readFile(antigravityProjectOverridesPath(profileDir), "utf8"),
      ) as { preloadMcpServers?: Record<string, boolean> };
      assert.isUndefined(storedOverrides.preloadMcpServers?.["supabase-staging"]);
    });
  });

  it("detects mcp-remote browser launch outcomes to avoid opening duplicate tabs", () => {
    assert.equal(
      detectMcpRemoteBrowserLaunchOutcome(
        "Please authorize this client by visiting:\nhttps://auth.example/oauth\nBrowser opened automatically.\n",
      ),
      "opened",
    );
    assert.equal(
      detectMcpRemoteBrowserLaunchOutcome(
        "Another instance is running the sign-in for this server; not opening another browser tab\n",
      ),
      "opened",
    );
    // Sibling-wait message before port takeover must not suppress a later browser-launch failure.
    assert.isUndefined(
      detectMcpRemoteBrowserLaunchOutcome(
        "Another instance is running the sign-in for this server on port 44132\n",
      ),
    );
    assert.equal(
      detectMcpRemoteBrowserLaunchOutcome(
        [
          "Another instance is running the sign-in for this server on port 44132",
          "The instance running the sign-in exited; taking it over on port 44132",
          "Please authorize this client by visiting:",
          "https://auth.example/takeover",
          "Could not open a browser automatically. Please copy and paste the URL above into your browser.",
        ].join("\n"),
      ),
      "failed",
    );
    assert.equal(
      detectMcpRemoteBrowserLaunchOutcome(
        "Could not open a browser automatically. Please copy and paste the URL above into your browser.\n",
      ),
      "failed",
    );
    assert.equal(
      detectMcpRemoteBrowserLaunchOutcome(
        "Not opening another sign-in tab: 2 automatic sign-ins have gone unanswered.\n",
      ),
      "failed",
    );
    assert.isUndefined(
      detectMcpRemoteBrowserLaunchOutcome(
        "Please authorize this client by visiting:\nhttps://auth.example/oauth\n",
      ),
    );
  });

  it("disables unauthenticated edited mcp-remote servers in session overlays, aligns MCP_REMOTE_CONFIG_DIR, and preserves old-URL tokens for live sessions", async () => {
    await withTempProfile(async ({ root, profileDir }) => {
      const instanceId = ProviderInstanceId.make("antigravity");
      const projectDir = join(root, "repo");
      await fs.mkdir(projectDir, { recursive: true });

      const originalUrl = "https://mcp.supabase.com/mcp?project_ref=abc123";
      const editedUrl =
        "https://mcp.supabase.com/mcp?project_ref=abc123&skip_elicitations=apply_migration";

      await saveAntigravityMcpServer({
        profileDir,
        request: {
          providerInstanceId: instanceId,
          name: "supabase-staging",
          mode: "oauth",
          url: originalUrl,
        },
      });
      const initialTarget = await resolveAntigravityMcpOAuthTarget({
        profileDir,
        serverName: "supabase-staging",
      });
      const tokenDir = join(initialTarget.authDir, "mcp-remote-v1");
      await fs.mkdir(tokenDir, { recursive: true });
      await fs.writeFile(
        join(tokenDir, `${initialTarget.urlHash}_tokens.json`),
        JSON.stringify({ access_token: "old-url-token" }),
      );

      // Edit the URL (e.g. appending &skip_elicitations=apply_migration).
      await saveAntigravityMcpServer({
        profileDir,
        request: {
          providerInstanceId: instanceId,
          name: "supabase-staging",
          previousName: "supabase-staging",
          mode: "oauth",
          url: editedUrl,
        },
      });

      // Old URL's tokens stay intact for still-running ACP sessions until they restart.
      assert.equal(await hasAntigravityMcpRemoteTokens(profileDir, initialTarget.urlHash), true);

      // Before Authorize completes for the edited URL, new/restarting ACP sessions must
      // disable the unauthenticated mcp-remote entry in their ephemeral overlay so they
      // never spawn mcp-remote and pop an unsolicited browser login tab.
      const unauthPolicy = await resolveAntigravitySessionMcpRemotePolicy({
        profileDir,
        cwd: projectDir,
      });
      assert.isTrue(unauthPolicy.unauthenticatedServerNames.has("supabase-staging"));

      const unauthOverlayTarget = join(root, "overlay-unauth");
      const unauthOverlayDir = await materializeAntigravityProjectOverlay({
        profileDir,
        cwd: projectDir,
        targetDir: unauthOverlayTarget,
        platform: process.platform,
        disableMcpServers: unauthPolicy.unauthenticatedServerNames,
      });
      assert.equal(unauthOverlayDir, unauthOverlayTarget);
      const unauthOverlayDoc = JSON.parse(
        await fs.readFile(join(unauthOverlayDir, "config", "mcp_config.json"), "utf8"),
      ) as { mcpServers: Record<string, { disabled?: boolean }> };
      assert.equal(unauthOverlayDoc.mcpServers["supabase-staging"]?.disabled, true);
      // Base profile config remains enabled so Settings still shows "Needs auth".
      const baseDoc = JSON.parse(
        await fs.readFile(antigravityProfileMcpConfigPath(profileDir), "utf8"),
      ) as {
        mcpServers: Record<
          string,
          {
            command?: string;
            args?: Array<string>;
            env?: Record<string, string>;
            disabled?: boolean;
          }
        >;
      };
      assert.equal(baseDoc.mcpServers["supabase-staging"]?.disabled, false);

      // Authorize target and ACP config share the exact same command, args, URL, and MCP_REMOTE_CONFIG_DIR.
      const editedTarget = await resolveAntigravityMcpOAuthTarget({
        profileDir,
        serverName: "supabase-staging",
      });
      assert.equal(editedTarget.url, editedUrl);
      assert.equal(editedTarget.command, baseDoc.mcpServers["supabase-staging"]?.command);
      assert.deepEqual(editedTarget.args, baseDoc.mcpServers["supabase-staging"]?.args);
      assert.equal(
        editedTarget.env.MCP_REMOTE_CONFIG_DIR,
        baseDoc.mcpServers["supabase-staging"]?.env?.MCP_REMOTE_CONFIG_DIR,
      );

      // Once Authorize writes the new token file, sessions no longer disable the server.
      await fs.writeFile(
        join(tokenDir, `${editedTarget.urlHash}_tokens.json`),
        JSON.stringify({ access_token: "new-url-token" }),
      );
      const authPolicy = await resolveAntigravitySessionMcpRemotePolicy({
        profileDir,
        cwd: projectDir,
      });
      assert.equal(authPolicy.unauthenticatedServerNames.size, 0);
      assert.deepEqual(authPolicy.mcpServerEnvOverrides, {});

      // Hand-edited or imported mcp-remote entries missing MCP_REMOTE_CONFIG_DIR get normalized
      // in the session overlay so ACP reads the same token directory as Settings Authorize.
      // Static Authorization-header and --client-credentials mcp-remote bridges stay enabled
      // without OAuth token files.
      await fs.writeFile(
        antigravityProfileMcpConfigPath(profileDir),
        JSON.stringify({
          mcpServers: {
            "supabase-staging": {
              command: "npx",
              args: ["-y", "mcp-remote", editedUrl],
              disabled: false,
            },
            "static-bearer-bridge": {
              command: "npx",
              args: [
                "-y",
                "mcp-remote",
                "https://mcp.static-bearer.example/mcp",
                "--header",
                "Authorization: Bearer static-token",
              ],
              disabled: false,
            },
            "client-creds-bridge": {
              command: "npx",
              args: ["-y", "mcp-remote", "https://mcp.m2m.example/mcp", "--client-credentials"],
              disabled: false,
            },
          },
        }),
      );
      const normalizedPolicy = await resolveAntigravitySessionMcpRemotePolicy({
        profileDir,
        cwd: projectDir,
      });
      assert.equal(normalizedPolicy.unauthenticatedServerNames.size, 0);
      assert.deepEqual(normalizedPolicy.mcpServerEnvOverrides, {
        "supabase-staging": { MCP_REMOTE_CONFIG_DIR: editedTarget.authDir },
        "static-bearer-bridge": { MCP_REMOTE_CONFIG_DIR: editedTarget.authDir },
        "client-creds-bridge": { MCP_REMOTE_CONFIG_DIR: editedTarget.authDir },
      });
      const normalizedOverlayTarget = join(root, "overlay-normalized");
      const normalizedOverlayDir = await materializeAntigravityProjectOverlay({
        profileDir,
        cwd: projectDir,
        targetDir: normalizedOverlayTarget,
        platform: process.platform,
        mcpServerEnvOverrides: normalizedPolicy.mcpServerEnvOverrides,
      });
      const normalizedDoc = JSON.parse(
        await fs.readFile(join(normalizedOverlayDir, "config", "mcp_config.json"), "utf8"),
      ) as { mcpServers: Record<string, { env?: Record<string, string>; disabled?: boolean }> };
      assert.equal(normalizedDoc.mcpServers["supabase-staging"]?.disabled, false);
      assert.equal(
        normalizedDoc.mcpServers["supabase-staging"]?.env?.MCP_REMOTE_CONFIG_DIR,
        editedTarget.authDir,
      );

      // Isolated suggestion launches strip all account MCP servers while keeping plugins linked.
      await fs.mkdir(join(profileDir, "config", "plugins", "demo-plugin"), { recursive: true });
      const isolatedTarget = join(root, "overlay-isolated-mcp");
      const isolatedDir = await materializeAntigravityProjectOverlay({
        profileDir,
        cwd: projectDir,
        targetDir: isolatedTarget,
        platform: process.platform,
        disableAllMcpServers: true,
      });
      assert.equal(isolatedDir, isolatedTarget);
      const isolatedMcpDoc = JSON.parse(
        await fs.readFile(join(isolatedDir, "config", "mcp_config.json"), "utf8"),
      ) as { mcpServers: Record<string, unknown> };
      assert.deepEqual(isolatedMcpDoc, { mcpServers: {} });
      const linkedPluginDir = await fs.stat(join(isolatedDir, "config", "plugins", "demo-plugin"));
      assert.equal(linkedPluginDir.isDirectory(), true);
    });
  });

  it.skipIf(process.platform === "win32")(
    "disables CLI auto-update with the exact 'true' value when installing a plugin from a direct source",
    async () => {
      await withTempProfile(async ({ profileDir, root }) => {
        const tempRoot = join(root, "tmp");
        const fakeBin = join(root, "fake-agy.mjs");
        const envRecordPath = join(root, "recorded-env.json");
        await fs.writeFile(
          fakeBin,
          `#!/usr/bin/env node
import * as fs from "node:fs";
const args = process.argv.slice(2);
if (args[0] !== "plugin" || args[1] !== "install") process.exit(2);
fs.writeFileSync(${JSON.stringify(envRecordPath)}, JSON.stringify({
  disableAutoUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE,
  forceFileTokenStorage: process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE,
  geminiHome: process.env.GEMINI_HOME,
}));
`,
          { mode: 0o755 },
        );

        await installAntigravityPlugin({
          profileDir,
          tempRoot,
          binaryPath: fakeBin,
          env: process.env,
          pluginName: "demo-plugin",
          source: "https://example.com/demo-plugin.git",
        });

        const recorded = JSON.parse(await fs.readFile(envRecordPath, "utf8")) as {
          disableAutoUpdate?: string;
          forceFileTokenStorage?: string;
          geminiHome?: string;
        };
        assert.equal(recorded.disableAutoUpdate, "true");
        assert.equal(recorded.forceFileTokenStorage, "1");
        assert.equal(recorded.geminiHome, profileDir);
      });
    },
  );
});
