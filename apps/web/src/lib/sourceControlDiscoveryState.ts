import { useAtomValue } from "@effect/atom-react";
import {
  IDLE_AZURE_DEVOPS_AUTH,
  type SourceControlDiscoveryTarget,
  type SourceControlDiscoveryState,
  createSourceControlDiscoveryManager,
  getSourceControlDiscoveryTargetKey,
  sourceControlDiscoveryStateAtom,
  createSourceControlSetupManager,
  sourceControlSetupStateAtom,
} from "@threadlines/client-runtime";
import {
  EnvironmentId,
  type AzureDevOpsPatSignInInput,
  type AzureDevOpsSignOutInput,
  type BitbucketCredentialsSaveInput,
  type GitHubAccountSwitchInput,
  type LocalApi,
  type SourceControlDiscoveryResult,
  type SourceControlHostAuthResult,
  type SourceControlHostSignOutInput,
  type SourceControlProviderAuth,
  type SourceControlTokenSignInInput,
  type SourceControlToolUpdateInput,
  type SourceControlToolUpdateResult,
} from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";
import { useEffect } from "react";

import { readPrimaryEnvironmentDescriptor } from "../environments/primary";
import { readEnvironmentConnection, readEnvironmentDescriptor } from "../environments/runtime";
import { readLocalApi } from "../localApi";
import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  notifySourceControlAuthChanged,
  registerSourceControlDiscoveryRefresher,
  registerSourceControlReconnectRefresher,
  resetSourceControlAuthEventsForTests,
  subscribeSourceControlAuthChanges,
} from "./sourceControlAuthEvents";

export { subscribeSourceControlAuthChanges };

const SOURCE_CONTROL_DISCOVERY_TARGET = { key: "primary" } as const;
const SOURCE_CONTROL_DISCOVERY_STALE_TIME_MS = 30_000;
const SOURCE_CONTROL_DISCOVERY_IDLE_TTL_MS = 5 * 60_000;
const DEFAULT_GITHUB_HOST = "github.com";

interface SourceControlDiscoveryTargetInput {
  readonly environmentId?: EnvironmentId | null | undefined;
}

function resolveTargetEnvironmentId(
  input?: SourceControlDiscoveryTargetInput,
): EnvironmentId | null {
  if (input?.environmentId) return input.environmentId;
  return readPrimaryEnvironmentDescriptor()?.environmentId ?? null;
}

function resolveKeyEnvironmentId(key: string): EnvironmentId | null {
  if (key === SOURCE_CONTROL_DISCOVERY_TARGET.key) {
    return readPrimaryEnvironmentDescriptor()?.environmentId ?? null;
  }
  return key.length > 0 ? EnvironmentId.make(key) : null;
}

/** Whether the target server advertises in-app host authentication capabilities. */
export function supportsSourceControlHostAuth(input?: SourceControlDiscoveryTargetInput): boolean {
  const environmentId = input?.environmentId ?? null;
  if (!environmentId) {
    return readPrimaryEnvironmentDescriptor()?.capabilities.sourceControlHostAuth === true;
  }
  const primary = readPrimaryEnvironmentDescriptor();
  if (primary?.environmentId === environmentId) {
    return primary.capabilities.sourceControlHostAuth === true;
  }
  return readEnvironmentDescriptor(environmentId)?.capabilities.sourceControlHostAuth === true;
}

/** Whether the target server advertises Gitea / Forgejo host token authentication. */
export function supportsGiteaHostAuth(input?: SourceControlDiscoveryTargetInput): boolean {
  const environmentId = input?.environmentId ?? null;
  if (!environmentId) {
    return readPrimaryEnvironmentDescriptor()?.capabilities.giteaHostAuth === true;
  }
  const primary = readPrimaryEnvironmentDescriptor();
  if (primary?.environmentId === environmentId) {
    return primary.capabilities.giteaHostAuth === true;
  }
  return readEnvironmentDescriptor(environmentId)?.capabilities.giteaHostAuth === true;
}

/** Whether the target server supports switching the active GitHub account on a host. */
export function supportsGitHubAccountSwitch(input?: SourceControlDiscoveryTargetInput): boolean {
  const environmentId = input?.environmentId ?? null;
  if (!environmentId) {
    return readPrimaryEnvironmentDescriptor()?.capabilities.gitHubAccountSwitch === true;
  }
  const primary = readPrimaryEnvironmentDescriptor();
  if (primary?.environmentId === environmentId) {
    return primary.capabilities.gitHubAccountSwitch === true;
  }
  return readEnvironmentDescriptor(environmentId)?.capabilities.gitHubAccountSwitch === true;
}

/** Whether the target server supports guided in-app Azure DevOps sign-in and sign-out. */
export function supportsAzureDevOpsHostAuth(input?: SourceControlDiscoveryTargetInput): boolean {
  const environmentId = input?.environmentId ?? null;
  if (!environmentId) {
    return readPrimaryEnvironmentDescriptor()?.capabilities.azureDevOpsHostAuth === true;
  }
  const primary = readPrimaryEnvironmentDescriptor();
  if (primary?.environmentId === environmentId) {
    return primary.capabilities.azureDevOpsHostAuth === true;
  }
  return readEnvironmentDescriptor(environmentId)?.capabilities.azureDevOpsHostAuth === true;
}

/** The server whose Git and GitHub tools act: the primary computer's, or the one named. */
export function readSourceControlServer(
  input?: SourceControlDiscoveryTargetInput,
): LocalApi["server"] | null {
  const target = sourceControlDiscoveryTarget(input);
  if (target.key === SOURCE_CONTROL_DISCOVERY_TARGET.key) {
    const primaryEnvironmentId = readPrimaryEnvironmentDescriptor()?.environmentId ?? null;
    const primaryConnection = primaryEnvironmentId
      ? readEnvironmentConnection(primaryEnvironmentId)
      : null;
    if (primaryConnection) return primaryConnection.client.server;
    try {
      return readLocalApi()?.server ?? null;
    } catch {
      return null;
    }
  }

  return target.key
    ? (readEnvironmentConnection(EnvironmentId.make(target.key))?.client.server ?? null)
    : null;
}

function sourceControlDiscoveryTarget(
  input?: SourceControlDiscoveryTargetInput,
): SourceControlDiscoveryTarget {
  const environmentId = input?.environmentId ?? null;
  if (!environmentId) {
    return SOURCE_CONTROL_DISCOVERY_TARGET;
  }
  return readPrimaryEnvironmentDescriptor()?.environmentId === environmentId
    ? SOURCE_CONTROL_DISCOVERY_TARGET
    : { key: environmentId };
}

export const sourceControlDiscoveryManager = createSourceControlDiscoveryManager({
  getRegistry: () => appAtomRegistry,
  getClient: (key) =>
    readSourceControlServer(
      key === SOURCE_CONTROL_DISCOVERY_TARGET.key
        ? undefined
        : { environmentId: EnvironmentId.make(key) },
    ),
});

export const sourceControlSetupManager = createSourceControlSetupManager({
  getRegistry: () => appAtomRegistry,
  getClient: (key) =>
    readSourceControlServer(
      key === SOURCE_CONTROL_DISCOVERY_TARGET.key
        ? undefined
        : { environmentId: EnvironmentId.make(key) },
    ),
  onSettled: (key) => {
    const state = appAtomRegistry.get(sourceControlSetupStateAtom(key));
    if (state.githubAuth.status === "succeeded" || state.azureAuth?.status === "succeeded") {
      notifySourceControlAuthChanged(resolveKeyEnvironmentId(key));
    }
    void sourceControlDiscoveryManager.refresh({ key }, undefined, { force: true });
  },
});

export function useSourceControlSetup(input?: SourceControlDiscoveryTargetInput) {
  const key = sourceControlDiscoveryTarget(input).key ?? SOURCE_CONTROL_DISCOVERY_TARGET.key;
  useEffect(() => sourceControlSetupManager.watch(key), [key]);
  return useAtomValue(sourceControlSetupStateAtom(key));
}

export async function startGitHubSignIn(
  input?: SourceControlDiscoveryTargetInput & { readonly host?: string },
): Promise<void> {
  const server = readSourceControlServer(input);
  if (!server) throw new Error("This environment is not connected.");
  const host = input?.host?.trim();
  const isCustomHost = Boolean(host && host.toLowerCase() !== DEFAULT_GITHUB_HOST);
  if (isCustomHost && !supportsSourceControlHostAuth(input)) {
    throw new Error("Update the connected server before signing in to a custom GitHub host.");
  }
  const key = sourceControlDiscoveryTarget(input).key ?? SOURCE_CONTROL_DISCOVERY_TARGET.key;
  // Omit the payload for default github.com so older servers receive `{}`.
  const githubAuth = isCustomHost
    ? await server.startGitHubAuth({ host: host! })
    : await server.startGitHubAuth();
  const current = appAtomRegistry.get(sourceControlSetupStateAtom(key));
  sourceControlSetupManager.store(key, { ...current, githubAuth });
  void sourceControlSetupManager.refresh(key);
}

export async function cancelGitHubSignIn(
  input?: SourceControlDiscoveryTargetInput & { readonly host?: string },
): Promise<void> {
  const server = readSourceControlServer(input);
  if (!server) throw new Error("This environment is not connected.");
  const host = input?.host?.trim();
  const useCustomHost = Boolean(
    host && host.toLowerCase() !== DEFAULT_GITHUB_HOST && supportsSourceControlHostAuth(input),
  );
  if (useCustomHost) {
    await server.cancelGitHubAuth({ host: host! });
  } else {
    await server.cancelGitHubAuth();
  }
  const key = sourceControlDiscoveryTarget(input).key ?? SOURCE_CONTROL_DISCOVERY_TARGET.key;
  const current = appAtomRegistry.get(sourceControlSetupStateAtom(key));
  sourceControlSetupManager.store(key, {
    ...current,
    githubAuth: {
      status: "cancelled",
      ...(host ? { host } : {}),
      verificationUrl: null,
      userCode: null,
      message: null,
    },
  });
  await sourceControlSetupManager.refresh(key);
}

export async function switchGitHubAccount(
  input: SourceControlDiscoveryTargetInput & GitHubAccountSwitchInput,
): Promise<SourceControlHostAuthResult> {
  if (!supportsGitHubAccountSwitch(input)) {
    throw new Error("Update the connected server before switching GitHub accounts.");
  }
  const server = readSourceControlServer(input);
  if (!server) throw new Error("This environment is not connected.");
  const result = await server.switchGitHubAccount({
    host: input.host,
    account: input.account,
  });
  notifySourceControlAuthChanged(resolveTargetEnvironmentId(input));
  await refreshSourceControlDiscovery({ environmentId: input.environmentId, force: true });
  return result;
}

export async function startAzureDevOpsSignIn(
  input?: SourceControlDiscoveryTargetInput,
): Promise<void> {
  if (!supportsAzureDevOpsHostAuth(input)) {
    throw new Error("Update the connected server before signing in to Azure DevOps from Settings.");
  }
  const server = readSourceControlServer(input);
  if (!server) throw new Error("This environment is not connected.");
  const key = sourceControlDiscoveryTarget(input).key ?? SOURCE_CONTROL_DISCOVERY_TARGET.key;
  const azureAuth = await server.startAzureDevOpsAuth();
  const current = appAtomRegistry.get(sourceControlSetupStateAtom(key));
  sourceControlSetupManager.store(key, { ...current, azureAuth });
  void sourceControlSetupManager.refresh(key);
}

export async function cancelAzureDevOpsSignIn(
  input?: SourceControlDiscoveryTargetInput,
): Promise<void> {
  if (!supportsAzureDevOpsHostAuth(input)) {
    throw new Error("Update the connected server before cancelling Azure DevOps sign-in.");
  }
  const server = readSourceControlServer(input);
  if (!server) throw new Error("This environment is not connected.");
  await server.cancelAzureDevOpsAuth();
  const key = sourceControlDiscoveryTarget(input).key ?? SOURCE_CONTROL_DISCOVERY_TARGET.key;
  const current = appAtomRegistry.get(sourceControlSetupStateAtom(key));
  sourceControlSetupManager.store(key, {
    ...current,
    azureAuth: {
      status: "cancelled",
      verificationUrl: null,
      userCode: null,
      message: null,
    },
  });
  await sourceControlSetupManager.refresh(key);
}

export async function signInAzureDevOpsPat(
  input: SourceControlDiscoveryTargetInput & AzureDevOpsPatSignInInput,
): Promise<SourceControlHostAuthResult> {
  if (!supportsAzureDevOpsHostAuth(input)) {
    throw new Error("Update the connected server before signing in to Azure DevOps with a token.");
  }
  const server = readSourceControlServer(input);
  if (!server) throw new Error("This environment is not connected.");
  const result = await server.signInAzureDevOpsPat({
    organization: input.organization,
    token: input.token,
  });
  notifySourceControlAuthChanged(resolveTargetEnvironmentId(input));
  await refreshSourceControlDiscovery({ environmentId: input.environmentId, force: true });
  return result;
}

export async function signOutAzureDevOps(
  input: SourceControlDiscoveryTargetInput & AzureDevOpsSignOutInput,
): Promise<SourceControlHostAuthResult> {
  if (!supportsAzureDevOpsHostAuth(input)) {
    throw new Error("Update the connected server before signing out of Azure DevOps.");
  }
  const server = readSourceControlServer(input);
  if (!server) throw new Error("This environment is not connected.");
  const payload: AzureDevOpsSignOutInput =
    input.mode === "entra"
      ? { mode: "entra", account: input.account }
      : { mode: "pat", organization: input.organization };
  const result = await server.signOutAzureDevOps(payload);
  if (input.mode === "entra") {
    const key = sourceControlDiscoveryTarget(input).key ?? SOURCE_CONTROL_DISCOVERY_TARGET.key;
    const current = appAtomRegistry.get(sourceControlSetupStateAtom(key));
    sourceControlSetupManager.store(key, {
      ...current,
      azureAuth: IDLE_AZURE_DEVOPS_AUTH,
    });
  }
  notifySourceControlAuthChanged(resolveTargetEnvironmentId(input));
  await refreshSourceControlDiscovery({ environmentId: input.environmentId, force: true });
  return result;
}

export async function signInSourceControlToken(
  input: SourceControlDiscoveryTargetInput & SourceControlTokenSignInInput,
): Promise<SourceControlHostAuthResult> {
  if (input.provider === "gitea" && !supportsGiteaHostAuth(input)) {
    throw new Error("Update the connected server before signing in to Gitea or Forgejo.");
  }
  if (!supportsSourceControlHostAuth(input)) {
    throw new Error("Update the connected server before signing in with a token.");
  }
  const server = readSourceControlServer(input);
  if (!server) throw new Error("This environment is not connected.");
  const result = await server.signInSourceControlToken({
    provider: input.provider,
    ...(input.host !== undefined ? { host: input.host } : {}),
    token: input.token,
  });
  notifySourceControlAuthChanged(resolveTargetEnvironmentId(input));
  await refreshSourceControlDiscovery({ environmentId: input.environmentId, force: true });
  return result;
}

export async function signOutSourceControlHost(
  input: SourceControlDiscoveryTargetInput & SourceControlHostSignOutInput,
): Promise<SourceControlHostAuthResult> {
  if (input.provider === "gitea" && !supportsGiteaHostAuth(input)) {
    throw new Error("Update the connected server before signing out of Gitea or Forgejo.");
  }
  if (!supportsSourceControlHostAuth(input)) {
    throw new Error("Update the connected server before signing out of a host.");
  }
  const server = readSourceControlServer(input);
  if (!server) throw new Error("This environment is not connected.");
  const result = await server.signOutSourceControlHost({
    provider: input.provider,
    host: input.host,
    ...(input.account !== undefined ? { account: input.account } : {}),
  });
  notifySourceControlAuthChanged(resolveTargetEnvironmentId(input));
  await refreshSourceControlDiscovery({ environmentId: input.environmentId, force: true });
  return result;
}

export async function saveBitbucketCredentials(
  input: SourceControlDiscoveryTargetInput & BitbucketCredentialsSaveInput,
): Promise<SourceControlProviderAuth> {
  if (!supportsSourceControlHostAuth(input)) {
    throw new Error("Update the connected server before saving Bitbucket credentials.");
  }
  const server = readSourceControlServer(input);
  if (!server) throw new Error("This environment is not connected.");
  const payload: BitbucketCredentialsSaveInput =
    input.authType === "api-token"
      ? { authType: "api-token", email: input.email, apiToken: input.apiToken }
      : {
          authType: "access-token",
          accessToken: input.accessToken,
          ...(input.repository !== undefined ? { repository: input.repository } : {}),
        };
  const result = await server.saveBitbucketCredentials(payload);
  notifySourceControlAuthChanged(resolveTargetEnvironmentId(input));
  await refreshSourceControlDiscovery({ environmentId: input.environmentId, force: true });
  return result;
}

export async function clearBitbucketCredentials(
  input?: SourceControlDiscoveryTargetInput,
): Promise<SourceControlProviderAuth> {
  if (!supportsSourceControlHostAuth(input)) {
    throw new Error("Update the connected server before removing Bitbucket credentials.");
  }
  const server = readSourceControlServer(input);
  if (!server) throw new Error("This environment is not connected.");
  const result = await server.clearBitbucketCredentials();
  notifySourceControlAuthChanged(resolveTargetEnvironmentId(input));
  await refreshSourceControlDiscovery({ environmentId: input?.environmentId, force: true });
  return result;
}

const sourceControlDiscoveryAutoRefreshAtom = Atom.family((targetKey: string) =>
  Atom.make(() =>
    Effect.promise(() => sourceControlDiscoveryManager.refresh({ key: targetKey })),
  ).pipe(
    Atom.swr({
      staleTime: SOURCE_CONTROL_DISCOVERY_STALE_TIME_MS,
      revalidateOnMount: true,
    }),
    Atom.setIdleTTL(SOURCE_CONTROL_DISCOVERY_IDLE_TTL_MS),
    Atom.withLabel(`source-control-discovery:auto-refresh:${targetKey}`),
  ),
);

export function refreshSourceControlDiscovery(
  input?: SourceControlDiscoveryTargetInput & { readonly force?: boolean },
): Promise<SourceControlDiscoveryResult | null> {
  return sourceControlDiscoveryManager.refresh(
    sourceControlDiscoveryTarget(input),
    undefined,
    input?.force === true ? { force: true } : undefined,
  );
}

registerSourceControlDiscoveryRefresher((environmentId) => {
  void refreshSourceControlDiscovery({ environmentId, force: true });
});

registerSourceControlReconnectRefresher((environmentId) => {
  const snapshot = getSourceControlDiscoverySnapshot({ environmentId });
  if (snapshot.data !== null || snapshot.error !== null) {
    void refreshSourceControlDiscoveryAfterReconnect({ environmentId });
  }
});

export function refreshSourceControlDiscoveryAfterReconnect(
  input?: SourceControlDiscoveryTargetInput,
): Promise<SourceControlDiscoveryResult | null> {
  return sourceControlDiscoveryManager.refresh(sourceControlDiscoveryTarget(input), undefined, {
    force: true,
  });
}

export async function updateSourceControlTool(
  input: SourceControlDiscoveryTargetInput & SourceControlToolUpdateInput,
): Promise<SourceControlToolUpdateResult> {
  const server = readSourceControlServer(input);
  if (!server) {
    throw new Error("The selected server environment is not connected.");
  }

  const target = sourceControlDiscoveryTarget(input);
  sourceControlSetupManager.markToolPending(
    target.key ?? SOURCE_CONTROL_DISCOVERY_TARGET.key,
    input,
  );
  try {
    const result = await server.updateSourceControlTool({
      target: input.target,
      ...(input.operation ? { operation: input.operation } : {}),
    });
    sourceControlDiscoveryManager.storeResult(
      sourceControlDiscoveryTarget(input),
      result.discovery,
    );
    return result;
  } finally {
    void sourceControlSetupManager.refresh(target.key ?? SOURCE_CONTROL_DISCOVERY_TARGET.key);
  }
}

export function getSourceControlDiscoverySnapshot(
  input?: SourceControlDiscoveryTargetInput,
): SourceControlDiscoveryState {
  return sourceControlDiscoveryManager.getSnapshot(sourceControlDiscoveryTarget(input));
}

export function resetSourceControlDiscoveryStateForTests(): void {
  sourceControlDiscoveryManager.reset();
  sourceControlSetupManager.reset();
  resetSourceControlAuthEventsForTests();
}

export function useSourceControlDiscovery(
  input?: SourceControlDiscoveryTargetInput,
): SourceControlDiscoveryState {
  const targetKey =
    getSourceControlDiscoveryTargetKey(sourceControlDiscoveryTarget(input)) ??
    SOURCE_CONTROL_DISCOVERY_TARGET.key;

  useAtomValue(sourceControlDiscoveryAutoRefreshAtom(targetKey));

  return useAtomValue(sourceControlDiscoveryStateAtom(targetKey));
}
