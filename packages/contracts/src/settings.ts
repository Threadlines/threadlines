import * as Effect from "effect/Effect";
import * as Duration from "effect/Duration";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import {
  DeviceName,
  EnvironmentId,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
  TrimmedString,
} from "./baseSchemas.ts";
import { ChatReadAccess } from "./chatReads.ts";
import { DictationModelId } from "./dictation.ts";
import {
  DEFAULT_GIT_TEXT_GENERATION_MODEL,
  DEFAULT_GIT_TEXT_GENERATION_OPTIONS,
  ProviderOptionSelections,
} from "./model.ts";
import {
  AgentInvitesMode,
  AgentThreadsMode,
  DEFAULT_NEW_THREAD_RUNTIME_MODE,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  FollowUpDelivery,
  ModelSelection,
  ProviderInteractionMode,
  RoomAgentRole,
  RuntimeMode,
} from "./orchestration.ts";
import { ProjectNotesMode } from "./projectContext.ts";
import { ProviderInstanceConfig, ProviderInstanceId } from "./providerInstance.ts";
import { SourceControlCloneProtocol } from "./sourceControl.ts";
import { ThemeArtInThreads, ThemeGlassLevel, ThemeMotion } from "./themes.ts";
import { ClaudeWorkflowSize } from "./workflow.ts";

// ── Client Settings (local-only) ───────────────────────────────

export const TimestampFormat = Schema.Literals(["locale", "12-hour", "24-hour"]);
export type TimestampFormat = typeof TimestampFormat.Type;
export const DEFAULT_TIMESTAMP_FORMAT: TimestampFormat = "locale";

export const SidebarProjectSortOrder = Schema.Literals(["updated_at", "created_at", "manual"]);
export type SidebarProjectSortOrder = typeof SidebarProjectSortOrder.Type;
export const DEFAULT_SIDEBAR_PROJECT_SORT_ORDER: SidebarProjectSortOrder = "updated_at";

export const SidebarProjectGroupingMode = Schema.Literals([
  "repository",
  "repository_path",
  "separate",
]);
export type SidebarProjectGroupingMode = typeof SidebarProjectGroupingMode.Type;
export const DEFAULT_SIDEBAR_PROJECT_GROUPING_MODE: SidebarProjectGroupingMode = "repository_path";
/**
 * How the inbox's live list is arranged: one list, or under a header per
 * project or per computer. A family of threads always goes where its parent
 * goes.
 */
export const SidebarGrouping = Schema.Literals(["none", "project", "computer"]);
export type SidebarGrouping = typeof SidebarGrouping.Type;
export const DEFAULT_SIDEBAR_GROUPING: SidebarGrouping = "none";
/**
 * How the inbox's live list is sorted. `recent` follows the user's latest
 * message; `custom` follows `inboxCustomOrder`, so only the user moves a row.
 * Pinned threads stay above the rest in every sort.
 */
export const InboxSort = Schema.Literals([
  "recent",
  "created_desc",
  "created_asc",
  "title_asc",
  "custom",
]);
export type InboxSort = typeof InboxSort.Type;
export const DEFAULT_INBOX_SORT: InboxSort = "recent";
export const MIN_SIDEBAR_THREAD_PREVIEW_COUNT = 1;
export const MAX_SIDEBAR_THREAD_PREVIEW_COUNT = 15;
/**
 * Where General Chats live: their own page in the rail ("page"), or a section
 * at the foot of the Threads list ("threads").
 */
export const GeneralChatsPlacement = Schema.Literals(["page", "threads"]);
export type GeneralChatsPlacement = typeof GeneralChatsPlacement.Type;
export const DEFAULT_GENERAL_CHATS_PLACEMENT: GeneralChatsPlacement = "page";

export const SidebarThreadPreviewCount = Schema.Int.check(
  Schema.isBetween({
    minimum: MIN_SIDEBAR_THREAD_PREVIEW_COUNT,
    maximum: MAX_SIDEBAR_THREAD_PREVIEW_COUNT,
  }),
);
export type SidebarThreadPreviewCount = typeof SidebarThreadPreviewCount.Type;
export const DEFAULT_SIDEBAR_THREAD_PREVIEW_COUNT: SidebarThreadPreviewCount = 6;

export const DiffRenderMode = Schema.Literals(["stacked", "split"]);
export type DiffRenderMode = typeof DiffRenderMode.Type;
export const DEFAULT_DIFF_RENDER_MODE: DiffRenderMode = "stacked";

export const AUTO_ARCHIVE_INACTIVE_THREADS_DAY_OPTIONS = [0, 7, 14, 30, 60, 90, 180] as const;
export const AutoArchiveInactiveThreadsDays = Schema.Union([
  Schema.Literal(0),
  Schema.Literal(7),
  Schema.Literal(14),
  Schema.Literal(30),
  Schema.Literal(60),
  Schema.Literal(90),
  Schema.Literal(180),
]);
export type AutoArchiveInactiveThreadsDays = typeof AutoArchiveInactiveThreadsDays.Type;
export const DEFAULT_AUTO_ARCHIVE_INACTIVE_THREADS_DAYS: AutoArchiveInactiveThreadsDays = 0;

export const WorktreeStorageMode = Schema.Literals(["manual", "automatic", "save-space"]);
export type WorktreeStorageMode = typeof WorktreeStorageMode.Type;

export const AUTO_CLEANUP_UNUSED_WORKTREES_DAY_OPTIONS = [0, 1, 3, 7, 14, 30] as const;
export const AutoCleanupUnusedWorktreesDays = Schema.Union([
  Schema.Literal(0),
  Schema.Literal(1),
  Schema.Literal(3),
  Schema.Literal(7),
  Schema.Literal(14),
  Schema.Literal(30),
]);
export type AutoCleanupUnusedWorktreesDays = typeof AutoCleanupUnusedWorktreesDays.Type;
export const DEFAULT_AUTO_CLEANUP_UNUSED_WORKTREES_DAYS: AutoCleanupUnusedWorktreesDays = 0;
export const DEFAULT_AUTO_CLEANUP_UNUSED_WORKTREES_DELETE_BRANCH = false;

/** What the app offers. Any other whole number works too. */
export const WORKTREE_BUILD_FILES_LIMIT_GB_OPTIONS = [0, 10, 25, 50, 100, 200] as const;
export const WorktreeBuildFilesLimitGb = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: 100_000 }),
);

/**
 * Where agents may take the built-in browser without asking: `ask` stops at a
 * site this project has not been allowed and asks the user; `any` goes
 * anywhere. Private-network addresses are always reachable either way.
 */
export const AgentBrowserSitePolicy = Schema.Literals(["ask", "any"]);
export type AgentBrowserSitePolicy = typeof AgentBrowserSitePolicy.Type;
export const DEFAULT_AGENT_BROWSER_SITE_POLICY: AgentBrowserSitePolicy = "ask";

/**
 * Whether the browser panel's sign-ins carry across projects. Shared: every
 * project on a computer uses one browser profile. Separate: each project has
 * its own.
 */
export const BrowserSignIns = Schema.Literals(["shared", "separate"]);
export type BrowserSignIns = typeof BrowserSignIns.Type;
export const DEFAULT_BROWSER_SIGN_INS: BrowserSignIns = "shared";

/**
 * Where a plain click on a web link in a thread opens: the thread's browser
 * panel or the computer's own browser. Cmd or Ctrl on the click opens the
 * other one. Desktop only; the web app has no browser panel.
 */
export const LinkOpenTarget = Schema.Literals(["browser-panel", "external"]);
export type LinkOpenTarget = typeof LinkOpenTarget.Type;
export const DEFAULT_LINK_OPEN_TARGET: LinkOpenTarget = "browser-panel";

/**
 * Where the browser panel's address bar sends words that are not an address.
 * Kept on this computer, like the browser itself.
 */
export const BrowserSearchEngine = Schema.Literals([
  "google",
  "duckduckgo",
  "bing",
  "brave",
  "kagi",
]);
export type BrowserSearchEngine = typeof BrowserSearchEngine.Type;
export const DEFAULT_BROWSER_SEARCH_ENGINE: BrowserSearchEngine = "google";

/** A certificate trusted for a project's pages; see `isBrowserCertificateTrusted`. */
export const BrowserTrustedCertificate = Schema.Struct({
  host: TrimmedNonEmptyString,
  /** As Electron reports it: `sha256/` and the base64 digest. */
  fingerprint: TrimmedNonEmptyString,
});
export type BrowserTrustedCertificate = typeof BrowserTrustedCertificate.Type;

/** The largest width or height a browser page size can have, in CSS pixels. */
export const MAX_BROWSER_PAGE_DIMENSION = 9999;

const BrowserPageDimension = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).check(
  Schema.isLessThanOrEqualTo(MAX_BROWSER_PAGE_DIMENSION),
);

/** A fixed page size for the browser panel, in CSS pixels. */
export const BrowserPageSize = Schema.Struct({
  width: BrowserPageDimension,
  height: BrowserPageDimension,
});
export type BrowserPageSize = typeof BrowserPageSize.Type;

export const GitHubStarPromptStatus = Schema.Literals(["pending", "shown", "dismissed", "starred"]);
export type GitHubStarPromptStatus = typeof GitHubStarPromptStatus.Type;
export const DEFAULT_GITHUB_STAR_PROMPT_STATUS: GitHubStarPromptStatus = "pending";

export const GitHubStarProgress = Schema.Struct({
  /** Unique scoped turn keys counted toward star-prompt eligibility. */
  turnKeys: Schema.Array(TrimmedNonEmptyString).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
});
export type GitHubStarProgress = typeof GitHubStarProgress.Type;
export const DEFAULT_GITHUB_STAR_PROGRESS: GitHubStarProgress = { turnKeys: [] };

/**
 * A new install's first weeks: the next step under its first answer, the short
 * list in the sidebar, and the way back into its threads on a later day.
 */
export const GettingStarted = Schema.Struct({
  /** Local day (YYYY-MM-DD) of the first message, sent from this device. */
  startedDay: TrimmedNonEmptyString,
  /** The thread that message started. */
  environmentId: EnvironmentId,
  threadId: ThreadId,
  /** The last local day the app was opened. */
  lastDay: TrimmedNonEmptyString,
  /** Steps done, by name. Names, not a fixed set, so an older version keeps a newer one's. */
  done: Schema.Array(TrimmedNonEmptyString),
  /** Parts the user closed for good, by name. */
  closed: Schema.Array(TrimmedNonEmptyString),
});
export type GettingStarted = typeof GettingStarted.Type;

export const ClientSettingsSchema = Schema.Struct({
  // Sites the browser panel may be driven to, per project, while that project
  // asks first. Values are approval keys: the exact lowercased host, with `www.`
  // and the bare domain treated as one site and no other subdomains covered.
  // Private-network addresses are always reachable and are never recorded here,
  // so an empty list is the normal state for a project that only ever looks at
  // its own dev server. Kept on this computer, like the browser it governs.
  agentBrowserApprovedDomains: Schema.Record(ProjectId, Schema.Array(TrimmedNonEmptyString)).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  agentBrowserSitePolicy: AgentBrowserSitePolicy.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AGENT_BROWSER_SITE_POLICY)),
  ),
  // Projects that override the policy above. Absent means the project follows it.
  agentBrowserProjectSitePolicy: Schema.Record(ProjectId, AgentBrowserSitePolicy).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  // Certificates the user chose to trust, per project, for pages on this
  // machine or network: a dev server serving HTTPS with a certificate it made
  // itself. By host and certificate fingerprint, so a different certificate
  // is asked about again. Never consulted for public sites.
  agentBrowserTrustedCertificates: Schema.Record(
    ProjectId,
    Schema.Array(BrowserTrustedCertificate),
  ).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  // The size new browser panel tabs open at. null fills the panel and reflows
  // with it; a fixed size is scaled down to fit. Kept on this computer, like
  // the browser itself.
  browserNewTabSize: Schema.NullOr(BrowserPageSize).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  browserSearchEngine: BrowserSearchEngine.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_BROWSER_SEARCH_ENGINE)),
  ),
  // Whether the browser panel's projects share one profile (and so their
  // sign-ins) or each keep their own. Kept on this computer, like the browser.
  browserSignIns: BrowserSignIns.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_BROWSER_SIGN_INS)),
  ),
  // Whether a thread's first subagent opens the right panel on its Agents tab.
  // Off, only the user opens the panel. Per device: it is a choice about how
  // much room this screen has.
  autoOpenAgentsPanel: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  // A short sound in the open app when an agent finishes or needs the user.
  // Per device: one computer may want it and the laptop on the couch not.
  alertSound: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  chatChangedFilesDefaultExpanded: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),
  // Whether an agent's work reads as a Feed: a bar per step, the latest updates
  // in short, and all of it folded once the user writes back. Off, every note
  // and group of steps stays in the chat.
  foldProgressNotes: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  // Whether Shift+Enter on a numbered line in the composer starts the next number.
  composerContinueNumberedLists: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(true)),
  ),
  confirmThreadArchive: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  confirmThreadDelete: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /** File a thread under Wrapped once its pull request merges or closes. */
  wrapUpThreadsOnPullRequestSettled: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(true)),
  ),
  /**
   * File a thread an agent started under Wrapped once its answer has gone back
   * to that agent.
   */
  wrapUpChildThreadsOnFinish: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /**
   * File a thread under Wrapped once it has sat idle for two days with nothing
   * unseen in it. Off, only the user and the rules above wrap threads up.
   */
  wrapUpIdleThreads: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  dismissedProviderUpdateNotificationKeys: Schema.Array(TrimmedNonEmptyString).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  // When true, expanded diff files render only changed lines (zero context).
  // Dictation is per device: whether the mic button records only while held,
  // and which microphone this device records from (`null` = system default).
  dictationHoldToRecord: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  dictationMicrophoneDeviceId: Schema.NullOr(TrimmedNonEmptyString).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  diffChangesOnly: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  diffIgnoreWhitespace: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  diffRenderMode: DiffRenderMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_DIFF_RENDER_MODE)),
  ),
  diffWordWrap: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  // File viewer preferences. Code files default to horizontal scroll.
  fileViewerWordWrap: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  // Terminal drawer text size in pixels, per device.
  terminalFontSize: Schema.Int.check(Schema.isGreaterThanOrEqualTo(9))
    .check(Schema.isLessThanOrEqualTo(24))
    .pipe(Schema.withDecodingDefault(Effect.succeed(12))),
  // xterm's screen reader mode: an accessible copy of the terminal's text.
  terminalScreenReaderMode: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  // Global default for what Enter does when sending a message while a turn
  // runs: add it to that turn ("steer"), or hold it for the next one ("queue").
  // Applies to all providers; the composer's send menu can override it per thread.
  followUpDelivery: FollowUpDelivery.pipe(Schema.withDecodingDefault(Effect.succeed("steer"))),
  // Model favorites. Historically keyed by provider kind, now
  // widened to `ProviderInstanceId` so users can favorite a specific model
  // on a custom provider instance (e.g. "Codex Personal · gpt-5") without
  // the UI collapsing it into the same bucket as the default Codex. The
  // widening is backward-compatible by construction: prior provider-kind
  // strings satisfy the `ProviderInstanceId` slug schema, so previously
  // persisted favorites decode unchanged and continue to point at the
  // default instance for their kind (because `defaultInstanceIdForDriver(kind)`
  // uses the same slug). The field name is kept as `provider` for storage
  // stability; new call sites should treat the value as an instance id.
  favorites: Schema.Array(
    Schema.Struct({
      provider: ProviderInstanceId,
      model: TrimmedNonEmptyString,
    }),
  ).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  openLinksIn: LinkOpenTarget.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_LINK_OPEN_TARGET)),
  ),
  providerModelPreferences: Schema.Record(
    ProviderInstanceId,
    Schema.Struct({
      hiddenModels: Schema.Array(Schema.String).pipe(
        Schema.withDecodingDefault(Effect.succeed([])),
      ),
      modelOrder: Schema.Array(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
    }),
  ).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  // When true, suppress the one-time confirmation shown before switching a
  // thread to a different provider mid-conversation (the cross-driver handoff
  // carries a transcript recap + the working tree, not the outgoing model's
  // full internal state). Set via the dialog's "Don't ask again" checkbox.
  suppressCrossProviderSwitchWarning: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),
  sidebarGrouping: SidebarGrouping.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SIDEBAR_GROUPING)),
  ),
  // Per device: a phone may want the chats in its one list, a wide screen
  // their own page.
  generalChatsPlacement: GeneralChatsPlacement.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_GENERAL_CHATS_PLACEMENT)),
  ),
  // Settings' "Sidebar layout": on, the thread list is sorted by whose turn it is
  // (Your turn, Working, Idle) in place of the inbox. While on, a `sidebarGrouping` of
  // "computer" parts the rows inside each section, and "project" waits.
  enableYourTurnSidebar: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  inboxSort: InboxSort.pipe(Schema.withDecodingDefault(Effect.succeed(DEFAULT_INBOX_SORT))),
  // The inbox's custom order, as scoped thread keys. Kept on this device: the
  // inbox spans computers, and no one of them owns the order across all of them.
  inboxCustomOrder: Schema.Array(Schema.String).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  // The order the user dragged the inbox's project and computer headers into,
  // as group keys. Empty: each group sits where its first row would.
  inboxGroupOrder: Schema.Array(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  // Where each group stood when the custom sort first showed it, as group keys.
  // The custom sort places groups the user never dragged by this, so a group
  // stays put when its top row goes away; the other sorts ignore it.
  inboxCustomGroupOrder: Schema.Array(Schema.String).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  sidebarProjectGroupingMode: SidebarProjectGroupingMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SIDEBAR_PROJECT_GROUPING_MODE)),
  ),
  sidebarProjectGroupingOverrides: Schema.Record(
    TrimmedNonEmptyString,
    SidebarProjectGroupingMode,
  ).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  sidebarProjectSortOrder: SidebarProjectSortOrder.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SIDEBAR_PROJECT_SORT_ORDER)),
  ),
  sidebarThreadPreviewCount: SidebarThreadPreviewCount.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SIDEBAR_THREAD_PREVIEW_COUNT)),
  ),
  // Open the source control panel when entering a thread. Applies only on
  // wide layouts; narrow layouts overlay the panel on the conversation and
  // always start closed. Explicit toggles and deep links override it.
  sourceControlPanelDefaultOpen: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),
  timestampFormat: TimestampFormat.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_TIMESTAMP_FORMAT)),
  ),
  // How much of a theme's art shows through the glass on every page, 0 to
  // 100, 50 the theme's own. Unset until the
  // user moves the Glass slider: read it through themeGlassLevel
  // (@threadlines/shared/themeGlassLevel). Only themes with art use it.
  // Kept on this device, like the theme choice itself.
  themeGlass: Schema.optionalKey(ThemeGlassLevel),
  // Before the Glass slider: how much art showed inside threads. Only read
  // to carry an old choice over (themeGlassLevel); nothing writes it.
  themeArtInThreads: ThemeArtInThreads.pipe(Schema.withDecodingDefault(Effect.succeed("some"))),
  // Live: a theme's art moves (within its pause rules). Still: one frame.
  themeMotion: ThemeMotion.pipe(Schema.withDecodingDefault(Effect.succeed("live"))),
  // "Same theme on all my devices": this device shows the theme last picked on
  // any device with it on, and its own picks become that theme.
  // On by default.
  themeSameEverywhere: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  // GitHub star prompt state on this client. Monotonic:
  // pending < shown < dismissed < starred. "shown" is a first ask nobody has
  // answered; the second and last ask goes straight to "dismissed".
  githubStarPromptStatus: GitHubStarPromptStatus.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_GITHUB_STAR_PROMPT_STATUS)),
  ),
  // Local calendar day (YYYY-MM-DD) the GitHub star prompt was last shown. One
  // left unanswered comes back once, on another day.
  githubStarPromptLastDay: Schema.NullOr(TrimmedNonEmptyString).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  // Completed turns observed on this client toward showing the GitHub star
  // prompt.
  githubStarProgress: GitHubStarProgress.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_GITHUB_STAR_PROGRESS)),
  ),
  // Set when this device sends an install's first message. Absent on every
  // install that already had messages.
  gettingStarted: Schema.optionalKey(GettingStarted),
  // Agent updates whose "is available" notice was put away, as
  // `providerUpdateCandidateKey` writes them. A newer version is news again.
  dismissedAgentUpdates: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
});
export type ClientSettings = typeof ClientSettingsSchema.Type;

export const DEFAULT_CLIENT_SETTINGS: ClientSettings = Schema.decodeSync(ClientSettingsSchema)({});

// ── Server Settings (server-authoritative) ────────────────────

export const ThreadEnvMode = Schema.Literals(["local", "worktree"]);
export type ThreadEnvMode = typeof ThreadEnvMode.Type;

/**
 * Where a new worktree starts when nobody picks a branch for it: the
 * repository's default branch, the branch the project folder has checked
 * out, or the branch named in `branch` (a project without it uses its
 * default branch). Settings › Threads › New worktrees from.
 */
export const NewWorktreeBaseFrom = Schema.Literals(["default", "current", "named"]);
export type NewWorktreeBaseFrom = typeof NewWorktreeBaseFrom.Type;

export const NewWorktreeBaseSettings = Schema.Struct({
  from: NewWorktreeBaseFrom.pipe(
    Schema.withDecodingDefault(Effect.succeed("default" as const satisfies NewWorktreeBaseFrom)),
  ),
  branch: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
});
export type NewWorktreeBaseSettings = typeof NewWorktreeBaseSettings.Type;

/**
 * A binary path that falls back to `fallback` when empty. `retiredDefaults`
 * are earlier defaults that saved settings still hold; they decode to the
 * current default too.
 */
const makeBinaryPathSetting = (fallback: string, retiredDefaults: ReadonlyArray<string> = []) =>
  TrimmedString.pipe(
    Schema.decodeTo(
      Schema.String,
      SchemaTransformation.transformEffect({
        decode: (value) =>
          Effect.succeed(value === "" || retiredDefaults.includes(value) ? fallback : value),
        encode: (value) => Effect.succeed(value),
      }),
    ),
    Schema.withDecodingDefault(Effect.succeed(fallback)),
  );

export type ProviderSettingsFormControl = "text" | "password" | "textarea" | "switch";

export interface ProviderSettingsFormAnnotation {
  readonly control?: ProviderSettingsFormControl | undefined;
  readonly placeholder?: string | undefined;
  readonly hidden?: boolean | undefined;
  readonly clearWhenEmpty?: "omit" | "persist" | undefined;
  /** Saved values that now mean the default; the form shows them as empty. */
  readonly retiredValues?: ReadonlyArray<string> | undefined;
}

export interface ProviderSettingsFormSchemaAnnotation {
  readonly order?: readonly string[] | undefined;
}

declare module "effect/Schema" {
  namespace Annotations {
    interface Annotations {
      readonly providerSettingsForm?: ProviderSettingsFormAnnotation | undefined;
      readonly providerSettingsFormSchema?: ProviderSettingsFormSchemaAnnotation | undefined;
    }
  }
}

export type ProviderSettingsOrder<Fields extends Schema.Struct.Fields> = readonly Extract<
  keyof Fields,
  string
>[];

export function makeProviderSettingsSchema<const Fields extends Schema.Struct.Fields>(
  fields: Fields,
  options?: {
    readonly order?: ProviderSettingsOrder<Fields> | undefined;
  },
): Schema.Struct<Fields> {
  return Schema.Struct(fields).pipe(
    Schema.annotate({
      providerSettingsFormSchema:
        options?.order === undefined ? undefined : { order: options.order },
    }),
  );
}

export const CodexSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(true)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("codex").pipe(
      Schema.annotateKey({
        title: "Binary path",
        description: "Path to the Codex binary used by this instance.",
        providerSettingsForm: { placeholder: "codex", clearWhenEmpty: "omit" },
      }),
    ),
    homePath: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "CODEX_HOME path",
        description: "Custom Codex home and config directory.",
        providerSettingsForm: {
          placeholder: "~/.codex",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    shadowHomePath: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Shadow home path",
        description:
          "Account-specific Codex home. Keeps auth.json separate while sharing state from CODEX_HOME.",
        providerSettingsForm: {
          placeholder: "~/.codex-threadlines/personal",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    customModels: Schema.Array(Schema.String).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["binaryPath", "homePath", "shadowHomePath"],
  },
);
export type CodexSettings = typeof CodexSettings.Type;

export const ClaudeSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(true)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("claude").pipe(
      Schema.annotateKey({
        title: "Binary path",
        description: "Path to the Claude binary used by this instance.",
        providerSettingsForm: { placeholder: "claude", clearWhenEmpty: "omit" },
      }),
    ),
    homePath: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Claude HOME path",
        description:
          "Runs Claude with a different HOME. This also hides your git, SSH and GitHub settings from its commands; use Account folder for a second account.",
        providerSettingsForm: { placeholder: "~", clearWhenEmpty: "omit" },
      }),
    ),
    accountFolder: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Account folder",
        description:
          "Keeps this account's Claude sign-in separate (CLAUDE_CONFIG_DIR) while sharing your instructions, settings, skills and conversations with your main Claude folder.",
        providerSettingsForm: { placeholder: "Your main Claude folder", clearWhenEmpty: "omit" },
      }),
    ),
    customModels: Schema.Array(Schema.String).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    fallbackModel: Schema.Array(Schema.String).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    launchArgs: Schema.String.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Launch arguments",
        description: "Additional CLI arguments passed on session start.",
        providerSettingsForm: {
          placeholder: "e.g. --chrome",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    maxConcurrentSubagents: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Max parallel subagents",
        description:
          "How many subagents a session can run at once. Blank uses the Claude Code default (64, or 32 with 4 GB of memory or less).",
        providerSettingsForm: { placeholder: "64", clearWhenEmpty: "omit" },
      }),
    ),
    maxSubagentsPerSession: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Max subagents per session",
        description:
          "Total subagent launches allowed in one session. Blank uses the Claude Code default (200).",
        providerSettingsForm: { placeholder: "200", clearWhenEmpty: "omit" },
      }),
    ),
    maxSubagentSpawnDepth: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Subagent nesting depth",
        description:
          "How deep subagents can launch subagents of their own. Blank uses the Claude Code default (3).",
        providerSettingsForm: { placeholder: "3", clearWhenEmpty: "omit" },
      }),
    ),
  },
  {
    order: [
      "binaryPath",
      "accountFolder",
      "homePath",
      "launchArgs",
      "maxConcurrentSubagents",
      "maxSubagentsPerSession",
      "maxSubagentSpawnDepth",
    ],
  },
);
export type ClaudeSettings = typeof ClaudeSettings.Type;

/**
 * Cursor's installer adds both `agent` and `cursor-agent`, Homebrew only
 * `cursor-agent`, and Grok Build's installer puts its own `agent` ahead of
 * Cursor's on PATH. So the default is `cursor-agent`, and `agent`, the old
 * default most saved Cursor settings hold, means it too.
 */
const CURSOR_RETIRED_BINARY_NAMES = ["agent"];

export const CursorSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("cursor-agent", CURSOR_RETIRED_BINARY_NAMES).pipe(
      Schema.annotateKey({
        title: "Binary path",
        description: "Legacy CLI binary path (unused by the native Grok Build SDK driver).",
        providerSettingsForm: {
          hidden: true,
          placeholder: "cursor-agent",
          clearWhenEmpty: "omit",
          retiredValues: CURSOR_RETIRED_BINARY_NAMES,
        },
      }),
    ),
    apiEndpoint: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "API endpoint",
        description: "Override the Grok Build API endpoint for this instance.",
        providerSettingsForm: {
          placeholder: "https://...",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    teamId: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Team ID",
        description: "Optional numeric team ID for multi-team Grok Build accounts.",
        providerSettingsForm: {
          placeholder: "12345",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    customModels: Schema.Array(Schema.String).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["apiEndpoint", "teamId"],
  },
);
export type CursorSettings = typeof CursorSettings.Type;

export const FxSettings = makeProviderSettingsSchema(
  {
    // Opt-in like Cursor: checking fx on Windows boots WSL, which no one who
    // hasn't chosen fx should pay for at every launch.
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("fx").pipe(
      Schema.annotateKey({
        title: "Binary path",
        description: "Path to the fx binary.",
        providerSettingsForm: { placeholder: "fx", clearWhenEmpty: "omit" },
      }),
    ),
    customModels: Schema.Array(Schema.String).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["binaryPath"],
  },
);
export type FxSettings = typeof FxSettings.Type;

/**
 * How an Antigravity instance signs in, by Antigravity's own ACP method ids:
 * a Google account or Gemini Enterprise (browser sign-in), a Gemini API key,
 * or Gemini Enterprise Agent Platform (Vertex AI) with a key or the
 * computer's Google Cloud sign-in. The last two bill per use.
 */
export const AntigravityAuthMethod = Schema.Literals([
  "oauth-personal",
  "oauth-business",
  "gemini-api-key",
  "agent-platform",
]);
export type AntigravityAuthMethod = typeof AntigravityAuthMethod.Type;

export const AntigravitySettings = makeProviderSettingsSchema(
  {
    // Opt-in: Antigravity is a ~110-400 MB download Threadlines manages.
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Binary path",
        description:
          "Leave empty to use the Antigravity CLI Threadlines installs. Set it to run your own `agy` (1.5.24 or newer).",
        providerSettingsForm: { placeholder: "Managed by Threadlines", clearWhenEmpty: "omit" },
      }),
    ),
    // The Account tab owns these three; keys live in the instance's
    // environment as secrets (GEMINI_API_KEY, GOOGLE_API_KEY).
    authMethod: AntigravityAuthMethod.pipe(
      Schema.withDecodingDefault(Effect.succeed("oauth-personal" as const)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    gcpProject: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    gcpLocation: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    customModels: Schema.Array(Schema.String).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["binaryPath"],
  },
);
export type AntigravitySettings = typeof AntigravitySettings.Type;

/** How a Grok instance is billed: the user's xAI subscription, or an API key per use. */
export const GrokAuthMethod = Schema.Literals(["subscription", "api-key"]);
export type GrokAuthMethod = typeof GrokAuthMethod.Type;

/**
 * Grok Build (`grok`, xAI's coding agent) over ACP. Its sign-in, sessions and
 * settings live in its home folder (`GROK_HOME`, `~/.grok` by default).
 */
export const GrokSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("grok").pipe(
      Schema.annotateKey({
        title: "Binary path",
        description: "Path to the Grok Build CLI.",
        providerSettingsForm: { placeholder: "grok", clearWhenEmpty: "omit" },
      }),
    ),
    accountFolder: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Account folder",
        description:
          "Keeps this account's sign-in in its own Grok folder (GROK_HOME) instead of ~/.grok.",
        providerSettingsForm: {
          placeholder: "Grok's own folder (~/.grok)",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    // The Account tab owns it; an API key lives in the instance's environment
    // as the secret XAI_API_KEY.
    authMethod: GrokAuthMethod.pipe(
      Schema.withDecodingDefault(Effect.succeed("subscription" as const)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    customModels: Schema.Array(Schema.String).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["binaryPath", "accountFolder"],
  },
);
export type GrokSettings = typeof GrokSettings.Type;

export const PiSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("pi").pipe(
      Schema.annotateKey({
        title: "Binary path",
        description:
          "Path to Pi. Blank uses the copy Threadlines installs, or the pi on your PATH.",
        providerSettingsForm: { placeholder: "pi", clearWhenEmpty: "omit" },
      }),
    ),
    // Threadlines owns Pi's mode and session flags; the rest pass through.
    launchArgs: Schema.String.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Launch arguments",
        description:
          "Extra Pi flags for every session, such as --no-mcp. Session and mode flags are Threadlines' own.",
        providerSettingsForm: { placeholder: "e.g. --no-mcp", clearWhenEmpty: "omit" },
      }),
    ),
    customModels: Schema.Array(Schema.String).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["binaryPath", "launchArgs"],
  },
);
export type PiSettings = typeof PiSettings.Type;

/**
 * A community agent (driver `acpRegistry`). Which version runs is not a
 * setting: it is the one the user confirmed, kept with the agent's files.
 */
export const AcpRegistrySettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(true)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    /** The registry id of the agent this instance runs. */
    agentId: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    /** The agent's sign-in method the user picked. Empty: the agent's first usable one. */
    authMethodId: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    // Unused: the generic ACP settings shape carries these two.
    binaryPath: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    customModels: Schema.Array(Schema.String).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  { order: [] },
);
export type AcpRegistrySettings = typeof AcpRegistrySettings.Type;

export const OpenCodeSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("opencode").pipe(
      Schema.annotateKey({
        title: "Binary path",
        description: "Path to the OpenCode binary.",
        providerSettingsForm: {
          placeholder: "opencode",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    serverUrl: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Server URL",
        description: "Leave blank to let Threadlines spawn the server when needed.",
        providerSettingsForm: {
          placeholder: "http://127.0.0.1:4096",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    serverPassword: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Server password",
        description: "Stored in plain text on disk.",
        providerSettingsForm: {
          control: "password",
          placeholder: "Optional",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    accountFolder: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Account folder",
        description:
          "Keeps this account's sign-ins and conversations in their own database (OPENCODE_DB) instead of OpenCode's shared one. Ignored with a server URL.",
        providerSettingsForm: { placeholder: "OpenCode's shared data", clearWhenEmpty: "omit" },
      }),
    ),
    customModels: Schema.Array(Schema.String).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["binaryPath", "accountFolder", "serverUrl", "serverPassword"],
  },
);
export type OpenCodeSettings = typeof OpenCodeSettings.Type;

export const MuseSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("muse").pipe(
      Schema.annotateKey({
        title: "Binary path",
        description: "Path to the Muse Code binary.",
        providerSettingsForm: {
          placeholder: "muse",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    /**
     * Muse uses an API key ahead of the Meta account sign-in, and a key is
     * billed per use. Off: Muse refuses to run on a key, so a key saved long
     * ago in the terminal never bills by surprise.
     */
    allowApiKeyBilling: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({
        title: "Allow API key billing",
        description:
          "Lets Muse run on an API key, which Meta bills per use. Off, Muse only runs on your Meta account's plan.",
        // Shown on the Account tab, next to the sign-in it competes with.
        providerSettingsForm: { control: "switch", hidden: true },
      }),
    ),
    customModels: Schema.Array(Schema.String).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["binaryPath"],
  },
);
export type MuseSettings = typeof MuseSettings.Type;

export const ObservabilitySettings = Schema.Struct({
  otlpTracesUrl: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  otlpMetricsUrl: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
});
export type ObservabilitySettings = typeof ObservabilitySettings.Type;

/**
 * How generated source control text (commit messages, PR titles and bodies)
 * should be styled. `repo_conventions` samples recent commit subjects from the
 * repository being worked in, so the style follows each project.
 */
export const SourceControlWritingStyleMode = Schema.Literals([
  "repo_conventions",
  "conventional_commits",
  "custom",
]);
export type SourceControlWritingStyleMode = typeof SourceControlWritingStyleMode.Type;

export const SourceControlWritingStyleSettings = Schema.Struct({
  mode: SourceControlWritingStyleMode.pipe(
    Schema.withDecodingDefault(Effect.succeed("repo_conventions" as const)),
  ),
  customInstructions: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  followPrTemplates: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
});
export type SourceControlWritingStyleSettings = typeof SourceControlWritingStyleSettings.Type;

export const DEFAULT_AUTOMATIC_GIT_FETCH_INTERVAL = Duration.minutes(2);

export const SourceControlDefaultCommitAction = Schema.Literals(["commit_push", "commit"]);
export type SourceControlDefaultCommitAction = typeof SourceControlDefaultCommitAction.Type;

export const SourceControlDefaultBranchPushPolicy = Schema.Literals([
  "ask",
  "feature_branch",
  "allow",
]);
export type SourceControlDefaultBranchPushPolicy = typeof SourceControlDefaultBranchPushPolicy.Type;

export const WorktreeSubmodulesMode = Schema.Literals(["none", "top-level", "recursive"]);
export type WorktreeSubmodulesMode = typeof WorktreeSubmodulesMode.Type;

export const PullRequestAutoFixDefaultMode = Schema.Literals([
  "off",
  "checks",
  "checks_and_comments",
]);
export type PullRequestAutoFixDefaultMode = typeof PullRequestAutoFixDefaultMode.Type;

export const PULL_REQUEST_AUTO_FIX_MAX_ROUNDS_MIN = 1;
export const PULL_REQUEST_AUTO_FIX_MAX_ROUNDS_MAX = 10;
export const DEFAULT_PULL_REQUEST_AUTO_FIX_MAX_ROUNDS = 3;

export const PullRequestAutoFixMaxRounds = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(PULL_REQUEST_AUTO_FIX_MAX_ROUNDS_MIN),
).check(Schema.isLessThanOrEqualTo(PULL_REQUEST_AUTO_FIX_MAX_ROUNDS_MAX));
export type PullRequestAutoFixMaxRounds = typeof PullRequestAutoFixMaxRounds.Type;

const UsageSwitchCap = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(1),
  Schema.isLessThanOrEqualTo(100),
);

/** Only accounts the user explicitly included may exchange a turn. */
export const UsageSwitchAccount = Schema.Struct({
  instanceId: ProviderInstanceId,
  capPercent: Schema.optionalKey(UsageSwitchCap),
  modelCaps: Schema.optionalKey(Schema.Record(TrimmedNonEmptyString, UsageSwitchCap)),
  releaseHours: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(24)),
  ),
});
export type UsageSwitchAccount = typeof UsageSwitchAccount.Type;

const eachAccountOnce = Schema.makeFilter(
  (rows: ReadonlyArray<{ readonly instanceId: ProviderInstanceId }>) =>
    new Set(rows.map((row) => row.instanceId)).size === rows.length
      ? true
      : "Choose each account only once.",
);

const UsageSwitchAccounts = Schema.Array(UsageSwitchAccount).check(eachAccountOnce);

const UsageSwitchBackups = Schema.Array(ModelSelection).check(eachAccountOnce);

export const SourceControlWritingStyleOverride = Schema.Struct({
  mode: SourceControlWritingStyleMode,
  customInstructions: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
});
export type SourceControlWritingStyleOverride = typeof SourceControlWritingStyleOverride.Type;

export const AGENT_GIT_SCOPES = ["chats", "childThreads", "goals", "scheduledTasks"] as const;
export const AgentGitScope = Schema.Literals(AGENT_GIT_SCOPES);
export type AgentGitScope = typeof AgentGitScope.Type;

export const AgentGitBlockedScopes = Schema.Array(AgentGitScope);
export type AgentGitBlockedScopes = typeof AgentGitBlockedScopes.Type;

export const SOURCE_CONTROL_PROJECT_OVERRIDE_KEYS = [
  "defaultCommitAction",
  "defaultBranchPushPolicy",
  "branchPrefix",
  "autoNameWorktreeBranches",
  "newWorktreeBase",
  "worktreeSubmodules",
  "reviewModelSelection",
  "pullRequestAutoFixDefault",
  "pullRequestAutoFixMaxRounds",
  "removeAgentCreditsOnMerge",
  "writingStyle",
  "followPrTemplates",
  "writerModelSelection",
  "agentGitBlockCommitsIn",
  "agentGitBlockPushIn",
  "agentGitBlockPullRequestsIn",
  "agentGitBlockForcePushIn",
  "agentGitBlockAiTrailers",
] as const;
export const SourceControlProjectOverrideKey = Schema.Literals(
  SOURCE_CONTROL_PROJECT_OVERRIDE_KEYS,
);
export type SourceControlProjectOverrideKey = typeof SourceControlProjectOverrideKey.Type;

/**
 * Per-project overrides for repo-specific Source Control settings. Every key
 * is optional: an omitted key inherits the computer-wide setting, while an
 * explicit `null` (`reviewModelSelection`, `writerModelSelection`) or `""`
 * (`branchPrefix`) overrides the computer default to off or empty.
 */
export const SourceControlProjectOverride = Schema.Struct({
  defaultCommitAction: Schema.optionalKey(SourceControlDefaultCommitAction),
  defaultBranchPushPolicy: Schema.optionalKey(SourceControlDefaultBranchPushPolicy),
  branchPrefix: Schema.optionalKey(TrimmedString),
  autoNameWorktreeBranches: Schema.optionalKey(Schema.Boolean),
  newWorktreeBase: Schema.optionalKey(NewWorktreeBaseSettings),
  worktreeSubmodules: Schema.optionalKey(WorktreeSubmodulesMode),
  reviewModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  pullRequestAutoFixDefault: Schema.optionalKey(PullRequestAutoFixDefaultMode),
  pullRequestAutoFixMaxRounds: Schema.optionalKey(PullRequestAutoFixMaxRounds),
  removeAgentCreditsOnMerge: Schema.optionalKey(Schema.Boolean),
  writingStyle: Schema.optionalKey(SourceControlWritingStyleOverride),
  followPrTemplates: Schema.optionalKey(Schema.Boolean),
  writerModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  agentGitBlockCommitsIn: Schema.optionalKey(AgentGitBlockedScopes),
  agentGitBlockPushIn: Schema.optionalKey(AgentGitBlockedScopes),
  agentGitBlockPullRequestsIn: Schema.optionalKey(AgentGitBlockedScopes),
  agentGitBlockForcePushIn: Schema.optionalKey(AgentGitBlockedScopes),
  agentGitBlockAiTrailers: Schema.optionalKey(Schema.Boolean),
});
export type SourceControlProjectOverride = typeof SourceControlProjectOverride.Type;

/**
 * Per-field patch for one project's Source Control override. Sending only the
 * edited field avoids concurrent-edit clobbering across rows of the same
 * project; `clear` removes listed keys so they inherit computer defaults again
 * without colliding with explicit `null` values.
 */
export const SourceControlProjectOverridePatch = Schema.Struct({
  defaultCommitAction: Schema.optionalKey(SourceControlDefaultCommitAction),
  defaultBranchPushPolicy: Schema.optionalKey(SourceControlDefaultBranchPushPolicy),
  branchPrefix: Schema.optionalKey(TrimmedString),
  autoNameWorktreeBranches: Schema.optionalKey(Schema.Boolean),
  newWorktreeBase: Schema.optionalKey(NewWorktreeBaseSettings),
  worktreeSubmodules: Schema.optionalKey(WorktreeSubmodulesMode),
  reviewModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  pullRequestAutoFixDefault: Schema.optionalKey(PullRequestAutoFixDefaultMode),
  pullRequestAutoFixMaxRounds: Schema.optionalKey(PullRequestAutoFixMaxRounds),
  removeAgentCreditsOnMerge: Schema.optionalKey(Schema.Boolean),
  writingStyle: Schema.optionalKey(SourceControlWritingStyleOverride),
  followPrTemplates: Schema.optionalKey(Schema.Boolean),
  writerModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  agentGitBlockCommitsIn: Schema.optionalKey(AgentGitBlockedScopes),
  agentGitBlockPushIn: Schema.optionalKey(AgentGitBlockedScopes),
  agentGitBlockPullRequestsIn: Schema.optionalKey(AgentGitBlockedScopes),
  agentGitBlockForcePushIn: Schema.optionalKey(AgentGitBlockedScopes),
  agentGitBlockAiTrailers: Schema.optionalKey(Schema.Boolean),
  clear: Schema.optionalKey(Schema.Array(SourceControlProjectOverrideKey)),
});
export type SourceControlProjectOverridePatch = typeof SourceControlProjectOverridePatch.Type;

/**
 * An agent every new thread on this computer starts with, beside its own
 * (Settings › Threads › Room). Becomes a `thread.create` participant with a
 * fresh id and name when a new thread is opened.
 */
export const NewThreadRoomAgent = Schema.Struct({
  modelSelection: ModelSelection,
  role: Schema.optionalKey(RoomAgentRole),
});
export type NewThreadRoomAgent = typeof NewThreadRoomAgent.Type;

/** Parakeet is the accuracy default; Moonshine is the small/fast alternative. */
export const DEFAULT_DICTATION_MODEL: DictationModelId = "parakeet";

const WindowsAllowedApp = Schema.Struct({
  bundleId: TrimmedNonEmptyString,
  appName: TrimmedNonEmptyString,
  publisher: TrimmedNonEmptyString,
  access: Schema.Literals(["snapshot", "interact", "foreground"]),
});

export function stableWindowsAppId(bundleId: string) {
  return /^win:(?:exe:[a-f0-9]{64}|package:[^!\s]+![^!\s]+)$/u.test(bundleId);
}

export const ComputerApprovalMode = Schema.Literals(["ask", "always"]);
export type ComputerApprovalMode = typeof ComputerApprovalMode.Type;

export const ServerSettings = Schema.Struct({
  enableAssistantStreaming: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  // Machine-wide thread retention policy (0 = disabled), enforced by the
  // server that owns the threads.
  autoArchiveInactiveThreadsDays: AutoArchiveInactiveThreadsDays.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AUTO_ARCHIVE_INACTIVE_THREADS_DAYS)),
  ),
  // While any thread has a turn in flight, hold an idle-sleep power assertion
  // so the host machine cannot suspend mid-stream. The display still dims and
  // locks on its normal schedule. Effective on macOS and Windows.
  preventSleepDuringActiveTurns: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(true)),
  ),
  usageAnalyticsEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  automaticGitFetchInterval: Schema.DurationFromMillis.pipe(
    Schema.withDecodingDefault(
      Effect.succeed(Duration.toMillis(DEFAULT_AUTOMATIC_GIT_FETCH_INTERVAL)),
    ),
  ),
  /** Optional custom `git` executable path. Empty uses `git` from PATH. */
  gitBinaryPath: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  /** Optional custom `jj` executable path. Empty uses `jj` from PATH. */
  jjBinaryPath: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  /** Whether remote ref fetches prune deleted remote-tracking branches. */
  gitFetchPrune: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /** Preferred remote protocol when cloning or publishing repositories. */
  sourceControlRemoteProtocol: SourceControlCloneProtocol.pipe(
    Schema.withDecodingDefault(Effect.succeed("auto" as const)),
  ),
  /** Primary commit button behavior in the Source tab when changes exist. */
  sourceControlDefaultCommitAction: SourceControlDefaultCommitAction.pipe(
    Schema.withDecodingDefault(Effect.succeed("commit_push" as const)),
  ),
  /** How pushes or commit-and-push actions on the default branch behave. */
  sourceControlDefaultBranchPushPolicy: SourceControlDefaultBranchPushPolicy.pipe(
    Schema.withDecodingDefault(Effect.succeed("ask" as const)),
  ),
  /** Optional prefix prepended to generated worktree and feature branch names. */
  sourceControlBranchPrefix: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  /** Whether a new worktree's temporary branch is auto-renamed after its first turn. */
  sourceControlAutoNameWorktreeBranches: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(true)),
  ),
  /** Whether new worktrees initialize Git submodules automatically. */
  worktreeSubmodules: WorktreeSubmodulesMode.pipe(
    Schema.withDecodingDefault(Effect.succeed("none" as const)),
  ),
  /** Optional custom directory where new managed worktrees are created. Empty uses `~/.threadlines/worktrees`. */
  worktreesDirectory: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  // Older installations have no stored choice. Only first launch seeds automatic,
  // and turns on worktreeRebuildDependencies with it.
  worktreeStorageMode: WorktreeStorageMode.pipe(
    Schema.withDecodingDefault(Effect.succeed("manual" as const)),
  ),
  /** "Clear packages and build files": both cleanups may remove worktrees whose only ignored files can be rebuilt. */
  worktreeRebuildDependencies: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),
  /** Automatically remove safe unused Threadlines worktrees after this many inactive days. `0` disables automatic cleanup. */
  autoCleanupUnusedWorktreesDays: AutoCleanupUnusedWorktreesDays.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AUTO_CLEANUP_UNUSED_WORKTREES_DAYS)),
  ),
  /**
   * Gigabytes (1e9 bytes) of packages and build files all worktrees may hold
   * together. Over it, the ones used longest ago lose theirs. `0` is no limit.
   * Needs `worktreeRebuildDependencies`.
   */
  worktreeBuildFilesLimitGb: WorktreeBuildFilesLimitGb.pipe(
    Schema.withDecodingDefault(Effect.succeed(0)),
  ),
  /** Also delete shipped local branches when automatic worktree cleanup removes a merged worktree. */
  autoCleanupUnusedWorktreesDeleteBranch: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AUTO_CLEANUP_UNUSED_WORKTREES_DELETE_BRANCH)),
  ),
  /** Default provider and model for Source Control code reviews. `null` asks each time. */
  sourceControlReviewModelSelection: Schema.NullOr(ModelSelection).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /** Default PR auto-fix mode for newly created GitHub PRs and checks vs comments filtering. */
  pullRequestAutoFixDefault: PullRequestAutoFixDefaultMode.pipe(
    Schema.withDecodingDefault(Effect.succeed("off" as const)),
  ),
  /** Maximum autonomous PR auto-fix rounds per thread and pull request before standing down. */
  pullRequestAutoFixMaxRounds: PullRequestAutoFixMaxRounds.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PULL_REQUEST_AUTO_FIX_MAX_ROUNDS)),
  ),
  /** Strip recognized AI Co-Authored-By trailers on GitHub merge and squash commits. */
  removeAgentCreditsOnMerge: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** Run scopes where agents are blocked from creating commits with `git commit`. */
  agentGitBlockCommitsIn: AgentGitBlockedScopes.pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  /** Run scopes where agents are blocked from pushing branches with `git push`. */
  agentGitBlockPushIn: AgentGitBlockedScopes.pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  /** Run scopes where agents are blocked from creating or merging pull/merge requests. */
  agentGitBlockPullRequestsIn: AgentGitBlockedScopes.pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  /** Run scopes where agents are blocked from force-pushing or rewriting remote refs. */
  agentGitBlockForcePushIn: AgentGitBlockedScopes.pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  /** Prevent agents from adding AI Co-Authored-By or Generated-with trailers to commits and PRs. */
  agentGitBlockAiTrailers: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  defaultThreadEnvMode: ThreadEnvMode.pipe(
    Schema.withDecodingDefault(Effect.succeed("local" as const satisfies ThreadEnvMode)),
  ),
  newWorktreeBase: NewWorktreeBaseSettings.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  // Speech-to-text model used by composer dictation. The model files are
  // downloaded on demand and shared by every client of this server.
  dictationModel: DictationModelId.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_DICTATION_MODEL)),
  ),
  addProjectBaseDirectory: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  textGenerationModelSelection: ModelSelection.pipe(
    Schema.withDecodingDefault(
      Effect.succeed({
        instanceId: ProviderInstanceId.make("codex"),
        model: DEFAULT_GIT_TEXT_GENERATION_MODEL,
        options: DEFAULT_GIT_TEXT_GENERATION_OPTIONS,
      }),
    ),
  ),
  textGenerationBackupModelSelection: Schema.NullOr(ModelSelection).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  sourceControlWritingStyle: SourceControlWritingStyleSettings.pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  // Dedicated model for source control text (commit messages, PR titles and
  // bodies, branch names). `null` means source control text uses
  // `textGenerationModelSelection`. Thread titles never use this selection.
  sourceControlWriterModelSelection: Schema.NullOr(ModelSelection).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /** Per-project overrides for repo-specific Source Control settings on this computer. */
  sourceControlProjectOverrides: Schema.Record(ProjectId, SourceControlProjectOverride).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),

  // Legacy single-instance-per-driver settings. Continues to be the source
  // of truth until `providerInstances` (below) lands per-driver migration
  // shims and the server starts hydrating instances from it. Driver-specific
  // schemas live here for the duration of the migration; once each driver
  // owns its config in its own package, this struct shrinks to nothing and
  // is removed entirely.
  providers: Schema.Struct({
    codex: CodexSettings.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
    claudeAgent: ClaudeSettings.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
    cursor: CursorSettings.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
    fx: FxSettings.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
    opencode: OpenCodeSettings.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
    antigravity: AntigravitySettings.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
    muse: MuseSettings.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
    grok: GrokSettings.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
    pi: PiSettings.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  }).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  // New driver-agnostic instance map. Keyed by `ProviderInstanceId`; values
  // are `ProviderInstanceConfig` envelopes. The driver-specific config blob
  // is `Schema.Unknown` at this layer so envelopes with unknown drivers
  // (forks, downgrades, in-flight PR branches) round-trip without loss.
  // See providerInstance.ts for the forward/backward compatibility invariant.
  providerInstances: Schema.Record(ProviderInstanceId, ProviderInstanceConfig).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  observability: ObservabilitySettings.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  /**
   * Whether the thread's agents may bring in other agents (AgentInvitesMode).
   * Never chosen: `ask`, filled in when the file is read so every client sees
   * it, an older one included. Off whenever Rooms is off; see agentInvitesMode
   * in @threadlines/shared/serverSettings.
   */
  agentInvites: AgentInvitesMode.pipe(Schema.withDecodingDefault(Effect.succeed("ask" as const))),
  /**
   * Whether the thread's agents may start threads of their own
   * (AgentThreadsMode). Never chosen: `ask`, filled in when the file is read,
   * like `agentInvites`. Independent of Rooms.
   */
  agentThreads: AgentThreadsMode.pipe(Schema.withDecodingDefault(Effect.succeed("ask" as const))),
  /**
   * Whether agents may read chats outside their own project on this computer
   * (ChatReadAccess, docs/design/reading-chats.md). Read at every call.
   * Never chosen: `ask`. A linked computer's agents answer to that link's own
   * setting instead (InboundComputerLink.readAccess).
   */
  agentChatReading: ChatReadAccess.pipe(Schema.withDecodingDefault(Effect.succeed("ask" as const))),
  /**
   * Whether agents may write project notes, and what a note becomes
   * (ProjectNotesMode): off, a
   * suggestion the user keeps, or kept at once for threads within its
   * writer's access. Never chosen: `ask`. Read at every write.
   */
  projectNotes: ProjectNotesMode.pipe(Schema.withDecodingDefault(Effect.succeed("ask" as const))),
  /**
   * Whether a thread an agent starts or messages may work in another
   * thread's worktree instead of one of its own (thread_start and thread_send
   * `checkout`). Read at every
   * call and again when the thread is set up, so turning it off applies at
   * once. Threads already working in one stay. Never chosen: off.
   */
  agentThreadsShareWorktrees: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),
  /**
   * Rooms: more than one agent in a thread. Gates every entry point in the
   * clients (agents in the model picker, the Rooms filter) and agents
   * bringing in others; the server accepts room commands either way. It
   * lives with the computer so every device connected to it, a phone
   * included, agrees. Never chosen: on.
   */
  enableRooms: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /**
   * Agent pages: agents may show a page (chart, diagram, mockup, document)
   * inline in their reply with `show_page`. Read
   * when a provider session starts and again on every call, so turning it off
   * applies at once. Pages already in threads stay. Never chosen: on.
   */
  enableAgentPages: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /**
   * Claude artifacts: Claude may also publish a page to claude.ai with its
   * own Artifact tool, which uploads the page to Anthropic; the chat shows
   * the local copy with a link to the online one. Only
   * with agent pages on. Read when a Claude session starts; turning it off
   * also refuses a running session's next publish. Never chosen: off.
   */
  enableClaudeArtifacts: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /**
   * Devices: the Device tab shows iOS Simulators and Android Emulators on
   * this computer. Turning it on installs and starts
   * the device hub when the tab or an agent first asks; off stops the hub.
   * Simulators keep running either way. Never chosen: off.
   */
  enableDevices: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /**
   * Agents can use devices: sessions started while this and `enableDevices`
   * are on get the `device_*` tools, and the agent-device command line is
   * installed. Applies to sessions started after a change. Never chosen: off.
   */
  agentDeviceAccess: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /**
   * Native macOS computer use: lets agents inspect and drive approved Mac apps
   * through the local Threadlines desktop helper (docs/design/native-computer-use-and-chrome.md).
   * Turning it off revokes active Mac app grants immediately. Default off.
   */
  computerAppApprovalMode: ComputerApprovalMode.pipe(
    Schema.withDecodingDefault(Effect.succeed("ask" as const)),
  ),
  chromeApprovalMode: ComputerApprovalMode.pipe(
    Schema.withDecodingDefault(Effect.succeed("ask" as const)),
  ),
  enableComputerUse: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** Windows users approve one window at a time. No persistent allow list. */
  enableWindowsAppLaunch: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  enableWindowsForegroundControl: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),
  enableWindowsAppInteraction: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),
  enableWindowsAppInspection: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),
  windowsAllowedApps: Schema.Array(WindowsAllowedApp).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  windowsBlockedApps: Schema.Array(
    Schema.Struct({ bundleId: TrimmedNonEmptyString, appName: TrimmedNonEmptyString }),
  ).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  /**
   * Zero-extension real Chrome control via chrome://inspect/#remote-debugging
   * and unified browser policy across native computer use. Turning it off
   * revokes active Chrome tab grants and browser app grants immediately. Default off.
   */
  enableChromeControl: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** Non-browser, non-hard-blocked macOS bundle IDs always approved for agent control. */
  computerAlwaysAllowedApps: Schema.Array(TrimmedNonEmptyString).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  /** Additional macOS bundle IDs explicitly blocked from agent control by the user. */
  computerBlockedApps: Schema.Array(TrimmedNonEmptyString).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  /**
   * How many agents Claude aims for when it writes a workflow, for every
   * Claude account. Read when a Claude session starts and before each turn,
   * so a change applies from the next message without a restart.
   */
  claudeWorkflowSize: ClaudeWorkflowSize.pipe(
    Schema.withDecodingDefault(Effect.succeed("default" as const)),
  ),
  /**
   * Claude Code Mode (experimental): Claude writes JavaScript that makes
   * several tool calls in one step, through Claude Code's `REPL` tool. Read
   * when a Claude conversation starts, for every Claude account. A
   * conversation keeps the mode it started in, because Claude Code resumes a
   * Code Mode conversation only with Code Mode on (docs/providers/claude.md).
   * Never chosen: off.
   */
  enableClaudeCodeMode: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /**
   * After a turn a person started, Claude suggests their next message. On
   * keeps suggestions coming until a usage limit is reached; off turns them
   * off for every Claude account. Read when a Claude session starts and before
   * each turn, so a change applies from the next message, and the composer
   * hides Claude suggestions while it is off. Never chosen: on.
   */
  claudeSuggestions: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /**
   * After a turn a person started, Codex suggests their next message: one
   * extra model answer from the thread's cached context, on the account's
   * usage. Paused once a usage window is spent (100% used). Read before each
   * suggestion, and the composer hides Codex suggestions while it is off.
   * Never chosen: on.
   */
  codexSuggestions: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /**
   * After a turn a person started, Antigravity suggests their next message:
   * one short isolated answer (preferring Gemini Hydrogen, then Flash, at low
   * thinking) on the account's usage. Paused once that model's usage window is
   * spent (100% used). Read before each suggestion, and the composer hides
   * Antigravity suggestions while it is off. Never chosen: on.
   */
  antigravitySuggestions: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /**
   * After a turn a person started, OpenCode suggests their next message: one
   * extra tool-free completion (`session.generate`) over the thread's cached
   * context without mutating conversation history. Paused once an OpenCode
   * usage limit or budget is reached (100% used). Read before each suggestion,
   * and the composer hides OpenCode suggestions while it is off. Never chosen: on.
   */
  opencodeSuggestions: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  piSuggestions: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  museSuggestions: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  fxSuggestions: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  acpRegistrySuggestions: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  codexMeteredSuggestions: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  opencodeMeteredSuggestions: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),
  /**
   * Continue eligible turns at a known usage reset. Includes local child requests
   * whose parent is waiting. Independent of automatic account switching.
   */
  continueAfterUsageLimits: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** Account IDs on this computer. Empty keeps manual selection and existing reset behavior. */
  usageSwitchAccounts: UsageSwitchAccounts.pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  /**
   * Where a chat goes, in order, once its account and any it can switch to are out.
   * A backup starts from a recap of the chat. Empty never leaves the provider.
   */
  usageSwitchBackups: UsageSwitchBackups.pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  /**
   * A turn the user started that a server restart (quit, update, crash) cut
   * off continues by itself when the server starts again, unless it waited on
   * the user or restarts keep cutting it off. Read at startup. Never chosen: on.
   */
  continueAfterRestart: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /**
   * Command requests: agents may ask the user to run a shell command with
   * `ask_user_to_run`, shown as a card with Run, Put in terminal and Skip.
   * Read when a provider session starts and
   * on every call. Cards already in threads stay. Never chosen: on.
   */
  enableCommandRequests: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /**
   * Start agents while you type: typing in a thread whose agent has stopped
   * starts it in the background, so the message goes to a ready agent.
   * Only for providers that support it. Never
   * chosen: on.
   */
  startAgentsWhileTyping: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /**
   * The model and reasoning a new thread starts with on this computer.
   * `null`: the model last picked on the device opening the thread.
   */
  newThreadModelSelection: Schema.NullOr(ModelSelection).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /**
   * The user's name for that agent in a new thread's room. Ignored while a
   * new thread starts with no other agents.
   */
  newThreadAgentRole: Schema.NullOr(RoomAgentRole).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /**
   * Agents every new thread starts with, beside its own: a room from the
   * first message (rooms have no revert). Ignored while Rooms is off.
   */
  newThreadRoomAgents: Schema.Array(NewThreadRoomAgent).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  /**
   * The access level a new thread starts with on this computer. Agents that
   * lack the level run at the next safer one they have. Never chosen: Auto.
   */
  newThreadRuntimeMode: RuntimeMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_NEW_THREAD_RUNTIME_MODE)),
  ),
  /**
   * Whether a new thread starts in Build (`default`) or Plan (`plan`) mode on
   * this computer. Agents without Plan mode start in Build. Never chosen: Build.
   */
  newThreadInteractionMode: ProviderInteractionMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PROVIDER_INTERACTION_MODE)),
  ),
  /**
   * The name the user gave this computer in Threadlines. Every device and
   * linked computer sees it (the descriptor's `label`); `null` keeps the name
   * the computer's system gives it (`systemLabel`). Never chosen: null.
   */
  computerName: Schema.NullOr(DeviceName).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
});
export type ServerSettings = typeof ServerSettings.Type;

export const DEFAULT_SERVER_SETTINGS: ServerSettings = Schema.decodeSync(ServerSettings)({});

export class ServerSettingsError extends Schema.TaggedError<ServerSettingsError>()(
  "ServerSettingsError",
  {
    settingsPath: Schema.String,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Server settings error at ${this.settingsPath}: ${this.detail}`;
  }
}

// ── Unified type ─────────────────────────────────────────────────────

export type UnifiedSettings = ServerSettings & ClientSettings;
export const DEFAULT_UNIFIED_SETTINGS: UnifiedSettings = {
  ...DEFAULT_SERVER_SETTINGS,
  ...DEFAULT_CLIENT_SETTINGS,
};

// ── Server Settings Patch (replace with a Schema.deepPartial if available) ──────────────────────────────────────────

const ModelSelectionPatch = Schema.Struct({
  instanceId: Schema.optionalKey(ProviderInstanceId),
  model: Schema.optionalKey(TrimmedNonEmptyString),
  options: Schema.optionalKey(ProviderOptionSelections),
});

const CodexSettingsPatch = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  binaryPath: Schema.optionalKey(TrimmedString),
  homePath: Schema.optionalKey(TrimmedString),
  shadowHomePath: Schema.optionalKey(TrimmedString),
  customModels: Schema.optionalKey(Schema.Array(Schema.String)),
});

const ClaudeSettingsPatch = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  binaryPath: Schema.optionalKey(TrimmedString),
  homePath: Schema.optionalKey(TrimmedString),
  accountFolder: Schema.optionalKey(TrimmedString),
  customModels: Schema.optionalKey(Schema.Array(Schema.String)),
  fallbackModel: Schema.optionalKey(Schema.Array(Schema.String)),
  launchArgs: Schema.optionalKey(TrimmedString),
  maxConcurrentSubagents: Schema.optionalKey(TrimmedString),
  maxSubagentsPerSession: Schema.optionalKey(TrimmedString),
  maxSubagentSpawnDepth: Schema.optionalKey(TrimmedString),
});

const CursorSettingsPatch = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  binaryPath: Schema.optionalKey(TrimmedString),
  apiEndpoint: Schema.optionalKey(TrimmedString),
  teamId: Schema.optionalKey(TrimmedString),
  customModels: Schema.optionalKey(Schema.Array(Schema.String)),
});

const FxSettingsPatch = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  binaryPath: Schema.optionalKey(TrimmedString),
  customModels: Schema.optionalKey(Schema.Array(Schema.String)),
});

const AntigravitySettingsPatch = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  binaryPath: Schema.optionalKey(TrimmedString),
  authMethod: Schema.optionalKey(AntigravityAuthMethod),
  gcpProject: Schema.optionalKey(TrimmedString),
  gcpLocation: Schema.optionalKey(TrimmedString),
  customModels: Schema.optionalKey(Schema.Array(Schema.String)),
});

const GrokSettingsPatch = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  binaryPath: Schema.optionalKey(TrimmedString),
  accountFolder: Schema.optionalKey(TrimmedString),
  authMethod: Schema.optionalKey(GrokAuthMethod),
  customModels: Schema.optionalKey(Schema.Array(Schema.String)),
});

const OpenCodeSettingsPatch = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  binaryPath: Schema.optionalKey(TrimmedString),
  serverUrl: Schema.optionalKey(TrimmedString),
  serverPassword: Schema.optionalKey(TrimmedString),
  accountFolder: Schema.optionalKey(TrimmedString),
  customModels: Schema.optionalKey(Schema.Array(Schema.String)),
});

const MuseSettingsPatch = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  binaryPath: Schema.optionalKey(TrimmedString),
  allowApiKeyBilling: Schema.optionalKey(Schema.Boolean),
  customModels: Schema.optionalKey(Schema.Array(Schema.String)),
});

const PiSettingsPatch = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  binaryPath: Schema.optionalKey(TrimmedString),
  launchArgs: Schema.optionalKey(TrimmedString),
  customModels: Schema.optionalKey(Schema.Array(Schema.String)),
});

export const ServerSettingsPatch = Schema.Struct({
  // Server settings
  enableAssistantStreaming: Schema.optionalKey(Schema.Boolean),
  autoArchiveInactiveThreadsDays: Schema.optionalKey(AutoArchiveInactiveThreadsDays),
  preventSleepDuringActiveTurns: Schema.optionalKey(Schema.Boolean),
  usageAnalyticsEnabled: Schema.optionalKey(Schema.Boolean),
  automaticGitFetchInterval: Schema.optionalKey(Schema.DurationFromMillis),
  gitBinaryPath: Schema.optionalKey(TrimmedString),
  jjBinaryPath: Schema.optionalKey(TrimmedString),
  gitFetchPrune: Schema.optionalKey(Schema.Boolean),
  sourceControlRemoteProtocol: Schema.optionalKey(SourceControlCloneProtocol),
  sourceControlDefaultCommitAction: Schema.optionalKey(SourceControlDefaultCommitAction),
  sourceControlDefaultBranchPushPolicy: Schema.optionalKey(SourceControlDefaultBranchPushPolicy),
  sourceControlBranchPrefix: Schema.optionalKey(TrimmedString),
  sourceControlAutoNameWorktreeBranches: Schema.optionalKey(Schema.Boolean),
  worktreeSubmodules: Schema.optionalKey(WorktreeSubmodulesMode),
  worktreesDirectory: Schema.optionalKey(TrimmedString),
  worktreeStorageMode: Schema.optionalKey(WorktreeStorageMode),
  worktreeRebuildDependencies: Schema.optionalKey(Schema.Boolean),
  autoCleanupUnusedWorktreesDays: Schema.optionalKey(AutoCleanupUnusedWorktreesDays),
  worktreeBuildFilesLimitGb: Schema.optionalKey(WorktreeBuildFilesLimitGb),
  autoCleanupUnusedWorktreesDeleteBranch: Schema.optionalKey(Schema.Boolean),
  sourceControlReviewModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  pullRequestAutoFixDefault: Schema.optionalKey(PullRequestAutoFixDefaultMode),
  pullRequestAutoFixMaxRounds: Schema.optionalKey(PullRequestAutoFixMaxRounds),
  removeAgentCreditsOnMerge: Schema.optionalKey(Schema.Boolean),
  agentGitBlockCommitsIn: Schema.optionalKey(AgentGitBlockedScopes),
  agentGitBlockPushIn: Schema.optionalKey(AgentGitBlockedScopes),
  agentGitBlockPullRequestsIn: Schema.optionalKey(AgentGitBlockedScopes),
  agentGitBlockForcePushIn: Schema.optionalKey(AgentGitBlockedScopes),
  agentGitBlockAiTrailers: Schema.optionalKey(Schema.Boolean),
  defaultThreadEnvMode: Schema.optionalKey(ThreadEnvMode),
  newWorktreeBase: Schema.optionalKey(
    Schema.Struct({
      from: Schema.optionalKey(NewWorktreeBaseFrom),
      branch: Schema.optionalKey(TrimmedString),
    }),
  ),
  dictationModel: Schema.optionalKey(DictationModelId),
  addProjectBaseDirectory: Schema.optionalKey(TrimmedString),
  textGenerationModelSelection: Schema.optionalKey(ModelSelectionPatch),
  textGenerationBackupModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelectionPatch)),
  sourceControlWritingStyle: Schema.optionalKey(
    Schema.Struct({
      mode: Schema.optionalKey(SourceControlWritingStyleMode),
      customInstructions: Schema.optionalKey(TrimmedString),
      followPrTemplates: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  sourceControlWriterModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelectionPatch)),
  // Per-project, per-field patches; `null` clears all overrides for that project.
  sourceControlProjectOverrides: Schema.optionalKey(
    Schema.Record(ProjectId, Schema.NullOr(SourceControlProjectOverridePatch)),
  ),
  observability: Schema.optionalKey(
    Schema.Struct({
      otlpTracesUrl: Schema.optionalKey(TrimmedString),
      otlpMetricsUrl: Schema.optionalKey(TrimmedString),
    }),
  ),
  providers: Schema.optionalKey(
    Schema.Struct({
      codex: Schema.optionalKey(CodexSettingsPatch),
      claudeAgent: Schema.optionalKey(ClaudeSettingsPatch),
      cursor: Schema.optionalKey(CursorSettingsPatch),
      fx: Schema.optionalKey(FxSettingsPatch),
      opencode: Schema.optionalKey(OpenCodeSettingsPatch),
      antigravity: Schema.optionalKey(AntigravitySettingsPatch),
      muse: Schema.optionalKey(MuseSettingsPatch),
      grok: Schema.optionalKey(GrokSettingsPatch),
      pi: Schema.optionalKey(PiSettingsPatch),
    }),
  ),
  // Whole-map replacement for the new instance config. Patching individual
  // entries is intentionally out of scope: the map is small, and partial
  // patches risk leaving driver-specific config in a half-merged state.
  // The web UI sends a fully-formed map every time it edits this field.
  providerInstances: Schema.optionalKey(Schema.Record(ProviderInstanceId, ProviderInstanceConfig)),
  agentInvites: Schema.optionalKey(AgentInvitesMode),
  agentThreads: Schema.optionalKey(AgentThreadsMode),
  agentChatReading: Schema.optionalKey(ChatReadAccess),
  projectNotes: Schema.optionalKey(ProjectNotesMode),
  agentThreadsShareWorktrees: Schema.optionalKey(Schema.Boolean),
  enableRooms: Schema.optionalKey(Schema.Boolean),
  enableAgentPages: Schema.optionalKey(Schema.Boolean),
  enableClaudeArtifacts: Schema.optionalKey(Schema.Boolean),
  enableDevices: Schema.optionalKey(Schema.Boolean),
  agentDeviceAccess: Schema.optionalKey(Schema.Boolean),
  enableWindowsAppInteraction: Schema.optionalKey(Schema.Boolean),
  enableWindowsAppLaunch: Schema.optionalKey(Schema.Boolean),
  enableWindowsForegroundControl: Schema.optionalKey(Schema.Boolean),
  enableWindowsAppInspection: Schema.optionalKey(Schema.Boolean),
  windowsAllowedApps: Schema.optionalKey(Schema.Array(WindowsAllowedApp)),
  // Remove by ID so a stale client cannot drop other approvals saved since its last refresh.
  removeWindowsAllowedApp: Schema.optionalKey(TrimmedNonEmptyString),
  windowsBlockedApps: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({ bundleId: TrimmedNonEmptyString, appName: TrimmedNonEmptyString }),
    ),
  ),
  computerAppApprovalMode: Schema.optionalKey(ComputerApprovalMode),
  chromeApprovalMode: Schema.optionalKey(ComputerApprovalMode),
  enableComputerUse: Schema.optionalKey(Schema.Boolean),
  enableChromeControl: Schema.optionalKey(Schema.Boolean),
  computerAlwaysAllowedApps: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  computerBlockedApps: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  claudeWorkflowSize: Schema.optionalKey(ClaudeWorkflowSize),
  enableClaudeCodeMode: Schema.optionalKey(Schema.Boolean),
  claudeSuggestions: Schema.optionalKey(Schema.Boolean),
  codexSuggestions: Schema.optionalKey(Schema.Boolean),
  antigravitySuggestions: Schema.optionalKey(Schema.Boolean),
  opencodeSuggestions: Schema.optionalKey(Schema.Boolean),
  piSuggestions: Schema.optionalKey(Schema.Boolean),
  museSuggestions: Schema.optionalKey(Schema.Boolean),
  fxSuggestions: Schema.optionalKey(Schema.Boolean),
  acpRegistrySuggestions: Schema.optionalKey(Schema.Boolean),
  codexMeteredSuggestions: Schema.optionalKey(Schema.Boolean),
  opencodeMeteredSuggestions: Schema.optionalKey(Schema.Boolean),
  continueAfterUsageLimits: Schema.optionalKey(Schema.Boolean),
  usageSwitchAccounts: Schema.optionalKey(UsageSwitchAccounts),
  usageSwitchBackups: Schema.optionalKey(UsageSwitchBackups),
  continueAfterRestart: Schema.optionalKey(Schema.Boolean),
  enableCommandRequests: Schema.optionalKey(Schema.Boolean),
  startAgentsWhileTyping: Schema.optionalKey(Schema.Boolean),
  // Whole values, replaced as sent: a new default never keeps an old one's
  // reasoning, and the list is the whole list.
  newThreadModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  newThreadAgentRole: Schema.optionalKey(Schema.NullOr(RoomAgentRole)),
  newThreadRoomAgents: Schema.optionalKey(Schema.Array(NewThreadRoomAgent)),
  newThreadRuntimeMode: Schema.optionalKey(RuntimeMode),
  newThreadInteractionMode: Schema.optionalKey(ProviderInteractionMode),
  computerName: Schema.optionalKey(Schema.NullOr(DeviceName)),
});
export type ServerSettingsPatch = typeof ServerSettingsPatch.Type;

export const ClientSettingsPatch = Schema.Struct({
  agentBrowserApprovedDomains: Schema.optionalKey(
    Schema.Record(ProjectId, Schema.Array(TrimmedNonEmptyString)),
  ),
  agentBrowserSitePolicy: Schema.optionalKey(AgentBrowserSitePolicy),
  agentBrowserProjectSitePolicy: Schema.optionalKey(
    Schema.Record(ProjectId, AgentBrowserSitePolicy),
  ),
  agentBrowserTrustedCertificates: Schema.optionalKey(
    Schema.Record(ProjectId, Schema.Array(BrowserTrustedCertificate)),
  ),
  browserNewTabSize: Schema.optionalKey(Schema.NullOr(BrowserPageSize)),
  browserSearchEngine: Schema.optionalKey(BrowserSearchEngine),
  browserSignIns: Schema.optionalKey(BrowserSignIns),
  autoOpenAgentsPanel: Schema.optionalKey(Schema.Boolean),
  alertSound: Schema.optionalKey(Schema.Boolean),
  chatChangedFilesDefaultExpanded: Schema.optionalKey(Schema.Boolean),
  foldProgressNotes: Schema.optionalKey(Schema.Boolean),
  composerContinueNumberedLists: Schema.optionalKey(Schema.Boolean),
  confirmThreadArchive: Schema.optionalKey(Schema.Boolean),
  confirmThreadDelete: Schema.optionalKey(Schema.Boolean),
  wrapUpThreadsOnPullRequestSettled: Schema.optionalKey(Schema.Boolean),
  wrapUpChildThreadsOnFinish: Schema.optionalKey(Schema.Boolean),
  wrapUpIdleThreads: Schema.optionalKey(Schema.Boolean),
  dismissedProviderUpdateNotificationKeys: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  dictationHoldToRecord: Schema.optionalKey(Schema.Boolean),
  dictationMicrophoneDeviceId: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  diffChangesOnly: Schema.optionalKey(Schema.Boolean),
  diffIgnoreWhitespace: Schema.optionalKey(Schema.Boolean),
  diffRenderMode: Schema.optionalKey(DiffRenderMode),
  diffWordWrap: Schema.optionalKey(Schema.Boolean),
  fileViewerWordWrap: Schema.optionalKey(Schema.Boolean),
  terminalFontSize: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(9)).check(Schema.isLessThanOrEqualTo(24)),
  ),
  terminalScreenReaderMode: Schema.optionalKey(Schema.Boolean),
  followUpDelivery: Schema.optionalKey(FollowUpDelivery),
  favorites: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        provider: ProviderInstanceId,
        model: TrimmedNonEmptyString,
      }),
    ),
  ),
  openLinksIn: Schema.optionalKey(LinkOpenTarget),
  providerModelPreferences: Schema.optionalKey(
    Schema.Record(
      ProviderInstanceId,
      Schema.Struct({
        hiddenModels: Schema.Array(Schema.String).pipe(
          Schema.withDecodingDefault(Effect.succeed([])),
        ),
        modelOrder: Schema.Array(Schema.String).pipe(
          Schema.withDecodingDefault(Effect.succeed([])),
        ),
      }),
    ),
  ),
  suppressCrossProviderSwitchWarning: Schema.optionalKey(Schema.Boolean),
  sidebarGrouping: Schema.optionalKey(SidebarGrouping),
  generalChatsPlacement: Schema.optionalKey(GeneralChatsPlacement),
  enableYourTurnSidebar: Schema.optionalKey(Schema.Boolean),
  inboxSort: Schema.optionalKey(InboxSort),
  inboxCustomOrder: Schema.optionalKey(Schema.Array(Schema.String)),
  inboxGroupOrder: Schema.optionalKey(Schema.Array(Schema.String)),
  inboxCustomGroupOrder: Schema.optionalKey(Schema.Array(Schema.String)),
  sidebarProjectGroupingMode: Schema.optionalKey(SidebarProjectGroupingMode),
  sidebarProjectGroupingOverrides: Schema.optionalKey(
    Schema.Record(TrimmedNonEmptyString, SidebarProjectGroupingMode),
  ),
  sidebarProjectSortOrder: Schema.optionalKey(SidebarProjectSortOrder),
  sidebarThreadPreviewCount: Schema.optionalKey(SidebarThreadPreviewCount),
  sourceControlPanelDefaultOpen: Schema.optionalKey(Schema.Boolean),
  timestampFormat: Schema.optionalKey(TimestampFormat),
  themeGlass: Schema.optionalKey(ThemeGlassLevel),
  // Kept so saving other settings doesn't drop an old choice before it's read.
  themeArtInThreads: Schema.optionalKey(ThemeArtInThreads),
  themeMotion: Schema.optionalKey(ThemeMotion),
  themeSameEverywhere: Schema.optionalKey(Schema.Boolean),
  githubStarPromptStatus: Schema.optionalKey(GitHubStarPromptStatus),
  githubStarPromptLastDay: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  githubStarProgress: Schema.optionalKey(GitHubStarProgress),
  gettingStarted: Schema.optionalKey(GettingStarted),
  dismissedAgentUpdates: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
});
export type ClientSettingsPatch = typeof ClientSettingsPatch.Type;
