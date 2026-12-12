import {
  ACP_REGISTRY_DRIVER_KIND,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { ProviderUpdateCandidate } from "../ProviderUpdateLaunchNotification.logic";
import { confirmedAgentUpdate, fleetAgents } from "./fleetSoftware.logic";

const codex: ProviderUpdateCandidate = {
  driver: ProviderDriverKind.make("codex"),
  instanceId: ProviderInstanceId.make("codex"),
  enabled: true,
  installed: true,
  status: "ready",
  auth: { status: "authenticated" },
  version: "1.0",
  checkedAt: "2026-12-11T12:00:00.000Z",
  models: [],
  skills: [],
  slashCommands: [],
  versionAdvisory: {
    currentVersion: "1.0",
    latestVersion: "1.1",
    status: "behind_latest",
    canUpdate: true,
    updateCommand: "update",
    canInstall: false,
    installCommand: null,
    checkedAt: null,
    message: null,
  },
};
const second = { ...codex, instanceId: ProviderInstanceId.make("work") };

function community(id: string, recipeDigest: string): ProviderUpdateCandidate {
  return {
    ...codex,
    driver: ACP_REGISTRY_DRIVER_KIND,
    instanceId: ProviderInstanceId.make(id),
    community: {
      agentId: id,
      authors: [],
      website: null,
      repository: null,
      iconSvg: null,
      source: "npm",
      packageSpec: id,
      host: null,
      verification: "packageRegistry",
      confirmedRecipeDigest: null,
      reportedVersionChanged: false,
      signIn: { methods: [], selected: null, canSignOut: false },
      updateCandidate: { version: "1.1", recipeDigest },
    },
  };
}

describe("Fleet software", () => {
  it("groups a shared program once and refuses conflicting commands or another active instance", () => {
    expect(fleetAgents([second, codex])).toMatchObject([
      { key: "codex", canUpdate: true, candidate: codex },
    ]);
    const conflict = {
      ...second,
      versionAdvisory: { ...second.versionAdvisory, updateCommand: "other" },
    };
    expect(confirmedAgentUpdate(codex, [codex, conflict])).toBeNull();
    const running: ServerProvider = {
      ...second,
      updateState: {
        status: "running",
        startedAt: null,
        finishedAt: null,
        message: null,
        output: null,
      },
    };
    expect(fleetAgents([codex, running])).toMatchObject([{ provider: running, canUpdate: false }]);
    expect(confirmedAgentUpdate(codex, [codex, running])).toBeNull();
  });

  it("never dispatches a withdrawn, disabled or manual offer", () => {
    expect(confirmedAgentUpdate(codex, [])).toBeNull();
    expect(confirmedAgentUpdate(codex, [second])).toBeNull();
    expect(confirmedAgentUpdate(codex, [{ ...codex, enabled: false }])).toBeNull();
    expect(
      confirmedAgentUpdate(codex, [
        { ...codex, versionAdvisory: { ...codex.versionAdvisory, canUpdate: false } },
      ]),
    ).toBeNull();
  });

  it("keeps community agents separate and sends only the reviewed recipe", () => {
    const a = community("first", "abc");
    const b = community("second", "xyz");
    expect(fleetAgents([a, b])).toHaveLength(2);
    expect(confirmedAgentUpdate(a, [a, b])).toEqual({
      provider: a.driver,
      instanceId: a.instanceId,
      recipeDigest: "abc",
    });
    expect(confirmedAgentUpdate(a, [community("first", "def"), b])).toBeNull();
    expect(
      confirmedAgentUpdate(a, [{ ...a, community: { ...a.community!, updateCandidate: null } }]),
    ).toBeNull();
  });
});
