import { EnvironmentId } from "@threadlines/contracts";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  resetPrimaryEnvironmentDescriptorForTests,
  writePrimaryEnvironmentDescriptor,
} from "../environments/primary";
import {
  signInSourceControlToken,
  signOutSourceControlHost,
  supportsGiteaHostAuth,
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
});
