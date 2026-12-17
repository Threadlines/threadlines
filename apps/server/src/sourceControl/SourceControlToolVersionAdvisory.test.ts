import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as TestClock from "effect/testing/TestClock";
import type { SourceControlProviderDiscoveryItem, VcsDiscoveryItem } from "@threadlines/contracts";

import {
  clearSourceControlToolVersionAdvisoryCacheForTests,
  compareToolVersions,
  homebrewFormulaApiUrl,
  makeLatestHomebrewVersionResolver,
  parseGitHubCliVersion,
  parseGitVersion,
  resolveLatestToolVersion,
  withSourceControlToolVersionAdvisory,
} from "./SourceControlToolVersionAdvisory.ts";

it("parses common Git and GitHub CLI version output", () => {
  assert.strictEqual(parseGitVersion("git version 2.55.0.windows.4"), "2.55.0.windows.4");
  assert.strictEqual(parseGitHubCliVersion("gh version 2.92.0 (2026-08-01)"), "2.92.0");
  assert.strictEqual(parseGitVersion("unexpected output"), null);
  assert.strictEqual(parseGitHubCliVersion("unexpected output"), null);
});

it("compares multi-digit and Git for Windows version segments", () => {
  assert.ok(compareToolVersions("2.10.0", "2.9.9") > 0);
  assert.ok(compareToolVersions("2.55.0.windows.3", "2.55.0.windows.4") < 0);
  assert.ok(compareToolVersions("2.55.0.windows.10", "2.55.0.windows.4") > 0);
  assert.ok(compareToolVersions("v2.56.0.windows.1", "2.55.0.windows.4") > 0);
});

it.effect("recommends GitHub CLI updates for the Windows terminal flash range", () =>
  Effect.gen(function* () {
    const item: SourceControlProviderDiscoveryItem = {
      kind: "github",
      label: "GitHub",
      executable: "gh",
      status: "available",
      version: Option.some("gh version 2.92.0"),
      installHint: "Install GitHub CLI.",
      detail: Option.none(),
      auth: {
        status: "authenticated",
        account: Option.some("octocat"),
        host: Option.some("github.com"),
        detail: Option.none(),
      },
    };
    const enriched = yield* withSourceControlToolVersionAdvisory({
      platform: "win32",
      canRunUpdate: true,
      latestVersionResolver: () => Effect.succeed("2.98.0"),
      winGetVersionResolver: () => Effect.succeed("2.98.0"),
      item,
    });

    assert.strictEqual(enriched.versionAdvisory?.status, "recommended_update");
    assert.strictEqual(enriched.versionAdvisory?.recommendedVersion, "2.97.0");
    assert.match(enriched.versionAdvisory?.message ?? "", /terminal windows/i);
    assert.ok(enriched.versionAdvisory?.actions.some((action) => action.kind === "copyCommand"));
    assert.deepStrictEqual(
      enriched.versionAdvisory?.actions.find((action) => action.kind === "runUpdate"),
      { label: "Update now", kind: "runUpdate", target: "github-cli" },
    );
  }),
);

it.effect("recommends GitHub CLI security floor across platforms", () =>
  Effect.gen(function* () {
    const item: SourceControlProviderDiscoveryItem = {
      kind: "github",
      label: "GitHub",
      executable: "gh",
      status: "available",
      version: Option.some("gh version 2.96.0"),
      installHint: "Install GitHub CLI.",
      detail: Option.none(),
      auth: {
        status: "authenticated",
        account: Option.some("octocat"),
        host: Option.some("github.com"),
        detail: Option.none(),
      },
    };
    const enriched = yield* withSourceControlToolVersionAdvisory({
      platform: "linux",
      latestVersionResolver: () => Effect.succeed("2.98.0"),
      item,
    });

    assert.strictEqual(enriched.versionAdvisory?.status, "recommended_update");
    assert.strictEqual(enriched.versionAdvisory?.recommendedVersion, "2.97.0");
    assert.match(enriched.versionAdvisory?.message ?? "", /security/i);
  }),
);

it.effect("offers the official Git for Windows updater for the security baseline", () =>
  Effect.gen(function* () {
    const item: VcsDiscoveryItem = {
      kind: "git",
      label: "Git",
      executable: "git",
      implemented: true,
      status: "available",
      version: Option.some("git version 2.54.0.windows.1"),
      installHint: "Install Git.",
      detail: Option.none(),
    };
    const enriched = yield* withSourceControlToolVersionAdvisory({
      platform: "win32",
      canRunUpdate: true,
      latestVersionResolver: () => Effect.succeed("2.55.0.windows.4"),
      item,
    });

    assert.strictEqual(enriched.versionAdvisory?.status, "recommended_update");
    assert.strictEqual(enriched.versionAdvisory?.recommendedVersion, "2.55.0.windows.4");
    assert.deepStrictEqual(
      enriched.versionAdvisory?.actions.find((action) => action.kind === "copyCommand"),
      {
        label: "Copy Git for Windows update command",
        kind: "copyCommand",
        value: "git update-git-for-windows --yes",
      },
    );
    assert.deepStrictEqual(
      enriched.versionAdvisory?.actions.find((action) => action.kind === "runUpdate"),
      { label: "Update now", kind: "runUpdate", target: "git" },
    );
  }),
);

it.effect("does not wait for WinGet when the official Git updater is available", () =>
  Effect.gen(function* () {
    let winGetResolverCalls = 0;
    const item: VcsDiscoveryItem = {
      kind: "git",
      label: "Git",
      executable: "git",
      implemented: true,
      status: "available",
      version: Option.some("git version 2.55.0.windows.3"),
      installHint: "Install Git.",
      detail: Option.none(),
    };
    const enriched = yield* withSourceControlToolVersionAdvisory({
      platform: "win32",
      canRunUpdate: true,
      latestVersionResolver: () => Effect.succeed("2.55.0.windows.4"),
      winGetVersionResolver: () => {
        winGetResolverCalls += 1;
        return Effect.succeed("2.55.0.windows.3");
      },
      item,
    });

    assert.strictEqual(enriched.versionAdvisory?.status, "recommended_update");
    assert.strictEqual(enriched.versionAdvisory?.latestVersion, "2.55.0.windows.4");
    assert.notMatch(enriched.versionAdvisory?.message ?? "", /WinGet/i);
    assert.ok(enriched.versionAdvisory?.actions.some((action) => action.kind === "openUrl"));
    assert.ok(enriched.versionAdvisory?.actions.some((action) => action.kind === "runUpdate"));
    assert.ok(enriched.versionAdvisory?.actions.some((action) => action.kind === "copyCommand"));
    assert.strictEqual(winGetResolverCalls, 0);
  }),
);

it.effect("does not offer the Git for Windows updater to another Windows Git build", () =>
  Effect.gen(function* () {
    const item: VcsDiscoveryItem = {
      kind: "git",
      label: "Git",
      executable: "git",
      implemented: true,
      status: "available",
      version: Option.some("git version 2.54.0"),
      installHint: "Install Git.",
      detail: Option.none(),
    };
    const enriched = yield* withSourceControlToolVersionAdvisory({
      platform: "win32",
      canRunUpdate: true,
      latestVersionResolver: () => Effect.succeed("2.55.0.windows.4"),
      item,
    });

    assert.strictEqual(enriched.versionAdvisory, undefined);
  }),
);

it.effect("does not check Git for Windows latest releases off Windows", () => {
  let resolverCalls = 0;
  return Effect.gen(function* () {
    const item: VcsDiscoveryItem = {
      kind: "git",
      label: "Git",
      executable: "git",
      implemented: true,
      status: "available",
      version: Option.some("git version 2.54.0"),
      installHint: "Install Git.",
      detail: Option.none(),
    };
    const enriched = yield* withSourceControlToolVersionAdvisory({
      platform: "linux",
      latestVersionResolver: () => {
        resolverCalls += 1;
        return Effect.succeed("2.55.0.windows.4");
      },
      item,
    });

    assert.strictEqual(enriched.versionAdvisory, undefined);
    assert.strictEqual(resolverCalls, 0);
  });
});

it.effect("offers one-click Homebrew updates for an outdated GitHub CLI on macOS", () =>
  Effect.gen(function* () {
    const item: SourceControlProviderDiscoveryItem = {
      kind: "github",
      label: "GitHub",
      executable: "gh",
      status: "available",
      version: Option.some("gh version 2.93.0 (2026-05-27)"),
      installHint: "Install GitHub CLI.",
      detail: Option.none(),
      auth: {
        status: "authenticated",
        account: Option.some("octocat"),
        host: Option.some("github.com"),
        detail: Option.none(),
      },
    };
    const enriched = yield* withSourceControlToolVersionAdvisory({
      platform: "darwin",
      packageManager: "homebrew",
      canRunUpdate: true,
      latestVersionResolver: () => Effect.succeed("2.98.0"),
      homebrewVersionResolver: () => Effect.succeed("2.98.0"),
      item,
    });

    assert.strictEqual(enriched.versionAdvisory?.status, "recommended_update");
    assert.deepStrictEqual(
      enriched.versionAdvisory?.actions.find((action) => action.kind === "runUpdate"),
      { label: "Update now", kind: "runUpdate", target: "github-cli", operation: "update" },
    );
    assert.deepStrictEqual(
      enriched.versionAdvisory?.actions.find((action) => action.kind === "copyCommand"),
      { label: "Copy Homebrew command", kind: "copyCommand", value: "brew upgrade gh" },
    );
  }),
);

it.effect("withholds Homebrew update actions from a gh that Homebrew does not manage", () =>
  Effect.gen(function* () {
    const item: SourceControlProviderDiscoveryItem = {
      kind: "github",
      label: "GitHub",
      executable: "gh",
      status: "available",
      version: Option.some("gh version 2.93.0 (2026-05-27)"),
      installHint: "Install GitHub CLI.",
      detail: Option.none(),
      auth: {
        status: "authenticated",
        account: Option.some("octocat"),
        host: Option.some("github.com"),
        detail: Option.none(),
      },
    };
    let homebrewResolverCalls = 0;
    const enriched = yield* withSourceControlToolVersionAdvisory({
      platform: "darwin",
      packageManager: "homebrew",
      canRunUpdate: false,
      latestVersionResolver: () => Effect.succeed("2.98.0"),
      homebrewVersionResolver: () => {
        homebrewResolverCalls += 1;
        return Effect.succeed("2.98.0");
      },
      item,
    });

    assert.strictEqual(enriched.versionAdvisory?.status, "recommended_update");
    // `brew upgrade gh` fails on a gh Homebrew never installed, so neither the
    // one-click run nor the copyable command is offered — only the release
    // link, with the message explaining why.
    assert.ok(!enriched.versionAdvisory?.actions.some((action) => action.kind === "runUpdate"));
    assert.ok(!enriched.versionAdvisory?.actions.some((action) => action.kind === "copyCommand"));
    assert.ok(enriched.versionAdvisory?.actions.some((action) => action.kind === "openUrl"));
    assert.match(enriched.versionAdvisory?.message ?? "", /not installed with Homebrew/i);
    assert.strictEqual(homebrewResolverCalls, 0);
  }),
);

it.effect("waits for Homebrew to publish a newer gh release before offering one-click update", () =>
  Effect.gen(function* () {
    const item = (version: string): SourceControlProviderDiscoveryItem => ({
      kind: "github",
      label: "GitHub",
      executable: "gh",
      status: "available",
      version: Option.some(`gh version ${version} (2026-12-10)`),
      installHint: "Install GitHub CLI.",
      detail: Option.none(),
      auth: {
        status: "authenticated",
        account: Option.some("octocat"),
        host: Option.some("github.com"),
        detail: Option.none(),
      },
    });

    // Routine release behind GitHub, but Homebrew is still on the installed version.
    const waiting = yield* withSourceControlToolVersionAdvisory({
      platform: "darwin",
      packageManager: "homebrew",
      canRunUpdate: true,
      latestVersionResolver: () => Effect.succeed("2.108.0"),
      homebrewVersionResolver: () => Effect.succeed("2.107.0"),
      item: item("2.107.0"),
    });
    assert.strictEqual(waiting.versionAdvisory?.status, "behind_latest");
    assert.strictEqual(waiting.versionAdvisory?.notificationKey, null);
    assert.match(
      waiting.versionAdvisory?.message ?? "",
      /GitHub CLI 2\.108\.0 has not reached Homebrew yet/i,
    );
    assert.ok(!waiting.versionAdvisory?.actions.some((action) => action.kind === "runUpdate"));
    assert.ok(!waiting.versionAdvisory?.actions.some((action) => action.kind === "copyCommand"));
    assert.ok(waiting.versionAdvisory?.actions.some((action) => action.kind === "openUrl"));

    // Homebrew has a newer formula than installed, though still behind the latest GitHub release.
    const partial = yield* withSourceControlToolVersionAdvisory({
      platform: "darwin",
      packageManager: "homebrew",
      canRunUpdate: true,
      latestVersionResolver: () => Effect.succeed("2.108.0"),
      homebrewVersionResolver: () => Effect.succeed("2.107.0"),
      item: item("2.106.0"),
    });
    assert.strictEqual(partial.versionAdvisory?.status, "behind_latest");
    assert.strictEqual(partial.versionAdvisory?.notificationKey, "github-cli:2.108.0");
    assert.match(
      partial.versionAdvisory?.message ?? "",
      /Homebrew currently offers 2\.107\.0, but GitHub CLI 2\.108\.0 has not reached Homebrew yet/i,
    );
    assert.ok(partial.versionAdvisory?.actions.some((action) => action.kind === "runUpdate"));
    assert.ok(partial.versionAdvisory?.actions.some((action) => action.kind === "copyCommand"));

    // Homebrew lookup failed: do not offer a blind upgrade, and explain why.
    const unverifiable = yield* withSourceControlToolVersionAdvisory({
      platform: "darwin",
      packageManager: "homebrew",
      canRunUpdate: true,
      latestVersionResolver: () => Effect.succeed("2.108.0"),
      homebrewVersionResolver: () => Effect.succeed(null),
      item: item("2.107.0"),
    });
    assert.strictEqual(unverifiable.versionAdvisory?.status, "behind_latest");
    assert.strictEqual(unverifiable.versionAdvisory?.notificationKey, null);
    assert.match(
      unverifiable.versionAdvisory?.message ?? "",
      /could not verify GitHub CLI 2\.108\.0 in Homebrew/i,
    );
    assert.ok(!unverifiable.versionAdvisory?.actions.some((action) => action.kind === "runUpdate"));
    assert.ok(
      !unverifiable.versionAdvisory?.actions.some((action) => action.kind === "copyCommand"),
    );

    // Below security floor: still notify even if Homebrew has not caught up yet.
    const securityWaiting = yield* withSourceControlToolVersionAdvisory({
      platform: "darwin",
      packageManager: "homebrew",
      canRunUpdate: true,
      latestVersionResolver: () => Effect.succeed("2.108.0"),
      homebrewVersionResolver: () => Effect.succeed("2.96.0"),
      item: item("2.96.0"),
    });
    assert.strictEqual(securityWaiting.versionAdvisory?.status, "recommended_update");
    assert.strictEqual(securityWaiting.versionAdvisory?.notificationKey, "github-cli:2.108.0");
    assert.match(
      securityWaiting.versionAdvisory?.message ?? "",
      /GitHub CLI 2\.97\.0 has not reached Homebrew yet/i,
    );
    assert.ok(
      !securityWaiting.versionAdvisory?.actions.some((action) => action.kind === "runUpdate"),
    );
  }),
);

it.effect("skips Homebrew and WinGet catalog lookups when GitHub CLI is already current", () =>
  Effect.gen(function* () {
    let homebrewCalls = 0;
    let winGetCalls = 0;
    const item: SourceControlProviderDiscoveryItem = {
      kind: "github",
      label: "GitHub",
      executable: "gh",
      status: "available",
      version: Option.some("gh version 2.108.0 (2026-12-16)"),
      installHint: "Install GitHub CLI.",
      detail: Option.none(),
      auth: {
        status: "authenticated",
        account: Option.some("octocat"),
        host: Option.some("github.com"),
        detail: Option.none(),
      },
    };

    const mac = yield* withSourceControlToolVersionAdvisory({
      platform: "darwin",
      packageManager: "homebrew",
      canRunUpdate: true,
      latestVersionResolver: () => Effect.succeed("2.108.0"),
      homebrewVersionResolver: () => {
        homebrewCalls += 1;
        return Effect.succeed("2.108.0");
      },
      item,
    });
    const win = yield* withSourceControlToolVersionAdvisory({
      platform: "win32",
      canRunUpdate: true,
      latestVersionResolver: () => Effect.succeed("2.108.0"),
      winGetVersionResolver: () => {
        winGetCalls += 1;
        return Effect.succeed("2.108.0");
      },
      item,
    });

    assert.strictEqual(mac.versionAdvisory?.status, "current");
    assert.strictEqual(win.versionAdvisory?.status, "current");
    assert.strictEqual(homebrewCalls, 0);
    assert.strictEqual(winGetCalls, 0);
  }),
);

it.effect("suppresses behind_latest launch notifications while WinGet is still catching up", () =>
  Effect.gen(function* () {
    const item: SourceControlProviderDiscoveryItem = {
      kind: "github",
      label: "GitHub",
      executable: "gh",
      status: "available",
      version: Option.some("gh version 2.107.0"),
      installHint: "Install GitHub CLI.",
      detail: Option.none(),
      auth: {
        status: "authenticated",
        account: Option.some("octocat"),
        host: Option.some("github.com"),
        detail: Option.none(),
      },
    };

    const enriched = yield* withSourceControlToolVersionAdvisory({
      platform: "win32",
      canRunUpdate: true,
      latestVersionResolver: () => Effect.succeed("2.108.0"),
      winGetVersionResolver: () => Effect.succeed("2.107.0"),
      item,
    });

    assert.strictEqual(enriched.versionAdvisory?.status, "behind_latest");
    assert.strictEqual(enriched.versionAdvisory?.notificationKey, null);
    assert.ok(!enriched.versionAdvisory?.actions.some((action) => action.kind === "runUpdate"));
    assert.match(
      enriched.versionAdvisory?.message ?? "",
      /GitHub CLI 2\.108\.0 has not reached WinGet yet/i,
    );
  }),
);

it.effect("resolves and caches Homebrew formula stable versions", () => {
  const requestedUrls: Array<string> = [];
  const httpClient = HttpClient.make((request) => {
    requestedUrls.push(request.url);
    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        Response.json(
          { versions: { stable: "2.108.0", head: "HEAD", bottle: true } },
          { headers: { "content-type": "application/json" } },
        ),
      ),
    );
  });

  return Effect.gen(function* () {
    const resolver = makeLatestHomebrewVersionResolver({ httpClient });
    const first = yield* resolver("github-cli");
    const second = yield* resolver("github-cli");

    assert.strictEqual(first, "2.108.0");
    assert.strictEqual(second, "2.108.0");
    assert.deepStrictEqual(requestedUrls, [homebrewFormulaApiUrl("github-cli")]);
  });
});

it.effect("turns Homebrew formula lookup failures into a cached null version", () => {
  let requestCount = 0;
  const httpClient = HttpClient.make((request) => {
    requestCount += 1;
    return Effect.succeed(HttpClientResponse.fromWeb(request, new Response("", { status: 503 })));
  });

  return Effect.gen(function* () {
    const resolver = makeLatestHomebrewVersionResolver({ httpClient });
    const first = yield* resolver("github-cli");
    const second = yield* resolver("github-cli");

    assert.strictEqual(first, null);
    assert.strictEqual(second, null);
    assert.strictEqual(requestCount, 1);
  });
});

it.effect("rejects malformed or prerelease Homebrew stable versions", () =>
  Effect.gen(function* () {
    for (const stable of ["2.108.bogus", "2.108.0-rc.1", "HEAD", ""]) {
      const httpClient = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json(
              { versions: { stable } },
              { headers: { "content-type": "application/json" } },
            ),
          ),
        ),
      );
      const resolver = makeLatestHomebrewVersionResolver({ httpClient });
      assert.strictEqual(yield* resolver("github-cli"), null);
    }
  }),
);

it.effect("times out when a Homebrew formula response body stalls", () =>
  Effect.gen(function* () {
    const httpClient = HttpClient.make((request) => {
      const stalledBody = new ReadableStream<Uint8Array>({
        start() {
          // Intentionally never enqueue or close.
        },
      });
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(stalledBody, {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        ),
      );
    });
    const resolver = makeLatestHomebrewVersionResolver({ httpClient });
    const fiber = yield* Effect.forkChild(resolver("github-cli"));
    yield* TestClock.adjust("5 seconds");
    const version = yield* Fiber.join(fiber);

    assert.strictEqual(version, null);
  }).pipe(Effect.provide(TestClock.layer())),
);

it.effect("offers one-click Homebrew installs for missing macOS source control tools", () =>
  Effect.gen(function* () {
    const item: SourceControlProviderDiscoveryItem = {
      kind: "github",
      label: "GitHub",
      executable: "gh",
      status: "missing",
      version: Option.none(),
      installHint: "Install GitHub CLI.",
      detail: Option.some("gh was not found on the server PATH."),
      auth: {
        status: "unknown",
        account: Option.none(),
        host: Option.none(),
        detail: Option.none(),
      },
    };
    const enriched = yield* withSourceControlToolVersionAdvisory({
      platform: "darwin",
      packageManager: "homebrew",
      canRunInstall: true,
      latestVersionResolver: () => Effect.succeed(null),
      item,
    });

    assert.strictEqual(enriched.versionAdvisory?.status, "install_available");
    assert.strictEqual(enriched.versionAdvisory?.currentVersion, null);
    assert.deepStrictEqual(enriched.versionAdvisory?.actions.slice(0, 2), [
      {
        label: "Install now",
        kind: "runUpdate",
        target: "github-cli",
        operation: "install",
      },
      { label: "Copy Homebrew command", kind: "copyCommand", value: "brew install gh" },
    ]);
  }),
);

it.effect("caches successful latest-release lookups", () => {
  clearSourceControlToolVersionAdvisoryCacheForTests();
  let requestCount = 0;
  const httpLayer = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) => {
      requestCount += 1;
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          Response.json(
            { tag_name: "v2.99.0" },
            { headers: { "content-type": "application/json" } },
          ),
        ),
      );
    }),
  );

  return Effect.gen(function* () {
    const first = yield* resolveLatestToolVersion("github-cli");
    const second = yield* resolveLatestToolVersion("github-cli");

    assert.strictEqual(first, "2.99.0");
    assert.strictEqual(second, "2.99.0");
    assert.strictEqual(requestCount, 1);
  }).pipe(Effect.provide(httpLayer));
});

it.effect("turns latest-release fetch failures into a null version", () => {
  clearSourceControlToolVersionAdvisoryCacheForTests();
  let requestCount = 0;
  const httpLayer = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) => {
      requestCount += 1;
      return Effect.succeed(HttpClientResponse.fromWeb(request, new Response("", { status: 503 })));
    }),
  );

  return Effect.gen(function* () {
    const first = yield* resolveLatestToolVersion("github-cli");
    const second = yield* resolveLatestToolVersion("github-cli");

    assert.strictEqual(first, null);
    assert.strictEqual(second, null);
    assert.strictEqual(requestCount, 1);
  }).pipe(Effect.provide(httpLayer));
});

it.effect("keys update notifications on the latest release, security floor or not", () =>
  Effect.gen(function* () {
    const item = (version: string): SourceControlProviderDiscoveryItem => ({
      kind: "github",
      label: "GitHub",
      executable: "gh",
      status: "available",
      version: Option.some(`gh version ${version}`),
      installHint: "Install GitHub CLI.",
      detail: Option.none(),
      auth: {
        status: "authenticated",
        account: Option.some("octocat"),
        host: Option.some("github.com"),
        detail: Option.none(),
      },
    });
    const enrich = (version: string) =>
      withSourceControlToolVersionAdvisory({
        platform: "darwin",
        packageManager: "homebrew",
        canRunUpdate: true,
        latestVersionResolver: () => Effect.succeed("2.98.0"),
        homebrewVersionResolver: () => Effect.succeed("2.98.0"),
        item: item(version),
      });

    const behindLatest = yield* enrich("2.97.0");
    assert.strictEqual(behindLatest.versionAdvisory?.status, "behind_latest");
    assert.strictEqual(behindLatest.versionAdvisory?.notificationKey, "github-cli:2.98.0");

    const belowSecurityFloor = yield* enrich("2.92.0");
    assert.strictEqual(belowSecurityFloor.versionAdvisory?.status, "recommended_update");
    assert.strictEqual(belowSecurityFloor.versionAdvisory?.notificationKey, "github-cli:2.98.0");

    const current = yield* enrich("2.98.0");
    assert.strictEqual(current.versionAdvisory?.notificationKey, null);
  }),
);
