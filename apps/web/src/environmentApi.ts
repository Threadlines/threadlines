import type { EnvironmentId, EnvironmentApi } from "@threadlines/contracts";
import { useSyncExternalStore } from "react";

import type { WsRpcClient } from "./rpc/wsRpcClient";
import { readEnvironmentConnection, subscribeEnvironmentConnections } from "./environments/runtime";

const environmentApiOverridesForTests = new Map<EnvironmentId, EnvironmentApi>();

export function createEnvironmentApi(rpcClient: WsRpcClient): EnvironmentApi {
  return {
    terminal: {
      open: (input) => rpcClient.terminal.open(input as never),
      write: (input) => rpcClient.terminal.write(input as never),
      resize: (input) => rpcClient.terminal.resize(input as never),
      clear: (input) => rpcClient.terminal.clear(input as never),
      restart: (input) => rpcClient.terminal.restart(input as never),
      close: (input) => rpcClient.terminal.close(input as never),
      resolveInterrupted: (input) => rpcClient.terminal.resolveInterrupted(input as never),
      resolvePortInUse: (input) => rpcClient.terminal.resolvePortInUse(input as never),
      onEvent: (input, callback) => rpcClient.terminal.onEvent(input, callback),
    },
    realtime: {
      appendAudio: rpcClient.realtime.appendAudio,
      subscribeAudio: (input, callback, options?: { readonly onComplete?: () => void }) =>
        rpcClient.realtime.subscribeAudio(input, callback, options),
    },
    dictation: {
      subscribeStatus: (callback) => rpcClient.dictation.subscribeStatus(callback),
      downloadModel: rpcClient.dictation.downloadModel,
      cancelDownload: rpcClient.dictation.cancelDownload,
      removeModel: rpcClient.dictation.removeModel,
      warmUp: rpcClient.dictation.warmUp,
      transcribe: rpcClient.dictation.transcribe,
    },
    previewAutomation: {
      connect: (input, listener, options) =>
        rpcClient.previewAutomation.connect(input, listener, options),
      respond: (response) => rpcClient.previewAutomation.respond(response),
      progress: (progress) => rpcClient.previewAutomation.progress(progress),
      connectClient: (input, listener, options) =>
        rpcClient.previewAutomation.connectClient(input, listener, options),
      claim: (claim) => rpcClient.previewAutomation.claim(claim),
      active: (activity) => rpcClient.previewAutomation.active(activity),
    },
    computer: {
      getState: (input) => rpcClient.computer.getState(input),
      subscribeState: (listener) => rpcClient.computer.subscribeState(listener),
      respondApproval: (input) => rpcClient.computer.respondApproval(input),
      refreshApprovalTabs: (input) => rpcClient.computer.refreshApprovalTabs(input),
      pauseGrant: (input) => rpcClient.computer.pauseGrant(input),
      stopGrant: (input) => rpcClient.computer.stopGrant(input),
      stopAll: (input) => rpcClient.computer.stopAll(input),
      updateAppList: (input) => rpcClient.computer.updateAppList(input),
      disconnectChrome: (input) => rpcClient.computer.disconnectChrome(input),
    },
    device: {
      list: rpcClient.device.list,
      updateTool: rpcClient.device.updateTool,
      open: rpcClient.device.open,
      close: rpcClient.device.close,
      shutdown: rpcClient.device.shutdown,
      detail: rpcClient.device.detail,
      action: rpcClient.device.action,
      logs: rpcClient.device.logs,
      subscribeState: (listener) => rpcClient.device.subscribeState(listener),
      channel: {
        open: (input, listener, onClosed) =>
          rpcClient.device.channelOpen(input, listener, { onComplete: onClosed }),
        send: rpcClient.device.channelSend,
        credit: rpcClient.device.channelCredit,
      },
    },
    previewLoopback: {
      open: (input, listener, onClosed) =>
        rpcClient.previewLoopback.open(input, listener, { onComplete: onClosed }),
      write: (input) => rpcClient.previewLoopback.write(input),
      credit: (input) => rpcClient.previewLoopback.credit(input),
      localServers: (input) => rpcClient.previewLoopback.localServers(input),
    },
    previewRemote: {
      status: (input) => rpcClient.previewRemote.status(input),
      command: (input) => rpcClient.previewRemote.command(input),
    },
    settings: {
      update: rpcClient.server.updateSettings,
    },
    projects: {
      searchEntries: rpcClient.projects.searchEntries,
      writeFile: rpcClient.projects.writeFile,
      restoreOriginal: rpcClient.projects.restoreOriginal,
      listEntries: rpcClient.projects.listEntries,
      readFile: rpcClient.projects.readFile,
      readMediaChunk: rpcClient.projects.readMediaChunk,
      favicon: rpcClient.projects.favicon,
    },
    backgroundRuns: {
      readOutput: rpcClient.server.readBackgroundRunOutput,
      readCommandOutput: rpcClient.server.readCommandOutput,
    },
    mcpApps: {
      load: rpcClient.server.loadMcpApp,
      callTool: rpcClient.server.callMcpAppTool,
    },
    fleetUpdate: rpcClient.server.fleetUpdate,
    providers: {
      updateProvider: rpcClient.server.updateProvider,
      getExtensions: rpcClient.server.getProviderExtensions,
      startExtensionMcpOAuth: rpcClient.server.startProviderExtensionMcpOAuth,
      getExtensionOperationStatus: rpcClient.server.getProviderExtensionOperationStatus,
      reloadExtensionMcpServers: rpcClient.server.reloadProviderExtensionMcpServers,
      saveExtensionMcpServer: rpcClient.server.saveProviderExtensionMcpServer,
      removeExtensionMcpServer: rpcClient.server.removeProviderExtensionMcpServer,
      setExtensionMcpServerEnabled: rpcClient.server.setProviderExtensionMcpServerEnabled,
      setExtensionMcpToolPolicy: rpcClient.server.setProviderExtensionMcpToolPolicy,
      setExtensionMcpServerPreload: rpcClient.server.setProviderExtensionMcpServerPreload,
      setExtensionSkillEnabled: rpcClient.server.setProviderExtensionSkillEnabled,
      createExtensionSkill: rpcClient.server.createProviderExtensionSkill,
      deleteExtensionSkill: rpcClient.server.deleteProviderExtensionSkill,
      readExtensionSkill: rpcClient.server.readProviderExtensionSkill,
      readExtensionPlugin: rpcClient.server.readProviderExtensionPlugin,
      installExtensionPlugin: rpcClient.server.installProviderExtensionPlugin,
      uninstallExtensionPlugin: rpcClient.server.uninstallProviderExtensionPlugin,
      setExtensionPluginEnabled: rpcClient.server.setProviderExtensionPluginEnabled,
      updateExtensionPlugin: rpcClient.server.updateProviderExtensionPlugin,
      refreshExtensionPluginMarketplaces:
        rpcClient.server.refreshProviderExtensionPluginMarketplaces,
      addExtensionMarketplace: rpcClient.server.addProviderExtensionMarketplace,
      removeExtensionMarketplace: rpcClient.server.removeProviderExtensionMarketplace,
      callExtensionMcpTool: rpcClient.server.callProviderExtensionMcpTool,
      readExtensionMcpResource: rpcClient.server.readProviderExtensionMcpResource,
      getInstructionFiles: rpcClient.server.getProviderInstructionFiles,
      writeInstructionFile: rpcClient.server.writeProviderInstructionFile,
      consumeRateLimitResetCredit: rpcClient.server.consumeProviderRateLimitResetCredit,
    },
    attachments: {
      read: rpcClient.attachments.read,
    },
    visualizations: {
      read: rpcClient.visualizations.read,
    },
    pages: {
      read: rpcClient.pages.read,
      reportViewerTheme: rpcClient.pages.reportViewerTheme,
    },
    commandRuns: {
      start: rpcClient.commandRuns.start,
      sendOutput: rpcClient.commandRuns.sendOutput,
    },
    filesystem: {
      browse: rpcClient.filesystem.browse,
    },
    usage: {
      summary: rpcClient.usage.summary,
    },
    sourceControl: {
      lookupRepository: rpcClient.sourceControl.lookupRepository,
      listRepositories: rpcClient.sourceControl.listRepositories,
      cloneRepository: rpcClient.sourceControl.cloneRepository,
      publishRepository: rpcClient.sourceControl.publishRepository,
    },
    vcs: {
      pull: rpcClient.vcs.pull,
      listStashes: rpcClient.vcs.listStashes,
      createStash: rpcClient.vcs.createStash,
      applyStash: rpcClient.vcs.applyStash,
      dropStash: rpcClient.vcs.dropStash,
      refreshLocalStatus: rpcClient.vcs.refreshLocalStatus,
      refreshRemoteStatus: rpcClient.vcs.refreshRemoteStatus,
      refreshStatus: rpcClient.vcs.refreshStatus,
      onStatus: (input, callback, options) => rpcClient.vcs.onStatus(input, callback, options),
      listRefs: rpcClient.vcs.listRefs,
      commitGraph: rpcClient.vcs.commitGraph,
      commitDetails: rpcClient.vcs.commitDetails,
      workingTreeDiff: rpcClient.vcs.workingTreeDiff,
      readRepositoryFile: rpcClient.vcs.readRepositoryFile,
      discardChanges: rpcClient.vcs.discardChanges,
      stageChanges: rpcClient.vcs.stageChanges,
      unstageChanges: rpcClient.vcs.unstageChanges,
      createWorktree: rpcClient.vcs.createWorktree,
      listWorktrees: rpcClient.vcs.listWorktrees,
      removeWorktree: rpcClient.vcs.removeWorktree,
      previewWorktreeCleanup: rpcClient.vcs.previewWorktreeCleanup,
      runWorktreeCleanup: rpcClient.vcs.runWorktreeCleanup,
      listWorktreeSnapshots: rpcClient.vcs.listWorktreeSnapshots,
      restoreWorktreeSnapshot: rpcClient.vcs.restoreWorktreeSnapshot,
      deleteWorktreeSnapshot: rpcClient.vcs.deleteWorktreeSnapshot,
      handoffCheckout: rpcClient.vcs.handoffCheckout,
      createRef: rpcClient.vcs.createRef,
      createTag: rpcClient.vcs.createTag,
      deleteBranch: rpcClient.vcs.deleteBranch,
      switchRef: rpcClient.vcs.switchRef,
      mergeRef: rpcClient.vcs.mergeRef,
      init: rpcClient.vcs.init,
    },
    git: {
      inspectForcePush: rpcClient.git.inspectForcePush,
      generateCommitMessage: rpcClient.git.generateCommitMessage,
      preparePullRequestDraft: rpcClient.git.preparePullRequestDraft,
      generatePullRequestDraft: rpcClient.git.generatePullRequestDraft,
      resolvePullRequest: rpcClient.git.resolvePullRequest,
      preparePullRequestThread: rpcClient.git.preparePullRequestThread,
      authRemediationPlan: rpcClient.git.authRemediationPlan,
      applyAuthRemediation: rpcClient.git.applyAuthRemediation,
    },
    pullRequests: {
      list: rpcClient.pullRequests.list,
      streamList: rpcClient.pullRequests.streamList,
      lookup: rpcClient.pullRequests.lookup,
      detail: rpcClient.pullRequests.detail,
      activity: rpcClient.pullRequests.activity,
      diff: rpcClient.pullRequests.diff,
      setFileViewed: rpcClient.pullRequests.setFileViewed,
      comment: rpcClient.pullRequests.comment,
      runAction: rpcClient.pullRequests.runAction,
      submitReview: rpcClient.pullRequests.submitReview,
      replyToThread: rpcClient.pullRequests.replyToThread,
      setThreadResolution: rpcClient.pullRequests.setThreadResolution,
      setReaction: rpcClient.pullRequests.setReaction,
      update: rpcClient.pullRequests.update,
      updateComment: rpcClient.pullRequests.updateComment,
      reviewerCandidates: rpcClient.pullRequests.reviewerCandidates,
      requestReviewers: rpcClient.pullRequests.requestReviewers,
    },
    issues: {
      list: rpcClient.issues.list,
      detail: rpcClient.issues.detail,
      comments: rpcClient.issues.comments,
      candidates: rpcClient.issues.candidates,
      create: rpcClient.issues.create,
      comment: rpcClient.issues.comment,
      update: rpcClient.issues.update,
      updateComment: rpcClient.issues.updateComment,
      setState: rpcClient.issues.setState,
      setReaction: rpcClient.issues.setReaction,
      updateSeen: rpcClient.issues.updateSeen,
      jiraStatus: rpcClient.issues.jiraStatus,
      jiraSaveCredentials: rpcClient.issues.jiraSaveCredentials,
      jiraClearCredentials: rpcClient.issues.jiraClearCredentials,
    },
    ci: {
      repositories: rpcClient.ci.repositories,
      runs: rpcClient.ci.runs,
      run: rpcClient.ci.run,
      jobLog: rpcClient.ci.jobLog,
      workflows: rpcClient.ci.workflows,
      refs: rpcClient.ci.refs,
      dispatch: rpcClient.ci.dispatch,
      runAction: rpcClient.ci.runAction,
      insights: rpcClient.ci.insights,
      insightJobs: rpcClient.ci.insightJobs,
      updateAlerts: rpcClient.ci.updateAlerts,
    },
    orchestration: {
      dispatchCommand: rpcClient.orchestration.dispatchCommand,
      warmUpTurn: rpcClient.orchestration.warmUpTurn,
      setChoiceDraft: rpcClient.orchestration.setChoiceDraft,
      subscribeChoiceDraft: rpcClient.orchestration.subscribeChoiceDraft,
      warmUpStandby: rpcClient.orchestration.warmUpStandby,
      getTurnDiff: rpcClient.orchestration.getTurnDiff,
      getFullThreadDiff: rpcClient.orchestration.getFullThreadDiff,
      getTurnFile: rpcClient.orchestration.getTurnFile,
      listProjectMedia: rpcClient.orchestration.listProjectMedia,
      readChatMedia: rpcClient.orchestration.readChatMedia,
      getRevertPlan: rpcClient.orchestration.getRevertPlan,
      readArchivedThread: rpcClient.orchestration.readArchivedThread,
      searchThreads: rpcClient.orchestration.searchThreads,
      getTurnActivities: rpcClient.orchestration.getTurnActivities,
      getArchivedShellSnapshot: rpcClient.orchestration.getArchivedShellSnapshot,
      estimateThreadStorage: rpcClient.orchestration.estimateThreadStorage,
      measureDeletedThreadRecovery: rpcClient.orchestration.measureDeletedThreadRecovery,
      subscribeShell: (callback, options) =>
        rpcClient.orchestration.subscribeShell(callback, options),
      subscribeThread: (input, callback, options) =>
        rpcClient.orchestration.subscribeThread(input, callback, options),
    },
  };
}

export function readEnvironmentApi(environmentId: EnvironmentId): EnvironmentApi | undefined {
  if (typeof window === "undefined") {
    return undefined;
  }

  if (!environmentId) {
    return undefined;
  }

  const overriddenApi = environmentApiOverridesForTests.get(environmentId);
  if (overriddenApi) {
    return overriddenApi;
  }

  const connection = readEnvironmentConnection(environmentId);
  return connection ? createEnvironmentApi(connection.client) : undefined;
}

/**
 * Tracks whether an environment can currently accept API calls. Saved
 * environments are registered asynchronously during startup and can briefly
 * disappear while an SSH or relay connection is rebuilt, so render-time
 * consumers must not treat a missing connection as a permanent invariant
 * violation.
 */
export function useEnvironmentApiAvailable(
  environmentId: EnvironmentId | null | undefined,
): boolean {
  return useSyncExternalStore(
    subscribeEnvironmentConnections,
    () => (environmentId ? isEnvironmentApiAvailable(environmentId) : false),
    () => false,
  );
}

/** Whether readEnvironmentApi would answer now, without building the API to find out. */
export function isEnvironmentApiAvailable(environmentId: EnvironmentId): boolean {
  if (typeof window === "undefined") return false;
  return (
    environmentApiOverridesForTests.has(environmentId) ||
    readEnvironmentConnection(environmentId) !== null
  );
}

export function ensureEnvironmentApi(environmentId: EnvironmentId): EnvironmentApi {
  const api = readEnvironmentApi(environmentId);
  if (!api) {
    throw new Error(`Environment API not found for environment ${environmentId}`);
  }
  return api;
}

export function __setEnvironmentApiOverrideForTests(
  environmentId: EnvironmentId,
  api: EnvironmentApi,
): void {
  environmentApiOverridesForTests.set(environmentId, api);
}

export function __resetEnvironmentApiOverridesForTests(): void {
  environmentApiOverridesForTests.clear();
}
