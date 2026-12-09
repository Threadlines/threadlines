import { EnvironmentId } from "@threadlines/contracts";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  resetPrimaryEnvironmentDescriptorForTests,
  writePrimaryEnvironmentDescriptor,
} from "../environments/primary";
import {
  cancelAzureDevOpsSignIn,
  signInAzureDevOpsPat,
  signInSourceControlToken,
  signOutAzureDevOps,
  signOutSourceControlHost,
  startAzureDevOpsSignIn,
  supportsAzureDevOpsHostAuth,
  supportsGiteaHostAuth,
  supportsGitHubAccountSwitch,
  switchGitHubAccount,
} from "./sourceControlDiscoveryState";

describe("sourceControlDiscoveryState Gitea capability gating", () => {
  afterEach(() => {
    resetPrimaryEnvironmentDescriptorForTests();
  });

  it("blocks Gitea token sign-in and sign-out when giteaHostAuth is absent even if sourceControlHostAuth is true", async () => {
    const envId = EnvironmentId.make("env-no-gitea");
    writePrimaryEnvironmentDescriptor({
      environmentId: envId,
      label: "Older server",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.0.9",
      capabilities: {
        repositoryIdentity: true,
        sourceControlHostAuth: true,
      },
    });

    expect(supportsGiteaHostAuth({ environmentId: envId })).toBe(false);
    await expect(
      signInSourceControlToken({
        environmentId: envId,
        provider: "gitea",
        host: "codeberg.org",
        token: "tok-123",
      }),
    ).rejects.toThrow(/Update the connected server before signing in to Gitea or Forgejo/i);
    await expect(
      signOutSourceControlHost({
        environmentId: envId,
        provider: "gitea",
        host: "codeberg.org",
      }),
    ).rejects.toThrow(/Update the connected server before signing out of Gitea or Forgejo/i);
  });

  it("reports supportsGiteaHostAuth true when the server advertises giteaHostAuth", () => {
    const envId = EnvironmentId.make("env-with-gitea");
    writePrimaryEnvironmentDescriptor({
      environmentId: envId,
      label: "Current server",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.1.0",
      capabilities: {
        repositoryIdentity: true,
        sourceControlHostAuth: true,
        giteaHostAuth: true,
      },
    });

    expect(supportsGiteaHostAuth({ environmentId: envId })).toBe(true);
  });

  it("gates GitHub account switch and Azure DevOps host auth independently of sourceControlHostAuth", async () => {
    const legacyEnv = EnvironmentId.make("env-phase7a-legacy");
    writePrimaryEnvironmentDescriptor({
      environmentId: legacyEnv,
      label: "Older server",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.13.0",
      capabilities: {
        repositoryIdentity: true,
        sourceControlHostAuth: true,
        giteaHostAuth: true,
      },
    });

    expect(supportsGitHubAccountSwitch({ environmentId: legacyEnv })).toBe(false);
    expect(supportsAzureDevOpsHostAuth({ environmentId: legacyEnv })).toBe(false);
    await expect(
      switchGitHubAccount({ environmentId: legacyEnv, host: "github.com", account: "personal" }),
    ).rejects.toThrow(/switching GitHub accounts/i);
    await expect(startAzureDevOpsSignIn({ environmentId: legacyEnv })).rejects.toThrow(
      /signing in to Azure DevOps/i,
    );
    await expect(cancelAzureDevOpsSignIn({ environmentId: legacyEnv })).rejects.toThrow(
      /cancelling Azure DevOps/i,
    );
    await expect(
      signInAzureDevOpsPat({ environmentId: legacyEnv, organization: "contoso", token: "pat" }),
    ).rejects.toThrow(/signing in to Azure DevOps with a token/i);
    await expect(
      signOutAzureDevOps({ environmentId: legacyEnv, mode: "entra", account: "alice@contoso.com" }),
    ).rejects.toThrow(/signing out of Azure DevOps/i);

    const currentEnv = EnvironmentId.make("env-phase7a-current");
    writePrimaryEnvironmentDescriptor({
      environmentId: currentEnv,
      label: "Current server",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.14.0",
      capabilities: {
        repositoryIdentity: true,
        sourceControlHostAuth: true,
        gitHubAccountSwitch: true,
        azureDevOpsHostAuth: true,
      },
    });
    expect(supportsGitHubAccountSwitch({ environmentId: currentEnv })).toBe(true);
    expect(supportsAzureDevOpsHostAuth({ environmentId: currentEnv })).toBe(true);
  });
});
