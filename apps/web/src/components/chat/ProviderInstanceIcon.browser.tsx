import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerConfig,
  type ServerProvider,
} from "@threadlines/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { cleanup, render } from "vitest-browser-react";

import { useSavedEnvironmentRuntimeStore } from "../../environments/runtime";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { resetServerStateForTests, setServerConfigSnapshot } from "../../rpc/serverState";
import { ProviderInstanceIconById } from "./ProviderInstanceIcon";

const OTHER_COMPUTER = EnvironmentId.make("provider-instance-icon-other-computer");
const CLAUDE = ProviderInstanceId.make("claudeAgent");

/** A computer's config, whose own Claude account carries `displayName`. */
function configWithClaudeAccount(displayName: string): ServerConfig {
  const provider: ServerProvider = {
    instanceId: CLAUDE,
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName,
    accentColor: "#00347D",
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-04-10T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
  };
  return { providers: [provider] } as unknown as ServerConfig;
}

describe("ProviderInstanceIconById", () => {
  beforeEach(() => {
    setServerConfigSnapshot(configWithClaudeAccount("Claude · Home"));
    useSavedEnvironmentRuntimeStore
      .getState()
      .patch(OTHER_COMPUTER, { serverConfig: configWithClaudeAccount("Claude · Work") });
  });

  afterEach(async () => {
    // The icon reads the state the lines below reset.
    await cleanup();
    useSavedEnvironmentRuntimeStore.getState().clear(OTHER_COMPUTER);
    resetServerStateForTests();
  });

  // Both computers call their account "claudeAgent": only the computer tells them apart.
  it.each([
    { scenario: "this computer's account", environmentId: null, instanceId: CLAUDE, mark: "H" },
    {
      scenario: "another computer's account of the same id",
      environmentId: OTHER_COMPUTER,
      instanceId: CLAUDE,
      mark: "W",
    },
    {
      scenario: "no account for an id its computer no longer reports",
      environmentId: OTHER_COMPUTER,
      instanceId: ProviderInstanceId.make("claude_removed"),
      mark: undefined,
    },
  ])("marks $scenario", async ({ environmentId, instanceId, mark }) => {
    const mounted = await render(
      <AppAtomRegistryProvider>
        <ProviderInstanceIconById
          environmentId={environmentId}
          instanceId={instanceId}
          driverKind="claudeAgent"
        />
      </AppAtomRegistryProvider>,
    );

    expect(mounted.container.querySelector("svg")).not.toBeNull();
    const badge = mounted.container.querySelector<HTMLElement>("[data-account-mark]");
    expect(badge?.dataset.accountMark).toBe(mark);
  });
});
