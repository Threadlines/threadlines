/**
 * Places in the app: every page, settings section and settings row a user can
 * be sent to. One catalog serves three readers:
 *
 * - the settings screens take their titles (and default descriptions) from it,
 *   so the words agents use are the words on screen;
 * - the server's `app_guide` tool answers agents' questions about the app from
 *   it, with this computer's current values for places that have a `value`;
 * - the chat turns `threadlines-place:<id>` links into chips that open the
 *   place and highlight it.
 *
 * Rows built from data (one per provider, device, linked computer, agent) are
 * not listed one by one: their section is the place, and its `about` says what
 * each row holds.
 */
import { formatAgentGitBlockedScopesDescription } from "./agentGitGuardrails.ts";
import { PLACE_HREF_SCHEME } from "./placeHref.ts";
import { formatWorktreeAutoCleanupDaysLabel } from "./worktreeAutoCleanup.ts";
import type {
  AgentInvitesMode,
  AgentThreadsMode,
  ClientSettings,
  ClientSettingsPatch,
  ComputerLinkAccess,
  BrowserSearchEngine,
  ChatReadAccess,
  FollowUpDelivery,
  GeneralChatsPlacement,
  LinkOpenTarget,
  ModelSelection,
  NewWorktreeBaseFrom,
  ProjectNotesMode,
  ProviderInteractionMode,
  PullRequestAutoFixDefaultMode,
  PushAlertKinds,
  ServerSettings,
  ServerSettingsPatch,
  SourceControlCloneProtocol,
  SourceControlDefaultBranchPushPolicy,
  SourceControlDefaultCommitAction,
  SourceControlWritingStyleMode,
  ThreadEnvMode,
  ThemeMotion,
  TimestampFormat,
  WorktreeSubmodulesMode,
} from "@threadlines/contracts";
import * as Duration from "effect/Duration";

import {
  BROWSER_PAGE_SIZE_PRESETS,
  RESPONSIVE_PAGE_SIZE_ID,
  RESPONSIVE_PAGE_SIZE_LABEL,
} from "./browserPageSizes.ts";
import { RUNTIME_MODE_LABELS } from "./runtimeMode.ts";
import {
  agentChatReadingMode,
  agentInvitesChoice,
  agentThreadsMode,
  agentThreadsShareWorktrees,
} from "./serverSettings.ts";
import { themeGlassLevel } from "./themes/glassLevel.ts";

/** Where a page lives in the app, and which computer it can show. */
export interface AppPlaceRoute {
  /** The route path, e.g. "/settings/threads". Fleet computer pages add the computer. */
  readonly to: string;
  /** Search params the page already uses to reveal something (`?section=agents`). */
  readonly search?: Readonly<Record<string, string>>;
}

/**
 * How a page targets a computer: "own" shows the app's own computer only;
 * "thread" can show the computer (and project) a thread runs on; "fleet"
 * shows any linked computer.
 */
export type AppPlaceTarget = "own" | "thread" | "fleet";

/** Where a place's value lives: on the computer's server, in each app, or in the desktop app. */
export type AppPlaceScope = "computer" | "device" | "desktop";

/**
 * How `app_guide` reads and words a place's current value. Only places with a
 * value are ever read, so this is the allowlist of what agents can see.
 */
export type AppPlaceValue =
  | { readonly kind: "switch"; readonly read: (settings: ServerSettings) => boolean }
  | {
      readonly kind: "choice";
      readonly read: (settings: ServerSettings) => string;
      /** Each value's label, exactly as the screen's menu shows it. */
      readonly options: Readonly<Record<string, string>>;
    }
  | {
      readonly kind: "model";
      /** As `modelEditValue` words it: a model's own name is the provider's to give. */
      readonly read: (settings: ServerSettings) => string;
      readonly noneLabel?: string;
    }
  | {
      readonly kind: "count";
      readonly read: (settings: ServerSettings) => number;
      /** Plural, as a value is said: "60 seconds". */
      readonly unit: string;
    }
  | {
      readonly kind: "summary";
      /** Plain-English summary of a structured setting value, matching the UI. */
      readonly read: (settings: ServerSettings) => string;
    }
  | {
      readonly kind: "state";
      /** Values the server gathers from its own records, not from settings. */
      readonly state: "linkedComputers" | "providers" | "outsideAgents" | "scheduledTasks";
    };

interface AppPlaceSpec {
  readonly id: string;
  readonly kind: "page" | "section" | "row";
  /** Exactly what the screen says. */
  readonly title: string;
  /** One sentence: what it is or does. Settings rows show it when they have no live description. */
  readonly about: string;
  /** The section a row sits in, or the page a section sits on. */
  readonly parent?: string;
  /** Pages: where they live. Sections and rows: search params that reveal them. */
  readonly route?: AppPlaceRoute;
  /** Pages: which computer they can show (default "own"). */
  readonly target?: AppPlaceTarget;
  /** Words users say for it that its title doesn't ("link", "phone", "PC"). */
  readonly keywords?: ReadonlyArray<string>;
  readonly scope?: AppPlaceScope;
  readonly value?: AppPlaceValue;
  /** Only shown in the desktop app. */
  readonly appliesWhen?: "desktop";
  /** Gives agents more reach: the guide says only the user can change it. */
  readonly widensAgents?: true;
  /**
   * An agent may ask to change it, on a card the user accepts.
   * Absent: agents can't. This is the
   * whole allowlist.
   */
  readonly edit?: AppPlaceEdit;
  /** What a settings card calls it, when its title alone says too little ("Failed"). */
  readonly editName?: string;
}

/** The control an agent's change fills in, as the row's own control takes it. */
export type EditControl =
  | { readonly kind: "switch" }
  | {
      readonly kind: "choice";
      /** Each value an agent may pick, with its label as the screen shows it. */
      readonly options: Readonly<Record<string, string>>;
    }
  | {
      readonly kind: "count";
      readonly min: number;
      readonly max: number;
      /** Plural, as a value is said: "12 px", "60 seconds". */
      readonly unit: string;
      /** 0 is also allowed, and means off. */
      readonly offAtZero?: true;
    }
  | {
      /**
       * A theme by name: "system", "light", "dark", a starter, or a theme in
       * the thread's computer's library. Which names exist depends on that
       * library, so the tool checks that (settingsChanges/themeChoices.ts).
       */
      readonly kind: "theme";
    }
  | { readonly kind: "themePair" }
  | { readonly kind: "themeDelete" }
  | {
      /**
       * A model this computer offers, as "<instanceId>/<model>": which ones
       * depends on its providers, so the tool checks that (modelChoices.ts).
       */
      readonly kind: "model";
      /** Which model setting this is: writing and its backup must stay on different providers. */
      readonly role: "newThreads" | "writing" | "backupWriting" | "sourceControl" | "review";
      /** The row's way to pick no model, which `NO_MODEL` asks for. Absent: it always has one. */
      readonly noneLabel?: string;
    };

export type EditValue = boolean | string | number;

/**
 * Where an agent's change lands and how it is written. "computer": the
 * thread's computer writes it into its settings. "device": the app the user
 * accepts it in writes it into its own (client settings, or the theme store).
 * `leaves` names every setting the patch may touch, dotted for nested ones.
 */
export type AppPlaceEdit =
  | {
      readonly lands: "computer";
      readonly control: EditControl;
      readonly leaves: ReadonlyArray<string>;
      readonly read: (settings: ServerSettings) => EditValue;
      readonly patch: (value: EditValue) => ServerSettingsPatch;
    }
  | {
      readonly lands: "device";
      readonly control: EditControl;
      readonly leaves: ReadonlyArray<string>;
      readonly read: (settings: ClientSettings) => EditValue;
      readonly patch: (value: EditValue) => ClientSettingsPatch;
    }
  | {
      readonly lands: "device";
      readonly control: EditControl;
      /** Kept outside client settings, by the app's own store. */
      readonly store: "theme";
    }
  | {
      readonly lands: "device";
      readonly control: EditControl;
      /** Kept with this device's phone alerts, which only an app with alerts on can change. */
      readonly store: "alerts";
      readonly alert: keyof PushAlertKinds | "quietAtComputer";
    };

const onOff = (read: (settings: ServerSettings) => boolean): AppPlaceValue => ({
  kind: "switch",
  read,
});

type KeysOfType<T, V> = { [K in keyof T]-?: T[K] extends V ? K : never }[keyof T];

/** A computer switch agents may change: the guide reads it and an accepted card writes it. */
const editableServerSwitch = <K extends KeysOfType<ServerSettings, boolean>>(key: K) =>
  ({
    value: onOff((settings) => settings[key] as boolean),
    edit: {
      lands: "computer",
      control: { kind: "switch" },
      leaves: [key],
      read: (settings) => settings[key] as boolean,
      patch: (value) => ({ [key]: value === true }) as ServerSettingsPatch,
    },
  }) satisfies Pick<AppPlaceSpec, "value" | "edit">;

/**
 * A computer choice agents may change. The guide words every value with
 * `labels`; agents may pick only `agentChoices` (all of them unless given).
 */
const editableServerChoice = <K extends KeysOfType<ServerSettings, string>>(
  key: K,
  labels: Readonly<Record<ServerSettings[K] & string, string>>,
  agentChoices?: ReadonlyArray<ServerSettings[K] & string>,
) => {
  const choices = agentChoices ?? (Object.keys(labels) as Array<ServerSettings[K] & string>);
  const options: Readonly<Record<string, string>> = Object.fromEntries(
    choices.map((choice) => [choice, labels[choice]]),
  );
  return {
    value: { kind: "choice", read: (settings) => settings[key] as string, options: labels },
    edit: {
      lands: "computer",
      control: { kind: "choice", options },
      leaves: [key],
      read: (settings) => settings[key] as string,
      patch: (value) => ({ [key]: value }) as ServerSettingsPatch,
    },
  } satisfies Pick<AppPlaceSpec, "value" | "edit">;
};

/** A device switch agents may change, in the app the user accepts it in. */
const editableDeviceSwitch = <K extends KeysOfType<ClientSettings, boolean>>(key: K) =>
  ({
    lands: "device",
    control: { kind: "switch" },
    leaves: [key],
    read: (settings) => settings[key] as boolean,
    patch: (value) => ({ [key]: value === true }) as ClientSettingsPatch,
  }) satisfies AppPlaceEdit;

/** A model setting's value when the row picks no model. */
export const NO_MODEL = "none";

/** A model setting's value as agents and cards carry it. */
export const modelEditValue = (selection: ModelSelection | null): string =>
  selection === null ? NO_MODEL : `${selection.instanceId}/${selection.model}`;

const INSTANCE_ID_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/u;

/** The provider and model in a model setting's value, or null when it names none. */
export function parseModelEditValue(
  value: unknown,
): { readonly instanceId: string; readonly model: string } | null {
  if (typeof value !== "string") return null;
  // An instance id never holds a slash; a model's slug may.
  const slash = value.indexOf("/");
  if (slash < 1) return null;
  const instanceId = value.slice(0, slash);
  const model = value.slice(slash + 1);
  return INSTANCE_ID_PATTERN.test(instanceId) && model.length > 0 && model.trim() === model
    ? { instanceId, model }
    : null;
}

type ModelSettingKey = {
  [K in keyof ServerSettings]-?: ServerSettings[K] extends ModelSelection | null ? K : never;
}[keyof ServerSettings];

/**
 * A computer's model setting agents may change: the model at its default
 * reasoning, since a level means nothing on another model.
 */
const editableServerModel = (
  key: ModelSettingKey,
  control: Omit<Extract<EditControl, { kind: "model" }>, "kind">,
) => {
  const read = (settings: ServerSettings): string => modelEditValue(settings[key]);
  return {
    value: {
      kind: "model",
      read,
      ...(control.noneLabel !== undefined ? { noneLabel: control.noneLabel } : {}),
    },
    edit: {
      lands: "computer",
      control: { kind: "model", ...control },
      leaves: [key],
      read,
      patch: (value) => ({ [key]: parseModelEditValue(value) }) as ServerSettingsPatch,
    },
  } satisfies Pick<AppPlaceSpec, "value" | "edit">;
};

/** A device's phone alert switch agents may change, on a device with alerts on. */
const editableAlert = (alert: keyof PushAlertKinds | "quietAtComputer") =>
  ({ lands: "device", control: { kind: "switch" }, store: "alerts", alert }) satisfies AppPlaceEdit;

/** Fetch interval in whole seconds, as its row shows it. */
const fetchIntervalSeconds = (settings: ServerSettings): number =>
  Math.round(Duration.toSeconds(settings.automaticGitFetchInterval));

/** "Mode", as its menu words each choice. */
export const INTERACTION_MODE_LABELS: Readonly<Record<ProviderInteractionMode, string>> = {
  default: "Build",
  plan: "Plan",
};

/** "Start in", as its menu words each choice. */
export const THREAD_ENV_MODE_LABELS: Readonly<Record<ThreadEnvMode, string>> = {
  local: "Local",
  worktree: "New worktree",
};

/** "New worktrees from", as its menu words each choice. */
export const NEW_WORKTREE_BASE_LABELS: Readonly<Record<NewWorktreeBaseFrom, string>> = {
  default: "Default branch",
  current: "Current branch",
  named: "Another branch",
};

/** "Open links in", as its menu words each choice. */
export const OPEN_LINKS_IN_LABELS: Readonly<Record<LinkOpenTarget, string>> = {
  "browser-panel": "Built-in browser",
  external: "External browser",
};

/** "Browser search engine", as its menu words each choice. */
export const BROWSER_SEARCH_ENGINE_LABELS: Readonly<Record<BrowserSearchEngine, string>> = {
  google: "Google",
  duckduckgo: "DuckDuckGo",
  bing: "Bing",
  brave: "Brave Search",
  kagi: "Kagi",
};

/** "Browser page size": Responsive and the named sizes, as its menu words them. */
const BROWSER_PAGE_SIZE_LABELS: Readonly<Record<string, string>> = {
  [RESPONSIVE_PAGE_SIZE_ID]: RESPONSIVE_PAGE_SIZE_LABEL,
  ...Object.fromEntries(BROWSER_PAGE_SIZE_PRESETS.map((size) => [size.id, size.label])),
};

/** "Time format", as its menu words each choice. */
export const TIMESTAMP_FORMAT_LABELS: Readonly<Record<TimestampFormat, string>> = {
  locale: "System default",
  "12-hour": "12-hour",
  "24-hour": "24-hour",
};

/** Which thread list a device shows. Saved as the `enableYourTurnSidebar` switch it began as. */
export type SidebarLayout = "list" | "yourTurn";

export const sidebarLayoutOf = (
  settings: Pick<ClientSettings, "enableYourTurnSidebar">,
): SidebarLayout => (settings.enableYourTurnSidebar ? "yourTurn" : "list");

export const sidebarLayoutPatch = (
  layout: SidebarLayout,
): Pick<ClientSettings, "enableYourTurnSidebar"> => ({
  enableYourTurnSidebar: layout === "yourTurn",
});

/** "Sidebar layout", as its menu words each choice. */
export const SIDEBAR_LAYOUT_LABELS: Readonly<Record<SidebarLayout, string>> = {
  list: "One list",
  yourTurn: "Your turn first",
};

/** "General chats", as its menu words each choice. */
export const GENERAL_CHATS_PLACEMENT_LABELS: Readonly<Record<GeneralChatsPlacement, string>> = {
  page: "Own page",
  threads: "Section in Threads",
};

/** "Theme", as its menu words each choice. */
export const THEME_LABELS = { system: "System", light: "Light", dark: "Dark" } as const;

/** "Sending while an agent works", as its menu words each choice. */
export const FOLLOW_UP_DELIVERY_LABELS: Readonly<Record<FollowUpDelivery, string>> = {
  steer: "Steer now",
  queue: "Send when done",
};

/** "Motion", as its control words each choice. */
export const THEME_MOTION_LABELS = { live: "Live", still: "Still" } as const;

/** "Source control writing style", as its menu words each choice. */
export const SOURCE_CONTROL_WRITING_STYLE_LABELS: Readonly<
  Record<SourceControlWritingStyleMode, string>
> = {
  repo_conventions: "Repository conventions",
  conventional_commits: "Conventional Commits",
  custom: "Custom instructions",
};

/** "Preferred remote protocol", as its menu words each choice. */
export const SOURCE_CONTROL_REMOTE_PROTOCOL_LABELS: Readonly<
  Record<SourceControlCloneProtocol, string>
> = {
  auto: "Match host CLI",
  ssh: "SSH",
  https: "HTTPS",
};

/** "Default commit action", as its menu words each choice. */
export const SOURCE_CONTROL_DEFAULT_COMMIT_ACTION_LABELS: Readonly<
  Record<SourceControlDefaultCommitAction, string>
> = {
  commit_push: "Commit & push",
  commit: "Commit only",
};

/** "Pushes to the default branch", as its menu words each choice. */
export const SOURCE_CONTROL_DEFAULT_BRANCH_PUSH_POLICY_LABELS: Readonly<
  Record<SourceControlDefaultBranchPushPolicy, string>
> = {
  ask: "Ask first",
  feature_branch: "Always create a feature branch",
  allow: "Allow",
};

/** "Worktree submodules", as its menu words each choice. */
export const WORKTREE_SUBMODULES_LABELS: Readonly<Record<WorktreeSubmodulesMode, string>> = {
  none: "None",
  "top-level": "Top-level",
  recursive: "Recursive",
};

/** "PR auto-fix default", as its menu words each choice. */
export const PULL_REQUEST_AUTO_FIX_DEFAULT_LABELS: Readonly<
  Record<PullRequestAutoFixDefaultMode, string>
> = {
  off: "Off",
  checks: "Failing checks only",
  checks_and_comments: "Checks and review comments",
};

/** "Agents bringing in other agents", as its menu words each choice. */
export const AGENT_INVITES_LABELS: Readonly<Record<AgentInvitesMode, string>> = {
  off: "Off",
  ask: "Ask me first",
  auto: "Without asking",
};

/** "Agents can start threads", as its menu words each choice. */
export const AGENT_THREADS_LABELS: Readonly<Record<AgentThreadsMode, string>> = {
  off: "Off",
  ask: "Ask me first",
  auto: "Automatic",
};

/** "Notes agents write", as its menu words each choice. */
export const PROJECT_NOTES_MODE_LABELS: Readonly<Record<ProjectNotesMode, string>> = {
  off: "Off",
  ask: "Ask me first",
  auto: "Keep without asking",
};

/** What a computer link's access is called wherever the user sees or sets it (Fleet). */
export const COMPUTER_LINK_ACCESS_LABELS: Readonly<Record<ComputerLinkAccess, string>> = {
  allowed: "Allowed",
  ask: "Ask first",
  off: "Off",
};

/** "Agents reading your other chats" and a link's "Read chats", as their menus word each choice. */
export const CHAT_READ_ACCESS_LABELS: Readonly<Record<ChatReadAccess, string>> = {
  off: "Off",
  ask: "Ask first",
  allowed: "Allowed",
};

// ----- pages ---------------------------------------------------------------------

const PAGES = [
  {
    id: "settings.general",
    kind: "page",
    title: "General",
    about: "How chats and diffs show, the terminal, dictation, and this computer.",
    route: { to: "/settings/general" },
  },
  {
    id: "settings.appearance",
    kind: "page",
    title: "Appearance",
    about: "Themes, glass and motion, on this device or all of them.",
    route: { to: "/settings/appearance" },
    keywords: ["themes", "dark mode", "light mode", "colors", "look"],
    // Everything on it is the app's own, so a link opens it here from any thread.
    scope: "device",
  },
  {
    id: "settings.alerts",
    kind: "page",
    title: "Alerts",
    about:
      "How this device tells you a thread needs you, finished or failed, and the web addresses that hear about it too.",
    route: { to: "/settings/alerts" },
    keywords: ["notifications", "push", "sound", "webhook"],
  },
  {
    id: "settings.browser",
    kind: "page",
    title: "Browser",
    about: "Where links open, the size browser pages open at, and which sites agents can visit.",
    route: { to: "/settings/browser" },
    keywords: ["links", "web", "sites", "cookies"],
    appliesWhen: "desktop",
  },
  {
    id: "settings.threads",
    kind: "page",
    title: "Threads",
    about: "How new threads start, who's in them, and what happens when they're done.",
    route: { to: "/settings/threads" },
  },
  {
    id: "settings.archived",
    kind: "page",
    title: "Archives",
    about: "Threads you've put away, and when old ones get archived for you.",
    route: { to: "/settings/archived" },
  },
  {
    id: "settings.providers",
    kind: "page",
    title: "Providers",
    about: "The agents you can run, their accounts and their models.",
    route: { to: "/settings/providers" },
    keywords: ["agents", "models", "sign in", "account", "claude", "codex", "cursor"],
    value: { kind: "state", state: "providers" },
  },
  {
    id: "settings.abilities",
    kind: "page",
    title: "Agent abilities",
    about: "What agents may start, show and ask for inside your threads.",
    route: { to: "/settings/abilities" },
    keywords: ["permissions", "allow", "rooms", "notes"],
  },
  {
    id: "settings.plugins",
    kind: "page",
    title: "Plugins & Skills",
    about: "Plugins, skills and connections your agents can use.",
    route: { to: "/settings/plugins" },
    target: "thread",
    keywords: ["mcp", "extensions", "marketplace"],
  },
  {
    id: "settings.instructions",
    kind: "page",
    title: "Agent Instructions",
    about: "A project's brief and the instruction files agents read before they start work.",
    route: { to: "/settings/instructions" },
    target: "thread",
    keywords: ["AGENTS.md", "CLAUDE.md", "rules", "brief"],
  },
  {
    id: "settings.sourceControl",
    kind: "page",
    title: "Source Control",
    about: "Git on this computer, and the accounts for the sites that host your code.",
    route: { to: "/settings/source-control" },
    target: "thread",
    keywords: ["git", "github", "pull request"],
  },
  {
    id: "settings.commits",
    kind: "page",
    title: "Commits & pull requests",
    about: "How commits and pull requests are made and written, and what agents may do with Git.",
    route: { to: "/settings/commits" },
    target: "thread",
    keywords: ["git", "commit", "pr", "pull request", "review"],
  },
  {
    id: "settings.worktrees",
    kind: "page",
    title: "Worktrees",
    about: "Where worktrees live, how their branches are named, and when unused ones are removed.",
    route: { to: "/settings/worktrees" },
    target: "thread",
    keywords: ["worktree", "checkout", "cleanup"],
  },
  {
    id: "settings.connections",
    kind: "page",
    title: "Connections",
    about: "Use this computer from your phone, or other computers from here.",
    route: { to: "/settings/connections" },
    keywords: ["phone", "pair", "remote", "devices"],
  },
  {
    id: "settings.devices",
    kind: "page",
    title: "Devices",
    about:
      "iOS Simulators and Android Emulators in the Device tab, and whether agents can use them.",
    route: { to: "/settings/devices" },
    keywords: ["simulator", "emulator", "iOS", "Android", "Xcode", "device tab", "agent-device"],
  },
  {
    id: "settings.computer",
    kind: "page",
    title: "Computer & Chrome",
    about: "Choose which apps and Chrome tabs agents can use on Windows or macOS.",
    route: { to: "/settings/computer" },
    keywords: ["computer use", "chrome", "remote debugging", "automation"],
  },
  {
    id: "settings.keybindings",
    kind: "page",
    title: "Keybindings",
    about: "Keyboard shortcuts for commands, and when each one applies.",
    route: { to: "/settings/keybindings" },
    keywords: ["shortcuts", "keyboard"],
  },
  {
    id: "settings.diagnostics",
    kind: "page",
    title: "Diagnostics",
    about: "CPU by thread, slow requests, live processes and recent failures on this computer.",
    route: { to: "/settings/diagnostics" },
    keywords: ["logs", "traces", "otel"],
  },
  {
    id: "fleet",
    kind: "page",
    title: "Fleet",
    about:
      "The computers this app knows: each one's connection, what other computers' agents may do on it, and its devices.",
    route: { to: "/fleet" },
    target: "fleet",
    keywords: ["computers", "link", "pc", "mac", "windows", "machines"],
  },
  {
    id: "scheduled",
    kind: "page",
    title: "Scheduled",
    about:
      "Tasks that start an agent on a schedule or when an event arrives, and the threads an agent will come back to.",
    route: { to: "/scheduled" },
    keywords: ["cron", "schedule", "webhook", "event", "recurring", "check-back"],
    value: { kind: "state", state: "scheduledTasks" },
  },
  {
    id: "usage",
    kind: "page",
    title: "Usage",
    about:
      "How much of each provider's plan you've used, the resets you have left, and your tokens by day, model, project and computer.",
    route: { to: "/usage" },
    keywords: ["limits", "quota", "tokens", "reset", "streak", "cost", "projects"],
  },
  {
    id: "generalChats",
    kind: "page",
    title: "General Chats",
    about:
      "Chats with an agent that aren't tied to a project. Their own page, or a section at the bottom of Threads, as Settings › Threads › General chats picks.",
    route: { to: "/chats" },
  },
  {
    id: "terminals",
    kind: "page",
    title: "Terminals",
    about:
      "Terminal tabs and split panes tied to no chat, each starting in the project you pick, one set per computer.",
    route: { to: "/terminals" },
    keywords: ["terminal", "shell", "split terminal", "dev server", "console"],
  },
  {
    id: "pullRequests",
    kind: "page",
    title: "Pull Requests",
    about: "Your pull requests across projects, with their checks and reviews.",
    route: { to: "/pull-requests" },
    keywords: ["pr", "github", "checks"],
  },
  {
    id: "issues",
    kind: "page",
    title: "Issues",
    about:
      "Issues and work items across GitHub, GitLab, Azure DevOps, Gitea, Forgejo, Codeberg, and Jira Cloud, with search, filters, comments, and thread handoffs.",
    route: { to: "/issues" },
    keywords: [
      "issue",
      "issues",
      "bug",
      "bugs",
      "work item",
      "jira",
      "ticket",
      "gitea",
      "forgejo",
      "codeberg",
    ],
  },
  {
    id: "ci",
    kind: "page",
    title: "CI",
    about:
      "GitHub Actions runs across projects, with live steps and the logs of finished ones. Starts workflows, cancels and re-runs runs, and has each repository's switch for failure alerts.",
    route: { to: "/ci" },
    keywords: [
      "github actions",
      "actions",
      "workflow",
      "build",
      "run",
      "nightly",
      "release",
      "failed",
      "failure alerts",
    ],
  },
] as const satisfies ReadonlyArray<AppPlaceSpec>;

// ----- sections --------------------------------------------------------------------

const SECTIONS = [
  // Diagnostics
  {
    id: "diagnostics.cpuByThread",
    kind: "section",
    parent: "settings.diagnostics",
    title: "CPU by thread",
    about:
      "Which threads' agents and terminals are using this computer's CPU now and over the last minute, next to Threadlines itself.",
    keywords: ["cpu", "battery", "slow", "fan", "hot", "processes", "usage", "energy"],
  },
  // General
  {
    id: "general.alerts",
    kind: "section",
    parent: "settings.alerts",
    title: "On this device",
    about: "The sound and the alerts this device gives when a thread needs you, finishes or fails.",
    scope: "device",
    keywords: ["notifications", "push", "sound"],
  },
  {
    id: "general.chatAndDiffs",
    kind: "section",
    parent: "settings.general",
    title: "Chat & diffs",
    about:
      "How replies stream, how times read, how changed files show in the chat, and how diffs wrap.",
  },
  {
    id: "general.terminal",
    kind: "section",
    parent: "settings.general",
    title: "Terminal",
    about: "The terminal's text size and screen reader support.",
    scope: "device",
  },
  {
    id: "general.dictation",
    kind: "section",
    parent: "settings.general",
    title: "Dictation",
    about: "The speech model for talking to agents, and how recording starts.",
    keywords: ["voice", "microphone", "speech"],
  },
  {
    id: "general.thisComputer",
    kind: "section",
    parent: "settings.general",
    title: "This computer",
    about: "Keeping this computer awake, running in the background, and where new projects start.",
  },
  {
    id: "general.launchScripts",
    kind: "section",
    parent: "settings.general",
    title: "Scripts at launch",
    about:
      "The user's own commands on this computer, started when the desktop app opens and stopped when it quits, each with whether it runs, finished or failed.",
    keywords: ["startup", "autostart", "commands", "run on start", "background"],
    scope: "desktop",
    appliesWhen: "desktop",
    // It runs any command, outside every thread's access rules.
    widensAgents: true,
  },
  {
    id: "general.about",
    kind: "section",
    parent: "settings.general",
    title: "Privacy & about",
    about: "The app's version and update track, usage analytics, and reporting a problem.",
    keywords: ["version", "update", "nightly", "stable"],
  },
  // Browser
  {
    id: "browser.linksAndPages",
    kind: "section",
    parent: "settings.browser",
    title: "Links and pages",
    about: "Where links open, the size new tabs open at, and the address bar's search engine.",
  },
  {
    id: "browser.sitesAndSignIns",
    kind: "section",
    parent: "settings.browser",
    title: "Sites and sign-ins",
    about: "Which sites agents may open, how sign-ins are kept, and clearing them.",
  },
  {
    id: "browser.storage",
    kind: "section",
    parent: "settings.browser",
    title: "Browser storage",
    about:
      "How much space cached pages, offline files and other browser data use on this computer.",
    keywords: ["disk space", "site data", "service workers"],
    appliesWhen: "desktop",
  },
  // Appearance
  {
    id: "appearance.themes",
    kind: "section",
    parent: "settings.appearance",
    title: "Themes",
    about:
      "Every theme this device can wear: your own, the starters and the built-in ones, with Glass and Motion for their art.",
    scope: "device",
    keywords: [
      "dark mode",
      "light mode",
      "gallery",
      "custom theme",
      "delete saved theme",
      "remove theme",
    ],
    edit: { lands: "device", control: { kind: "themeDelete" }, store: "theme" },
    editName: "Delete saved theme",
  },
  // Keybindings
  {
    id: "keybindings.messageBox",
    kind: "section",
    parent: "settings.keybindings",
    title: "In the message box",
    about:
      "The message box has fixed shortcuts for a new line, sending, and sending the other way while an agent works. On an iPhone or Android, Enter starts a new line, Cmd+Enter (Ctrl+Enter on Android) sends, and no shortcut sends the other way.",
    keywords: ["enter", "steer", "send when done", "newline"],
  },
  // Threads
  {
    id: "threads.newThreads",
    kind: "section",
    parent: "settings.threads",
    title: "New threads",
    about: "The agent and room new threads start with, and where they start.",
  },
  {
    id: "threads.keepingGoing",
    kind: "section",
    parent: "settings.threads",
    title: "Keeping going",
    about:
      "What picks work back up after a usage limit or a restart, and warming agents up as you type.",
  },
  // Agent abilities
  {
    id: "abilities.agents",
    kind: "section",
    parent: "settings.abilities",
    title: "What agents may do",
    about: "What a thread's agent may start, show and ask for.",
  },
  {
    id: "threads.rooms",
    kind: "section",
    parent: "settings.abilities",
    title: "Rooms",
    about: "Threads with more than one agent, and whether agents may bring in others.",
  },
  {
    id: "abilities.projectNotes",
    kind: "section",
    parent: "settings.abilities",
    title: "Project notes",
    about: "Whether agents may leave notes for later threads in a project.",
  },
  // Threads
  {
    id: "threads.titlesAndWriting",
    kind: "section",
    parent: "settings.threads",
    title: "Titles & writing",
    about: "The models that write thread titles and other short text.",
  },
  {
    id: "threads.whenDone",
    kind: "section",
    parent: "settings.threads",
    title: "When a thread is done",
    about: "When threads wrap up on their own, and whether archive and delete ask first.",
    scope: "device",
  },
  {
    id: "threads.sidebar",
    kind: "section",
    parent: "settings.threads",
    title: "Sidebar",
    about: "How this device's thread list is laid out.",
    scope: "device",
  },
  // Archives
  {
    id: "archived.cleanup",
    kind: "section",
    parent: "settings.archived",
    title: "Thread cleanup",
    about: "Archiving inactive threads, and deleting old archived ones.",
  },
  {
    id: "archived.threads",
    kind: "section",
    parent: "settings.archived",
    title: "Archived threads",
    about: "Every archived thread, to bring back or delete.",
  },
  // Providers
  {
    id: "providers.suggestions",
    kind: "section",
    parent: "settings.providers",
    title: "Suggestions",
    about:
      "Suggested next messages in the composer after a reply, in each enabled agent's Configuration tab.",
    keywords: ["autocomplete", "prompt suggestions", "tab"],
  },
  {
    id: "providers.claude",
    kind: "section",
    parent: "settings.providers",
    title: "Claude",
    about: "Claude-only settings, in Claude's Configuration tab.",
  },
  {
    id: "providers.community",
    kind: "section",
    parent: "settings.providers",
    title: "Community agents",
    about: "Agents from the open ACP registry you can add. Threadlines hasn't tested them.",
    route: { to: "/settings/providers", search: { section: "community" } },
    widensAgents: true,
  },
  // Plugins & Skills
  {
    id: "plugins.installed",
    kind: "section",
    parent: "settings.plugins",
    title: "Installed plugins",
    about: "Plugins installed for each provider, on this computer or a project.",
    route: { to: "/settings/plugins", search: { tab: "plugins" } },
    widensAgents: true,
  },
  {
    id: "plugins.apps",
    kind: "section",
    parent: "settings.plugins",
    title: "Apps",
    about: "Apps your agents can open inside the chat.",
    route: { to: "/settings/plugins", search: { tab: "plugins" } },
    widensAgents: true,
  },
  {
    id: "plugins.connections",
    kind: "section",
    parent: "settings.plugins",
    title: "Connections",
    about:
      "MCP servers your agents can use, including adding and authorizing Antigravity connections.",
    route: { to: "/settings/plugins", search: { tab: "plugins" } },
    keywords: ["mcp", "servers", "oauth", "antigravity"],
    widensAgents: true,
  },
  {
    id: "plugins.hooks",
    kind: "section",
    parent: "settings.plugins",
    title: "Hooks",
    about: "Commands providers run at points in a turn.",
    route: { to: "/settings/plugins", search: { tab: "plugins" } },
    widensAgents: true,
  },
  {
    id: "plugins.advanced",
    kind: "section",
    parent: "settings.plugins",
    title: "Advanced",
    about: "Marketplace sources and how much MCP context agents get.",
    route: { to: "/settings/plugins", search: { tab: "plugins" } },
  },
  {
    id: "plugins.skills",
    kind: "section",
    parent: "settings.plugins",
    title: "Skills",
    about: "Skills agents can use, on this computer or a project.",
    route: { to: "/settings/plugins", search: { tab: "skills" } },
    widensAgents: true,
  },
  // Agent Instructions
  {
    id: "instructions.project",
    kind: "section",
    parent: "settings.instructions",
    title: "Project",
    about: "Which project's instruction files to show.",
  },
  {
    id: "instructions.brief",
    kind: "section",
    parent: "settings.instructions",
    title: "Brief",
    about:
      "Text every thread in that project gets, on any agent. It stays on your computers and is not written to the repository.",
    keywords: ["project brief", "project instructions", "standing instructions", "rules"],
    widensAgents: true,
  },
  {
    id: "instructions.notes",
    kind: "section",
    parent: "settings.instructions",
    title: "Notes",
    about:
      "Notes agents and the user leave for later threads in that project, on that computer: each with its title, one line and text, who wrote it and when. Suggested notes wait there for Keep or Discard.",
    keywords: ["project notes", "suggested notes", "suggestions", "project memory", "remember"],
    widensAgents: true,
  },
  {
    id: "instructions.notesMode",
    kind: "row",
    parent: "abilities.projectNotes",
    title: "Notes agents write",
    about:
      "Whether agents may write project notes: Off, Ask me first (each note is a suggestion you keep or discard), or Keep without asking. One setting for every project on this computer.",
    keywords: ["project notes", "agent notes", "suggestions", "auto keep"],
    value: {
      kind: "choice",
      read: (settings) => settings.projectNotes,
      options: PROJECT_NOTES_MODE_LABELS,
    },
    widensAgents: true,
  },
  {
    id: "instructions.files",
    kind: "section",
    parent: "settings.instructions",
    title: "Instruction files",
    about: "The instruction files each provider reads in that project, to open or edit.",
    widensAgents: true,
  },
  // Source Control
  {
    id: "sourceControl.panel",
    kind: "section",
    parent: "settings.sourceControl",
    title: "Panel",
    about: "Whether the source control panel opens by default.",
  },
  {
    id: "sourceControl.versionControl",
    kind: "section",
    parent: "settings.sourceControl",
    title: "Version control",
    about: "Git on this computer, background fetching, pruning, and remote protocol defaults.",
  },
  {
    id: "sourceControl.commitsAndBranches",
    kind: "section",
    parent: "settings.commits",
    title: "Commits and writing",
    about:
      "The default commit button, default-branch pushes, branch naming, and how commit and pull request text is written.",
  },
  {
    id: "sourceControl.providers",
    kind: "section",
    parent: "settings.sourceControl",
    title: "Source control providers",
    about:
      "Sign-ins and credentials for GitHub, GitHub Enterprise Server, GitLab, Bitbucket Cloud, and Gitea / Forgejo.",
    keywords: [
      "github",
      "github enterprise",
      "ghes",
      "gitlab",
      "bitbucket",
      "gitea",
      "forgejo",
      "codeberg",
      "sign in",
      "token",
    ],
  },
  {
    id: "sourceControl.issueTrackers",
    kind: "section",
    parent: "settings.sourceControl",
    title: "Issue trackers",
    about: "Connect Jira Cloud sites to work with Jira issues in Threadlines.",
    keywords: ["jira", "jira cloud", "atlassian", "issue tracker", "tickets"],
  },
  {
    id: "sourceControl.reviewsAndPullRequests",
    kind: "section",
    parent: "settings.commits",
    title: "Reviews and pull requests",
    about: "Default code reviewer, pull request auto-fix, templates, and GitHub merge trailers.",
    keywords: ["code review", "pull request", "auto-fix", "co-author"],
  },
  {
    id: "sourceControl.agentGitRules",
    kind: "section",
    parent: "settings.commits",
    title: "Agent Git rules",
    about:
      "Limit commits, pushes, force-pushes, pull requests, and AI co-author trailers for agents by run type.",
    keywords: [
      "guardrails",
      "block",
      "force push",
      "force-with-lease",
      "co-authored-by",
      "merge request",
      "scheduled",
      "goal",
      "child threads",
    ],
  },
  // Worktrees
  {
    id: "worktrees.newWorktrees",
    kind: "section",
    parent: "settings.worktrees",
    title: "New worktrees",
    about:
      "Where new worktrees are created, how their branches are named, and whether submodules come along.",
  },
  {
    id: "worktrees.cleanup",
    kind: "section",
    parent: "settings.worktrees",
    title: "Cleanup",
    about: "Removing unused worktrees automatically, and deleting their merged branches.",
  },
  // Connections
  {
    id: "connections.thisComputer",
    kind: "section",
    parent: "settings.connections",
    title: "This computer",
    about: "This computer's name, as other devices and computers see it.",
  },
  {
    id: "connections.devices",
    kind: "section",
    parent: "settings.connections",
    title: "Devices that can use this computer",
    about:
      "Phones, tablets, browsers and linked computers paired with this computer, one row each, and Connect for a new one.",
    keywords: ["phone", "pair", "tablet", "qr"],
    widensAgents: true,
  },
  {
    id: "connections.agents",
    kind: "section",
    parent: "settings.connections",
    title: "Agents",
    about:
      "Outside agents (Claude Code, Codex in a terminal) using this computer through the threadlines command. Each can see threads, start threads or work with all threads, as far as you allow.",
    route: { to: "/settings/connections", search: { section: "agents" } },
    keywords: ["outside agents", "cli", "threadlines command", "terminal", "connect"],
    widensAgents: true,
  },
  {
    id: "connections.agentsUsingThis",
    kind: "section",
    parent: "settings.connections",
    title: "Agents that can use this computer",
    about:
      "Each outside agent you let in, what it can do, and the most access a thread may have for it to act there. Work with all threads, which only you can grant, also lets it message, stop and answer questions in any thread in its projects, never approvals.",
    keywords: ["see threads", "start threads", "work with all threads", "access level"],
    route: { to: "/settings/connections", search: { section: "agents" } },
    value: { kind: "state", state: "outsideAgents" },
    widensAgents: true,
  },
  {
    id: "connections.assistants",
    kind: "section",
    parent: "settings.connections",
    title: "Assistants",
    about:
      "Assistants (Claude, Grok Bot, dots, Muse) using this computer from their own cloud, through the relay. Each can see threads, start threads or work with all threads, as far as you allow.",
    route: { to: "/settings/connections", search: { section: "assistants" } },
    keywords: [
      "claude",
      "grok bot",
      "dots",
      "muse",
      "claude duet",
      "connector",
      "always-on",
      "mcp",
    ],
    widensAgents: true,
  },
  {
    id: "connections.assistantsUsingThis",
    kind: "section",
    parent: "settings.connections",
    title: "Assistants that can use this computer",
    about:
      "Each assistant you let in, how it signs in, what it can do, and the most access a thread may have for it to act there. Work with all threads, which only you can grant, also lets it message, stop and answer questions in any thread in its projects, never approvals.",
    keywords: ["see threads", "start threads", "work with all threads", "access level"],
    route: { to: "/settings/connections", search: { section: "assistants" } },
    value: { kind: "state", state: "outsideAgents" },
    widensAgents: true,
  },
  {
    id: "connections.assistantAlerts",
    kind: "section",
    parent: "settings.alerts",
    title: "Alerts to a web address",
    about:
      "Web addresses (a Grok routine's webhook, say) this computer sends a signed alert to when a thread needs you, finishes or fails, each with the kinds and projects it gets; Finished can be only the turns you ask an agent to alert about. An alert carries only the kind, the project, the computer and a link, never a thread's title or what its agents wrote.",
    keywords: ["webhook", "grok routine", "routine", "notify", "signed", "authorization"],
    // It sends word of threads off this computer, to any address it's given.
    widensAgents: true,
  },
  {
    id: "connections.computersFromHere",
    kind: "section",
    parent: "settings.connections",
    title: "Computers you use from here",
    about: "Other computers this app opens, so their threads show here too.",
    keywords: ["remote", "add computer"],
  },
  {
    id: "connections.options",
    kind: "section",
    parent: "settings.connections",
    title: "Connection options",
    about: "How other devices reach this computer: the same network, Tailscale, or a link.",
    keywords: ["tailscale", "lan", "network"],
    widensAgents: true,
  },
  // Devices
  {
    id: "devices.simulators",
    kind: "section",
    parent: "settings.devices",
    title: "Simulators & emulators",
    about:
      "Whether the Device tab shows this computer's iOS Simulators and Android Emulators, and whether agents can use them.",
  },
  {
    id: "devices.tools",
    kind: "section",
    parent: "settings.devices",
    title: "Device tools",
    about:
      "The device hub and agent-device that Threadlines installs for devices: each one's version, and Update when a newer one is needed.",
    keywords: ["expo-device-hub", "agent-device", "version", "update", "install"],
  },
  // Computer & Chrome
  {
    id: "computer.windows",
    kind: "section",
    parent: "settings.computer",
    title: "Windows apps",
    about: "Choose what agents can do in each window.",
    keywords: ["inspect", "screenshot"],
  },
  {
    id: "computer.mac",
    kind: "section",
    parent: "settings.computer",
    title: "Mac apps",
    about: "Choose how agents access Mac apps and check the required macOS permissions.",
    keywords: ["accessibility", "screen recording", "permissions", "computer use"],
  },
  {
    id: "computer.chrome",
    kind: "section",
    parent: "settings.computer",
    title: "Real Chrome",
    about: "Choose how agents use tabs in Chrome, Brave or Edge through remote debugging.",
    keywords: ["chrome", "brave", "edge", "remote debugging", "tab", "browser"],
  },
  {
    id: "computer.apps",
    kind: "section",
    parent: "settings.computer",
    title: "App permissions",
    about: "Apps agents may use without asking, and apps they may never use.",
    keywords: ["always allow", "blocked apps", "allow list", "block list"],
  },
  // Fleet: a computer's page (/fleet/<computer>)
  {
    id: "fleet.connection",
    kind: "section",
    parent: "fleet",
    title: "Connection",
    about: "Whether this app reaches the computer right now, and how.",
  },
  {
    id: "fleet.worksWith",
    kind: "section",
    parent: "fleet",
    title: "Works with other computers",
    about:
      "For each linked computer, whether its agents may start work here (Allowed, Ask first or Off), the most access their threads get, and whether they may read chats here, in both directions. Link a computer with + at the top of the Computers list.",
    keywords: ["link", "pc", "mac", "windows", "start work", "read chats", "permission", "unlink"],
    value: { kind: "state", state: "linkedComputers" },
    widensAgents: true,
  },
  {
    id: "fleet.software",
    kind: "section",
    parent: "fleet",
    title: "Software",
    about: "Check the Threadlines version and update coding agents on this computer.",
    keywords: ["updates", "version", "agents"],
  },
  {
    id: "fleet.storage",
    kind: "section",
    parent: "fleet",
    title: "Storage",
    about:
      "Free space on this computer, what fills its disk, and a page to clear caches, packages, build files and idle worktrees.",
    keywords: [
      "disk space",
      "free space",
      "disk full",
      "clean up",
      "cache",
      "node_modules",
      "build files",
      "docker",
      "worktree",
    ],
  },
  {
    id: "fleet.sourceControl",
    kind: "section",
    parent: "fleet",
    title: "Source Control",
    about: "Git tools, hosting accounts, and Source Control defaults for this computer.",
    keywords: [
      "git",
      "github",
      "gitlab",
      "bitbucket",
      "azure",
      "gitea",
      "forgejo",
      "codeberg",
      "pull request",
      "worktree",
    ],
  },
  {
    id: "fleet.devices",
    kind: "section",
    parent: "fleet",
    title: "Devices",
    about: "The owner can rename devices and remove their access to this computer.",
  },
  {
    id: "fleet.thisApp",
    kind: "section",
    parent: "fleet",
    title: "This app",
    about: "This app's own connection to a computer it opens, and removing it.",
  },
] as const satisfies ReadonlyArray<AppPlaceSpec>;

// ----- rows ------------------------------------------------------------------------

const ROWS = [
  // General › Alerts
  {
    id: "general.alertSound",
    kind: "row",
    parent: "general.alerts",
    title: "Play a sound",
    about: "A short sound in this app when an agent finishes or needs you.",
    keywords: ["sound", "chime", "audio", "notifications", "done"],
    scope: "device",
    edit: editableDeviceSwitch("alertSound"),
    editName: "Alerts: Play a sound",
  },
  {
    id: "general.alertsOnThisDevice",
    kind: "row",
    parent: "general.alerts",
    title: "Alerts on this device",
    about: "An alert when an agent needs you or finishes, even with Threadlines closed.",
    keywords: ["notifications", "push"],
    scope: "device",
  },
  {
    id: "general.alertNeedsYou",
    kind: "row",
    parent: "general.alerts",
    title: "Needs you",
    about:
      "An approval, a question, a plan to review, a settings change or a computer low on disk space.",
    keywords: ["approval", "question", "notifications"],
    scope: "device",
    edit: editableAlert("needs_you"),
    editName: "Alerts: Needs you",
  },
  {
    id: "general.alertFinished",
    kind: "row",
    parent: "general.alerts",
    title: "Finished",
    about: "An agent finished its work.",
    keywords: ["done", "notifications"],
    scope: "device",
    edit: editableAlert("finished"),
    editName: "Alerts: Finished",
  },
  {
    id: "general.alertFailed",
    kind: "row",
    parent: "general.alerts",
    title: "Failed",
    about: "A turn stopped with an error or couldn't start, or a watched CI run failed.",
    keywords: ["error", "notifications"],
    scope: "device",
    edit: editableAlert("failed"),
    editName: "Alerts: Failed",
  },
  {
    id: "general.alertsQuietAtComputer",
    kind: "row",
    parent: "general.alerts",
    title: "Quiet while I'm at a computer",
    about:
      "No alerts while you're using Threadlines on a computer. Anything that still needs you when you step away comes through.",
    keywords: ["notifications", "push", "desktop", "mute"],
    scope: "device",
    edit: editableAlert("quietAtComputer"),
  },
  // Appearance › Themes
  {
    id: "appearance.theme",
    kind: "row",
    parent: "appearance.themes",
    title: "Theme",
    about:
      "How Threadlines looks: built in, a starter, a theme you or an agent made, or one from VS Code. A theme's options have Edit colors. Devices with Same theme on all my devices on show the same one.",
    keywords: [
      "dark mode",
      "light mode",
      "night mode",
      "colors",
      "custom theme",
      "wallpaper",
      "background",
      "ascii",
      "import theme",
      "vs code theme",
      "vscode",
      "edit colors",
      "accent color",
    ],
    scope: "device",
    edit: { lands: "device", control: { kind: "theme" }, store: "theme" },
  },
  {
    id: "appearance.systemThemes",
    kind: "row",
    parent: "appearance.themes",
    title: "System themes",
    about: "What System shows while your computer is light, and while it's dark.",
    keywords: [
      "dark mode",
      "light mode",
      "follow system",
      "automatic",
      "auto dark",
      "day and night",
      "match computer",
      "appearance",
    ],
    scope: "device",
    edit: { lands: "device", control: { kind: "themePair" }, store: "theme" },
  },
  {
    id: "appearance.sameEverywhere",
    kind: "row",
    parent: "appearance.themes",
    title: "Same theme on all my devices",
    about:
      "Picking a theme here switches every device that has this on, your phone and other computers too. Off, this device keeps its own.",
    keywords: ["sync theme", "phone", "every device", "match", "follow"],
    scope: "device",
    edit: editableDeviceSwitch("themeSameEverywhere"),
  },
  {
    id: "appearance.glass",
    kind: "row",
    parent: "appearance.themes",
    title: "Glass",
    about:
      "How much of a theme's art shows through the glass on every page. At Clear the art shows as it is, so some text can get hard to read.",
    keywords: [
      "backdrop",
      "transparency",
      "transparent",
      "see-through",
      "frosted",
      "art in threads",
      "wallpaper",
    ],
    scope: "device",
    // 0 is Solid, 50 the theme's own glass, 100 Clear (no frost, no tint).
    edit: {
      lands: "device",
      control: { kind: "count", min: 0, max: 100, unit: "percent" },
      leaves: ["themeGlass"],
      read: (settings) => themeGlassLevel(settings),
      patch: (value) => ({ themeGlass: value as number }),
    },
  },
  {
    id: "appearance.motion",
    kind: "row",
    parent: "appearance.themes",
    title: "Motion",
    about: "Whether a theme's art moves. Still shows one frame of it.",
    keywords: ["animation", "reduce motion", "battery", "backdrop"],
    scope: "device",
    edit: {
      lands: "device",
      control: { kind: "choice", options: THEME_MOTION_LABELS },
      leaves: ["themeMotion"],
      read: (settings) => settings.themeMotion,
      patch: (value) => ({ themeMotion: value as ThemeMotion }),
    },
  },
  // General › Chat & diffs (on a phone, Stream replies sits under This computer)
  {
    id: "general.streamReplies",
    kind: "row",
    parent: "general.chatAndDiffs",
    title: "Stream replies",
    about: "Show the agent's reply while it's being written.",
    keywords: ["streaming"],
    ...editableServerSwitch("enableAssistantStreaming"),
  },
  {
    id: "general.progressNotes",
    kind: "row",
    parent: "general.chatAndDiffs",
    title: "Fold agent updates",
    about:
      "Show steps as bars and fold older updates. Off, every note and step group stays in the chat.",
    keywords: [
      "progress notes",
      "feed",
      "bars",
      "steps",
      "commentary",
      "minimal",
      "compact",
      "group",
      "collapse",
    ],
    scope: "device",
    edit: editableDeviceSwitch("foldProgressNotes"),
  },
  {
    id: "general.followUpDelivery",
    kind: "row",
    parent: "general.chatAndDiffs",
    title: "Sending while an agent works",
    about: "Default when sending during a reply. Override per thread in the composer.",
    keywords: ["steer", "steer now", "send when done", "queue", "follow-up", "composer"],
    scope: "device",
    edit: {
      lands: "device",
      control: { kind: "choice", options: FOLLOW_UP_DELIVERY_LABELS },
      leaves: ["followUpDelivery"],
      read: (settings) => settings.followUpDelivery,
      patch: (value) => ({ followUpDelivery: value as FollowUpDelivery }),
    },
  },
  {
    id: "general.numberedLists",
    kind: "row",
    parent: "general.chatAndDiffs",
    title: "Continue numbered lists",
    about:
      "Shift+Enter on a numbered line starts the next number. On an empty item, it ends the list.",
    keywords: ["composer", "shift+enter", "new line", "auto number"],
    scope: "device",
    edit: editableDeviceSwitch("composerContinueNumberedLists"),
  },
  {
    id: "general.timeFormat",
    kind: "row",
    parent: "general.chatAndDiffs",
    title: "Time format",
    about: "System default follows your computer's clock setting.",
    keywords: ["12-hour", "24-hour", "clock"],
    scope: "device",
    edit: {
      lands: "device",
      control: { kind: "choice", options: TIMESTAMP_FORMAT_LABELS },
      leaves: ["timestampFormat"],
      read: (settings) => settings.timestampFormat,
      patch: (value) => ({ timestampFormat: value as TimestampFormat }),
    },
  },
  {
    id: "general.changedFilesInChat",
    kind: "row",
    parent: "general.chatAndDiffs",
    title: "Changed files in chat",
    about: "Open the list of changed files under each reply.",
    keywords: ["files", "edits"],
    scope: "device",
    edit: editableDeviceSwitch("chatChangedFilesDefaultExpanded"),
  },
  {
    id: "general.agentsPanel",
    kind: "row",
    parent: "general.chatAndDiffs",
    title: "Agents panel",
    about: "Open it on the right when a thread starts subagents.",
    keywords: ["subagents"],
    scope: "device",
    edit: editableDeviceSwitch("autoOpenAgentsPanel"),
  },
  {
    id: "general.wrapDiffLines",
    kind: "row",
    parent: "general.chatAndDiffs",
    title: "Wrap diff lines",
    about: "Wrap long lines when the diff panel opens.",
    keywords: ["word wrap", "long lines"],
    scope: "device",
    edit: editableDeviceSwitch("diffWordWrap"),
  },
  {
    id: "general.hideWhitespace",
    kind: "row",
    parent: "general.chatAndDiffs",
    title: "Hide whitespace changes",
    about: "Leave out edits that only change spacing.",
    keywords: ["diff", "whitespace"],
    scope: "device",
    edit: editableDeviceSwitch("diffIgnoreWhitespace"),
  },
  // General › Terminal
  {
    id: "general.terminalTextSize",
    kind: "row",
    parent: "general.terminal",
    title: "Text size",
    about: "The size of the terminal's text on this device.",
    keywords: ["font size", "zoom", "bigger text", "smaller text"],
    scope: "device",
    edit: {
      lands: "device",
      control: { kind: "count", min: 9, max: 24, unit: "px" },
      leaves: ["terminalFontSize"],
      read: (settings) => settings.terminalFontSize,
      patch: (value) => ({ terminalFontSize: value as number }),
    },
  },
  {
    id: "general.terminalScreenReader",
    kind: "row",
    parent: "general.terminal",
    title: "Screen reader support",
    about: "Lets a screen reader read what the terminal prints. Busy output draws a little slower.",
    keywords: ["accessibility", "voiceover"],
    scope: "device",
    edit: editableDeviceSwitch("terminalScreenReaderMode"),
  },
  // General › Dictation
  {
    id: "general.speechModel",
    kind: "row",
    parent: "general.dictation",
    title: "Speech model",
    about:
      "The model that turns your speech into text, on this computer, with nothing sent to the internet.",
    keywords: ["parakeet", "moonshine", "download"],
  },
  {
    id: "general.holdToRecord",
    kind: "row",
    parent: "general.dictation",
    title: "Hold to record",
    about:
      "Hold the mic button to record and let go to finish. Off: click to start, click again to stop.",
    keywords: ["push to talk"],
    scope: "device",
    edit: editableDeviceSwitch("dictationHoldToRecord"),
  },
  {
    id: "general.downloadedModels",
    kind: "row",
    parent: "general.dictation",
    title: "Downloaded models",
    about:
      "How much disk the downloaded speech models use and where they are, with Remove all to free it.",
    keywords: ["disk space"],
  },
  // General › This computer
  {
    id: "general.keepAwake",
    kind: "row",
    parent: "general.thisComputer",
    title: "Keep awake during turns",
    about: "Stops the computer sleeping while an agent works, on macOS and Windows.",
    keywords: ["sleep", "caffeinate"],
    ...editableServerSwitch("preventSleepDuringActiveTurns"),
  },
  {
    id: "general.keepAwakeForScheduledTasks",
    kind: "row",
    parent: "general.thisComputer",
    title: "Keep this computer awake for scheduled tasks",
    about: "Stops this computer sleeping while it has an active scheduled task.",
    keywords: ["sleep"],
    scope: "desktop",
    appliesWhen: "desktop",
    widensAgents: true,
  },
  {
    id: "general.runInBackground",
    kind: "row",
    parent: "general.thisComputer",
    title: "Keep running in the background when the window closes",
    about:
      "On Windows and Linux, closing the window leaves Threadlines in the tray, so scheduled tasks and linked computers keep working.",
    keywords: ["tray", "close window", "quit"],
    scope: "desktop",
    appliesWhen: "desktop",
    widensAgents: true,
  },
  {
    id: "general.addProjectStartsIn",
    kind: "row",
    parent: "general.thisComputer",
    title: "Add project starts in",
    about:
      "Default parent folder for new projects and the folder picker. Empty uses your home folder (or where existing projects live for new projects).",
    keywords: ["folder", "base directory", "new project", "location"],
  },
  {
    id: "general.openLinksIn",
    kind: "row",
    parent: "browser.linksAndPages",
    title: "Open links in",
    about: "Where chat and terminal links open. Right-click a link for the other choice.",
    keywords: ["browser", "built-in browser", "external browser"],
    scope: "device",
    appliesWhen: "desktop",
    edit: {
      lands: "device",
      control: { kind: "choice", options: OPEN_LINKS_IN_LABELS },
      leaves: ["openLinksIn"],
      read: (settings) => settings.openLinksIn,
      patch: (value) => ({ openLinksIn: value as LinkOpenTarget }),
    },
  },
  {
    id: "general.browserPageSize",
    kind: "row",
    parent: "browser.linksAndPages",
    title: "Browser page size",
    about:
      "The size new tabs in the browser panel open at. Responsive fills the panel; a set size shrinks to fit it.",
    keywords: ["browser", "viewport", "device", "responsive", "laptop", "desktop", "phone"],
    scope: "device",
    appliesWhen: "desktop",
    edit: {
      lands: "device",
      control: { kind: "choice", options: BROWSER_PAGE_SIZE_LABELS },
      leaves: ["browserNewTabSize"],
      // A size typed by hand isn't a choice; it reads as its dimensions.
      read: ({ browserNewTabSize: size }) =>
        size === null
          ? RESPONSIVE_PAGE_SIZE_ID
          : (BROWSER_PAGE_SIZE_PRESETS.find(
              (preset) => preset.width === size.width && preset.height === size.height,
            )?.id ?? `${size.width} × ${size.height}`),
      patch: (value) => {
        const preset = BROWSER_PAGE_SIZE_PRESETS.find((size) => size.id === value);
        return {
          browserNewTabSize:
            preset === undefined ? null : { width: preset.width, height: preset.height },
        };
      },
    },
  },
  {
    id: "general.browserSearchEngine",
    kind: "row",
    parent: "browser.linksAndPages",
    title: "Browser search engine",
    about: "Where the browser's address bar searches when you type words instead of an address.",
    keywords: ["address bar", "google", "duckduckgo", "bing", "brave", "kagi"],
    scope: "device",
    appliesWhen: "desktop",
    edit: {
      lands: "device",
      control: { kind: "choice", options: BROWSER_SEARCH_ENGINE_LABELS },
      leaves: ["browserSearchEngine"],
      read: (settings) => settings.browserSearchEngine,
      patch: (value) => ({ browserSearchEngine: value as BrowserSearchEngine }),
    },
  },
  {
    id: "general.sitesAgentsCanVisit",
    kind: "row",
    parent: "browser.sitesAndSignIns",
    title: "Sites agents can visit",
    about: "Which sites agents may open in the browser panel without asking first.",
    keywords: ["browser", "allowed sites", "domains"],
    scope: "device",
    appliesWhen: "desktop",
    widensAgents: true,
  },
  {
    id: "general.browserSignIns",
    kind: "row",
    parent: "browser.sitesAndSignIns",
    title: "Browser sign-ins",
    about:
      "Shared: sign in to a site once for every project and its agents. Per project: each keeps its own sign-ins and site data.",
    keywords: ["browser", "sign in", "log in", "cookies", "profile", "passwords", "shared"],
    scope: "device",
    appliesWhen: "desktop",
    widensAgents: true,
  },
  {
    id: "general.clearBrowserData",
    kind: "row",
    parent: "browser.sitesAndSignIns",
    title: "Clear all browser data",
    about: "Signs you out of every site in the built-in browser, in every project.",
    keywords: ["cookies", "sign out"],
    appliesWhen: "desktop",
  },
  {
    id: "browser.clearCachedFiles",
    kind: "row",
    parent: "browser.storage",
    title: "Clear cached files",
    about: "You stay signed in. Sites may need to download files again.",
    keywords: ["clear cache", "offline files", "free up space"],
    appliesWhen: "desktop",
  },
  // General › Privacy & about (on a phone, Usage analytics sits under This computer)
  {
    id: "general.version",
    kind: "row",
    parent: "general.about",
    title: "Version",
    about:
      "The version of Threadlines you're running and what's new in it, with updates in the desktop app.",
    keywords: ["update", "what's new", "release notes"],
  },
  {
    id: "general.updateTrack",
    kind: "row",
    parent: "general.about",
    title: "Update track",
    about:
      "Stable gets full releases. Nightly gets a new build every day, and you can switch back any time.",
    keywords: ["nightly", "stable", "channel", "beta"],
    scope: "desktop",
    appliesWhen: "desktop",
  },
  {
    id: "general.usageAnalytics",
    kind: "row",
    parent: "general.about",
    title: "Usage analytics",
    about:
      "Anonymous usage counts that show us installs and reliability. Never prompts, code, file paths, repository names, terminal output, or secrets.",
    keywords: ["telemetry", "privacy", "tracking"],
    value: onOff((settings) => settings.usageAnalyticsEnabled),
  },
  {
    id: "general.reportProblem",
    kind: "row",
    parent: "general.about",
    title: "Report a problem",
    about:
      "Write a bug report here and post it to GitHub from your own GitHub account, or finish it on GitHub's form.",
    keywords: ["bug", "issue", "feedback", "github", "help", "crash"],
  },
  {
    id: "general.github",
    kind: "row",
    parent: "general.about",
    title: "Threadlines on GitHub",
    about: "Threadlines is open source. Star the repository on GitHub or sponsor development.",
    keywords: ["github", "star", "repository", "repo", "open source", "source code", "sponsor"],
  },
  {
    id: "general.phoneSettings",
    kind: "row",
    parent: "general.about",
    title: "Phone settings",
    about:
      "On a phone, which settings the phone's browser keeps and which apply to your paired computer.",
  },
  // Threads › New threads
  {
    id: "threads.agent",
    kind: "row",
    parent: "threads.newThreads",
    title: "Agent",
    about: "The agent and model new threads start with.",
    keywords: ["default model", "main agent"],
    ...editableServerModel("newThreadModelSelection", {
      role: "newThreads",
      noneLabel: "Last used",
    }),
  },
  {
    id: "threads.room",
    kind: "row",
    parent: "threads.newThreads",
    title: "Room",
    about: "Other agents new threads start with in the room, if any.",
    widensAgents: true,
  },
  {
    id: "threads.mode",
    kind: "row",
    parent: "threads.newThreads",
    title: "Build or Plan",
    about: "Whether new threads start in Build or Plan. Agents without Plan start in Build.",
    keywords: ["build", "plan", "planning"],
    ...editableServerChoice("newThreadInteractionMode", INTERACTION_MODE_LABELS),
  },
  {
    id: "threads.access",
    kind: "row",
    parent: "threads.newThreads",
    title: "Access",
    about:
      "The access level new threads start with. Agents without it use the next safer level they have.",
    keywords: [
      "access level",
      "default access",
      "full access",
      "auto",
      "supervised",
      "auto-accept edits",
      "permissions",
      "sandbox",
    ],
    value: {
      kind: "choice",
      read: (settings) => settings.newThreadRuntimeMode,
      options: RUNTIME_MODE_LABELS,
    },
    widensAgents: true,
  },
  {
    id: "threads.startIn",
    kind: "row",
    parent: "threads.newThreads",
    title: "Start in",
    about: "Work in the project folder, or give each new thread its own worktree.",
    keywords: ["worktree", "local checkout"],
    ...editableServerChoice("defaultThreadEnvMode", THREAD_ENV_MODE_LABELS),
  },
  {
    id: "threads.worktreesFrom",
    kind: "row",
    parent: "threads.newThreads",
    title: "New worktrees from",
    about: "The branch new worktrees start from.",
    keywords: ["base branch"],
    value: {
      kind: "choice",
      read: (settings) => settings.newWorktreeBase.from,
      options: NEW_WORKTREE_BASE_LABELS,
    },
    edit: {
      lands: "computer",
      // Not Another branch: that needs a branch picked on the row.
      control: {
        kind: "choice",
        options: {
          default: NEW_WORKTREE_BASE_LABELS.default,
          current: NEW_WORKTREE_BASE_LABELS.current,
        },
      },
      leaves: ["newWorktreeBase.from"],
      read: (settings) => settings.newWorktreeBase.from,
      patch: (value) => ({ newWorktreeBase: { from: value as NewWorktreeBaseFrom } }),
    },
  },
  {
    id: "threads.agentThreads",
    kind: "row",
    parent: "abilities.agents",
    title: "Agents can start threads",
    about:
      "Whether an agent may start threads and change scheduled tasks. Off, Ask me first or Automatic. Deleting a task in chat always needs your confirmation.",
    keywords: ["child threads", "subthreads", "thread_start", "scheduled tasks", "spawn"],
    value: {
      kind: "choice",
      read: (settings) => agentThreadsMode(settings),
      options: AGENT_THREADS_LABELS,
    },
    widensAgents: true,
  },
  {
    id: "threads.agentThreadsShareWorktrees",
    kind: "row",
    parent: "abilities.agents",
    title: "Threads can share a checkout",
    about:
      "An agent can put a thread it starts or messages in another thread's checkout instead of a new worktree, so both work on the same files.",
    keywords: ["worktree", "same folder", "existing checkout", "reviewer", "thread_start"],
    value: onOff((settings) => agentThreadsShareWorktrees(settings)),
    widensAgents: true,
  },
  {
    id: "threads.agentChatReading",
    kind: "row",
    parent: "abilities.agents",
    title: "Agents reading your other chats",
    about:
      "Whether agents on this computer may find and read chats here outside their own project: Off, Ask first, or Allowed. Lists the agents you let read chats, each with Remove.",
    keywords: ["read chats", "search chats", "chat history", "thread_search", "thread_read"],
    value: {
      kind: "choice",
      read: (settings) => agentChatReadingMode(settings),
      options: CHAT_READ_ACCESS_LABELS,
    },
    widensAgents: true,
  },
  {
    id: "threads.agentPages",
    kind: "row",
    parent: "abilities.agents",
    title: "Agent pages",
    about:
      "Agents can show a chart, diagram, mockup or document as a page in their reply. Pages already shown stay when this is off.",
    keywords: ["charts", "diagrams", "mockups"],
    value: onOff((settings) => settings.enableAgentPages !== false),
    widensAgents: true,
  },
  {
    id: "threads.claudeArtifacts",
    kind: "row",
    parent: "abilities.agents",
    title: "Claude artifacts",
    about: "Claude can publish a page to claude.ai for a link you can share. Needs agent pages.",
    keywords: ["share", "publish"],
    value: onOff((settings) => settings.enableClaudeArtifacts === true),
    widensAgents: true,
  },
  {
    id: "threads.claudeCodeMode",
    kind: "row",
    parent: "providers.claude",
    title: "Claude Code Mode",
    about:
      "In Claude's Configuration tab. Experimental. Claude writes a short script that runs several tools in one step, which uses less context. Applies to new Claude chats.",
    keywords: ["code mode", "repl", "scripts", "experimental", "claude"],
    value: onOff((settings) => settings.enableClaudeCodeMode === true),
    widensAgents: true,
  },
  {
    id: "threads.claudeWorkflowSize",
    kind: "row",
    parent: "providers.claude",
    title: "Claude workflow size",
    about: "In Claude's Configuration tab. How many agents Claude aims for in a workflow.",
    widensAgents: true,
  },
  {
    id: "providers.claudeSuggestions",
    kind: "row",
    parent: "providers.suggestions",
    title: "Claude suggestions",
    about:
      "In Claude's Configuration tab. After a reply to your message, Claude suggests what you might send next until a usage limit is reached.",
    keywords: ["autocomplete", "prompt suggestions", "claude"],
    ...editableServerSwitch("claudeSuggestions"),
  },
  {
    id: "providers.codexSuggestions",
    kind: "row",
    parent: "providers.suggestions",
    title: "Codex suggestions",
    about:
      "Use one extra request per reply to suggest your next message on personal ChatGPT plans.",
    keywords: ["autocomplete", "prompt suggestions", "codex"],
    ...editableServerSwitch("codexSuggestions"),
  },
  {
    id: "providers.antigravitySuggestions",
    kind: "row",
    parent: "providers.suggestions",
    title: "Antigravity suggestions",
    about:
      "In Antigravity's Configuration tab. After a reply to your message, Antigravity suggests what you might send next using a fast Gemini model until its quota is reached.",
    keywords: ["autocomplete", "prompt suggestions", "antigravity", "gemini"],
    ...editableServerSwitch("antigravitySuggestions"),
  },
  {
    id: "providers.opencodeSuggestions",
    kind: "row",
    parent: "providers.suggestions",
    title: "OpenCode suggestions",
    about:
      "Use one extra request per reply to suggest your next message on OpenCode Go and free Zen models.",
    keywords: ["autocomplete", "prompt suggestions", "opencode"],
    ...editableServerSwitch("opencodeSuggestions"),
  },
  {
    id: "providers.piSuggestions",
    kind: "row",
    parent: "providers.suggestions",
    title: "Pi suggestions",
    about:
      "Pi uses the current model for one extra request per reply. Your provider may charge for it.",
    keywords: ["autocomplete", "prompt suggestions", "pi"],
    ...editableServerSwitch("piSuggestions"),
  },
  {
    id: "providers.museSuggestions",
    kind: "row",
    parent: "providers.suggestions",
    title: "Muse suggestions",
    about:
      "Muse uses an experimental model request to pick a suggested next step. This can count toward your usage.",
    keywords: ["autocomplete", "prompt suggestions", "muse"],
    ...editableServerSwitch("museSuggestions"),
  },
  {
    id: "providers.fxSuggestions",
    kind: "row",
    parent: "providers.suggestions",
    title: "fx suggestions",
    about: "Show suggested next messages from fx. Turn this on before starting a session.",
    keywords: ["autocomplete", "prompt suggestions", "fx"],
    ...editableServerSwitch("fxSuggestions"),
  },
  {
    id: "providers.acpRegistrySuggestions",
    kind: "row",
    parent: "providers.suggestions",
    title: "Community agent suggestions",
    about:
      "Show suggestions from community agents that support them. Turn this on before starting a session.",
    keywords: ["autocomplete", "prompt suggestions", "acpRegistry"],
    ...editableServerSwitch("acpRegistrySuggestions"),
  },
  {
    id: "providers.codexMeteredSuggestions",
    kind: "row",
    parent: "providers.suggestions",
    title: "Allow metered requests for Codex",
    about:
      "Allow extra requests on workspaces, API keys, gateways and unrecognized plans. Charges may apply.",
    keywords: ["autocomplete", "prompt suggestions", "codex"],
    ...editableServerSwitch("codexMeteredSuggestions"),
  },
  {
    id: "providers.opencodeMeteredSuggestions",
    kind: "row",
    parent: "providers.suggestions",
    title: "Allow metered requests for OpenCode",
    about: "Allow extra requests on other OpenCode models. Charges may apply.",
    keywords: ["autocomplete", "prompt suggestions", "opencode"],
    ...editableServerSwitch("opencodeMeteredSuggestions"),
  },
  {
    id: "threads.usageSwitchAccounts",
    kind: "row",
    parent: "threads.keepingGoing",
    title: "Switch accounts automatically",
    about:
      "Before sending or when you hit a usage limit, Threadlines picks the eligible account whose weekly limit resets first.",
    keywords: ["account switching", "usage cap", "reserve", "weekly reset", "model family"],
    scope: "computer",
    widensAgents: true,
  },
  {
    id: "threads.usageSwitchBackups",
    kind: "row",
    parent: "threads.keepingGoing",
    title: "Continue on another provider",
    about:
      "When a thread's account and any it can switch to are out, the thread goes on with the first of these that has room. A recap goes to that provider, which may be a different company: the thread's recent messages word for word, a short log of the agent's steps with some command output, and up to eight attached files.",
    keywords: ["backup", "fallback", "usage limit", "switch provider", "recap"],
    scope: "computer",
    widensAgents: true,
  },
  {
    id: "threads.continueAfterUsageLimits",
    kind: "row",
    parent: "threads.keepingGoing",
    title: "Continue after usage limits",
    about:
      "When a Claude or Codex usage limit stops a thread, it continues on its own once the limit resets, including threads an agent started, which answer it after. Each limit's notice above the composer also has a Continue at reset switch.",
    keywords: ["usage limit", "rate limit", "resume", "reset"],
    value: onOff((settings) => settings.continueAfterUsageLimits),
    widensAgents: true,
  },
  {
    id: "threads.continueAfterRestart",
    kind: "row",
    parent: "threads.keepingGoing",
    title: "Continue after a restart",
    about:
      "When Threadlines quits, updates or crashes, agents pick your work back up on the next start. This includes scheduled tasks and threads an agent started.",
    keywords: ["restart", "quit", "update", "crash", "resume", "interrupted"],
    value: onOff((settings) => settings.continueAfterRestart),
    widensAgents: true,
  },
  {
    id: "threads.commandRequests",
    kind: "row",
    parent: "abilities.agents",
    title: "Command requests",
    about:
      "Agents can ask you to run a command they can't run themselves, as a card you run from the chat. Cards already shown stay when this is off.",
    keywords: ["ask_user_to_run", "run command"],
    value: onOff((settings) => settings.enableCommandRequests !== false),
    widensAgents: true,
  },
  {
    id: "threads.startWhileTyping",
    kind: "row",
    parent: "threads.keepingGoing",
    title: "Start agents while you type",
    about:
      "Stopped agents warm up in the background as you type, so your message gets a faster first reply.",
    keywords: ["faster", "warm up"],
    value: onOff((settings) => settings.startAgentsWhileTyping !== false),
    widensAgents: true,
  },
  // Threads › Rooms
  {
    id: "threads.enableRooms",
    kind: "row",
    parent: "threads.rooms",
    title: "Rooms",
    about: "Let a thread hold more than one agent.",
    keywords: ["multiple agents", "reviewer"],
    value: onOff((settings) => settings.enableRooms !== false),
    widensAgents: true,
  },
  {
    id: "threads.agentInvites",
    kind: "row",
    parent: "threads.rooms",
    title: "Agents bringing in other agents",
    about:
      "Whether the thread's agent may bring in another model to review its work: Off, Ask me first, or Without asking.",
    keywords: ["invite", "review", "room_invite", "second opinion"],
    value: {
      kind: "choice",
      read: (settings) => agentInvitesChoice(settings),
      options: AGENT_INVITES_LABELS,
    },
    widensAgents: true,
  },
  // Threads › Titles & writing
  {
    id: "threads.writingModel",
    kind: "row",
    parent: "threads.titlesAndWriting",
    title: "Writing model",
    about:
      "Writes thread titles. Also commit and PR text, unless Commits & pull requests picks its own.",
    keywords: ["title model", "text generation"],
    ...editableServerModel("textGenerationModelSelection", { role: "writing" }),
  },
  {
    id: "threads.backupWritingModel",
    kind: "row",
    parent: "threads.titlesAndWriting",
    title: "Backup writing model",
    about: "Takes over when the writing model's provider fails.",
    keywords: ["fallback"],
    ...editableServerModel("textGenerationBackupModelSelection", {
      role: "backupWriting",
      noneLabel: "None",
    }),
  },
  // Threads › When a thread is done
  {
    id: "threads.wrapUpIdle",
    kind: "row",
    parent: "threads.whenDone",
    title: "Wrap up idle threads",
    about:
      "Move a thread to Wrapped after two quiet days, unless it's pinned or has news you haven't seen.",
    keywords: ["wrapped"],
    scope: "device",
    edit: editableDeviceSwitch("wrapUpIdleThreads"),
  },
  {
    id: "threads.wrapUpMerged",
    kind: "row",
    parent: "threads.whenDone",
    title: "Wrap up merged threads",
    about: "Move a thread to Wrapped when its pull request merges or closes, unless it's pinned.",
    keywords: ["wrapped", "pull request"],
    scope: "device",
    edit: editableDeviceSwitch("wrapUpThreadsOnPullRequestSettled"),
  },
  {
    id: "threads.wrapUpChildren",
    kind: "row",
    parent: "threads.whenDone",
    title: "Wrap up finished child threads",
    about:
      "File a thread an agent started under Wrapped once its answer went back to that agent, or once the thread that started it is wrapped.",
    keywords: ["wrapped", "child threads"],
    scope: "device",
    edit: editableDeviceSwitch("wrapUpChildThreadsOnFinish"),
  },
  {
    id: "threads.confirmArchive",
    kind: "row",
    parent: "threads.whenDone",
    title: "Confirm archive",
    about: "Ask for a second click before archiving a thread.",
    scope: "device",
  },
  {
    id: "threads.confirmDelete",
    kind: "row",
    parent: "threads.whenDone",
    title: "Confirm delete",
    about: "Ask before deleting a thread and its history.",
    scope: "device",
  },
  // Threads › Sidebar
  {
    id: "threads.yourTurnSidebar",
    kind: "row",
    parent: "threads.sidebar",
    title: "Sidebar layout",
    about:
      "Show threads in one list, or in three sections: Your turn (waiting on you), Working and Idle.",
    keywords: ["new sidebar", "your turn first", "inbox", "thread list", "working", "idle"],
    scope: "device",
    edit: {
      lands: "device",
      control: { kind: "choice", options: SIDEBAR_LAYOUT_LABELS },
      leaves: ["enableYourTurnSidebar"],
      read: sidebarLayoutOf,
      patch: (value) => sidebarLayoutPatch(value as SidebarLayout),
    },
  },
  {
    id: "threads.generalChats",
    kind: "row",
    parent: "threads.sidebar",
    title: "General chats",
    about:
      "Own page puts General Chats in the left bar. Section in Threads lists them at the bottom of the thread list instead.",
    keywords: ["general chats", "chats", "rail", "left bar", "section", "shelf"],
    scope: "device",
    edit: {
      lands: "device",
      control: { kind: "choice", options: GENERAL_CHATS_PLACEMENT_LABELS },
      leaves: ["generalChatsPlacement"],
      read: (settings) => settings.generalChatsPlacement,
      patch: (value) => ({ generalChatsPlacement: value as GeneralChatsPlacement }),
    },
  },
  // Archives › Thread cleanup
  {
    id: "archived.autoArchive",
    kind: "row",
    parent: "archived.cleanup",
    title: "Auto-archive inactive threads",
    about: "Moves old inactive threads out of active lists without deleting their history.",
    keywords: ["cleanup", "old threads"],
  },
  {
    id: "archived.archiveNow",
    kind: "row",
    parent: "archived.cleanup",
    title: "Archive inactive threads now",
    about: "Review the same safe candidates and move them to Archive immediately.",
  },
  {
    id: "archived.deleteOld",
    kind: "row",
    parent: "archived.cleanup",
    title: "Delete old archived threads",
    about: "Permanently removes archived threads by how long they have been in Archive.",
    keywords: ["cleanup", "disk space", "storage"],
  },
  // Plugins & Skills › Advanced
  {
    id: "plugins.marketplaceSources",
    kind: "row",
    parent: "plugins.advanced",
    title: "Marketplace sources",
    about: "The marketplaces each provider installs plugins from, to add or remove.",
    widensAgents: true,
  },
  {
    id: "plugins.mcpContext",
    kind: "row",
    parent: "plugins.advanced",
    title: "MCP context",
    about: "The Codex thread this page uses to run MCP tools and list what a thread can use.",
  },
  // Source Control
  {
    id: "sourceControl.openPanelByDefault",
    kind: "row",
    parent: "sourceControl.panel",
    title: "Open panel by default",
    about:
      "Show the source control panel when you enter a thread. Narrow windows always start with it closed, since the panel covers the conversation there.",
    keywords: ["git", "changes"],
    scope: "device",
    edit: editableDeviceSwitch("sourceControlPanelDefaultOpen"),
  },
  // Source Control › Version control
  {
    id: "sourceControl.gitBinaryPath",
    kind: "row",
    parent: "sourceControl.versionControl",
    title: "Git binary path",
    about: "Optional path to a custom git executable. Leave blank to use git from PATH.",
    keywords: ["git", "binary", "executable", "path", "signing", "identity"],
    widensAgents: true,
  },
  {
    id: "sourceControl.jjBinaryPath",
    kind: "row",
    parent: "sourceControl.versionControl",
    title: "Jujutsu binary path",
    about: "Optional path to a custom jj executable. Leave blank to use jj from PATH.",
    keywords: ["jj", "jujutsu", "binary", "executable", "path"],
    widensAgents: true,
  },
  {
    id: "sourceControl.fetchInterval",
    kind: "row",
    parent: "sourceControl.versionControl",
    title: "Fetch interval",
    about:
      "How often Git checks remote branches in the background. Off leaves fetching to the Git actions you run.",
    keywords: ["git fetch", "background", "remote branches"],
    value: { kind: "count", read: (settings) => fetchIntervalSeconds(settings), unit: "seconds" },
    edit: {
      lands: "computer",
      control: { kind: "count", min: 30, max: 3600, unit: "seconds", offAtZero: true },
      leaves: ["automaticGitFetchInterval"],
      read: (settings) => fetchIntervalSeconds(settings),
      patch: (value) => ({ automaticGitFetchInterval: Duration.seconds(value as number) }),
    },
  },
  {
    id: "sourceControl.fetchPrune",
    kind: "row",
    parent: "sourceControl.versionControl",
    title: "Prune deleted remote branches",
    about: "Remove local remote-tracking refs when remote branches are deleted during fetch.",
    keywords: ["git fetch", "prune", "stale branches", "remote"],
    ...editableServerSwitch("gitFetchPrune"),
  },
  {
    id: "sourceControl.remoteProtocol",
    kind: "row",
    parent: "sourceControl.versionControl",
    title: "Preferred remote protocol",
    about:
      "Choose SSH or HTTPS when cloning or publishing repositories, or match your host CLI setting.",
    keywords: ["clone", "publish", "ssh", "https", "remote"],
    ...editableServerChoice("sourceControlRemoteProtocol", SOURCE_CONTROL_REMOTE_PROTOCOL_LABELS),
  },
  // Source Control › Commits and branches
  {
    id: "sourceControl.defaultCommitAction",
    kind: "row",
    parent: "sourceControl.commitsAndBranches",
    title: "Default commit action",
    about: "Whether the main button in the Source tab commits and pushes or commits locally only.",
    keywords: ["commit", "push", "primary button", "source tab"],
    ...editableServerChoice(
      "sourceControlDefaultCommitAction",
      SOURCE_CONTROL_DEFAULT_COMMIT_ACTION_LABELS,
    ),
  },
  {
    id: "sourceControl.defaultBranchPushPolicy",
    kind: "row",
    parent: "sourceControl.commitsAndBranches",
    title: "Pushes to the default branch",
    about:
      "Whether pushing or committing and pushing on the default branch asks first, creates a feature branch automatically, or pushes directly.",
    keywords: ["main", "master", "default branch", "feature branch", "push"],
    value: {
      kind: "choice",
      read: (settings) => settings.sourceControlDefaultBranchPushPolicy,
      options: SOURCE_CONTROL_DEFAULT_BRANCH_PUSH_POLICY_LABELS,
    },
    widensAgents: true,
  },
  {
    id: "sourceControl.branchPrefix",
    kind: "row",
    parent: "sourceControl.commitsAndBranches",
    title: "Branch prefix",
    about:
      "Optional prefix prepended to generated worktree and feature branch names, such as will/.",
    keywords: ["branch", "prefix", "naming", "worktree"],
  },
  {
    id: "sourceControl.autoNameWorktreeBranches",
    kind: "row",
    parent: "worktrees.newWorktrees",
    title: "Auto-name worktree branches",
    about:
      "Rename a new worktree's temporary branch automatically based on your first message in the thread.",
    keywords: ["worktree", "branch name", "rename", "auto"],
    ...editableServerSwitch("sourceControlAutoNameWorktreeBranches"),
  },
  {
    id: "sourceControl.worktreeSubmodules",
    kind: "row",
    parent: "worktrees.newWorktrees",
    title: "Worktree submodules",
    about: "Initialize Git submodules automatically when creating a new worktree.",
    keywords: ["submodules", "worktree", "gitmodules", "recursive"],
    value: {
      kind: "choice",
      read: (settings) => settings.worktreeSubmodules,
      options: WORKTREE_SUBMODULES_LABELS,
    },
  },
  {
    id: "sourceControl.worktreesDirectory",
    kind: "row",
    parent: "worktrees.newWorktrees",
    title: "Worktrees directory",
    about:
      "Folder where Threadlines creates new worktrees. Leave blank to use the default ~/.threadlines/worktrees folder.",
    keywords: ["worktree", "directory", "folder", "path", "location"],
    widensAgents: true,
  },
  {
    id: "sourceControl.worktreeStorage",
    kind: "row",
    parent: "worktrees.cleanup",
    title: "Thread worktrees",
    about:
      "Free space from clean, merged Git worktrees and restore them on the next message. Threads and branches stay available.",
    keywords: ["worktree", "cleanup", "automatic", "storage", "disk space", "restore"],
    value: {
      kind: "summary",
      read: (settings) =>
        settings.worktreeStorageMode === "automatic"
          ? "Automatic"
          : settings.worktreeStorageMode === "save-space"
            ? "Save space"
            : "Manual",
    },
  },
  {
    id: "sourceControl.rebuildDependencies",
    kind: "row",
    parent: "worktrees.cleanup",
    title: "Clear packages and build files",
    about:
      "Also clean up worktrees that still hold packages, build files or tool caches. Worktrees with any other ignored file, such as .env, are kept. While an automatic cleanup is on, worktrees that stay lose only those folders after 7 idle days, unless they have uncommitted work.",
    keywords: ["dependencies", "node_modules", "dist", "rebuild", "cache", "worktree", "storage"],
    value: { kind: "switch", read: (settings) => settings.worktreeRebuildDependencies },
    widensAgents: true,
  },
  {
    id: "sourceControl.buildFilesLimit",
    kind: "row",
    parent: "worktrees.cleanup",
    title: "Size limit for packages and build files",
    about:
      "When packages and build files in all worktrees together pass this size, the worktrees used longest ago lose theirs first. Any in use, used in the last 24 hours or with uncommitted work keep theirs. Runs even when the automatic cleanups are off.",
    keywords: ["limit", "size", "node_modules", "worktree", "storage", "disk space", "GB"],
    value: {
      kind: "summary",
      read: (settings) =>
        settings.worktreeBuildFilesLimitGb === 0
          ? "No limit"
          : `${settings.worktreeBuildFilesLimitGb} GB`,
    },
    widensAgents: true,
  },
  {
    id: "sourceControl.autoCleanupWorktrees",
    kind: "row",
    parent: "worktrees.cleanup",
    title: "Clean up unused worktrees",
    about:
      "Automatically remove unused Threadlines worktrees that have no uncommitted or ignored files and whose branch is already merged.",
    keywords: ["worktree", "cleanup", "prune", "delete worktrees", "disk space", "unused"],
    value: {
      kind: "summary",
      read: (settings) =>
        formatWorktreeAutoCleanupDaysLabel(settings.autoCleanupUnusedWorktreesDays),
    },
  },
  {
    id: "sourceControl.autoCleanupWorktreesDeleteBranch",
    kind: "row",
    parent: "worktrees.cleanup",
    title: "Delete merged branches during cleanup",
    about:
      "Also delete the local branch when automatic worktree cleanup removes a merged worktree.",
    keywords: ["worktree", "cleanup", "prune", "delete worktrees", "disk space", "branches"],
    value: {
      kind: "switch",
      read: (settings) => settings.autoCleanupUnusedWorktreesDeleteBranch,
    },
  },
  // Source Control › Reviews and pull requests
  {
    id: "sourceControl.reviewModel",
    kind: "row",
    parent: "sourceControl.reviewsAndPullRequests",
    title: "Default code review agent",
    about:
      "Provider and model used when starting a code review from the Source tab. Ask each time opens the reviewer picker.",
    keywords: ["code review", "reviewer", "model", "provider"],
    ...editableServerModel("sourceControlReviewModelSelection", {
      role: "review",
      noneLabel: "Ask each time",
    }),
  },
  {
    id: "sourceControl.pullRequestAutoFixDefault",
    kind: "row",
    parent: "sourceControl.reviewsAndPullRequests",
    title: "PR auto-fix default",
    about:
      "Automatically turns on PR auto-fix for GitHub, GitLab, Bitbucket Cloud, and Azure DevOps pull requests created in Threadlines, and chooses whether auto-fix responds to failing checks only or also review comments.",
    keywords: [
      "pull request",
      "merge request",
      "gitlab",
      "bitbucket",
      "azure",
      "azure devops",
      "auto-fix",
      "checks",
      "ci",
      "comments",
    ],
    value: {
      kind: "choice",
      read: (settings) => settings.pullRequestAutoFixDefault,
      options: PULL_REQUEST_AUTO_FIX_DEFAULT_LABELS,
    },
    widensAgents: true,
  },
  {
    id: "sourceControl.pullRequestAutoFixMaxRounds",
    kind: "row",
    parent: "sourceControl.reviewsAndPullRequests",
    title: "Max auto-fix rounds",
    about:
      "Maximum autonomous fix turns Threadlines starts for one pull request before standing down.",
    keywords: ["pull request", "auto-fix", "rounds", "limit", "retries"],
    value: {
      kind: "count",
      read: (settings) => settings.pullRequestAutoFixMaxRounds,
      unit: "rounds",
    },
    widensAgents: true,
  },
  {
    id: "sourceControl.removeAgentCreditsOnMerge",
    kind: "row",
    parent: "sourceControl.reviewsAndPullRequests",
    title: "Strip AI co-author trailers on merge",
    about:
      "Remove recognized AI Co-Authored-By trailers from GitHub merge and squash commits while keeping human co-authors.",
    keywords: ["co-authored-by", "attribution", "merge", "squash", "github", "trailers"],
    ...editableServerSwitch("removeAgentCreditsOnMerge"),
  },
  // Source Control › Agent Git rules
  {
    id: "sourceControl.agentGitCommits",
    kind: "row",
    parent: "sourceControl.agentGitRules",
    title: "Agent commits",
    about:
      "Choose which run types allow agents to create or reshape commits with git commit or Jujutsu (jj) commit commands. Does not affect your own Source tab buttons.",
    keywords: [
      "commit",
      "jj",
      "jujutsu",
      "guardrails",
      "block",
      "child threads",
      "goal",
      "scheduled",
    ],
    value: {
      kind: "summary",
      read: (settings) => formatAgentGitBlockedScopesDescription(settings.agentGitBlockCommitsIn),
    },
    widensAgents: true,
  },
  {
    id: "sourceControl.agentGitPush",
    kind: "row",
    parent: "sourceControl.agentGitRules",
    title: "Agent pushes",
    about:
      "Choose which run types allow agents to push with git push, jj git push, or jj gerrit upload. Does not affect your own Source tab buttons.",
    keywords: [
      "push",
      "jj",
      "jujutsu",
      "guardrails",
      "block",
      "child threads",
      "goal",
      "scheduled",
    ],
    value: {
      kind: "summary",
      read: (settings) => formatAgentGitBlockedScopesDescription(settings.agentGitBlockPushIn),
    },
    widensAgents: true,
  },
  {
    id: "sourceControl.agentGitPullRequests",
    kind: "row",
    parent: "sourceControl.agentGitRules",
    title: "Agent pull requests",
    about:
      "Choose which run types allow agents to create or merge pull requests and GitLab merge requests via gh, glab, az, or tea.",
    keywords: [
      "pull request",
      "merge request",
      "gh pr create",
      "glab mr create",
      "tea pr create",
      "guardrails",
      "block",
    ],
    value: {
      kind: "summary",
      read: (settings) =>
        formatAgentGitBlockedScopesDescription(settings.agentGitBlockPullRequestsIn),
    },
    widensAgents: true,
  },
  {
    id: "sourceControl.agentGitForcePush",
    kind: "row",
    parent: "sourceControl.agentGitRules",
    title: "Agent force-pushes",
    about:
      "Choose which run types allow agents to force-push or rewrite remote refs (git push --force, --force-with-lease, --mirror, +ref, or jj git push).",
    keywords: [
      "force push",
      "force-with-lease",
      "jj git push",
      "rewrite",
      "guardrails",
      "block",
      "child threads",
      "goal",
      "scheduled",
    ],
    value: {
      kind: "summary",
      read: (settings) => formatAgentGitBlockedScopesDescription(settings.agentGitBlockForcePushIn),
    },
    widensAgents: true,
  },
  {
    id: "sourceControl.agentGitTrailers",
    kind: "row",
    parent: "sourceControl.agentGitRules",
    title: "Block AI co-author trailers",
    about:
      "Stop agents from adding AI Co-Authored-By or Generated-with trailers to commits and pull requests. Pair with Strip AI co-author trailers on merge for GitHub merges.",
    keywords: [
      "co-authored-by",
      "co-author",
      "trailers",
      "attribution",
      "generated with",
      "guardrails",
      "block",
    ],
    value: onOff((settings) => settings.agentGitBlockAiTrailers),
    widensAgents: true,
  },
  // Source Control › Text generation
  {
    id: "sourceControl.writingStyle",
    kind: "row",
    parent: "sourceControl.commitsAndBranches",
    title: "Source control writing style",
    about:
      "How commit messages and pull requests are written: in the repository's style, as Conventional Commits, or by your own instructions.",
    keywords: ["commit message", "conventional commits"],
    value: {
      kind: "choice",
      read: (settings) => settings.sourceControlWritingStyle.mode,
      options: SOURCE_CONTROL_WRITING_STYLE_LABELS,
    },
    edit: {
      lands: "computer",
      // Not custom: its instructions go into prompts.
      control: {
        kind: "choice",
        options: {
          repo_conventions: SOURCE_CONTROL_WRITING_STYLE_LABELS.repo_conventions,
          conventional_commits: SOURCE_CONTROL_WRITING_STYLE_LABELS.conventional_commits,
        },
      },
      leaves: ["sourceControlWritingStyle.mode"],
      read: (settings) => settings.sourceControlWritingStyle.mode,
      patch: (value) => ({
        sourceControlWritingStyle: { mode: value as SourceControlWritingStyleMode },
      }),
    },
  },
  {
    id: "sourceControl.followPrTemplates",
    kind: "row",
    parent: "sourceControl.reviewsAndPullRequests",
    title: "Follow PR templates",
    about:
      "Structures PR descriptions using the repository's pull request template when one is available.",
    keywords: ["pull request template"],
    value: onOff((settings) => settings.sourceControlWritingStyle.followPrTemplates),
    edit: {
      lands: "computer",
      control: { kind: "switch" },
      leaves: ["sourceControlWritingStyle.followPrTemplates"],
      read: (settings) => settings.sourceControlWritingStyle.followPrTemplates,
      patch: (value) => ({ sourceControlWritingStyle: { followPrTemplates: value === true } }),
    },
  },
  {
    id: "sourceControl.writerModel",
    kind: "row",
    parent: "sourceControl.commitsAndBranches",
    title: "Source control writer model",
    about:
      "Optional model override for commit messages, PR titles and descriptions, and branch names. Off uses the writing model from Settings › Threads.",
    keywords: ["commit message", "model"],
    ...editableServerModel("sourceControlWriterModelSelection", {
      role: "sourceControl",
      noneLabel: "Off",
    }),
  },
  // Connections › Devices that can use this computer
  {
    id: "connections.connectDevice",
    kind: "row",
    parent: "connections.devices",
    title: "Connect a phone, tablet, or computer",
    about:
      "Get a code to type on the other device, or a QR code for a phone. Works from anywhere while this computer is on.",
    keywords: ["connect a device", "pair", "qr code", "relay"],
    widensAgents: true,
  },
  // Connections › Agents
  {
    id: "connections.agentAddress",
    kind: "row",
    parent: "connections.agents",
    title: "Address for agents",
    about: "The address outside agents use to reach this computer.",
    widensAgents: true,
  },
  {
    id: "connections.assistantAddress",
    kind: "row",
    parent: "connections.assistants",
    title: "Address for assistants",
    about:
      "The address to paste into an assistant as a custom connector (Claude has a connector in its directory).",
    widensAgents: true,
  },
  {
    id: "connections.addAssistant",
    kind: "row",
    parent: "connections.assistants",
    title: "Add an assistant",
    about:
      "Shows a code to type into an assistant's sign-in page, or makes a key for one that takes a key instead (Muse).",
    keywords: ["code", "key", "sign in", "connector"],
    widensAgents: true,
  },
  {
    id: "connections.connectAgent",
    kind: "row",
    parent: "connections.agents",
    title: "Connect an agent",
    about: "What to run so an agent like Claude Code or Codex connects to this computer.",
    keywords: ["claude code", "mcp", "setup"],
    widensAgents: true,
  },
  {
    id: "connections.threadlinesCommand",
    kind: "row",
    parent: "connections.agents",
    title: "Threadlines command",
    about:
      "Puts the threadlines command on your PATH, so an agent in a terminal can sign in with threadlines connect.",
    keywords: ["cli", "PATH", "install", "threadlines connect"],
    scope: "desktop",
    appliesWhen: "desktop",
    widensAgents: true,
  },
  // Connections › Connection options
  {
    id: "connections.sameNetwork",
    kind: "row",
    parent: "connections.options",
    title: "Same network",
    about:
      "Devices on your home or office network connect straight to this computer, which can be faster and doesn't use the relay. Turning it on or off restarts Threadlines.",
    keywords: ["lan", "wifi", "local network"],
    scope: "desktop",
    widensAgents: true,
  },
  {
    id: "connections.tailscale",
    kind: "row",
    parent: "connections.options",
    title: "Tailscale",
    about: "Lets devices on your Tailscale network reach this computer.",
    keywords: ["vpn", "remote"],
    appliesWhen: "desktop",
    widensAgents: true,
  },
  {
    id: "connections.oneTimeLink",
    kind: "row",
    parent: "connections.options",
    title: "One-time link for this network",
    about:
      "For devices that can reach this computer directly. The link works once and expires in 5 minutes.",
    keywords: ["link", "pairing link"],
    widensAgents: true,
  },
  // Devices › Simulators & emulators
  {
    id: "devices.enable",
    kind: "row",
    parent: "devices.simulators",
    title: "Use devices",
    about:
      "The Device tab shows the iOS Simulators and Android Emulators on this computer, and the device hub installs the first time the tab or an agent asks.",
    keywords: ["simulator", "emulator", "iOS", "Android", "device tab", "turn on"],
    ...editableServerSwitch("enableDevices"),
  },
  {
    id: "devices.agentAccess",
    kind: "row",
    parent: "devices.simulators",
    title: "Agents can use devices",
    about:
      "Agents get tools to open, see and tap devices here, in sessions started after you turn it on.",
    keywords: ["device_open", "agent-device", "simulator", "emulator", "agent tools"],
    value: onOff((settings) => settings.agentDeviceAccess),
    widensAgents: true,
  },
  // Computer & Chrome
  {
    id: "computer.enableWindows",
    kind: "row",
    parent: "computer.windows",
    title: "Inspect Windows apps",
    about: "Agents can read text and controls and take screenshots of app windows.",
    keywords: ["Windows", "inspection", "computer_snapshot", "screenshot"],
    value: onOff((s) => s.enableWindowsAppInspection),
    widensAgents: true,
  },
  {
    id: "computer.enableWindowsLaunch",
    kind: "row",
    parent: "computer.windows",
    title: "Launch Windows apps",
    about: "Agents can open verified, signed apps installed on this PC.",
    keywords: ["Windows", "launch", "open installed apps", "computer_app"],
    value: onOff((s) => s.enableWindowsAppLaunch),
    widensAgents: true,
  },
  {
    id: "computer.enableWindowsInteraction",
    kind: "row",
    parent: "computer.windows",
    title: "Interact with Windows apps",
    about: "Agents can click, type and scroll in one window without taking focus.",
    keywords: ["Windows", "interaction", "computer_click", "computer_type", "computer_scroll"],
    value: onOff((s) => s.enableWindowsAppInteraction),
    widensAgents: true,
  },
  {
    id: "computer.enableWindowsForeground",
    kind: "row",
    parent: "computer.windows",
    title: "Use mouse and keyboard in Windows apps",
    about: "Agents can bring a window forward and use your mouse and keyboard.",
    keywords: ["Windows", "foreground", "computer_press", "computer_drag", "computer_app"],
    value: onOff((s) => s.enableWindowsForegroundControl),
    widensAgents: true,
  },
  {
    id: "computer.enableMac",
    kind: "row",
    parent: "computer.mac",
    title: "Control Mac apps",
    about: "Agents can see and control Mac apps in new sessions.",
    keywords: ["computer use", "computer_click", "mac", "apps", "turn on"],
    value: onOff((settings) => settings.enableComputerUse),
    widensAgents: true,
  },
  // Computer & Chrome › Real Chrome
  {
    id: "computer.enableChrome",
    kind: "row",
    parent: "computer.chrome",
    title: "Control real Chrome",
    about: "Agents can use tabs in your everyday browser, including sites where you're signed in.",
    keywords: ["chrome_connect", "chrome", "brave", "edge", "tab", "turn on"],
    value: onOff((settings) => settings.enableChromeControl),
    widensAgents: true,
  },
  {
    id: "computer.windowsApprovals",
    kind: "row",
    parent: "computer.windows",
    title: "App approvals",
    about:
      "Always allow lets agents use the Windows controls you enable in any eligible app, including unsigned apps, without asking.",
    keywords: ["windows", "always allow", "ask", "approval", "prompts"],
    widensAgents: true,
  },
  {
    id: "computer.macApprovals",
    kind: "row",
    parent: "computer.mac",
    title: "App approvals",
    about:
      "Always allow lets agents use any eligible app without asking. Blocked apps stay blocked.",
    keywords: ["mac", "always allow", "ask", "approval", "prompts"],
    widensAgents: true,
  },
  {
    id: "computer.chromeApprovals",
    kind: "row",
    parent: "computer.chrome",
    title: "Chrome approvals",
    about:
      "Always allow lets agents use the active or only eligible tab, open new tabs and follow redirects without asking. Chrome still asks for remote debugging access once per connection.",
    keywords: ["chrome", "always allow", "ask", "approval", "prompts"],
    widensAgents: true,
  },
  // Computer & Chrome › App permissions
  {
    id: "computer.alwaysAllowed",
    kind: "row",
    parent: "computer.apps",
    title: "Always allowed",
    about:
      "Agents use these apps without asking. Choose Always allow on an app's request to add one.",
    keywords: ["always allow", "allow list", "approved apps", "bundle id"],
    widensAgents: true,
  },
  {
    id: "computer.blocked",
    kind: "row",
    parent: "computer.apps",
    title: "Blocked",
    about: "Agents can never use these apps.",
    keywords: ["block list", "deny", "blocked apps", "bundle id"],
  },
  // Fleet › Connection
  {
    id: "fleet.directConnection",
    kind: "row",
    parent: "fleet.connection",
    title: "Direct connection",
    about:
      "On the same network, this app can connect straight to the computer, without the relay's daily limit. The browser asks for permission first.",
    keywords: ["same network", "local network", "wifi", "lan", "relay limit"],
  },
  // Fleet › Software
  {
    id: "fleet.threadlines",
    kind: "row",
    parent: "fleet.software",
    title: "Threadlines",
    about: "Check the installed version and update Threadlines on this computer.",
  },
  // Fleet › This app
  {
    id: "fleet.removeFromApp",
    kind: "row",
    parent: "fleet.thisApp",
    title: "Remove from this app",
    about:
      "This app forgets its connection to the computer. Its threads stay there, and you can connect again with a new code.",
    keywords: ["forget", "disconnect"],
  },
] as const satisfies ReadonlyArray<AppPlaceSpec>;

// ----- the catalog -------------------------------------------------------------------

export const APP_PLACES = [...PAGES, ...SECTIONS, ...ROWS] as const;

export type AppPlace = (typeof APP_PLACES)[number];
export type PlaceId = AppPlace["id"];
/** A settings row's or section's id, for the `place` prop of SettingsRow and SettingsSection. */
export type SettingsPlaceId = Extract<AppPlace, { readonly kind: "row" | "section" }>["id"];

const PLACE_BY_ID: ReadonlyMap<string, AppPlaceSpec> = new Map(
  (APP_PLACES as ReadonlyArray<AppPlaceSpec>).map((place) => [place.id, place]),
);

export const isPlaceId = (value: string): value is PlaceId => PLACE_BY_ID.has(value);

/**
 * Ids places had before they moved, so what was saved under an old id still
 * finds its place: a settings-change card still waiting in a thread, a place
 * link in an agent's reply. Add one whenever a place is renamed or moved;
 * never take one out.
 */
const MOVED_PLACES: ReadonlyMap<string, PlaceId> = new Map([
  // November 2026: themes left General for their own Appearance page.
  ["general.appearance", "settings.appearance"],
  ["general.theme", "appearance.theme"],
  ["general.themeGlass", "appearance.glass"],
  ["general.themeMotion", "appearance.motion"],
  // November 2026: provider suggestion toggles moved from Threads to Providers.
  ["threads.claudeSuggestions", "providers.claudeSuggestions"],
  ["threads.codexSuggestions", "providers.codexSuggestions"],
  // December 2026: Settings rework. Diagnostics joined the menu, and Source
  // Control's writing settings joined Commits and writing.
  ["general.diagnostics", "settings.diagnostics"],
  ["sourceControl.textGeneration", "sourceControl.commitsAndBranches"],
]);

/** The place an id names now, following moves; null for an id this build doesn't know. */
export function currentPlaceId(value: string): PlaceId | null {
  const id = value.trim();
  return isPlaceId(id) ? id : (MOVED_PLACES.get(id) ?? null);
}

/** A place by id; every PlaceId has one. */
export function placeById(id: PlaceId): AppPlaceSpec {
  return PLACE_BY_ID.get(id)!;
}

/** The place and the ones holding it, outermost first (page, section, row). */
export function placeChain(id: PlaceId): ReadonlyArray<AppPlaceSpec> {
  const chain: AppPlaceSpec[] = [];
  let current: AppPlaceSpec | undefined = PLACE_BY_ID.get(id);
  while (current !== undefined) {
    chain.unshift(current);
    current = current.parent === undefined ? undefined : PLACE_BY_ID.get(current.parent);
  }
  return chain;
}

/** The page a place is on. */
export function placePage(id: PlaceId): AppPlaceSpec {
  return placeChain(id)[0]!;
}

/** Whether a page sits in Settings (as opposed to the left bar). */
const isSettingsPage = (page: AppPlaceSpec) => page.route?.to.startsWith("/settings/") === true;

/**
 * Where a place is, as the user reads it on screen:
 * "Settings › Agent abilities › What agents may do › Agents can start threads", "Fleet › Works with other computers".
 */
export function placePathLabel(id: PlaceId): string {
  const chain = placeChain(id);
  const titles = chain.map((place) => place.title);
  return (isSettingsPage(chain[0]!) ? ["Settings", ...titles] : titles).join(" › ");
}

/** The route that shows a place: its page's, with any reveal params of the place or its section. */
export function placeRoute(id: PlaceId): AppPlaceRoute {
  const chain = placeChain(id);
  const page = chain[0]!;
  const search = Object.assign({}, ...chain.map((place) => place.route?.search ?? {})) as Record<
    string,
    string
  >;
  return {
    to: page.route?.to ?? "/",
    ...(Object.keys(search).length > 0 ? { search } : {}),
  };
}

/** The link scheme for places in chat markdown (the desktop app owns `threadlines://`). */
export { PLACE_HREF_SCHEME };

export const placeHref = (id: PlaceId): string => `${PLACE_HREF_SCHEME}${id}`;

/** The place a `threadlines-place:` href names, or null (another scheme, or an id this build doesn't know). */
export function placeIdFromHref(href: string): PlaceId | null {
  if (!href.startsWith(PLACE_HREF_SCHEME)) return null;
  return currentPlaceId(href.slice(PLACE_HREF_SCHEME.length));
}

/** The markdown link an agent puts in its reply: the place's path, opening the place. */
export const placeMarkdownLink = (id: PlaceId): string =>
  `[${placePathLabel(id)}](${placeHref(id)})`;
