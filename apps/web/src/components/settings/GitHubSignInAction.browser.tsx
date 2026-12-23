import "../../index.css";

import type { GitHubAuthState, LocalApi } from "@threadlines/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import * as Option from "effect/Option";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";

import { resetSourceControlDiscoveryStateForTests } from "../../lib/sourceControlDiscoveryState";
import { resetTestPage } from "../../lib/testPage.browser-harness";
import { __resetLocalApiForTests } from "../../localApi";
import { AppAtomRegistryProvider, resetAppAtomRegistryForTests } from "../../rpc/atomRegistry";
import { GitHubSignInAction } from "./GitHubSignInAction";

describe("GitHubSignInAction", () => {
  let mounted: Awaited<ReturnType<typeof render>> | null = null;

  beforeEach(async () => {
    await __resetLocalApiForTests();
    resetAppAtomRegistryForTests();
  });

  afterEach(async () => {
    await mounted?.unmount();
    mounted = null;
    resetSourceControlDiscoveryStateForTests();
    resetAppAtomRegistryForTests();
    await __resetLocalApiForTests();
    Reflect.deleteProperty(window, "nativeApi");
    await resetTestPage();
  });

  it("opens GitHub's page once when its sign-in code arrives", async () => {
    const verificationUrl = "https://github.com/login/device";
    let githubAuth: GitHubAuthState = {
      status: "idle",
      verificationUrl: null,
      userCode: null,
      message: null,
    };
    const openExternal = vi.fn(async () => {});
    window.nativeApi = {
      server: {
        discoverSourceControl: async () => ({
          versionControlSystems: [],
          sourceControlProviders: [
            {
              kind: "github",
              label: "GitHub",
              executable: "gh",
              status: "available",
              version: Option.some("2.108.0"),
              installHint: "Install GitHub CLI.",
              detail: Option.none(),
              auth: {
                status: "unauthenticated",
                account: Option.none(),
                host: Option.none(),
                detail: Option.none(),
              },
            },
          ],
        }),
        getSourceControlSetup: async () => ({ tools: [], githubAuth }),
        // The code comes from a later poll, after the row has made room for it.
        startGitHubAuth: async () => {
          const started = { ...githubAuth, status: "running" as const };
          githubAuth = { ...started, verificationUrl, userCode: "ABCD-1234" };
          return started;
        },
      },
      shell: { openExternal },
    } as unknown as LocalApi;
    mounted = await render(
      <QueryClientProvider client={new QueryClient()}>
        <AppAtomRegistryProvider>
          <GitHubSignInAction environmentId={null} />
        </AppAtomRegistryProvider>
      </QueryClientProvider>,
    );

    await page.getByRole("button", { name: "Sign in to GitHub" }).click();
    await expect.element(page.getByText("ABCD-1234", { exact: true })).toBeVisible();
    await expect.poll(() => openExternal.mock.calls).toEqual([[verificationUrl]]);
  });
});
