import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { EnvironmentId, ProjectId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const ExecutionEnvironmentPlatformOs = Schema.Literals([
  "darwin",
  "linux",
  "windows",
  "unknown",
]);
export type ExecutionEnvironmentPlatformOs = typeof ExecutionEnvironmentPlatformOs.Type;

export const ExecutionEnvironmentPlatformArch = Schema.Literals(["arm64", "x64", "other"]);
export type ExecutionEnvironmentPlatformArch = typeof ExecutionEnvironmentPlatformArch.Type;

export const ExecutionEnvironmentPlatform = Schema.Struct({
  os: ExecutionEnvironmentPlatformOs,
  arch: ExecutionEnvironmentPlatformArch,
});
export type ExecutionEnvironmentPlatform = typeof ExecutionEnvironmentPlatform.Type;

export const ExecutionEnvironmentCapabilities = Schema.Struct({
  repositoryIdentity: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** Older servers omit the key; clients read an absent value as unsupported. */
  pullRequests: Schema.optionalKey(Schema.Boolean),
  /** The host shares unfinished answers on open Choice cards. */
  choiceDrafts: Schema.optionalKey(Schema.Boolean),
  /**
   * The server lets a browser request wait for the user's answer (see
   * `PreviewAutomationProgressSchema`). Absent on older servers, whose clients
   * refuse an unapproved site straight away instead.
   */
  browserApprovalWait: Schema.optionalKey(Schema.Boolean),
  /**
   * The server routes browser requests to one client-wide host per client
   * (`PreviewAutomationClientHostSchema`), so a thread's browser works while
   * nobody is looking at it. Older servers only reach the thread on screen.
   */
  browserClientHosts: Schema.optionalKey(Schema.Boolean),
  /**
   * The server labels a browser screenshot with the image type the client
   * says it is (`PreviewAutomationScreenshotSchema.mimeType`). Older servers
   * call every screenshot a PNG, so clients send them nothing else.
   */
  browserScreenshotTypes: Schema.optionalKey(Schema.Boolean),
  /**
   * The server accepts the `dialog` browser automation operation and
   * `dialogs` entries on browser tool responses. Older servers reject unknown
   * operation names during host registration, so clients omit `dialog` unless
   * this capability is present.
   */
  browserDialogs: Schema.optionalKey(Schema.Boolean),
  /**
   * The server accepts extended browser automation operations (`history`,
   * `select`, `upload`, `console`, `network`) and the `extendedAutomation`
   * host feature (scoped snapshots, cropped/full-page screenshots, mobile
   * emulation). Older servers omit this capability so newer clients do not
   * register unknown operation names or feature tags.
   */
  browserRecording: Schema.optionalKey(Schema.Boolean),
  browserExtendedAutomation: Schema.optionalKey(Schema.Boolean),
  /**
   * The server exposes `previewRemoteStatus` and `previewRemoteCommand` so web
   * and phone clients can view and control a thread's desktop browser live.
   */
  browserRemotePreview: Schema.optionalKey(Schema.Boolean),
  /**
   * The server carries a client's browser traffic for `localhost` to its own
   * loopback (`previewTunnel.ts`), lists the web servers on its machine, and
   * sends a thread's browser to the computer the user is using. Older servers
   * keep it on their own machine, where `localhost` is the agent's.
   */
  browserLoopbackTunnel: Schema.optionalKey(Schema.Boolean),
  /**
   * The server runs suggested shell commands from the chat
   * (`commandRuns.start`). Older servers omit it; clients then show no run
   * buttons.
   */
  commandRuns: Schema.optionalKey(Schema.Boolean),
  /**
   * The server follows a command put in the terminal past the user's Enter
   * to its end, and a request card's output then goes back to its agent by
   * itself. Older servers stop at Enter, and
   * the user sends it.
   */
  followsInsertedCommands: Schema.optionalKey(Schema.Boolean),
  /**
   * The server links to other computers' servers and runs agents' threads on
   * them (`links.*`). Older servers omit it; clients
   * then hide link UI for them.
   */
  computerLinks: Schema.optionalKey(Schema.Boolean),
  /**
   * The server reads a thread one of its threads started on a linked computer
   * for its clients (`links.readThread`), so a client that can't see that
   * computer can still open it. Absent: such a child can't be opened.
   */
  linkedThreadRead: Schema.optionalKey(Schema.Boolean),
  /**
   * The server lets agents ask to read other chats and takes the user's
   * answers (`chatReads.*`, docs/design/reading-chats.md).
   */
  chatReads: Schema.optionalKey(Schema.Boolean),
  /** The server accepts `links.noteFleetViewed` for anonymous Fleet visit counts. */
  fleetViewTelemetry: Schema.optionalKey(Schema.Boolean),
  /** The server accepts `server.recordGitHubStarEvent` for anonymous GitHub star prompt telemetry. */
  githubStarTelemetry: Schema.optionalKey(Schema.Boolean),
  setupTelemetry: Schema.optionalKey(Schema.Boolean),
  /** `server.recordSetupEvent` also takes the `first_chat_*` steps. */
  firstChatTelemetry: Schema.optionalKey(Schema.Boolean),
  /** `server.recordSetupEvent` also takes the `next_steps_*` and `pick_up_*` steps. */
  nextStepsTelemetry: Schema.optionalKey(Schema.Boolean),
  /** `server.recordSetupEvent` also takes the `fleet_*` steps. */
  fleetStepsTelemetry: Schema.optionalKey(Schema.Boolean),
  /** The server accepts `server.recordWhatsNewEvent` for anonymous "What's new" counts. */
  whatsNewTelemetry: Schema.optionalKey(Schema.Boolean),
  /** The server lists the folders its agents were used in (`server.listRecentAgentFolders`). */
  recentAgentFolders: Schema.optionalKey(Schema.Boolean),
  /** The server runs scheduled tasks. Absent until a server ships them. */
  scheduledTasks: Schema.optionalKey(Schema.Boolean),
  /** The server keeps a theme library (`themes.*`). */
  themes: Schema.optionalKey(Schema.Boolean),
  /** The server reads the Showcase and shares to it (`themeShowcase.*`). */
  themeShowcase: Schema.optionalKey(Schema.Boolean),
  /**
   * The server takes a share back (`themeShowcase.takeBack`) and shares without
   * the GitHub account's email. Absent on servers from before both.
   */
  themeShowcaseTakeBack: Schema.optionalKey(Schema.Boolean),
  /**
   * The server updates an already-listed Showcase theme in place
   * (`ThemeShowcaseSubmitInput.updateSlug`). Absent on older servers, which
   * always open a new folder.
   */
  themeShowcaseUpdate: Schema.optionalKey(Schema.Boolean),
  /** The server searches the Open VSX store for VS Code themes (`themeVsCode.*`). */
  themeVsCode: Schema.optionalKey(Schema.Boolean),
  /** The server moves threads to linked computers. Absent until a server ships it. */
  threadMove: Schema.optionalKey(Schema.Boolean),
  /**
   * The server queues moves (`moves.queue`, `moves.unqueue`, `moves.retry`):
   * a move waits for a working thread to be free, and a free thread's starts
   * at once, so a client may send every move through the queue. Absent: only
   * `moves.start`.
   */
  threadMoveQueue: Schema.optionalKey(Schema.Boolean),
  /**
   * The server moves several threads at once (`moves.previewMany`,
   * `moves.queueMany`, `moves.setMode`, `moves.batchStatus`) and keeps each
   * thread's `lastMoveOutcome`. Absent: the
   * Move threads dialog and the quit offer don't show.
   */
  threadMoveBatch: Schema.optionalKey(Schema.Boolean),
  /**
   * Under Ask first, the server takes a moved thread's bytes before its user
   * allows it, so the computer it leaves can count the move as sent; it
   * groups waiting moves by link (`moves.respondMany`). Absent: an Ask-first
   * move here holds its bytes back until Allow.
   */
  threadMoveStagedApproval: Schema.optionalKey(Schema.Boolean),
  /**
   * The server moves threads with what they had going:
   * a goal, check-backs, pull request switches, queued messages,
   * plans, and General Chats threads. Absent: clients don't offer Move on a
   * General Chats thread, nor list one in the Move threads dialog.
   */
  threadMoveState: Schema.optionalKey(Schema.Boolean),
  /** The server sets up projects copied from another computer (`projectSetups.*`). */
  projectSetup: Schema.optionalKey(Schema.Boolean),
  /** The server finds and tries a project's check command (`projectChecks.*`). */
  projectChecks: Schema.optionalKey(Schema.Boolean),
  /** The server reports what fills its disk and clears it (`storage.*`). */
  storageReport: Schema.optionalKey(Schema.Boolean),
  /** The server says when a drive runs low (`storage.subscribeLowSpace`). */
  lowSpaceWarnings: Schema.optionalKey(Schema.Boolean),
  /**
   * Worktrees have their own ports (`worktreeVariables`, `worktreePorts.inspect`),
   * and a project can have a script that runs before one is deleted
   * (`runOnWorktreeDelete`, `skipCleanupScript` on `vcs.removeWorktree`).
   */
  worktreePorts: Schema.optionalKey(Schema.Boolean),
  /** The server reports when it froze (`subscribeServerStalls`). */
  stallReports: Schema.optionalKey(Schema.Boolean),
  /**
   * The server sends what it last heard from the host about each pull request
   * (`pullRequests.subscribeObservations`). Older servers omit it; clients
   * then go by each surface's own reads.
   */
  pullRequestObservations: Schema.optionalKey(Schema.Boolean),
  /** The PR page can show completed repositories during a cold load. */
  pullRequestListStream: Schema.optionalKey(Schema.Boolean),
  /**
   * The server supports preparing and generating editable pull request drafts
   * (`git.preparePullRequestDraft`, `git.generatePullRequestDraft`) and
   * submitting custom titles, bodies, and Draft flags on `git.runStackedAction`.
   * Older servers omit it; clients fall back to direct `create_pr` there.
   */
  pullRequestDraftPreview: Schema.optionalKey(Schema.Boolean),
  /**
   * The server accepts `allowPromptFallback` on `provider.startReview` so any
   * ready provider can run a read-only code review in a fresh thread (using
   * native review when supported, or a supervised review turn otherwise).
   * Older servers omit it and only allow Codex native reviews.
   */
  multiProviderReview: Schema.optionalKey(Schema.Boolean),
  /**
   * The server accepts one-off `noVerify: true` on `git.runStackedAction` and
   * reports structured `commitHookFailed` details on `GitCommandError` when a
   * bypassable commit hook blocks a commit. Older servers omit it.
   */
  gitCommitNoVerify: Schema.optionalKey(Schema.Boolean),
  /**
   * The server exposes `git.inspectForcePush`, accepts confirmed
   * `forceWithLease` on `git.runStackedAction`, and reports structured
   * `pushRejected` details on non-fast-forward rejections of non-default
   * branches. Older servers omit it.
   */
  gitPushForceWithLease: Schema.optionalKey(Schema.Boolean),
  /**
   * The server reads a checkout's remote status again on request, fetching
   * its upstream if older than asked (`vcs.refreshRemoteStatus`). Older
   * servers omit it; a new thread then shows whatever the last fetch saw.
   */
  remoteStatusRefresh: Schema.optionalKey(Schema.Boolean),
  /**
   * The server runs event tasks: scheduled tasks started by a webhook.
   * Without it, clients offer clock tasks only.
   */
  eventTasks: Schema.optionalKey(Schema.Boolean),
  /** Takes phone alert registrations (`push.register`, `presence.setViewing`). */
  pushAlerts: Schema.optionalKey(Schema.Boolean),
  /** Accepts an empty composer's subscription for a timed-out suggestion. */
  suggestionRetry: Schema.optionalKey(Schema.Boolean),
  /**
   * Any number of a project's scripts can be checks (`verifyOnTurnEnd`), and
   * `checkReceipts.*` says how their results stand against the code and the
   * pull request. An older server refuses a second check.
   */
  checkReceipts: Schema.optionalKey(Schema.Boolean),
  /**
   * Accepts the active reader's resolved theme (`pages.reportViewerTheme`) so
   * `preview_page` screenshots match the reader's light/dark mode and palette.
   */
  pagePreviewTheme: Schema.optionalKey(Schema.Boolean),
  /**
   * Phone alerts stay quiet while a computer is in use
   * (`presence.noteActive`, `PushRegisterInput.quietAtComputer`) and a project
   * can mute them (`phoneAlertsMuted`). An older server keeps sending and would
   * drop the mute without a word, so clients don't offer either for it.
   */
  phoneAlertControls: Schema.optionalKey(Schema.Boolean),
  /**
   * The server keeps each thread's terminal tabs and streams their output per
   * thread (`TerminalSubscribeInput`). Older servers omit
   * it and send every terminal event on one stream.
   */
  terminalTabLists: Schema.optionalKey(Schema.Boolean),
  /**
   * The server takes the address a terminal sign-in's page ended on in a
   * browser elsewhere and replays it itself (`ProviderAuthWriteInput.redirect`).
   * Older servers omit it and would type the address into the command.
   */
  signInAddressReplay: Schema.optionalKey(Schema.Boolean),
  /**
   * Agents outside Threadlines can sign in to this server's `/mcp/connect`
   * (`outsideAgents.*`). Older servers omit
   * it; clients then hide Settings' Agents group for them.
   */
  outsideAgents: Schema.optionalKey(Schema.Boolean),
  /**
   * The user can name this computer (the `computerName` setting) and the
   * phones, tablets and browsers using it (`/api/auth/clients/rename`).
   * Older servers omit it; clients then offer no Rename.
   */
  deviceNames: Schema.optionalKey(Schema.Boolean),
  /**
   * A goal set on a draft makes its thread, in its worktree when it asks for
   * one, in the same request (`thread.goal.set.bootstrap`). Older servers
   * omit it; clients then make the thread first and set the goal after.
   */
  draftGoalSetup: Schema.optionalKey(Schema.Boolean),
  /**
   * Pull request switches go by number on every row, fix included, and the
   * thread takes on a pull request it doesn't hold yet. Older servers omit
   * it: they take a fix switch only as the thread's own (no number), and a
   * merge switch by number only for a pull request already linked.
   */
  pullRequestSwitchesByNumber: Schema.optionalKey(Schema.Boolean),
  /**
   * The server lists the worktrees a repository has that Threadlines did not
   * make (`vcs.listWorktrees` with `scope: "elsewhere"`) and records a thread
   * started in one as a guest there (ThreadWorktreeOrigin `existing`), so it
   * is never renamed, set up or offered for deletion. Older servers omit it;
   * clients then don't offer to pick worktrees up.
   */
  worktreePickup: Schema.optionalKey(Schema.Boolean),
  /**
   * The server supports configuring a custom base directory for managed
   * worktrees (`worktreesDirectory` server setting). Older servers omit it;
   * clients hide that setting row for them.
   */
  customWorktreesDirectory: Schema.optionalKey(Schema.Boolean),
  /**
   * The server saves recovery snapshots before removing dirty or detached
   * worktrees and exposes `vcs.listWorktreeSnapshots`,
   * `vcs.restoreWorktreeSnapshot`, and `vcs.deleteWorktreeSnapshot`. Older
   * servers omit it; clients hide snapshot recovery UI for them.
   */
  worktreeRecoverySnapshots: Schema.optionalKey(Schema.Boolean),
  /**
   * The server honors `deleteBranchName` on `vcs.removeWorktree` to also remove
   * shipped local branches after deleting their worktrees. Older servers omit
   * it; clients hide the branch-deletion option and omit `deleteBranchName`.
   */
  worktreeRemoveDeleteBranch: Schema.optionalKey(Schema.Boolean),
  /**
   * The server supports transferring uncommitted changes between the local
   * checkout and a worktree (`vcs.handoffCheckout`). Older servers omit it;
   * clients hide checkout handoff actions for them.
   */
  worktreeHandoff: Schema.optionalKey(Schema.Boolean),
  /**
   * The server supports opt-in automatic cleanup of safe unused worktrees
   * (`autoCleanupUnusedWorktreesDays`, `autoCleanupUnusedWorktreesDeleteBranch`,
   * `vcs.previewWorktreeCleanup`, and `vcs.runWorktreeCleanup`). Older servers
   * omit it; clients hide automatic worktree cleanup controls for them.
   */
  automaticWorktreeCleanup: Schema.optionalKey(Schema.Boolean),
  worktreeStorage: Schema.optionalKey(Schema.Boolean),
  /** The server keeps to `worktreeBuildFilesLimitGb`. Clients hide the limit for others. */
  worktreeBuildFilesLimit: Schema.optionalKey(Schema.Boolean),
  /**
   * The server scopes pull request identity, caching, and actions by canonical
   * hostname (accepting optional `host` on pull request references and
   * lookups). Older servers omit it; clients omit `host` on inputs to them.
   */
  hostScopedPullRequests: Schema.optionalKey(Schema.Boolean),
  /**
   * The server supports in-app source control host authentication (custom-host
   * GitHub/GHES sign-in, GitHub/GitLab token sign-in and per-host sign-out, and
   * saved Bitbucket Cloud credentials). Older servers omit it; clients keep
   * default `github.com` browser sign-in only.
   */
  sourceControlHostAuth: Schema.optionalKey(Schema.Boolean),
  /**
   * The server supports Gitea / Forgejo / Codeberg multi-host token sign-in,
   * sign-out, repository browsing, and publishing (including optional `host` on
   * `sourceControl.publishRepository`). Older servers omit it.
   */
  giteaHostAuth: Schema.optionalKey(Schema.Boolean),
  /**
   * The server supports switching the active GitHub CLI account on a host
   * (`server.switchGitHubAccount`). Older servers omit it; clients hide the
   * same-host account switch button for them.
   */
  gitHubAccountSwitch: Schema.optionalKey(Schema.Boolean),
  /**
   * The server supports guided in-app Azure DevOps sign-in (Microsoft Entra ID
   * device-code login and organization PAT login) and sign-out
   * (`server.startAzureDevOpsAuth`, `server.cancelAzureDevOpsAuth`,
   * `server.signInAzureDevOpsPat`, `server.signOutAzureDevOps`). Older servers
   * omit it; clients keep the CLI sign-in hint unchanged for them.
   */
  azureDevOpsHostAuth: Schema.optionalKey(Schema.Boolean),
  /**
   * The server honors `host` on `sourceControl.listRepositories` and supports
   * repository browsing across GitHub, GitLab, Bitbucket, and Azure DevOps.
   * Older servers ignore `host` and browse GitHub only.
   */
  sourceControlMultiHostBrowse: Schema.optionalKey(Schema.Boolean),
  /**
   * The server links GitLab merge requests from assistant messages and watches
   * them for auto-fix and server-side auto-merge. Older servers omit it;
   * clients keep GitLab auto-fix and server-side auto-merge hidden for them.
   */
  gitLabPullRequestAutomation: Schema.optionalKey(Schema.Boolean),
  /**
   * The server links Bitbucket Cloud pull requests from assistant messages,
   * supports Bitbucket PR lookup, and watches them for auto-fix. Older servers
   * omit it; clients keep Bitbucket auto-fix hidden for them.
   */
  bitbucketPullRequestAutomation: Schema.optionalKey(Schema.Boolean),
  /**
   * The server links Azure DevOps pull requests from assistant messages,
   * supports Azure DevOps PR lookup and policy checks, and watches them for
   * auto-fix. Older servers omit it; clients keep Azure DevOps auto-fix hidden
   * for them.
   */
  azureDevOpsPullRequestAutomation: Schema.optionalKey(Schema.Boolean),
  /**
   * The server links Gitea, Forgejo, and Codeberg pull requests from assistant
   * messages, supports PR lookup and review, and watches them for auto-fix.
   * Older servers omit it; clients keep Gitea auto-fix hidden for them.
   */
  giteaPullRequestAutomation: Schema.optionalKey(Schema.Boolean),
  /**
   * The server persists and applies per-project Source Control overrides
   * (`ServerSettings.sourceControlProjectOverrides`) and honors optional
   * `projectId` on Git and worktree RPC inputs. Older servers omit it; clients
   * hide the per-project Source Control scope picker and omit `projectId`.
   */
  sourceControlProjectOverrides: Schema.optionalKey(Schema.Boolean),
  /**
   * The server persists and enforces scoped Agent Git rules (`agentGitBlock*`
   * computer defaults and per-project overrides) across provider hooks,
   * approval gates, and turn instructions. Older servers omit it; clients hide
   * the Agent Git rules section in both computer and project views.
   */
  sourceControlAgentGitRules: Schema.optionalKey(Schema.Boolean),
  /**
   * A Grok agent can answer and review on the side in a room on this server:
   * it runs locked down in Grok's own read-only sandbox, which keeps a
   * checkout read-only on macOS only. Codex and Claude always can. Older
   * servers omit it, and so do servers on other platforms; clients then send
   * a busy room's message to Grok when the agent at work finishes instead.
   */
  grokAnswersOnTheSide: Schema.optionalKey(Schema.Boolean),
  /** Users can request independent reviews from the composer. */
  roomReviews: Schema.optionalKey(Schema.Boolean),
  /** Removing a room agent can redirect or cancel the user's queued messages. */
  roomQueueOnRemoval: Schema.optionalKey(Schema.Boolean),
  /**
   * A project can have a lead chat (`OrchestrationProject.leadThreadId`,
   * `project.lead.set`). Older servers omit it and
   * would refuse the command, so clients hide the lead actions for them.
   */
  projectLead: Schema.optionalKey(Schema.Boolean),
  /**
   * The approval card for starting several threads can start some of them
   * (`thread.child-request.respond` `requestIds`). An older server would start
   * the whole batch, so clients only show the checkboxes for this one.
   */
  childStartSelection: Schema.optionalKey(Schema.Boolean),
  /**
   * The server keeps a brief per project and gives it to every thread there
   * (`projectContext.*`). Older servers
   * omit it: clients hide the brief, and a save to several computers skips
   * one without it.
   */
  projectContext: Schema.optionalKey(Schema.Boolean),
  /**
   * The Device tab and Settings → Devices (`device.*`).
   * Older servers omit it; clients then hide the Device tab, its keybinding,
   * its palette entry and the Devices settings for them.
   */
  devices: Schema.optionalKey(Schema.Boolean),
  /**
   * Agent control of Mac apps and real Chrome tabs (`computer.*`,
   * docs/design/native-computer-use-and-chrome.md). Older servers omit it;
   * clients then hide Settings › Computer & Chrome, the approval cards and the
   * live control row.
   */
  windowsAppInspection: Schema.optionalKey(Schema.Boolean),
  windowsAppInteraction: Schema.optionalKey(Schema.Boolean),
  windowsAppLaunch: Schema.optionalKey(Schema.Boolean),
  windowsForegroundControl: Schema.optionalKey(Schema.Boolean),
  computerControl: Schema.optionalKey(Schema.Boolean),
  /**
   * The Issues page and `issues.*` RPCs across GitHub, GitLab, Azure DevOps,
   * Gitea/Forgejo/Codeberg, and Jira Cloud. Older servers omit it; clients hide
   * the Issues rail button and palette entry for them.
   */
  issues: Schema.optionalKey(Schema.Boolean),
  /**
   * The server persists and streams workspace issue seen watermarks (`issues.subscribeSeen`,
   * `issues.updateSeen`) so unread dots and auth evictions sync across desktop and phone.
   * Older servers omit it; clients keep localStorage watermarks for them.
   */
  issuesSeenSync: Schema.optionalKey(Schema.Boolean),
  /**
   * The server supports Jira Cloud integration and credential RPCs (`issues.jiraStatus`,
   * `issues.jiraSaveCredentials`, `issues.jiraClearCredentials`). Older servers omit it.
   */
  issuesJira: Schema.optionalKey(Schema.Boolean),
  /**
   * The server supports Gitea, Forgejo, and Codeberg issues through `issues.*` RPCs.
   * Older servers omit it; clients skip polling Gitea-only workspaces for them.
   */
  issuesGitea: Schema.optionalKey(Schema.Boolean),
  /**
   * The CI page, its failure alerts and the `ci.*` RPCs (docs/design/ci-page.md).
   * Older servers omit it; clients then leave their repositories off the page
   * and open a pull request's checks on the host as before.
   */
  ci: Schema.optionalKey(Schema.Boolean),
  /** The CI page's Insights tab: `ci.insights` and `ci.insightJobs`. Older servers omit it. */
  ciInsights: Schema.optionalKey(Schema.Boolean),
  /**
   * The server implements the Jujutsu (`jj`) VCS driver, repository detection,
   * checkpoints, workspaces, and optional `vcsKind`/`jj` status metadata.
   */
  vcsJujutsu: Schema.optionalKey(Schema.Boolean),
  /**
   * The server supports reading device logs via `device.logs` (Android logcat
   * and iOS simulator unified log). Older servers with `devices` omit it.
   */
  deviceLogs: Schema.optionalKey(Schema.Boolean),
  /**
   * The server accepts `thread.follow-up.send-now` to steer a queued user
   * message into the running turn or start its turn right away when idle.
   * Older servers omit it; clients hide the Steer now / Send now control for them.
   */
  sendQueuedFollowUpNow: Schema.optionalKey(Schema.Boolean),
  /**
   * `thread.follow-up.send-now` also takes a message another thread's agent
   * queued. Older servers omit it; clients show the control only on the
   * user's own messages there.
   */
  sendQueuedThreadMessageNow: Schema.optionalKey(Schema.Boolean),
  /**
   * The user can put a thread under another one and order the threads under it
   * (`thread.place`, `thread.child-order.set`). Older servers omit it and
   * would refuse both, so clients don't offer either for them.
   */
  threadPlacement: Schema.optionalKey(Schema.Boolean),
  /**
   * The user can take a picture out of a message they already sent
   * (`thread.message.picture.remove`). Older servers omit it and would refuse.
   */
  messagePictureRemoval: Schema.optionalKey(Schema.Boolean),
  /** A retry can name an account. Older servers could silently ignore the pick. */
  retryAccount: Schema.optionalKey(Schema.Boolean),
  /** `retryAccount` also takes a pick made after Stop. Older servers would refuse it. */
  retryAccountAfterStop: Schema.optionalKey(Schema.Boolean),
  /** A retry can name another model on the same account. Older servers ignore it. */
  retryModel: Schema.optionalKey(Schema.Boolean),
});
export type ExecutionEnvironmentCapabilities = typeof ExecutionEnvironmentCapabilities.Type;

export const ExecutionEnvironmentDescriptor = Schema.Struct({
  environmentId: EnvironmentId,
  /** The computer's name: the user's name for it, or else `systemLabel`. */
  label: TrimmedNonEmptyString,
  /**
   * The name the computer's system gives it (macOS's Computer Name, the
   * Windows device name), which `label` falls back to. Older servers omit it.
   */
  systemLabel: Schema.optionalKey(TrimmedNonEmptyString),
  platform: ExecutionEnvironmentPlatform,
  serverVersion: TrimmedNonEmptyString,
  capabilities: ExecutionEnvironmentCapabilities,
});
export type ExecutionEnvironmentDescriptor = typeof ExecutionEnvironmentDescriptor.Type;

export const EnvironmentConnectionState = Schema.Literals([
  "connecting",
  "connected",
  "disconnected",
  "error",
]);
export type EnvironmentConnectionState = typeof EnvironmentConnectionState.Type;

export const RepositoryIdentityLocator = Schema.Struct({
  source: Schema.Literal("git-remote"),
  remoteName: TrimmedNonEmptyString,
  remoteUrl: TrimmedNonEmptyString,
});
export type RepositoryIdentityLocator = typeof RepositoryIdentityLocator.Type;

export const RepositoryIdentity = Schema.Struct({
  canonicalKey: TrimmedNonEmptyString,
  locator: RepositoryIdentityLocator,
  rootPath: Schema.optionalKey(TrimmedNonEmptyString),
  displayName: Schema.optionalKey(TrimmedNonEmptyString),
  provider: Schema.optionalKey(TrimmedNonEmptyString),
  /** Canonical lowercased host (e.g. `github.com`, `github.acme.internal`). Absent from older servers. */
  host: Schema.optionalKey(TrimmedNonEmptyString),
  owner: Schema.optionalKey(TrimmedNonEmptyString),
  name: Schema.optionalKey(TrimmedNonEmptyString),
});
export type RepositoryIdentity = typeof RepositoryIdentity.Type;

export const ScopedProjectRef = Schema.Struct({
  environmentId: EnvironmentId,
  projectId: ProjectId,
});
export type ScopedProjectRef = typeof ScopedProjectRef.Type;

export const ScopedThreadRef = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
});
export type ScopedThreadRef = typeof ScopedThreadRef.Type;

export const ScopedThreadSessionRef = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
});
export type ScopedThreadSessionRef = typeof ScopedThreadSessionRef.Type;
