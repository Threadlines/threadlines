import type { IconName } from "./icons";

/**
 * Threadlines compared with another app, one page each at /compare/<slug>. Claims about the
 * other app come from its own site and docs on `checkedOn`, listed in `sources`; re-check them
 * and bump the date before editing a row. Rows about Threadlines follow the stable app, like
 * lib/agents.ts. Keep cells to a few words: the marks carry the answer.
 */
export type ComparisonMark = "yes" | "partial" | "no";

export interface ComparisonCell {
  mark?: ComparisonMark;
  text: string;
}

export interface ComparisonRow {
  icon: IconName;
  label: string;
  /** Optional section subheading grouping consecutive rows in the comparison table. */
  group?: string;
  threadlines: ComparisonCell;
  other: ComparisonCell;
}

export interface ComparisonRowGroup {
  label?: string;
  rows: readonly ComparisonRow[];
}

export interface ComparisonScreenshot {
  src: string;
  alt: string;
  caption: string;
  width?: number;
  height?: number;
}

/**
 * News about the other app that changes whether people can keep using it (an acquisition, a
 * shutdown), told in its maker's own dates and linked to its own announcement.
 */
export interface ComparisonStatus {
  heading: string;
  /** Two or three plain sentences. */
  text: string;
  /** Short date labels, like "Nov 13" or "Early 2027", with what happens then. */
  timeline: { date: string; text: string }[];
  /** A few words for the /compare grid, like "Joining Meta". */
  label: string;
  announcement: { label: string; url: string };
}

/**
 * How to move from the other app, every step checked against both apps. Step and list text may
 * wrap code (a file name, a variable) in backticks; the page sets it in mono.
 */
export interface ComparisonSwitching {
  heading: string;
  steps: { title: string; text: string }[];
  leftBehindHeading: string;
  leftBehind: string[];
}

/** Another app with its own comparison page. Its facts here must match that page. */
export interface ComparisonAlternative {
  slug: string;
  pickIf: string;
  runsOn: string;
  price: string;
}

export interface Comparison {
  slug: string;
  name: string;
  maker: string;
  title: string;
  description: string;
  headline: string;
  intro: string;
  /** The other app's version when checked, shown beside Threadlines' latest stable version. */
  otherVersion?: string;
  /** One line for the /compare grid. */
  summary: string;
  status?: ComparisonStatus;
  screenshot?: ComparisonScreenshot;
  rows: ComparisonRow[];
  pickThreadlines: string[];
  pickOther: string[];
  /** Puts the two "pick" lists right under the header, above the table. */
  picksFirst?: boolean;
  /** Other apps to consider, each with its own page here. */
  alternatives?: ComparisonAlternative[];
  switching?: ComparisonSwitching;
  faq: { question: string; answer: string }[];
  /** The day the facts about the other app were last checked, as YYYY-MM-DD. */
  checkedOn: string;
  sources: { label: string; url: string }[];
}

export function comparisonPath(comparison: Pick<Comparison, "slug">): string {
  return `/compare/${comparison.slug}`;
}

/**
 * Splits a comparison's rows into consecutive groups by their optional `group` label.
 * Ungrouped comparisons come back as a single group with no label.
 */
export function groupComparisonRows(rows: readonly ComparisonRow[]): readonly ComparisonRowGroup[] {
  const groups: { label?: string; rows: ComparisonRow[] }[] = [];
  for (const row of rows) {
    const current = groups.at(-1);
    if (current && current.label === row.group) {
      current.rows.push(row);
    } else {
      groups.push({ ...(row.group !== undefined ? { label: row.group } : {}), rows: [row] });
    }
  }
  return groups;
}

const THREADLINES_AGENTS: ComparisonCell = {
  text: "Codex, Claude Code and six more, plus community agents",
};

const THREADLINES_DESKTOP: ComparisonCell = { mark: "yes", text: "macOS, Windows, Linux" };

const THREADLINES_PHONE: ComparisonCell = {
  mark: "yes",
  text: "Home Screen web app with alerts",
};

/** Fleet: linked computers, and agents that start threads on them. */
const THREADLINES_COMPUTERS: ComparisonCell = {
  mark: "yes",
  text: "Yes, where the project is set up",
};

const THREADLINES_TASKS: ComparisonCell = {
  mark: "yes",
  text: "Schedules, GitHub issues, webhooks",
};

/** Outside agents: approved terminal agents and the threadlines command. */
const THREADLINES_TERMINAL_AGENTS: ComparisonCell = {
  mark: "yes",
  text: "Claude Code, Codex, Gemini CLI, Cursor, scripts",
};

export const COMPARISONS: readonly Comparison[] = [
  {
    slug: "conductor",
    name: "Conductor",
    maker: "Meta",
    title: "Conductor alternative: Threadlines vs Conductor",
    description:
      "Comparing Conductor alternatives? Threadlines is a free, MIT-licensed desktop app for Mac, Windows and Linux that puts Claude Code and Codex in one room.",
    headline: "A Conductor alternative for Mac, Windows and Linux",
    summary:
      "Conductor runs on Mac and offers shared cloud workspaces. Threadlines is open source and lets multiple agents share one chat on Mac, Windows and Linux.",
    intro:
      "Conductor is a closed-source Mac app for coding agents, now part of Meta. Threadlines is a free, MIT-licensed alternative for Mac, Windows and Linux that puts Claude Code and Codex in one room without a Threadlines account.",
    otherVersion: "0.105.0",
    status: {
      heading: "Conductor joined Meta and kept going",
      text: "You can download Conductor for Mac again. The team reversed its shutdown plans and continues to ship updates at Meta.",
      timeline: [
        {
          date: "Nov 4",
          text: "Conductor announced the Meta deal and plans to wind down. It paused downloads.",
        },
        { date: "Nov 13", text: "The team called off the shutdown in the 0.94.2 release notes." },
      ],
      label: "Part of Meta",
      announcement: {
        label: "Read Conductor's announcement",
        url: "https://www.conductor.build/announcement",
      },
    },
    rows: [
      {
        group: "Where they differ most",
        icon: "monitor",
        label: "Desktop app",
        threadlines: THREADLINES_DESKTOP,
        other: { mark: "partial", text: "macOS only" },
      },
      {
        group: "Where they differ most",
        icon: "code",
        label: "Open source",
        threadlines: { mark: "yes", text: "MIT license" },
        other: { mark: "no", text: "Closed source, part of Meta" },
      },
      {
        group: "Where they differ most",
        icon: "message",
        label: "Multi-agent rooms",
        threadlines: { mark: "yes", text: "Agents share one chat and can review in parallel" },
        other: {
          mark: "no",
          text: "One agent per tab. Local agents can start and manage other chats.",
        },
      },
      {
        group: "Where they differ most",
        icon: "computers",
        label: "Your computers",
        threadlines: {
          mark: "yes",
          text: "Fleet links your Macs, Windows PCs and Linux machines without an account",
        },
        other: {
          mark: "partial",
          text: "Experimental Remote Control from an iPhone while your Mac is awake",
        },
      },
      {
        group: "Where they differ most",
        icon: "cloud",
        label: "Hosted workspaces",
        threadlines: { mark: "no", text: "Work runs on your computers" },
        other: {
          mark: "yes",
          text: "GitHub repos only. Conductor stores cloud chats on its servers.",
        },
      },
      {
        group: "Where they differ most",
        icon: "accounts",
        label: "Team access",
        threadlines: { mark: "no", text: "Personal workspaces" },
        other: { mark: "yes", text: "Shared cloud workspaces and Slack" },
      },
      {
        group: "Where they differ most",
        icon: "branch",
        label: "Version control",
        threadlines: {
          mark: "yes",
          text: "Git and Jujutsu, including standalone and colocated jj repos",
        },
        other: { mark: "partial", text: "Git only" },
      },
      {
        group: "Agents and workflow",
        icon: "agents",
        label: "Coding agents",
        threadlines: {
          text: "Claude Code, Codex, OpenCode, Muse Code, Antigravity, Grok Build, fx, Pi and community ACP agents",
        },
        other: { text: "Claude Code, Codex, OpenCode, Muse Code, Antigravity and Cursor" },
      },
      {
        group: "Agents and workflow",
        icon: "dollar",
        label: "Cost",
        threadlines: { text: "Free app. Use your provider plans or keys." },
        other: {
          text: "Free app. Use your plans or keys. Muse Ember 1.1 is free in local workspaces.",
        },
      },
      {
        group: "Agents and workflow",
        icon: "gauge",
        label: "Usage limits",
        threadlines: {
          text: "Usage meters, Continue at reset and automatic account switching",
        },
        other: { text: "Spend and context meters, automatic resume for Claude Code and Codex" },
      },
      {
        group: "Agents and workflow",
        icon: "clock",
        label: "Scheduled tasks",
        threadlines: { text: "Schedules, GitHub issues and webhooks on your computers" },
        other: { text: "Cloud routines on a schedule or via GitHub and webhooks" },
      },
      {
        group: "Agents and workflow",
        icon: "globe",
        label: "Desktop and Chrome control",
        threadlines: {
          mark: "yes",
          text: "Approved Mac and Windows apps and Chrome 144+ tabs without an extension",
        },
        other: { mark: "no", text: "Built-in previews and Spotlight testing" },
      },
      {
        group: "Agents and workflow",
        icon: "device",
        label: "Mobile testing",
        threadlines: {
          mark: "yes",
          text: "iOS Simulator and Android Emulator with markup, logs and visual diffs",
        },
        other: { mark: "partial", text: "iOS Simulator previews" },
      },
      {
        group: "Agents and workflow",
        icon: "image",
        label: "HTML in chat",
        threadlines: {
          text: "Sandboxed pages by default. Claude can publish to claude.ai if you enable it.",
        },
        other: { text: "Artifacts with shareable links and comments on elements" },
      },
      {
        group: "Agents and workflow",
        icon: "sliders",
        label: "Themes",
        threadlines: {
          text: "Live art, VS Code imports and Showcase themes that sync to your phone",
        },
        other: { text: "Presets, custom palettes and themes agents can edit" },
      },
      {
        group: "Agents and workflow",
        icon: "phone",
        label: "Phone access",
        threadlines: { text: "Home Screen web app with push alerts" },
        other: { text: "Native iPhone app with iPhone Duo support" },
      },
      {
        group: "Repositories and review",
        icon: "folder",
        label: "Git worktrees",
        threadlines: { text: "One per thread" },
        other: { text: "One per workspace" },
      },
      {
        group: "Repositories and review",
        icon: "fork",
        label: "Multiple repos in one workspace",
        threadlines: { mark: "no", text: "One repo per project" },
        other: { mark: "yes", text: "Multiple repos in local workspaces" },
      },
      {
        group: "Repositories and review",
        icon: "terminal",
        label: "Worktree setup",
        threadlines: { text: "Project actions and .worktreeinclude" },
        other: { text: "Shared scripts, Files to copy and .worktreeinclude" },
      },
      {
        group: "Repositories and review",
        icon: "pullRequest",
        label: "Pull requests",
        threadlines: {
          mark: "yes",
          text: "GitHub including Enterprise Server, GitLab, Bitbucket Cloud, Azure DevOps, Gitea, Forgejo and Codeberg",
        },
        other: {
          mark: "partial",
          text: "GitHub with stacks and Graphite. Other Git repos work locally.",
        },
      },
      {
        group: "Repositories and review",
        icon: "issue",
        label: "Issue trackers",
        threadlines: {
          text: "GitHub, GitLab, Azure Boards, Jira Cloud, Gitea, Forgejo and Codeberg",
        },
        other: { text: "GitHub and Linear" },
      },
      {
        group: "Repositories and review",
        icon: "eye",
        label: "Edit in the diff",
        threadlines: {
          mark: "no",
          text: "Comment on pull requests or ask an agent to make changes",
        },
        other: { mark: "yes", text: "Edit code and leave comments directly in the diff" },
      },
    ],
    pickThreadlines: [
      "You work on Windows or Linux, or want an app you can modify under the MIT license.",
      "You want Claude Code and Codex to share context in one room.",
      "You use Pi, fx or a community ACP agent.",
      "You use Jujutsu or review pull requests outside GitHub.",
      "You want agents to test a Mac app or use your open Chrome tabs with permission.",
      "You want to move a room and its child threads between your computers with Fleet.",
    ],
    pickOther: [
      "You want a hosted workspace your team can share.",
      "You start work in Linear and use GitHub stacks or Graphite.",
      "You edit code directly in the diff or work across several repos in one workspace.",
      "You publish HTML Artifacts so others can comment on individual elements.",
      "You want to use Muse Ember 1.1 for free in local workspaces without a Meta plan or API key.",
      "You prefer a native iPhone app.",
    ],
    switching: {
      heading: "Coming from Conductor",
      steps: [
        {
          title: "Move cloud work to your Mac",
          text: "For each cloud workspace you need, right-click it in Conductor and choose Transfer to local. For a copy of your chats, open Account in Settings and choose Export data.",
        },
        {
          title: "Open your repo",
          text: "In Threadlines, click Add project in the sidebar and select your repo's main folder. Don't archive or delete the workspace in Conductor while you use its worktree.",
        },
        {
          title: "Pick up your worktrees",
          text: "Under the message box, select your Conductor worktrees and add them as threads. Threadlines keeps your uncommitted changes. Nothing runs until you send a message.",
        },
        {
          title: "Reuse your setup",
          text: "Click Add action in the top bar, paste your setup command and enable Run automatically on worktree creation. Replace `$CONDUCTOR_ROOT_PATH` with `$THREADLINES_PROJECT_ROOT`.",
        },
        {
          title: "Check which files carry over",
          text: "Keep `.worktreeinclude` at the repo root. If you used Conductor's Files to copy setting, put those patterns in the file. Threadlines copies matching ignored files into new thread worktrees and skips pull request checkouts.",
        },
        {
          title: "Connect your agents",
          text: "Open Providers in Settings. Threadlines can reuse local Claude Code and Codex CLI sign-ins. If you only signed in through Conductor, sign in again when prompted. Antigravity and Grok Build use separate sign-ins for each app.",
        },
      ],
      leftBehindHeading: "What stays in Conductor",
      leftBehind: [
        "Threadlines opens your code and branches. It doesn't import chat history or workspace lists.",
        "Shared cloud sessions, published Artifacts and their comments stay in Conductor.",
        "Threadlines has no built-in support for Linear, GitHub stacks or Graphite.",
      ],
    },
    faq: [
      {
        question: "Is Conductor shutting down after joining Meta?",
        answer:
          "No. Conductor announced plans to wind down on November 4, 2026, then reversed that decision on November 13. Mac downloads are open again.",
      },
      {
        question: "Is there a free Conductor alternative for Windows or Linux?",
        answer:
          "Yes. Threadlines offers a Windows installer, a Linux AppImage and a Mac app under the MIT license. Conductor's desktop app runs only on macOS. Both apps are free, but your model provider may charge for usage.",
      },
      {
        question: "Can Claude Code and Codex share one chat?",
        answer:
          "In Threadlines, invite both agents into one room. They can read the same conversation, answer side questions and review changes in parallel. In Conductor, each agent has a separate chat tab. Local agents can create and manage other chats and workspaces.",
      },
      {
        question: "Which agents can I keep if I switch?",
        answer:
          "Both apps run Claude Code, Codex, OpenCode, Muse Code and Antigravity. Conductor also offers Cursor with a Cursor API key and free access to Muse Ember 1.1 in local workspaces. Threadlines also runs Grok Build, fx, Pi and community ACP agents.",
      },
      {
        question: "Can I keep my Conductor workspaces?",
        answer:
          "Yes. Transfer cloud workspaces to your Mac first. In Threadlines, open the workspace picker and look under Existing worktree. Your files and uncommitted changes stay in place. Your chats stay in Conductor.",
      },
      {
        question: "How does Threadlines compare to other Conductor competitors and alternatives?",
        answer:
          "Most Conductor competitors run one agent per workspace or focus on a single platform. Threadlines is MIT-licensed, runs on Mac, Windows and Linux, puts multiple agents in one room to debug and review together, supports Jujutsu and seven Git hosts, and links your own machines without an account.",
      },
      {
        question: "Can I work from my phone while my laptop is asleep?",
        answer:
          "Conductor Cloud can run work while your Mac sleeps. Its experimental Remote Control feature needs an awake Mac and a Conductor account on both devices. Threadlines needs an online computer running the app. You can reach another computer through Fleet without a Threadlines account. Cloud assistants like Grok Bot and Muse can also start threads on computers you approve.",
      },
    ],
    checkedOn: "2026-12-16",
    sources: [
      { label: "Conductor's announcement", url: "https://www.conductor.build/announcement" },
      { label: "docs", url: "https://www.conductor.build/llms-full.txt" },
      { label: "changelog", url: "https://www.conductor.build/changelog" },
      {
        label: "0.105.0 release notes",
        url: "https://www.conductor.build/changelog/0.105.0-gpt-6-3-astra",
      },
      {
        label: "0.104.0 release notes",
        url: "https://www.conductor.build/changelog/0.104.0-free-muse-ember-1-1-through-conductor",
      },
      {
        label: "0.103.0 release notes",
        url: "https://www.conductor.build/changelog/0.103.0-antigravity-in-conductor",
      },
      {
        label: "0.100.0 release notes",
        url: "https://www.conductor.build/changelog/0.100.0-artifact-publishing-and-commenting",
      },
      {
        label: "0.94.2 release notes",
        url: "https://www.conductor.build/changelog/0.94.2-conductor-is-back",
      },
      {
        label: "0.93.0 release notes",
        url: "https://www.conductor.build/changelog/0.93.0-conductor-is-joining-meta",
      },
    ],
  },
  {
    slug: "jules",
    name: "Jules",
    maker: "Google",
    title: "Google Jules alternative: Threadlines vs Jules",
    description:
      "Google set December 31, 2026 as the last day for Jules. Threadlines is a free, MIT desktop app that runs Antigravity's Gemini agent, Claude Code and Codex locally.",
    headline: "A Google Jules alternative that runs on your computer",
    summary:
      "Google's cloud coding agent, read-only after Nov 11, 2026, with Dec 31, 2026 as its last day. Threadlines runs Antigravity's Gemini agent, Claude Code and Codex on your computers.",
    intro:
      "Google launched Jules as a cloud coding agent for GitHub repos. It went read-only after November 11, 2026, and Google set December 31, 2026 as its last day. Threadlines runs agents on your own computers instead, including Google Antigravity's Gemini agent alongside Claude Code and Codex, free and MIT-licensed.",
    status: {
      heading: "Google set December 31, 2026 as the last day for Jules",
      text: "On October 29, 2026, Google said it would wind down Jules to bring its coding agents together, and pointed to Google Antigravity. Jules went read-only after November 11, giving people until the end of 2026 to export their settings, setup scripts, memories and sessions.",
      timeline: [
        { date: "Nov 11", text: "Last day to finish sessions. Jules became read-only after that." },
        { date: "Dec 31", text: "Last day for Jules, and for exporting your data." },
      ],
      label: "Last day Dec 31, 2026",
      announcement: {
        label: "Read Google's notice",
        url: "https://jules.google/docs/changelog/2026-10-29/",
      },
    },
    rows: [
      {
        group: "Where they differ most",
        icon: "download",
        label: "Availability",
        threadlines: {
          mark: "yes",
          text: "Free MIT desktop app (macOS, Windows, Linux x64 AppImage)",
        },
        other: { mark: "no", text: "Read-only after Nov 11, 2026; last day Dec 31, 2026" },
      },
      {
        group: "Where they differ most",
        icon: "cloud",
        label: "Where agents run",
        threadlines: {
          mark: "no",
          text: "Local-first on your computers; Fleet links your Macs, Windows PCs and Linux machines (no hosted cloud VMs)",
        },
        other: {
          mark: "yes",
          text: "Ran in Google-managed cloud VMs while your laptop was off (until Nov 11, 2026)",
        },
      },
      {
        group: "Where they differ most",
        icon: "agents",
        label: "Models and coding agents",
        threadlines: {
          mark: "yes",
          text: "Google Antigravity (Gemini models), Claude Code, Codex, OpenCode, Muse Code, Grok Build, fx, Pi and community ACP agents",
        },
        other: {
          mark: "partial",
          text: "Jules on Gemini models only (Gemini 3 Flash and Gemini 3.1 Pro)",
        },
      },
      {
        group: "Where they differ most",
        icon: "message",
        label: "Multi-agent rooms and reviews",
        threadlines: {
          mark: "yes",
          text: "Invite Antigravity, Claude Code, Codex and other providers into one room; Claude and Codex answer side questions, and supported providers run fresh parallel diff reviews",
        },
        other: {
          mark: "partial",
          text: "Single Jules agent checked by its built-in Critic and Planning Critic",
        },
      },
      {
        group: "Where they differ most",
        icon: "code",
        label: "License and price",
        threadlines: {
          text: "Free, MIT-licensed open source; uses your own Google, Claude, ChatGPT or API plans with no Threadlines account",
        },
        other: {
          text: "Closed source; had a free tier with higher limits on Google AI Pro and Ultra",
        },
      },
      {
        group: "Where they differ most",
        icon: "branch",
        label: "Repositories and version control",
        threadlines: {
          mark: "yes",
          text: "Any local Git or Jujutsu (jj) repo across GitHub, GitLab, Bitbucket Cloud, Azure DevOps, Gitea, Forgejo and Codeberg",
        },
        other: {
          mark: "partial",
          text: "GitHub repos (plus repoless tasks in the web app and REST API)",
        },
      },
      {
        group: "Automation, remote and testing",
        icon: "clock",
        label: "Scheduled and event tasks",
        threadlines: {
          mark: "yes",
          text: "Local schedules (1 catch-up if missed within 7 days), GitHub issues, webhooks and cloud assistants, free with no account",
        },
        other: {
          mark: "yes",
          text: "Cloud schedules, proactive suggested tasks, labeled GitHub issues and Render auto-fixes (ended Nov 11, 2026)",
        },
      },
      {
        group: "Automation, remote and testing",
        icon: "pullRequest",
        label: "Pull requests and CI fixes",
        threadlines: {
          mark: "yes",
          text: "Beside the thread across 7 Git hosts, with fix switches for failing checks and review comments, plus auto-merge on GitHub, GitLab and Azure DevOps",
        },
        other: {
          mark: "yes",
          text: "Opened GitHub PRs, acted on PR feedback and auto-fixed CI failures (until Nov 11, 2026)",
        },
      },
      {
        group: "Automation, remote and testing",
        icon: "issue",
        label: "Issue trackers",
        threadlines: {
          mark: "yes",
          text: "Built-in issue inbox for GitHub, GitLab, Jira Cloud, Azure Boards, Gitea, Forgejo and Codeberg",
        },
        other: {
          mark: "partial",
          text: "Native GitHub issue triggers (plus Linear and other tools via MCP)",
        },
      },
      {
        group: "Automation, remote and testing",
        icon: "globe",
        label: "Browser, desktop and mobile testing",
        threadlines: {
          mark: "yes",
          text: "Built-in browser with inline video clips across all platforms, built-in real Chrome 144+ tab control (no extension) and native app control on macOS and Windows, plus live iOS Simulator and Android Emulator",
        },
        other: {
          mark: "partial",
          text: "Tested web apps inside cloud VMs and rendered visual diffs (until Nov 11, 2026)",
        },
      },
      {
        group: "Automation, remote and testing",
        icon: "phone",
        label: "Phone access and alerts",
        threadlines: {
          mark: "yes",
          text: "Free Home Screen web app on iOS and Android with E2E encrypted push alerts and no Threadlines account",
        },
        other: {
          mark: "partial",
          text: "Web app with browser notifications and Jules Tools CLI (no native mobile app)",
        },
      },
      {
        group: "Automation, remote and testing",
        icon: "computers",
        label: "Your other computers",
        threadlines: {
          mark: "yes",
          text: "Fleet links Macs, Windows PCs and Linux over relay, LAN or SSH, and moves rooms and child families across computers (wait or stop if busy)",
        },
        other: {
          mark: "partial",
          text: "Reached from any browser or CLI via Google's cloud; no local machine linking",
        },
      },
      {
        group: "Workspace, setup and config",
        icon: "sliders",
        label: "Setup scripts and environments",
        threadlines: {
          mark: "yes",
          text: "Per-project setup and run actions in each new worktree, plus .worktreeinclude with .gitignore syntax",
        },
        other: {
          mark: "yes",
          text: "Per-repo Ubuntu cloud VM setup scripts, snapshots and environment variables (scripts and env vars exportable until Dec 31, 2026)",
        },
      },
      {
        group: "Workspace, setup and config",
        icon: "plan",
        label: "Plans, memories and MCP",
        threadlines: {
          mark: "yes",
          text: "Interactive plans, AGENTS.md and CLAUDE.md instructions, Project Notes, MCP servers and provider plugin catalogs",
        },
        other: {
          mark: "yes",
          text: "Interactive plans, AGENTS.md, Jules memories and MCP support (sessions and memories exportable until Dec 31, 2026)",
        },
      },
      {
        group: "Workspace, setup and config",
        icon: "undo",
        label: "Undo in a shared folder",
        threadlines: {
          mark: "yes",
          text: "Undoes only that thread's changes, even when several threads share one folder",
        },
        other: {
          mark: "partial",
          text: "Isolated one-task cloud VMs with stacked diffs and downloadable patches",
        },
      },
      {
        group: "Workspace, setup and config",
        icon: "terminal",
        label: "CLI and API",
        threadlines: {
          mark: "yes",
          text: "Built-in terminal plus threadlines CLI and MCP server so terminal agents can start and manage threads",
        },
        other: {
          mark: "yes",
          text: "Jules Tools CLI (@google/jules) and REST API (read-only until Dec 31, 2026)",
        },
      },
    ],
    pickThreadlines: [
      "You want to keep running Google's Gemini models through Antigravity alongside Claude Code, Codex and five other coding agents in one app.",
      "You want an active, free, MIT-licensed desktop app for macOS, Windows and Linux that won't disappear when a hosted cloud service winds down.",
      "You want multi-agent rooms, Jujutsu (jj), seven Git hosts and seven issue trackers instead of GitHub-only cloud VMs.",
      "You want agents to run against your real local toolchain, live mobile simulators, or an always-on home or office machine linked via Fleet.",
    ],
    pickOther: [
      "It's before December 31, 2026, the last day for Jules, and you need to export your past sessions, setup scripts, environment variables and memories.",
    ],
    switching: {
      heading: "Coming from Jules",
      steps: [
        {
          title: "Export your Jules data before December 31, 2026",
          text: "If that date has passed, start with the next step: your code, branches and pull requests are still on GitHub. Otherwise, install Jules Tools (`npm install -g @google/jules`), run `jules login`, confirm your GitHub account is connected if you had linked repos, and start a CLI agent (such as Antigravity CLI) from your home directory, never inside a Git repo. Google's export script writes `./jules-export` containing settings, setup scripts, scheduled tasks, memories, sessions and `env-variables.json`. Check for any reported export errors before December 31, 2026, keep `./jules-export` private and out of Git, and rotate any secrets you don't want saved on disk.",
        },
        {
          title: "Clone your repos and add them to Threadlines",
          text: "Your code, branches and pull requests already live on GitHub. Clone each repo locally, click Add project at the top of the Threadlines sidebar and pick its folder. Threadlines works with Git and Jujutsu (`.jj`) repos across seven Git hosts.",
        },
        {
          title: "Adapt setup scripts and environment variables",
          text: "Jules scripts targeted Ubuntu VMs, while Threadlines runs project actions in POSIX shells on macOS and Linux and PowerShell on Windows. Click Add action in the top bar, adapt your exported setup script and test it locally before turning on Run automatically on worktree creation. Put exported secrets in a gitignored `.env` file, add `/.env` to `.worktreeinclude` for non-PR worktrees (PR worktrees skip secret copies), and load variables explicitly in scripts or your app.",
        },
        {
          title: "Move memories and recreate scheduled tasks",
          text: "Copy the parts of your exported Jules memories you want agents to follow into `AGENTS.md` or `CLAUDE.md`, or edit them under Settings › Agent Instructions. Recreate recurring jobs on the Scheduled page; tasks missed within 7 days get one catch-up run when your computer comes back online.",
        },
        {
          title: "Install Antigravity and add a second agent",
          text: "Open Settings › Providers and install Antigravity (Google's Antigravity CLI, run in ACP mode; no Antigravity IDE required) to keep using Gemini models with your Google account, Gemini Enterprise, an API key or Vertex AI. Add Claude Code, Codex or another provider whenever you want a second opinion in the same room.",
        },
      ],
      leftBehindHeading: "What stays in Jules",
      leftBehind: [
        "Past Jules sessions, plans, patches and activity logs. Google set December 31, 2026 as the last day to save a local copy with its export prompt.",
        "Jules memories and proactive suggested-task history. Copy durable project rules into `AGENTS.md`, `CLAUDE.md` or Settings › Agent Instructions.",
        "Google-managed cloud VMs, VM snapshots, Jules MCP connections and the Jules REST API. In Threadlines, agents run on your own computers (or an always-on machine you link with Fleet).",
      ],
    },
    faq: [
      {
        question: "When does Google Jules shut down?",
        answer:
          "December 31, 2026. Google announced it on October 29, 2026 and gave people until November 11, 2026 to finish their sessions. Jules went read-only after that, so people could export their history and configuration before the last day.",
      },
      {
        question: "How do I export my Google Jules data before December 31, 2026?",
        answer:
          "Install Jules Tools with npm install -g @google/jules, run jules login, verify your GitHub connection if you linked repos, and run the export prompt from Google's turndown notice in a CLI coding agent started from your home directory (never inside a Git repo). It writes ./jules-export with your settings, setup scripts, env-variables.json, scheduled tasks, memories and session logs. Check for reported errors before December 31, 2026 and keep that folder private.",
      },
      {
        question: "Can Threadlines run Gemini models without installing the Antigravity IDE?",
        answer:
          "Yes. Threadlines installs Google's Antigravity CLI (agy, run in ACP mode) directly from Settings › Providers without installing the Antigravity IDE. You sign in with a Google account, Gemini Enterprise, a Gemini API key or Vertex AI, and you can also use Claude Code, Codex and five other providers in the same app.",
      },
      {
        question: "Does Threadlines work while my computer is off like Jules did?",
        answer:
          "No. Agents in Threadlines run on your own computers, so at least one computer running Threadlines needs to be awake and online. You can link an always-on Mac mini, Windows PC or Linux server through Fleet without an account, and any scheduled task missed in the last 7 days gets one catch-up run when your machine returns.",
      },
      {
        question: "What carries over when I migrate from Jules to Threadlines?",
        answer:
          "Your GitHub repositories, branches, pull requests and AGENTS.md files carry over immediately. Exported Ubuntu setup scripts can be adapted into Threadlines project actions (PowerShell on Windows, POSIX shells on macOS and Linux) and tested locally before turning on Run automatically on worktree creation, exported secrets go into gitignored .env files (copied into non-PR worktrees via .worktreeinclude and loaded by your app or script), and exported memories move into AGENTS.md, CLAUDE.md or Settings › Agent Instructions.",
      },
      {
        question: "What are the best Google Jules alternatives after the shutdown?",
        answer:
          "Google notes that its learnings from Jules are shaping products including Google Antigravity. If you specifically want hosted cloud VMs that run while your laptop is closed, look at Claude Code cloud sessions, Codex Cloud or Paradev Cloud Workspaces. If you want a free, MIT-licensed desktop workspace that runs Antigravity's Gemini agent alongside Claude Code and Codex across macOS, Windows and Linux, Threadlines runs the workspace, tools and agent processes on your own computers (hosted models still receive the prompts and code you send them).",
      },
    ],
    checkedOn: "2026-12-16",
    sources: [
      { label: "Google's turndown notice", url: "https://jules.google/docs/changelog/2026-10-29/" },
      { label: "Jules changelog", url: "https://jules.google/docs/changelog/" },
      { label: "Jules docs", url: "https://jules.google/docs/" },
      { label: "environment setup", url: "https://jules.google/docs/environment/" },
      { label: "Jules FAQ", url: "https://jules.google/docs/faq/" },
      { label: "limits and plans", url: "https://jules.google/docs/usage-limits/" },
      { label: "scheduled tasks", url: "https://jules.google/docs/scheduled-tasks/" },
      { label: "repoless tasks", url: "https://jules.google/docs/changelog/2025-11-20/" },
      { label: "MCP support", url: "https://jules.google/docs/changelog/2026-02-02/" },
      { label: "GitHub issues", url: "https://jules.google/docs/changelog/2025-06-26/" },
      { label: "CI fixes", url: "https://jules.google/docs/changelog/2026-02-19/" },
    ],
  },
  {
    slug: "t3-code",
    name: "T3 Code",
    maker: "T3 Tools",
    title: "T3 Code alternative: Threadlines vs T3 Code",
    description:
      "Threadlines forked from T3 Code. Compare both free, MIT apps on multi-agent rooms, Mac and Windows app control, Chrome control, Jujutsu, and phone apps.",
    headline: "A T3 Code alternative with rooms, Jujutsu, and desktop control",
    summary:
      "The open-source app Threadlines began from. Threadlines adds multi-agent rooms, Mac and Windows app control, Chrome control, Jujutsu, and zero-account Fleet; T3 Code adds native phone apps and Linear.",
    intro:
      "Threadlines began as a fork of T3 Code, and both are free, MIT-licensed apps for the agents you pay for. Threadlines adds multi-agent rooms, Mac and Windows app control, Chrome control, Jujutsu, and zero-account Fleet. T3 Code goes further on native phone apps, Linear, and multi-repo projects.",
    otherVersion: "0.1.18",
    rows: [
      {
        group: "Where they differ most",
        icon: "message",
        label: "Several agents in one thread",
        threadlines: { mark: "yes", text: "Rooms, side questions, parallel reviews, lead chats" },
        other: { mark: "no", text: "Delegated child threads and separate side chats" },
      },
      {
        group: "Where they differ most",
        icon: "monitor",
        label: "Desktop app and Chrome control",
        threadlines: {
          mark: "yes",
          text: "Approved Mac and Windows apps and real Chrome tabs, no extension",
        },
        other: {
          mark: "partial",
          text: "Window SnapShots, built-in browser, Claude in Chrome with its extension",
        },
      },
      {
        group: "Where they differ most",
        icon: "branch",
        label: "Jujutsu (jj)",
        threadlines: { mark: "yes", text: "Pure and colocated .jj repos alongside Git" },
        other: { mark: "no", text: "Git only" },
      },
      {
        group: "Where they differ most",
        icon: "account",
        label: "Account for push and relay",
        threadlines: { mark: "yes", text: "None needed for alerts, Fleet, or cloud assistants" },
        other: {
          mark: "partial",
          text: "Direct LAN and Tailscale need none; T3 Connect for push and relay (3 free hosts)",
        },
      },
      {
        group: "Where they differ most",
        icon: "phone",
        label: "Phone and web",
        threadlines: THREADLINES_PHONE,
        other: { mark: "yes", text: "Native iOS and Android apps, widgets, app.t3.codes" },
      },
      {
        group: "Where they differ most",
        icon: "computers",
        label: "Move threads across computers",
        threadlines: {
          mark: "yes",
          text: "Start moves while busy (wait or stop), with rooms and child families",
        },
        other: { mark: "partial", text: "Idle threads only; subagents stay behind" },
      },
      {
        group: "Where they differ most",
        icon: "undo",
        label: "Undo in a shared folder",
        threadlines: {
          mark: "partial",
          text: "Undoes only that thread's changes; off for good once you add a second agent",
        },
        other: {
          mark: "partial",
          text: "Only in worktrees no other thread shares; rolls back your edits too",
        },
      },
      {
        group: "Agents and automation",
        icon: "agents",
        label: "Agents",
        threadlines: THREADLINES_AGENTS,
        other: {
          text: "Ten built-in (adds GitHub Copilot and Kiro), plus ACP registry agents",
        },
      },
      {
        group: "Agents and automation",
        icon: "refresh",
        label: "Switch agents mid-thread",
        threadlines: { mark: "yes", text: "With a recap and your working tree" },
        other: { mark: "yes", text: "Portable handoff with recent messages" },
      },
      {
        group: "Agents and automation",
        icon: "gauge",
        label: "Usage limits and auto-resume",
        threadlines: {
          mark: "yes",
          text: "Meters, pace, Continue at reset, automatic account switching",
        },
        other: { mark: "yes", text: "Pooled across machines and hubs, banked resets" },
      },
      {
        group: "Agents and automation",
        icon: "clock",
        label: "Scheduled and event tasks",
        threadlines: THREADLINES_TASKS,
        other: { mark: "yes", text: "Schedules, webhooks, TypeScript workflows (Labs)" },
      },
      {
        group: "Agents and automation",
        icon: "terminal",
        label: "Outside agents and assistants",
        threadlines: { mark: "yes", text: "Terminal CLIs, scripts, cloud assistants (no account)" },
        other: { mark: "yes", text: "MCP server, t3 CLI, ChatGPT or Claude via T3 Connect" },
      },
      {
        group: "Code, workspace, and basics",
        icon: "pullRequest",
        label: "Git hosts",
        threadlines: {
          mark: "yes",
          text: "GitHub, GitLab, Bitbucket, Azure, Gitea, Forgejo, Codeberg",
        },
        other: { mark: "yes", text: "Those, plus GitCafe, Cursor Origin, TanStack Source" },
      },
      {
        group: "Code, workspace, and basics",
        icon: "issue",
        label: "Issues",
        threadlines: {
          mark: "partial",
          text: "7 trackers, including GitHub, GitLab, Jira, Azure, Forgejo",
        },
        other: { mark: "yes", text: "Those, plus Linear and TanStack Source" },
      },
      {
        group: "Code, workspace, and basics",
        icon: "device",
        label: "Mobile simulators",
        threadlines: { mark: "yes", text: "Live iOS and Android simulators, markup, logs, diffs" },
        other: { mark: "yes", text: "Simulators, plus physical Android, SSH and Simlock" },
      },
      {
        group: "Code, workspace, and basics",
        icon: "globe",
        label: "Built-in browser and visuals",
        threadlines: { mark: "yes", text: "Built-in browser and inline HTML pages" },
        other: { mark: "yes", text: "Browser with remote streaming, HTML pages, MCP Apps" },
      },
      {
        group: "Code, workspace, and basics",
        icon: "sparkles",
        label: "Themes",
        threadlines: { mark: "yes", text: "Live frosted-glass art, agent-built themes, Showcase" },
        other: { mark: "yes", text: "Custom palettes, custom CSS, VS Code imports" },
      },
      {
        group: "Code, workspace, and basics",
        icon: "dollar",
        label: "Price, license, and desktop",
        threadlines: { mark: "yes", text: "Free, MIT · macOS, Windows, Linux" },
        other: { mark: "yes", text: "Free, MIT · macOS, Windows, Linux" },
      },
    ],
    pickThreadlines: [
      "You want several agents in one thread, answering side questions and reviewing each other's work.",
      "You want agents to use Mac and Windows apps you approve, or your real Chrome tabs without an extension.",
      "You use Jujutsu (jj) alongside or instead of Git.",
      "You want phone alerts, cloud assistants, and linked computers with no account and no machine limit.",
      "You run several threads in one folder and want to undo one thread's work. Adding a second agent to a thread turns undo off for good.",
    ],
    pickOther: [
      "You want native iOS and Android apps with widgets and Live Activities.",
      "You work from Linear issues, multi-repo projects, or TypeScript workflows.",
      "You want GitHub Copilot or Kiro built in, or secrets from 1Password.",
      "You test on physical Android devices, or host code on GitCafe or Cursor Origin.",
      "You'd rather use the bigger project, with over 113,000 GitHub stars.",
    ],
    picksFirst: true,
    alternatives: [
      {
        slug: "orca",
        pickIf:
          "You want a code editor beside your agents, and bots your team can message in Slack",
        runsOn: "macOS, Windows, Linux",
        price: "Free, MIT",
      },
      {
        slug: "paradev",
        pickIf: "You want hosted cloud workspaces and team features",
        runsOn: "macOS, with an experimental Linux build",
        price: "Free locally for one user, MIT; Pro $20 per user a month",
      },
      {
        slug: "synara",
        pickIf: "You want a coordinator chat with shared memory, or a code editor with a debugger",
        runsOn: "macOS, Windows, Linux",
        price: "Free, MIT; remote access and iPhone app (beta) $9.99 a month",
      },
      {
        slug: "emdash",
        pickIf: "You start tasks from Asana, Trello, Notion or another of its 12 issue trackers",
        runsOn: "macOS, Windows, Linux",
        price: "Free, Apache 2.0; new work has moved to Emdash 2.0",
      },
      {
        slug: "monocode",
        pickIf:
          "You want split panes, a Git history graph, and a phone companion (iPhone beta, Android from source)",
        runsOn: "macOS, Windows, Linux",
        price: "Free, MIT",
      },
    ],
    switching: {
      heading: "Coming from T3 Code",
      steps: [
        {
          title: "Keep both installed while you try it",
          text: "Threadlines stores its own database and settings separately from T3 Code. Installing it won't touch your T3 Code threads, config, or server.",
        },
        {
          title: "Add your existing repositories",
          text: "Click Add project at the top of the sidebar and pick a repo folder, or create a project from a name. Existing Git branches and worktrees work as they are, and Threadlines detects Jujutsu (`.jj`) repos automatically.",
        },
        {
          title: "Keep your CLI sign-ins",
          text: "Threadlines reuses existing Claude Code, Codex, OpenCode, Pi, Muse Code, and fx sign-ins on your computer. Open Settings › Providers to turn them on, and sign in once inside Threadlines if you use Antigravity or Grok Build.",
        },
        {
          title: "Move your setup scripts",
          text: "If a repo uses a setup command from `t3.json`, click Add action in the top bar, paste the command, and turn on Run automatically on worktree creation.",
        },
        {
          title: "Pair your phone or other computers",
          text: "Open Settings › Connections to pair a phone or link a Mac, Windows PC, or Linux machine in Fleet. No account is required, and there's no machine limit.",
        },
      ],
      leftBehindHeading: "What stays in T3 Code",
      leftBehind: [
        "Past T3 Code chats and thread history. Your Git branches, commits, and worktrees stay in your repos.",
        "Repo config in `t3.json` and durable TypeScript workflows.",
        "T3 Connect links, native mobile widgets, Linear issue bindings, and multi-repo project layouts.",
      ],
    },
    faq: [
      {
        question: "Is Threadlines a fork of T3 Code?",
        answer:
          "Yes. Threadlines started from T3 Code and keeps its MIT license and Git history. Both apps have moved in different directions since, and improvements still flow back when they fit.",
      },
      {
        question: "Can I use Threadlines and T3 Code side by side?",
        answer:
          "Yes. They're separate apps with separate databases and settings, and both share your local CLI sign-ins for agents like Claude Code and Codex. You can try Threadlines on the same repos without migrating first.",
      },
      {
        question: "Do I need an account for phone access or Fleet?",
        answer:
          "No. Threadlines pairs your phone, connects cloud assistants like the Claude connector, and links your other computers in Fleet with no account and no host cap. T3 Code supports direct LAN and Tailscale pairing without an account, while T3 Connect requires one for relay access and push notifications (with 3 free hosts).",
      },
      {
        question: "What carries over from T3 Code?",
        answer:
          "Your repos, Git branches, worktrees, personal skills, and shared CLI sign-ins (Claude Code, Codex, OpenCode, Pi, Muse Code, and fx) carry over right away. Antigravity and Grok Build sign in separately per app, old chats stay in T3 Code, and setup commands from t3.json are added as project actions in Threadlines.",
      },
    ],
    checkedOn: "2026-12-27",
    sources: [
      { label: "T3 Code's README", url: "https://github.com/pingdotgg/t3code" },
      {
        label: "v0.1.18 release notes",
        url: "https://github.com/pingdotgg/t3code/releases/tag/v0.1.18",
      },
      {
        label: "Claude docs",
        url: "https://github.com/pingdotgg/t3code/blob/main/docs/user/providers-claude.md",
      },
      {
        label: "source control docs",
        url: "https://github.com/pingdotgg/t3code/blob/main/docs/user/source-control.md",
      },
      {
        label: "remote access docs",
        url: "https://github.com/pingdotgg/t3code/blob/main/docs/user/remote-access.md",
      },
      {
        label: "devices docs",
        url: "https://github.com/pingdotgg/t3code/blob/main/docs/user/devices.md",
      },
      {
        label: "usage docs",
        url: "https://github.com/pingdotgg/t3code/blob/main/docs/user/usage.md",
      },
      { label: "user docs", url: "https://github.com/pingdotgg/t3code/tree/main/docs/user" },
    ],
  },
  {
    slug: "codex-app",
    name: "Codex app",
    maker: "OpenAI",
    title: "Codex app alternative: Threadlines vs OpenAI Codex app",
    description:
      "Comparing Codex app alternatives? Threadlines is a free, MIT-licensed desktop GUI for Codex on Mac, Windows and Linux that puts Codex and Claude Code in one room.",
    headline: "A Codex app alternative that runs Claude Code too",
    summary:
      "OpenAI's Codex mode inside the ChatGPT desktop app, with Codex Cloud and enterprise controls. Threadlines is MIT-licensed and puts Codex and Claude Code in one room.",
    intro:
      "OpenAI's Codex app lives inside the closed-source ChatGPT desktop app, with Codex Cloud, Computer Use and mobile companion apps. Threadlines is a free, MIT-licensed desktop GUI that runs Codex with your ChatGPT sign-in alongside Claude Code and other agents in one room.",
    rows: [
      {
        group: "Where they differ most",
        icon: "code",
        label: "Open source",
        threadlines: { mark: "yes", text: "MIT license" },
        other: {
          mark: "no",
          text: "Closed desktop app and Cloud; Codex CLI, SDK and App Server are open source",
        },
      },
      {
        group: "Where they differ most",
        icon: "agents",
        label: "Coding agents",
        threadlines: {
          mark: "yes",
          text: "Codex, Claude Code, OpenCode, Muse Code, Antigravity, Grok Build, fx, Pi and community ACP agents",
        },
        other: {
          mark: "partial",
          text: "OpenAI Codex models only (GPT-6.3 Astra, GPT-6.2 Sol, GPT-6 Luna)",
        },
      },
      {
        group: "Where they differ most",
        icon: "message",
        label: "Multi-agent rooms",
        threadlines: {
          mark: "yes",
          text: "Invite Codex, Claude Code and others into one room with side questions and fresh parallel reviews",
        },
        other: { mark: "no", text: "Codex subagents only (no other providers in the same chat)" },
      },
      {
        group: "Where they differ most",
        icon: "cloud",
        label: "Cloud agents",
        threadlines: { mark: "no", text: "Agents run on your own computers" },
        other: {
          mark: "yes",
          text: "Codex Cloud tasks (Plus and up) keep running while your computer sleeps; ChatGPT also offers separate always-on dots on Pro (rolling out to Plus)",
        },
      },
      {
        group: "Where they differ most",
        icon: "shield",
        label: "Enterprise controls",
        threadlines: { mark: "no", text: "Personal desktop app" },
        other: {
          mark: "yes",
          text: "RBAC, SCIM, Intune/SCCM rollout, Compliance API and Bedrock/Vertex gateways",
        },
      },
      {
        group: "Where they differ most",
        icon: "branch",
        label: "Version control",
        threadlines: {
          mark: "yes",
          text: "Git and Jujutsu (standalone and colocated .jj repos), plus per-thread undo in a shared folder",
        },
        other: {
          mark: "partial",
          text: "Git only (Local checkout or Git worktree with Handoff between them)",
        },
      },
      {
        group: "Where they differ most",
        icon: "pullRequest",
        label: "Git hosts and pull requests",
        threadlines: {
          mark: "yes",
          text: "GitHub (including Enterprise Server), GitLab, Bitbucket Cloud, Azure DevOps, Gitea, Forgejo and Codeberg",
        },
        other: {
          mark: "partial",
          text: "GitHub (GA) and GitLab merge request cloud review (beta, without desktop Create PR controls)",
        },
      },
      {
        group: "Desktop, remote and testing",
        icon: "monitor",
        label: "Desktop platforms",
        threadlines: { mark: "yes", text: "macOS, Windows, Linux (x64 AppImage)" },
        other: {
          mark: "yes",
          text: "macOS, Windows (native sandbox or WSL2), Linux preview (x64 and ARM64 for Ubuntu, Debian, Fedora, Arch)",
        },
      },
      {
        group: "Desktop, remote and testing",
        icon: "computers",
        label: "Your other computers",
        threadlines: {
          mark: "yes",
          text: "Fleet links Macs, Windows PCs and Linux machines over relay, LAN or SSH, and moves rooms across them",
        },
        other: {
          mark: "yes",
          text: "Remote connections across Mac and Windows, cross-host Handoff and SSH projects",
        },
      },
      {
        group: "Desktop, remote and testing",
        icon: "globe",
        label: "Browser and desktop control",
        threadlines: {
          mark: "yes",
          text: "Built-in browser (with video clips), real Chrome 144+ tabs with no extension, and native Mac and Windows apps",
        },
        other: {
          mark: "yes",
          text: "Built-in browser, browser extension (Chrome, Edge, Brave, Opera, Vivaldi), Mac and Windows Computer Use, and Skydive voice control on Mac",
        },
      },
      {
        group: "Desktop, remote and testing",
        icon: "device",
        label: "Mobile simulators",
        threadlines: {
          mark: "yes",
          text: "Dedicated live iOS Simulator and Android Emulator tab with markup, logs and visual diffs",
        },
        other: {
          mark: "partial",
          text: "Drives macOS iOS Simulator windows through Computer Use (no built-in emulator panel)",
        },
      },
      {
        group: "Desktop, remote and testing",
        icon: "phone",
        label: "Phone access",
        threadlines: {
          mark: "yes",
          text: "Home Screen web app on iOS and Android with end-to-end encrypted push alerts (no account)",
        },
        other: {
          mark: "yes",
          text: "Native ChatGPT iOS app (and Android for remote connections) with Codex Cloud and remote host control",
        },
      },
      {
        group: "Desktop, remote and testing",
        icon: "clock",
        label: "Scheduled and event tasks",
        threadlines: {
          mark: "yes",
          text: "Schedules, GitHub issues, webhooks and cloud assistants on your computers",
        },
        other: {
          mark: "yes",
          text: "Local and cloud scheduled tasks, plus Slack, GitHub, GitLab and Linear integrations",
        },
      },
      {
        group: "Review, workspace and basics",
        icon: "account",
        label: "Accounts and usage limits",
        threadlines: {
          text: "No Threadlines account; supports Codex multi-login, pace meters, Continue at reset and automatic account switching",
        },
        other: {
          text: "Uses your ChatGPT account (or API key for local Codex) with usage meters in Settings",
        },
      },
      {
        group: "Review, workspace and basics",
        icon: "lock",
        label: "Sandboxing and permissions",
        threadlines: {
          text: "Runs Codex inside its own sandbox (read-only, workspace-write, full access) with per-thread permission modes",
        },
        other: {
          text: "Native Windows, macOS and Linux sandboxes with organization policy rules",
        },
      },
      {
        group: "Review, workspace and basics",
        icon: "issue",
        label: "Issue trackers",
        threadlines: {
          text: "GitHub, GitLab, Jira Cloud, Azure Boards, Gitea, Forgejo and Codeberg",
        },
        other: { text: "GitHub, GitLab and Linear (paid plans)" },
      },
      {
        group: "Review, workspace and basics",
        icon: "eye",
        label: "Visuals and demos",
        threadlines: {
          text: "Diff view, sandboxed inline HTML pages and agent-recorded browser video clips",
        },
        other: {
          text: "Code Review plugin, Capture demo recordings, ChatGPT Space pages/slides and visualizations",
        },
      },
      {
        group: "Review, workspace and basics",
        icon: "sliders",
        label: "Themes",
        threadlines: {
          text: "Live frosted-glass art, agent-built /theme designs, VS Code imports and Showcase",
        },
        other: {
          text: "Base themes, custom accent/background/font colors, shareable themes and optional Pets",
        },
      },
      {
        group: "Review, workspace and basics",
        icon: "dollar",
        label: "Price",
        threadlines: { mark: "yes", text: "Free app; uses your ChatGPT plan or OpenAI API key" },
        other: {
          mark: "yes",
          text: "Included with ChatGPT (Free and Go get GPT-6 Luna in desktop; Plus from $20/mo adds Astra, Sol and Cloud)",
        },
      },
    ],
    pickThreadlines: [
      "You want Codex and Claude Code (or Antigravity, Grok Build, OpenCode, Pi) in the same room to debug and review each other's work.",
      "You want a free, MIT-licensed Codex GUI for Mac, Windows and x64 Linux with no Threadlines account.",
      "You use Jujutsu (jj) or review pull requests on Bitbucket, Azure DevOps, Gitea, Forgejo or Codeberg.",
      "You juggle multiple Codex logins and want pace meters, Continue at reset and automatic account switching.",
      "You want a live iOS Simulator and Android Emulator tab, or real Chrome tab control with no browser extension.",
      "You want to move rooms and child threads across your Macs, Windows PCs and Linux boxes with Fleet.",
    ],
    pickOther: [
      "You want Codex Cloud tasks to keep working while your computer sleeps, or separate always-on dots on Pro.",
      "You want unified ChatGPT chat, Space pages/slides, Skydive voice Mac control and native mobile apps in one product.",
      "You want Codex integrated directly into Linear issues or Slack channels, or an ARM64 Linux desktop package.",
      "You want a browser extension with side chat across Chrome, Edge, Brave, Opera and Vivaldi.",
      "You need enterprise controls like RBAC, SCIM, Intune/SCCM rollout, Compliance API or Bedrock/Vertex gateways.",
    ],
    switching: {
      heading: "Coming from the Codex app",
      steps: [
        {
          title: "Keep both apps installed",
          text: "Threadlines stores its database and settings separately from the ChatGPT desktop app. You can run both side by side without touching your ChatGPT history or Codex Cloud environments.",
        },
        {
          title: "Install Codex and connect your account",
          text: "Open Settings › Providers to install the Codex CLI (`openai/codex`) if it isn't installed yet, and sign in with ChatGPT (or an OpenAI API key) if prompted. If you already use the Codex CLI, Threadlines reuses `~/.codex/config.toml`, MCP servers, skills and `AGENTS.md` files, and lets you add a second Codex login.",
        },
        {
          title: "Add your repositories and active worktrees",
          text: "Click Add project at the top of the sidebar to open a Git or Jujutsu (`.jj`) repo. To pick up a worktree created in the ChatGPT desktop app, open the workspace picker under the message box and choose Existing worktree.",
        },
        {
          title: "Bring in local Codex conversations",
          text: "Open the command palette and run Bring in Codex conversation to import local Codex app or CLI sessions into Threadlines so you can continue them in place.",
        },
        {
          title: "Copy local environment setup scripts",
          text: "Threadlines doesn't read `.codex/` local environment files directly, so they stay untouched in your repo for the ChatGPT desktop app. To reuse a setup script or top-bar action in Threadlines, click Add action in the top bar, paste the command and turn on Run automatically on worktree creation for setup scripts.",
        },
        {
          title: "Invite a second agent into any thread",
          text: "Open the model picker in any Codex thread and add Claude Code, Antigravity, Grok Build or another provider to run side questions or fresh parallel diff reviews in the same room.",
        },
      ],
      leftBehindHeading: "What stays in the ChatGPT desktop app",
      leftBehind: [
        "Regular ChatGPT chats, Codex Cloud tasks, Computer History memories and ChatGPT Space pages or slides.",
        "Codex Cloud environments, always-on dots, Linear and Slack cloud connectors, and Capture demo clips.",
        "Enterprise workspace policies (RBAC, SCIM, managed gateways) and `.codex/` local environment files (which remain in your repo for ChatGPT).",
      ],
    },
    faq: [
      {
        question: "Is the Codex app part of the ChatGPT desktop app now?",
        answer:
          "Yes. OpenAI merged the standalone Codex app into the ChatGPT desktop app for macOS, Windows and Linux (preview), where Codex sits in the sidebar alongside unified Chat and Work.",
      },
      {
        question: "Does Threadlines work as a Codex GUI on Linux, Windows and Mac?",
        answer:
          "Yes. Threadlines ships a free, MIT-licensed desktop GUI for macOS, Windows and Linux (x64 AppImage across distros) that drives the Codex CLI with diffs, subagent rails, pull requests, a built-in browser and live simulators. OpenAI's own Linux desktop preview covers x64 and ARM64 packages for Ubuntu, Debian, Fedora and Arch.",
      },
      {
        question: "Does Threadlines use my ChatGPT plan and existing Codex config?",
        answer:
          "Yes. Threadlines runs the Codex CLI with your ChatGPT sign-in (counting against the same limits) or an OpenAI API key, and reads ~/.codex/config.toml, MCP servers, skills and AGENTS.md files once Codex is installed from Settings › Providers. You can also connect multiple Codex accounts with pace meters and automatic switching.",
      },
      {
        question: "Can I bring my local Codex conversations into Threadlines?",
        answer:
          "Yes. Open the command palette in Threadlines and choose Bring in Codex conversation to import local Codex app or Codex CLI sessions. Regular ChatGPT chats and Codex Cloud tasks stay in ChatGPT.",
      },
      {
        question: "Can Codex and Claude Code work together in Threadlines?",
        answer:
          "Yes. Invite Claude Code, Codex, Antigravity, Grok Build or other providers into the same room. Participants share the conversation and answer side questions, while independent diff reviews start fresh without room history. OpenAI's desktop app runs OpenAI models and Codex subagents only.",
      },
      {
        question: "How does Threadlines compare to other Codex app alternatives?",
        answer:
          "Threadlines is MIT-licensed, runs eight built-in agent providers plus community ACP agents in shared rooms, supports Jujutsu alongside Git, connects seven Git hosts and seven issue trackers, imports local Codex sessions, and links your own computers over Fleet with no Threadlines account. You can keep the ChatGPT desktop app installed alongside it for Codex Cloud or regular ChatGPT chat.",
      },
    ],
    checkedOn: "2026-12-16",
    sources: [
      { label: "ChatGPT desktop app docs", url: "https://learn.chatgpt.com/docs/app" },
      { label: "what's new", url: "https://learn.chatgpt.com/docs/whats-new" },
      { label: "pricing", url: "https://learn.chatgpt.com/docs/pricing" },
      { label: "authentication", url: "https://learn.chatgpt.com/docs/auth" },
      { label: "Linux app", url: "https://learn.chatgpt.com/docs/linux/linux-app" },
      { label: "remote connections", url: "https://learn.chatgpt.com/docs/remote-connections" },
      { label: "Codex on mobile", url: "https://learn.chatgpt.com/docs/mobile" },
      { label: "scheduled tasks", url: "https://learn.chatgpt.com/docs/automations" },
      { label: "Computer Use", url: "https://learn.chatgpt.com/docs/computer-use" },
      { label: "browser extension", url: "https://learn.chatgpt.com/docs/chrome-extension" },
      { label: "Code Review", url: "https://learn.chatgpt.com/docs/code-review" },
      { label: "GitLab review", url: "https://learn.chatgpt.com/docs/third-party/gitlab" },
      { label: "Linear integration", url: "https://learn.chatgpt.com/docs/third-party/linear" },
      { label: "dots", url: "https://learn.chatgpt.com/docs/dots" },
      { label: "desktop settings", url: "https://learn.chatgpt.com/docs/reference/settings" },
      {
        label: "enterprise deployments",
        url: "https://learn.chatgpt.com/docs/enterprise/self-managed-overview",
      },
      {
        label: "local environments",
        url: "https://learn.chatgpt.com/docs/environments/local-environment",
      },
      {
        label: "Capture in Codex",
        url: "https://help.openai.com/en/articles/20001731-capturing-screenshots-and-videos-in-codex",
      },
      { label: "open-source components", url: "https://learn.chatgpt.com/docs/open-source" },
    ],
  },
  {
    slug: "claude-code-desktop",
    name: "Claude Code desktop",
    maker: "Anthropic",
    title: "Claude Code desktop alternative: Threadlines vs Claude Code desktop",
    description:
      "Comparing Claude Code desktop alternatives? Threadlines is a free, MIT-licensed Claude Code GUI for Mac, Windows and Linux that also runs Codex and 6 other agents in one room.",
    headline: "A Claude Code desktop alternative with multi-agent rooms",
    summary:
      "Anthropic's Code tab inside Claude Desktop, with cloud sessions, Cowork and voice calls. Threadlines is MIT-licensed and puts Claude Code and Codex in one room.",
    intro:
      "Claude Code desktop is the Code tab inside Anthropic's Claude app, alongside Chat and Cowork. Threadlines is a free, MIT-licensed desktop GUI that runs the same Claude Code CLI on your sign-in or API key, plus Codex and six other providers in one room.",
    rows: [
      {
        group: "Where they differ most",
        icon: "code",
        label: "License and source",
        threadlines: { mark: "yes", text: "Free, MIT-licensed open source" },
        other: { mark: "no", text: "Closed source inside the Claude Desktop app" },
      },
      {
        group: "Where they differ most",
        icon: "agents",
        label: "Coding agents",
        threadlines: {
          mark: "yes",
          text: "Claude Code, Codex, OpenCode, Muse Code, Antigravity, Grok Build, fx, Pi and community ACP agents",
        },
        other: { mark: "no", text: "Claude models only" },
      },
      {
        group: "Where they differ most",
        icon: "message",
        label: "Multi-agent rooms",
        threadlines: {
          mark: "yes",
          text: "Invite Claude Code, Codex and other providers into one room; Claude and Codex answer side questions, and supported providers run fresh parallel diff reviews",
        },
        other: {
          mark: "partial",
          text: "One Claude session per thread, with /btw side chats, workflows and messaging across Desktop sessions",
        },
      },
      {
        group: "Where they differ most",
        icon: "cloud",
        label: "Cloud sessions",
        threadlines: {
          mark: "no",
          text: "Local-first; agents run on your computers (no hosted cloud VMs)",
        },
        other: {
          mark: "yes",
          text: "Anthropic-managed or self-hosted cloud sessions keep running with your laptop closed",
        },
      },
      {
        group: "Where they differ most",
        icon: "dollar",
        label: "Plans, API keys and limits",
        threadlines: {
          mark: "yes",
          text: "Claude plan or Anthropic API key out of the box, with 5-hour/weekly pace meters, multiple Claude logins and opt-in automatic account switching on single-agent threads",
        },
        other: {
          mark: "partial",
          text: "Requires a paid Claude plan (Pro, Max, Ultra, Team or Enterprise) by default; Claude Desktop on 3P supports API keys, Bedrock, Google Cloud and Foundry",
        },
      },
      {
        group: "Where they differ most",
        icon: "branch",
        label: "Version control",
        threadlines: {
          mark: "yes",
          text: "Git and Jujutsu (jj), including standalone and colocated .jj repos",
        },
        other: {
          mark: "partial",
          text: "Git worktrees (off by default); non-Git VCS requires custom CLI hooks",
        },
      },
      {
        group: "Where they differ most",
        icon: "sparkles",
        label: "Chat, Cowork and voice",
        threadlines: {
          mark: "no",
          text: "Dedicated coding workspace (no general consumer chat or Cowork)",
        },
        other: {
          mark: "yes",
          text: "Unified Chat, Cowork and Code tabs in one app, plus public-beta voice calls",
        },
      },
      {
        group: "Desktop, remote and testing",
        icon: "monitor",
        label: "Desktop platforms",
        threadlines: { text: "macOS, Windows and Linux (x64 AppImage across distros)" },
        other: {
          text: "macOS (Intel and Apple Silicon), Windows (x64, ARM64 and WSL 2), Linux beta (.deb/apt on Ubuntu and Debian, x64 and ARM64)",
        },
      },
      {
        group: "Desktop, remote and testing",
        icon: "computers",
        label: "Your other computers",
        threadlines: {
          mark: "yes",
          text: "Fleet links Macs, Windows PCs and Linux over relay, LAN or SSH, and moves rooms and child families across computers (wait or stop if busy)",
        },
        other: {
          mark: "yes",
          text: "SSH sessions (can keep running disconnected), WSL 2 on Windows and Remote Control from any browser",
        },
      },
      {
        group: "Desktop, remote and testing",
        icon: "phone",
        label: "Phone access",
        threadlines: {
          mark: "yes",
          text: "Home Screen web app on iOS and Android with E2E encrypted push alerts and no Threadlines account",
        },
        other: {
          mark: "yes",
          text: "Native Claude app on iOS, iPad and Android for cloud sessions and local Remote Control, with push alerts",
        },
      },
      {
        group: "Desktop, remote and testing",
        icon: "globe",
        label: "Browser and desktop control",
        threadlines: {
          mark: "yes",
          text: "Built-in browser with inline video clips across all platforms, plus approved real Chrome 144+ tabs (no extension) and native app control on macOS and Windows",
        },
        other: {
          mark: "yes",
          text: "Built-in tabbed Browser pane, Computer Use on macOS 14+ and Windows (not on Linux yet) and a Chrome extension for CLI and VS Code",
        },
      },
      {
        group: "Desktop, remote and testing",
        icon: "device",
        label: "Mobile simulators",
        threadlines: {
          mark: "yes",
          text: "Live iOS Simulator and Android Emulator with markup, logs and visual diffs",
        },
        other: {
          mark: "partial",
          text: "Built-in iOS Simulator pane on macOS (public beta; no Android Emulator pane)",
        },
      },
      {
        group: "Desktop, remote and testing",
        icon: "clock",
        label: "Schedules and triggers",
        threadlines: {
          mark: "partial",
          text: "Local schedules, GitHub issues, webhooks and cloud assistants (no account; schedules need the app running)",
        },
        other: {
          mark: "yes",
          text: "Local desktop schedules plus cloud scheduled tasks (formerly routines, research preview) for cron, API calls and GitHub events",
        },
      },
      {
        group: "Repositories, review and enterprise",
        icon: "pullRequest",
        label: "Git hosts and pull requests",
        threadlines: {
          mark: "yes",
          text: "GitHub, GitLab, Bitbucket Cloud, Azure DevOps, Gitea, Forgejo and Codeberg with fix switches for checks and review comments, plus auto-merge on GitHub, GitLab and Azure DevOps",
        },
        other: {
          mark: "partial",
          text: "GitHub PR status, Auto-fix (CI and review comments) and Merge when ready via gh CLI; cloud cloning and PR creation require GitHub",
        },
      },
      {
        group: "Repositories, review and enterprise",
        icon: "issue",
        label: "Issue trackers",
        threadlines: {
          mark: "yes",
          text: "GitHub, GitLab, Jira Cloud, Azure Boards, Gitea, Forgejo and Codeberg",
        },
        other: {
          mark: "partial",
          text: "External trackers like GitHub and Linear via MCP connectors (no built-in issue inbox)",
        },
      },
      {
        group: "Repositories, review and enterprise",
        icon: "undo",
        label: "Undo and checkpoints",
        threadlines: {
          mark: "yes",
          text: "Undoes only that thread's changes, even when several threads share one folder",
        },
        other: {
          mark: "partial",
          text: "Automatic checkpoints via /rewind track Claude's file-editing tools (not Bash-only edits or background subagents); recommends separate worktrees for parallel edits",
        },
      },
      {
        group: "Repositories, review and enterprise",
        icon: "eye",
        label: "Diffs, folders and editing",
        threadlines: {
          text: "Side-by-side diffs, inline file editing with autosave, sandboxed inline HTML pages, one repo per project",
        },
        other: {
          text: "Diff view with line comments sent to Claude, local file editor pane, integrated terminal and multi-folder sessions",
        },
      },
      {
        group: "Repositories, review and enterprise",
        icon: "shield",
        label: "Enterprise controls and compliance",
        threadlines: {
          mark: "no",
          text: "Personal MIT desktop app; no hosted org admin console, MDM or HIPAA mode",
        },
        other: {
          mark: "yes",
          text: "Admin console toggles, server-managed settings, MDM policies, SSO, HIPAA mode, Code Review, PR Steward and 3P cloud gateways",
        },
      },
    ],
    pickThreadlines: [
      "You want Claude Code, Codex and other coding agents sharing one room, with side questions from Claude and Codex and fresh parallel diff reviews.",
      "You want a free, MIT-licensed Claude Code GUI that runs on Linux distros beyond Ubuntu and Debian (x64 AppImage), as well as macOS and Windows.",
      "You want direct Anthropic API key billing or multiple Claude logins with 5-hour/weekly pace meters and opt-in automatic account switching (single-agent threads).",
      "You use Jujutsu (jj) alongside or instead of Git, or host code on GitLab, Bitbucket Cloud, Azure DevOps, Gitea, Forgejo or Codeberg.",
      "You want agents to control approved real Chrome tabs (no extension) on macOS and Windows, run both iOS Simulator and Android Emulator, or move rooms across Fleet computers with no Threadlines account.",
    ],
    pickOther: [
      "You want Cloud sessions and cloud scheduled tasks (routines) to keep running while your laptop is closed.",
      "You want unified Claude Chat, Cowork, public-beta voice calls and native iOS, iPad and Android apps in one product.",
      "You want built-in WSL 2 sessions on Windows, ARM64 Linux packages on Ubuntu or Debian, or multi-folder sessions.",
      "You want line-level diff comments sent straight to Claude and a built-in local file editor pane.",
      "You need enterprise governance like admin console toggles, server-managed settings, MDM policies, HIPAA mode, PR Steward or 3P cloud gateways.",
    ],
    switching: {
      heading: "Coming from Claude Code desktop",
      steps: [
        {
          title: "Keep both apps installed",
          text: "Threadlines stores its database and settings separately from Claude Desktop. You can run both side by side without touching your Claude Chat, Cowork or Cloud sessions.",
        },
        {
          title: "Install Claude Code and connect your account",
          text: "Open Settings › Providers to install the Claude Code CLI if it isn't installed yet, and sign in with your Claude account or configure an Anthropic API key (on headless machines, a one-year `claude setup-token` works via `CLAUDE_CODE_OAUTH_TOKEN` in your launch environment). Threadlines reuses `~/.claude.json`, `~/.claude/settings.json`, `.mcp.json`, `CLAUDE.md`, hooks and skills, and lets you add extra Claude logins with opt-in automatic account switching on single-agent threads (rooms stay on their chosen account).",
        },
        {
          title: "Add your repositories and active worktrees",
          text: "Click Add project at the top of the sidebar to open a Git or Jujutsu (`.jj`) repo. To pick up a worktree created in Claude Code desktop (stored under `.claude/worktrees/` by default), open the workspace picker under the message box and choose Existing worktree.",
        },
        {
          title: "Keep .worktreeinclude and import Desktop-only MCP servers safely",
          text: "Both Claude Code and Threadlines read `.worktreeinclude` with `.gitignore` syntax, so your existing rules carry over. If you configured MCP servers only in Claude Desktop's `claude_desktop_config.json`, run `claude mcp add-from-claude-desktop --scope user` on macOS or WSL, or add them in your private user config (`~/.claude.json`) or Settings › Plugins & Skills. Avoid putting personal API keys or credentials in a repo's tracked `.mcp.json`.",
        },
        {
          title: "Invite a second agent into any thread",
          text: "Open the model picker in any Claude Code thread to invite Codex or another provider into the room. Ask Claude or Codex side questions, or run fresh parallel diff reviews across supported reviewers.",
        },
      ],
      leftBehindHeading: "What stays in Claude Desktop",
      leftBehind: [
        "Past Claude Desktop Code tab chats, Claude Chat conversations, Cowork tasks and Cloud sessions stay in Claude Desktop. Your Git branches, commits, `.worktreeinclude` rules and `CLAUDE.md` files stay in your repos.",
        "Cloud scheduled tasks (routines), saved environments, line-level diff comments and MCP servers defined only in `claude_desktop_config.json`.",
        "Organization controls (admin console toggles, server-managed settings, MDM policies, HIPAA mode) and Claude Desktop on 3P gateway settings.",
      ],
    },
    faq: [
      {
        question: "Where is Claude Code's desktop app, and does it need a paid plan?",
        answer:
          "Claude Code desktop is the Code tab inside Anthropic's Claude Desktop app, alongside Chat and Cowork. By default, the Code tab requires a paid Claude plan (Pro, Max, Ultra, Team or Enterprise). Organizations using Claude Desktop on 3P can also route the Code tab to an Anthropic Console API key, Amazon Bedrock, Google Cloud's Agent Platform, Microsoft Foundry or a self-hosted gateway.",
      },
      {
        question: "Does Threadlines work as a Claude Code GUI on Linux, Windows and Mac?",
        answer:
          "Yes. Threadlines ships a free, MIT-licensed Claude Code GUI for macOS, Windows and Linux (x64 AppImage across distros, including Fedora and Arch). Anthropic's Claude Desktop Linux beta covers Ubuntu 22.04+ and Debian 12+ on x64 and ARM64 via apt/.deb, without Computer Use on Linux yet.",
      },
      {
        question: "Does Threadlines use my Claude subscription or Anthropic API key?",
        answer:
          "Both work out of the box. Threadlines runs the Claude Code CLI with your Claude sign-in (sharing your plan's 5-hour and weekly limits) or an Anthropic API key (billed per token). You can also add multiple Claude accounts with pace meters, Continue at reset and opt-in automatic account switching on single-agent threads (rooms stay on their chosen account).",
      },
      {
        question: "Can Claude Code and Codex work together in Threadlines?",
        answer:
          "Yes. Invite Claude Code, Codex and other providers into the same room. Participants share the conversation, Claude and Codex answer side questions, and supported providers run fresh parallel diff reviews without room history. Claude Desktop runs Claude models only.",
      },
      {
        question: "What carries over if I switch from Claude Code desktop to Threadlines?",
        answer:
          "Your repositories, Git branches, active worktrees (via Existing worktree), .worktreeinclude rules, CLAUDE.md files, skills, hooks and CLI config in ~/.claude.json, ~/.claude/settings.json and .mcp.json all carry over. Past Desktop chats, Cloud sessions, Cowork tasks, routines and MCP servers defined only in claude_desktop_config.json stay in Claude Desktop.",
      },
      {
        question: "How does Threadlines compare to other Claude Code desktop alternatives?",
        answer:
          "Threadlines is free and MIT-licensed, runs eight built-in coding agent providers plus community ACP agents in shared rooms, supports Jujutsu alongside Git, connects seven Git hosts and seven issue trackers, and links your computers over Fleet with zero-account phone push alerts. You can keep Claude Desktop installed alongside it whenever you want Cloud sessions, Cowork or Claude Chat.",
      },
    ],
    checkedOn: "2026-12-16",
    sources: [
      { label: "Claude Code desktop docs", url: "https://code.claude.com/docs/en/desktop" },
      { label: "desktop quickstart", url: "https://code.claude.com/docs/en/desktop-quickstart" },
      { label: "Linux beta", url: "https://code.claude.com/docs/en/desktop-linux" },
      { label: "Windows WSL sessions", url: "https://code.claude.com/docs/en/desktop-wsl" },
      { label: "iOS Simulator pane", url: "https://code.claude.com/docs/en/desktop-ios-simulator" },
      {
        label: "feature availability",
        url: "https://code.claude.com/docs/en/feature-availability",
      },
      {
        label: "Claude Desktop on 3P",
        url: "https://claude.com/docs/third-party/claude-desktop/overview",
      },
      {
        label: "cloud sessions",
        url: "https://code.claude.com/docs/en/claude-code-on-the-web",
      },
      { label: "Remote Control", url: "https://code.claude.com/docs/en/remote-control" },
      { label: "Claude Code on mobile", url: "https://code.claude.com/docs/en/mobile" },
      {
        label: "scheduled tasks",
        url: "https://code.claude.com/docs/en/desktop-scheduled-tasks",
      },
      { label: "routines", url: "https://code.claude.com/docs/en/routines" },
      { label: "worktrees", url: "https://code.claude.com/docs/en/worktrees" },
      { label: "checkpointing", url: "https://code.claude.com/docs/en/checkpointing" },
      { label: "MCP servers", url: "https://code.claude.com/docs/en/mcp" },
      { label: "Chrome extension", url: "https://code.claude.com/docs/en/chrome" },
      { label: "Claude pricing", url: "https://claude.com/pricing" },
    ],
  },
  {
    slug: "orca",
    name: "Orca",
    maker: "Stably AI",
    title: "Orca alternative: Threadlines vs Orca",
    description:
      "Comparing Orca alternatives? Both apps are free and MIT-licensed. Threadlines puts Claude Code and Codex in one room with Jujutsu, zero-account Fleet, and real Chrome control.",
    headline: "An Orca alternative with rooms, Jujutsu and Fleet",
    summary:
      "An open-source agent IDE with bots, Monaco, plugins, and native phone apps. Threadlines focuses on multi-agent rooms, Jujutsu, real Chrome control, and zero-account Fleet.",
    intro:
      "Orca is a free, MIT-licensed agent IDE with bots, Monaco, plugins, and native phone apps. Threadlines is free and MIT-licensed too, built around multi-agent rooms, Jujutsu, real Chrome tab control, and Fleet across your computers with no account.",
    otherVersion: "1.4.312",
    rows: [
      {
        group: "Where they differ most",
        icon: "message",
        label: "Multi-agent rooms",
        threadlines: {
          mark: "yes",
          text: "Invite Claude Code, Codex and others into one chat with side questions and fresh parallel reviews",
        },
        other: {
          mark: "partial",
          text: "One agent per coding chat. Bot groups let separate bots answer mentions, hosted from desktop.",
        },
      },
      {
        group: "Where they differ most",
        icon: "account",
        label: "Account for relay and integrations",
        threadlines: {
          mark: "yes",
          text: "No account needed for phone alerts, Fleet or cloud assistants",
        },
        other: {
          mark: "partial",
          text: "LAN, Tailscale, standard GitHub/Linear tools, Telegram and Google need none. Orca account for Relay and cloud Bot connectors (Slack, Discord, GitHub, Linear, webhooks).",
        },
      },
      {
        group: "Where they differ most",
        icon: "branch",
        label: "Version control",
        threadlines: {
          mark: "yes",
          text: "Git and Jujutsu, including standalone and colocated .jj repos",
        },
        other: { mark: "partial", text: "Git worktrees and plain folders (no Jujutsu)" },
      },
      {
        group: "Where they differ most",
        icon: "computers",
        label: "Move threads across computers",
        threadlines: {
          mark: "yes",
          text: "Move rooms and child families across Fleet computers, starting even while busy (wait or stop)",
        },
        other: {
          mark: "no",
          text: "Worktrees stay on the desktop, SSH host or Remote Orca Server that created them",
        },
      },
      {
        group: "Where they differ most",
        icon: "undo",
        label: "Undo in a shared folder",
        threadlines: {
          mark: "yes",
          text: "Undoes only that thread's changes, even in a shared checkout",
        },
        other: {
          mark: "partial",
          text: "Chat rewind leaves files alone by default; optional Also rewind workspace files restores agent and manual edits and needs other chats stopped",
        },
      },
      {
        group: "Where they differ most",
        icon: "globe",
        label: "Chrome and desktop control",
        threadlines: {
          mark: "yes",
          text: "Approved real Chrome 144+ tabs (no extension) and native Mac and Windows apps",
        },
        other: {
          mark: "partial",
          text: "Embedded Chromium (cookie import, except Google) and beta Computer Use on macOS, Windows and Linux",
        },
      },
      {
        group: "Where they differ most",
        icon: "code",
        label: "Editor and plugins",
        threadlines: {
          mark: "partial",
          text: "Inline file editing with autosave and provider plugin catalogs, plus open in your own editor",
        },
        other: {
          mark: "yes",
          text: "Built-in Monaco editor, split panes, Vim mode, file viewers and app plugin catalog",
        },
      },
      {
        group: "Agents and automation",
        icon: "agents",
        label: "Coding agents",
        threadlines: {
          text: "Claude Code, Codex, OpenCode, Muse Code, Antigravity, Grok Build, fx, Pi and community ACP agents",
        },
        other: {
          text: "40+ preconfigured CLI agents (structured chat for 20), plus any CLI agent in a terminal",
        },
      },
      {
        group: "Agents and automation",
        icon: "gauge",
        label: "Usage limits and accounts",
        threadlines: {
          text: "Usage meters, pace, Continue at reset and automatic account switching",
        },
        other: {
          text: "Live usage meters, hot-swap accounts and automatic account switching",
        },
      },
      {
        group: "Agents and automation",
        icon: "clock",
        label: "Bots, schedules and triggers",
        threadlines: {
          text: "Schedules, GitHub issues, webhooks and cloud assistants (no account)",
        },
        other: {
          text: "Schedules, CLI automations and persistent Bots for Slack, Discord, Telegram, GitHub, Linear and Google",
        },
      },
      {
        group: "Agents and automation",
        icon: "cloud",
        label: "Remote machines and cloud",
        threadlines: {
          mark: "partial",
          text: "Fleet links your Macs, Windows PCs and Linux machines over relay, LAN or SSH (no BYO cloud VMs)",
        },
        other: {
          mark: "yes",
          text: "Per-worktree SSH hosts, Remote Orca Servers (orca serve) and BYO cloud VMs",
        },
      },
      {
        group: "Agents and automation",
        icon: "phone",
        label: "Phone access",
        threadlines: {
          mark: "yes",
          text: "Home Screen web app with end-to-end encrypted push alerts",
        },
        other: {
          mark: "yes",
          text: "Native iOS and Android apps (beta) with terminal, file editing and push alerts",
        },
      },
      {
        group: "Agents and automation",
        icon: "device",
        label: "Mobile simulators",
        threadlines: {
          mark: "yes",
          text: "Live iOS Simulator and Android Emulator with markup, logs and visual diffs",
        },
        other: {
          mark: "yes",
          text: "Built-in iOS Simulator and Android emulator beside the worktree",
        },
      },
      {
        group: "Repositories, review and basics",
        icon: "pullRequest",
        label: "Git hosts and pull requests",
        threadlines: {
          mark: "yes",
          text: "GitHub, GitLab, Bitbucket Cloud, Azure DevOps, Gitea, Forgejo and Codeberg",
        },
        other: {
          mark: "yes",
          text: "GitHub (with stacked PRs), GitLab, Bitbucket Cloud, Azure DevOps and Gitea",
        },
      },
      {
        group: "Repositories, review and basics",
        icon: "issue",
        label: "Issue trackers",
        threadlines: {
          text: "GitHub, GitLab, Jira Cloud, Azure Boards, Gitea, Forgejo and Codeberg",
        },
        other: { text: "GitHub, GitLab, Linear and Jira (Cloud and self-hosted)" },
      },
      {
        group: "Repositories, review and basics",
        icon: "fork",
        label: "Multiple repos in one workspace",
        threadlines: { mark: "no", text: "One repo per project" },
        other: {
          mark: "yes",
          text: "Multi-repo task folders with aligned worktrees and unified source control",
        },
      },
      {
        group: "Repositories, review and basics",
        icon: "eye",
        label: "Diffs and browser tools",
        threadlines: {
          text: "Diff view, built-in browser with video clips and sandboxed inline HTML pages",
        },
        other: {
          text: "Inline diff annotations, AI attribution, browser Design Mode and MCP apps",
        },
      },
      {
        group: "Repositories, review and basics",
        icon: "sliders",
        label: "Themes",
        threadlines: {
          text: "Live frosted-glass art, agent-built /theme designs, VS Code imports and Showcase",
        },
        other: { text: "Plugin themes plus Ghostty and Warp terminal theme imports" },
      },
      {
        group: "Repositories, review and basics",
        icon: "dollar",
        label: "Price, license and desktop",
        threadlines: { mark: "yes", text: "Free, MIT · macOS, Windows, Linux" },
        other: { mark: "yes", text: "Free, MIT · macOS, Windows, Linux (plus Enterprise support)" },
      },
    ],
    pickThreadlines: [
      "You want Claude Code, Codex and other agents sharing one room to debug, answer side questions and run fresh parallel reviews.",
      "You want phone push alerts, Fleet across your computers and cloud assistants without creating an account.",
      "You use Jujutsu (jj) alongside or instead of Git, or host code on Forgejo or Codeberg.",
      "You want agents to control approved tabs in your real Chrome browser without an extension, or native Mac and Windows apps.",
      "You want to move a room and its child threads between your computers, or undo one thread's edits in a shared folder.",
      "You prefer a quieter workspace focused on agent threads, diffs and previews rather than a full split-pane IDE.",
    ],
    pickOther: [
      "You want a built-in Monaco editor, Vim mode, split panes, file viewers and an app plugin catalog inside every worktree.",
      "You want persistent Bots that teammates can message from Slack, Discord, Telegram, GitHub or Linear.",
      "You use per-worktree SSH hosts, headless Remote Orca Servers, BYO cloud VMs or multi-repo task folders.",
      "You want native iOS and Android companion apps (beta) with terminal input and file editing.",
      "You use Linear issues, GitHub stacked PRs, Design Mode or inline diff annotations.",
      "You rely on one of the 40+ preconfigured CLI agents or prefer switching between Chat UI and raw terminal.",
    ],
    switching: {
      heading: "Coming from Orca",
      steps: [
        {
          title: "Keep both installed while you try it",
          text: "Threadlines stores its own database and settings separately from Orca. Installing it won't touch your Orca workspaces, bots, plugins or config.",
        },
        {
          title: "Add your repositories",
          text: "Click Add project at the top of the sidebar and select your repo's main folder. Threadlines works with existing Git repos and detects Jujutsu (`.jj`) repos automatically.",
        },
        {
          title: "Pick up active worktrees",
          text: "Under the message box, open the workspace picker and look under Existing worktree to add active Orca worktrees as threads. Your uncommitted changes stay untouched; don't delete the worktree in Orca while you still use it.",
        },
        {
          title: "Check .worktreeinclude and translate setup scripts",
          text: "Threadlines reads `.worktreeinclude` with `.gitignore` syntax, so an unanchored `.env` can also match nested files like `apps/api/.env`. Prefix root-only paths with `/` (like `/.env`). If your repo uses `scripts.setup` in `orca.yaml`, click Add action in the top bar, paste the command, replace `$ORCA_ROOT_PATH` with `$THREADLINES_PROJECT_ROOT` and `$ORCA_WORKTREE_PATH` with `$THREADLINES_WORKTREE_PATH`, and turn on Run automatically on worktree creation.",
        },
        {
          title: "Connect your agents",
          text: "Open Settings › Providers. Threadlines reuses local Claude Code, Codex, OpenCode, Pi, Muse Code and fx CLI sign-ins. Sign in inside Threadlines if you use Antigravity, Grok Build or an isolated per-account profile from Orca.",
        },
        {
          title: "Pair your phone or other computers",
          text: "Open Settings › Connections to pair your phone or link another Mac, Windows PC or Linux computer in Fleet over relay, LAN or SSH. No account is needed.",
        },
      ],
      leftBehindHeading: "What stays in Orca",
      leftBehind: [
        "Past Orca chats, Bot definitions (`SOUL.md`, `MEMORY.md`), Bot connectors and scheduled automations stay in Orca. Your Git branches, commits and worktrees stay in your repos.",
        "Orca plugins, `orca.yaml` tab layouts, per-worktree SSH targets, Remote Orca Server pairings and BYO cloud VM recipes.",
        "Multi-repo task folders, Linear issue links, GitHub stacks and inline diff annotations.",
      ],
    },
    faq: [
      {
        question: "Is Orca open source, and how does it compare to Threadlines on price?",
        answer:
          "Both Threadlines and Orca are free and MIT-licensed on macOS, Windows and Linux, and both run coding agents on your own provider subscriptions or API keys. Orca also offers paid Enterprise support and requires an Orca account for Orca Relay and cloud Bot connectors like Slack, Discord, GitHub, Linear and webhooks. Threadlines has no account.",
      },
      {
        question: "Can I use Threadlines and Orca side by side?",
        answer:
          "Yes. They are separate apps with separate databases and settings. Both can open the same repositories and reuse your local CLI sign-ins for agents like Claude Code, Codex, OpenCode, Pi, Muse Code and fx.",
      },
      {
        question:
          "How do multi-agent rooms in Threadlines differ from Orca's Bots and orchestration?",
        answer:
          "In Threadlines, any thread can hold multiple agents like Claude Code and Codex in one room: participants see the shared conversation and answer side questions, while independent diff reviews start fresh without room history. In Orca, normal coding chats run one agent per tab, while Bots can run supervised workers in separate worktrees or answer mentions in a desktop-hosted Bot group.",
      },
      {
        question: "How does Threadlines compare to other Orca alternatives and competitors?",
        answer:
          "Among Orca competitors, apps like Conductor focus on macOS and hosted cloud workspaces, T3 Code focuses on native phone apps and Linear, and Orca itself builds a full split-pane agent IDE with Monaco, plugins and team bots. Threadlines takes a quieter route: multi-agent rooms, Jujutsu support, real Chrome tab control with no extension, moving rooms across Fleet computers and zero-account phone alerts.",
      },
      {
        question: "What carries over if I switch from Orca to Threadlines?",
        answer:
          "Your repositories, Git branches, active worktrees (via Existing worktree), personal skills and shared local CLI sign-ins carry over right away. Keep .worktreeinclude with leading slashes (like /.env) for root-only paths, and translate scripts.setup from orca.yaml to a Threadlines project action using $THREADLINES_PROJECT_ROOT and $THREADLINES_WORKTREE_PATH. Chat history, Bots, plugins and SSH targets stay in Orca.",
      },
      {
        question: "Does Threadlines have native iOS and Android apps like Orca?",
        answer:
          "Threadlines uses a Home Screen web app on iOS and Android with end-to-end encrypted push alerts and no account required. Orca offers native iOS and Android companion apps in beta (pairing over LAN or Tailscale without an account, or through Orca Relay with an Orca account).",
      },
    ],
    checkedOn: "2026-12-16",
    sources: [
      { label: "Orca's README", url: "https://github.com/stablyai/orca" },
      {
        label: "v1.4.312 release notes",
        url: "https://github.com/stablyai/orca/releases/tag/v1.4.312",
      },
      { label: "supported agents", url: "https://orca.dev/docs/agents/supported" },
      { label: "Chat UI docs", url: "https://orca.dev/docs/agents/native-chat" },
      { label: "Bots and connectors", url: "https://orca.dev/docs/bots/connectors" },
      { label: "mobile companion", url: "https://orca.dev/docs/mobile" },
      { label: "ways to run", url: "https://orca.dev/docs/ways-to-run" },
      { label: "hosted reviews", url: "https://orca.dev/docs/review/github" },
      { label: "Computer Use docs", url: "https://orca.dev/docs/cli/computer-use" },
      { label: "orca.yaml reference", url: "https://orca.dev/docs/model/orca-yaml" },
    ],
  },
  {
    slug: "paradev",
    name: "Paradev",
    maker: "Paradev, formerly Superset",
    title: "Paradev (Superset) alternative for Windows and Linux: Threadlines vs Paradev",
    description:
      "Comparing Paradev (Superset) alternatives? Both are MIT. Threadlines adds supported Windows and Linux builds, multi-agent rooms, Jujutsu, and free Fleet and phone alerts.",
    headline: "A Paradev (Superset) alternative for Windows and Linux",
    summary:
      "Formerly Superset. MIT-licensed Mac app with paid Pro plans for cloud workspaces, mobile and automations. Threadlines adds Windows, multi-agent rooms and free Fleet.",
    intro:
      "Paradev, formerly Superset, is an MIT-licensed Mac app with paid plans for cloud workspaces, remote access, automations and mobile apps. Threadlines is MIT-licensed too, adding supported Windows and Linux builds, multi-agent rooms, Jujutsu, and free Fleet and phone alerts.",
    otherVersion: "2.0.19",
    rows: [
      {
        group: "Where they differ most",
        icon: "monitor",
        label: "Desktop platforms",
        threadlines: {
          mark: "yes",
          text: "macOS, Windows and Linux (x64 AppImage across distros)",
        },
        other: {
          mark: "partial",
          text: "macOS supported; experimental, untested Linux x64 AppImage and .deb; Windows planned with no date",
        },
      },
      {
        group: "Where they differ most",
        icon: "dollar",
        label: "Price and paid features",
        threadlines: {
          mark: "yes",
          text: "100% free (MIT) including Fleet, phone push alerts, schedules and webhooks; no Threadlines account",
        },
        other: {
          mark: "partial",
          text: "Free for 1 user locally (MIT); Pro ($20/user/mo, $16 yearly, up to 5 users), Team ($60/user/mo, $54 yearly), Ultra ($200/user/mo) and Enterprise unlock cloud workspaces, remote access, mobile, automations, Linear and Slack",
        },
      },
      {
        group: "Where they differ most",
        icon: "message",
        label: "Multi-agent rooms",
        threadlines: {
          mark: "yes",
          text: "Invite Claude Code, Codex and other providers into one room; Claude and Codex answer side questions, and supported providers run fresh parallel diff reviews",
        },
        other: {
          mark: "partial",
          text: "One agent per session; split panes and Continue with another agent handoff seed a new session with recent context",
        },
      },
      {
        group: "Where they differ most",
        icon: "cloud",
        label: "Cloud workspaces",
        threadlines: {
          mark: "no",
          text: "Local-first; agents run on your computers (no hosted cloud VMs)",
        },
        other: {
          mark: "yes",
          text: "Hosted cloud workspaces on Pro, Team and Ultra (up to 20 GitHub repos per environment) plus Bring Your Own Cloud on Linux",
        },
      },
      {
        group: "Where they differ most",
        icon: "branch",
        label: "Version control",
        threadlines: {
          mark: "yes",
          text: "Git and Jujutsu (jj), including standalone and colocated .jj repos",
        },
        other: {
          mark: "partial",
          text: "Git worktrees for projects and scratch sessions without a repo (no Jujutsu)",
        },
      },
      {
        group: "Where they differ most",
        icon: "phone",
        label: "Phone access and alerts",
        threadlines: {
          mark: "yes",
          text: "Free Home Screen web app on iOS and Android with E2E encrypted push alerts today and no account",
        },
        other: {
          mark: "partial",
          text: "Native iPhone/iPad (iOS/iPadOS 26+) and Android apps on Pro+; push notifications listed as coming",
        },
      },
      {
        group: "Where they differ most",
        icon: "clock",
        label: "Automations and triggers",
        threadlines: {
          mark: "partial",
          text: "Free local schedules, GitHub issues, webhooks and cloud assistants (no account; schedules need the app running)",
        },
        other: {
          mark: "yes",
          text: "On Pro+ (Microsoft Teams triggers need Enterprise): schedules plus GitHub, Slack, Linear, Sentry, Notion, Microsoft Teams and webhooks on local hosts or cloud",
        },
      },
      {
        group: "Remote, agents and testing",
        icon: "computers",
        label: "Your other computers",
        threadlines: {
          mark: "yes",
          text: "Free Fleet links Macs, Windows PCs and Linux over relay, LAN or SSH, and moves rooms and child families across computers (wait or stop if busy)",
        },
        other: {
          mark: "partial",
          text: "Paradev Relay, SSH host setup and port forwarding on Pro+; workspaces stay on the host machine",
        },
      },
      {
        group: "Remote, agents and testing",
        icon: "agents",
        label: "Coding agents",
        threadlines: {
          text: "Claude Code, Codex, OpenCode, Muse Code, Antigravity, Grok Build, fx, Pi and community ACP agents",
        },
        other: {
          text: "20+ built-in CLI agents including Claude Code, Codex, Amp, Gemini CLI, Copilot, OpenCode, Cursor Agent, Droid, Devin and Kiro (CLI/Chat toggle over ACP for Claude Code, Codex, OpenCode, Antigravity and Pi)",
        },
      },
      {
        group: "Remote, agents and testing",
        icon: "gauge",
        label: "Usage limits and accounts",
        threadlines: {
          text: "5-hour/weekly pace meters, Continue at reset, multiple Claude and Codex accounts and opt-in automatic account switching on single-agent threads",
        },
        other: {
          text: "Token-cost analytics, subscription quota meters, ordered multiple accounts (picks first available account at launch; manual Switch account on limit cards)",
        },
      },
      {
        group: "Remote, agents and testing",
        icon: "globe",
        label: "Browser and desktop control",
        threadlines: {
          mark: "yes",
          text: "Built-in browser with inline video clips across all platforms, plus built-in real Chrome 144+ tab control (no extension) and native app control on macOS and Windows",
        },
        other: {
          mark: "yes",
          text: "Built-in browser with DevTools, Design Mode and extensions, plus optional third-party Browser Use (real Chrome) and Cua Driver or Peekaboo (native apps)",
        },
      },
      {
        group: "Remote, agents and testing",
        icon: "device",
        label: "Mobile simulators",
        threadlines: {
          mark: "yes",
          text: "Live iOS Simulator and Android Emulator with markup, logs and visual diffs",
        },
        other: {
          mark: "no",
          text: "No built-in iOS Simulator or Android Emulator pane",
        },
      },
      {
        group: "Remote, agents and testing",
        icon: "terminal",
        label: "Terminal, CLI and SDK",
        threadlines: {
          mark: "yes",
          text: "Built-in terminal plus threadlines CLI and MCP server so terminal agents can start and manage threads",
        },
        other: {
          mark: "yes",
          text: "Daemon-backed terminals that survive restarts, paradev/superset CLI, SDK and MCP server",
        },
      },
      {
        group: "Repositories, review and teams",
        icon: "pullRequest",
        label: "Git hosts and pull requests",
        threadlines: {
          mark: "yes",
          text: "GitHub, GitLab, Bitbucket Cloud, Azure DevOps, Gitea, Forgejo and Codeberg with fix switches for checks and review comments, plus auto-merge on GitHub, GitLab and Azure DevOps",
        },
        other: {
          mark: "partial",
          text: "Full GitHub PR split-view via gh CLI with checks, review threads and stacked PRs; non-GitHub repos work locally without cross-machine identity",
        },
      },
      {
        group: "Repositories, review and teams",
        icon: "issue",
        label: "Issue trackers and plugins",
        threadlines: {
          text: "Built-in issue inbox for GitHub, GitLab, Jira Cloud, Azure Boards, Gitea, Forgejo and Codeberg, plus provider plugin catalogs",
        },
        other: {
          text: "MCP plugins for GitHub, GitLab.com, Linear, Sentry, Slack, Notion, Stripe, Supabase, Gmail and more (Linear and Slack integrations on Pro+)",
        },
      },
      {
        group: "Repositories, review and teams",
        icon: "undo",
        label: "Undo in a shared folder",
        threadlines: {
          mark: "yes",
          text: "Undoes only that thread's changes, even when several threads share one folder",
        },
        other: {
          mark: "partial",
          text: "One branch per Git worktree workspace; no per-thread undo inside a shared checkout",
        },
      },
      {
        group: "Repositories, review and teams",
        icon: "eye",
        label: "Editor, diffs and pages",
        threadlines: {
          text: "Side-by-side diffs, inline file editing with autosave, sandboxed inline HTML pages, live frosted-glass /theme art and VS Code theme imports",
        },
        other: {
          text: "Built-in file editor with auto-save, split/unified diffs, publishable Pages and custom JSON themes",
        },
      },
      {
        group: "Repositories, review and teams",
        icon: "shield",
        label: "Teams and enterprise",
        threadlines: {
          mark: "no",
          text: "Personal MIT desktop app; no hosted team billing, SAML SSO, SCIM or SOC 2 Type II",
        },
        other: {
          mark: "yes",
          text: "Pro, Team, Ultra and Enterprise plans with org workspaces, shared cloud pools, SAML SSO, SCIM, audit logs and SOC 2 Type II",
        },
      },
    ],
    pickThreadlines: [
      "You work on Windows or Linux and want a supported desktop app, not an experimental build.",
      "You want Claude Code, Codex and other providers sharing one room, with side questions from Claude and Codex and fresh parallel diff reviews.",
      "You want remote access across your computers (Fleet), phone push alerts today, schedules and webhooks free with no account.",
      "You use Jujutsu (jj) alongside or instead of Git, or host code on GitLab, Bitbucket Cloud, Azure DevOps, Gitea, Forgejo or Codeberg.",
      "You want built-in iOS Simulator and Android Emulator testing, built-in real Chrome tab control (no extension or separate CLI) on macOS and Windows, or moving rooms between computers.",
    ],
    pickOther: [
      "You want hosted Cloud Workspaces (with up to 20 GitHub repos per environment) or Bring Your Own Cloud on a Linux server.",
      "You want automations triggered by Slack, Linear, Sentry, Notion or Microsoft Teams, or MCP plugins for services like Stripe and Supabase.",
      "You want native iPhone, iPad and Android apps, browser Design Mode, stacked GitHub PRs or daemon-backed terminals that survive restarts.",
      "You rely on one of Paradev's 20+ built-in CLI agents like Amp, Copilot, Cursor Agent, Droid, Devin or Kiro, or switching a live session between CLI and Chat.",
      "Your team needs shared cloud usage pools, SAML SSO, SCIM provisioning, audit logs or a SOC 2 Type II report.",
    ],
    switching: {
      heading: "Coming from Paradev (Superset)",
      steps: [
        {
          title: "Keep both apps installed while you try it",
          text: "Threadlines stores its database and settings separately from `~/.paradev` (and `~/.superset`). Installing it won't touch your Paradev workspaces, cloud environments or automations.",
        },
        {
          title: "Add your repositories",
          text: "Click Add project at the top of the sidebar and select your repo's main folder. Threadlines works with existing Git repos and detects Jujutsu (`.jj`) repos automatically.",
        },
        {
          title: "Pick up active Paradev worktrees",
          text: "Paradev stores local worktrees under `~/.paradev/worktrees/` (or `~/.superset/worktrees/`). Open the workspace picker under the message box and look under Existing worktree to add active ones as threads without touching uncommitted work. Don't delete the workspace in Paradev while you still use it.",
        },
        {
          title: "Translate .paradev/config.json lifecycle scripts",
          text: "If your repo uses `setup` or `run` commands in `.paradev/config.json` (or `.superset/config.json`), click Add action in the top bar and paste each command. Replace `$SUPERSET_ROOT_PATH` or `$PARADEV_ROOT_PATH` with `$THREADLINES_PROJECT_ROOT`. For worktree setup scripts, replace `$SUPERSET_WORKSPACE_PATH` or `$PARADEV_WORKSPACE_PATH` with `$THREADLINES_WORKTREE_PATH` and turn on Run automatically on worktree creation; for `run` commands that also run in your main checkout, use `$PWD` or `${THREADLINES_WORKTREE_PATH:-$THREADLINES_PROJECT_ROOT}` instead, because `$THREADLINES_WORKTREE_PATH` is only set in worktrees. Scripts that depend on `$SUPERSET_WORKSPACE_NAME` or `$PARADEV_WORKSPACE_NAME` need a manual replacement, since Threadlines doesn't set an equivalent variable.",
        },
        {
          title: "Connect your agents",
          text: "Open Settings › Providers. Threadlines reuses local Claude Code, Codex, OpenCode, Pi, Muse Code and fx CLI sign-ins. Sign in inside Threadlines if you use Grok Build or Antigravity (if you used Antigravity through a Paradev Managed key, sign in with your own Google account in Threadlines).",
        },
        {
          title: "Link your phone or other computers without an account",
          text: "Open Settings › Connections to pair your phone for push alerts or link Macs, Windows PCs and Linux boxes in Fleet over relay, LAN or SSH. No account or subscription is needed.",
        },
      ],
      leftBehindHeading: "What stays in Paradev",
      leftBehind: [
        "Past Paradev sessions, terminal scrollback, published Pages and scratch sessions in `~/.paradev/sessions/`. Your Git branches, commits and worktrees stay in your repos.",
        "Cloud Workspaces, Bring Your Own Cloud hosts, Paradev Relay pairings, Paradev MCP plugins and Pro/Enterprise automations (Slack, Linear, Sentry, Notion, Teams).",
        "`.paradev/config.json` (or `.superset/config.json`) teardown hooks, browser Design Mode state and custom Paradev JSON themes.",
      ],
    },
    faq: [
      {
        question: "Is Paradev the same as Superset?",
        answer:
          "Yes. Superset renamed itself Paradev in October 2026. Existing .superset/ repo configs still work, ~/.superset migrates to ~/.paradev with a symlink, and both paradev and superset CLI commands are supported.",
      },
      {
        question: "Is Paradev open source, and how does it compare to Threadlines on price?",
        answer:
          "Both Threadlines and Paradev are MIT-licensed. Threadlines is 100% free with no account, including Fleet remote access, phone push alerts, schedules and webhooks. Paradev's desktop app and local workspaces are free for 1 user, while Pro ($20/user/month or $16 billed yearly, up to 5 users), Team ($60/user/month or $54 billed yearly), Ultra ($200/user/month) and Enterprise unlock Cloud Workspaces, Remote Access, mobile apps, automations, Linear and Slack integrations.",
      },
      {
        question: "Does Paradev run on Windows or Linux?",
        answer:
          "Paradev supports macOS (Apple Silicon and Intel). It ships an experimental, untested Linux x64 AppImage and .deb with each release, and its FAQ lists Windows as planned with no date. Threadlines ships supported desktop builds for macOS, Windows and Linux (x64 AppImage across distros) today.",
      },
      {
        question: "How do multi-agent rooms in Threadlines differ from Paradev?",
        answer:
          "In Threadlines, you can invite Claude Code, Codex and other providers into the same room: participants share the conversation, Claude and Codex answer side questions, and supported providers run fresh parallel diff reviews without room history. Paradev runs one agent per session, with split panes or a Continue with another agent handoff that seeds a fresh session with recent context.",
      },
      {
        question: "What carries over if I switch from Paradev (Superset) to Threadlines?",
        answer:
          "Your repositories, Git branches, active worktrees in ~/.paradev/worktrees/ (via Existing worktree) and local CLI sign-ins for Claude Code, Codex, OpenCode, Pi, Muse Code and fx carry over. Translate setup and run commands from .paradev/config.json (or .superset/config.json) to Threadlines project actions using $THREADLINES_PROJECT_ROOT and $THREADLINES_WORKTREE_PATH (or $PWD for local run actions). Cloud Workspaces, automations, Paradev MCP plugins and past sessions stay in Paradev.",
      },
      {
        question: "How does Threadlines compare to other Paradev (Superset) alternatives?",
        answer:
          "Among Paradev alternatives, Conductor focuses on macOS and cloud workspaces, Orca focuses on a split-pane IDE with Monaco and bots, and T3 Code focuses on native mobile apps and Linear. Threadlines focuses on cross-platform Mac, Windows and Linux support, multi-agent rooms, Jujutsu, seven Git hosts, live mobile simulators, built-in real Chrome tab control with no extension on macOS and Windows, and free Fleet and phone push alerts with no account.",
      },
    ],
    checkedOn: "2026-12-16",
    sources: [
      { label: "Paradev's README", url: "https://github.com/ParadevAI/Paradev" },
      {
        label: "MIT license",
        url: "https://github.com/ParadevAI/Paradev/blob/main/LICENSE.md",
      },
      {
        label: "v2.0.19 release",
        url: "https://github.com/ParadevAI/Paradev/releases/tag/desktop-v2.0.19",
      },
      { label: "Paradev's FAQ", url: "https://docs.paradev.com/faq" },
      { label: "pricing", url: "https://paradev.com/pricing" },
      { label: "AI agents", url: "https://docs.paradev.com/agent-integration" },
      { label: "chat interface", url: "https://docs.paradev.com/chat" },
      { label: "agent sessions", url: "https://docs.paradev.com/agent-sessions" },
      { label: "usage and accounts", url: "https://docs.paradev.com/usage" },
      { label: "automations", url: "https://docs.paradev.com/automations" },
      { label: "remote access", url: "https://docs.paradev.com/remote-access" },
      { label: "cloud workspaces", url: "https://docs.paradev.com/cloud-workspaces" },
      { label: "Bring Your Own Cloud", url: "https://docs.paradev.com/bring-your-own-cloud" },
      { label: "mobile app", url: "https://docs.paradev.com/mobile" },
      { label: "in-app browser", url: "https://docs.paradev.com/browser" },
      { label: "computer control", url: "https://docs.paradev.com/computer" },
      { label: "pull requests", url: "https://docs.paradev.com/pull-requests" },
      { label: "plugins", url: "https://docs.paradev.com/plugins/available" },
      { label: "lifecycle scripts", url: "https://docs.paradev.com/setup-teardown-scripts" },
      { label: "MCP server", url: "https://docs.paradev.com/mcp-server" },
    ],
  },
  {
    slug: "emdash",
    name: "Emdash",
    maker: "General Action",
    title: "Emdash alternative: Threadlines vs Emdash Classic",
    description:
      "Comparing Emdash alternatives? Both apps are free and open source. Threadlines stays desktop-first with multi-agent rooms, Jujutsu, phone alerts and Fleet.",
    headline: "An Emdash alternative with multi-agent rooms and Fleet",
    summary:
      "Apache-2.0 desktop app now receiving fixes as Emdash Classic while new work moves to Emdash 2.0. Threadlines adds rooms, Jujutsu, phone alerts and Fleet.",
    intro:
      "Emdash Classic is a free, Apache-2.0 desktop app with 35 agent CLIs, 12 issue trackers and SSH remote servers, while new development has moved to Emdash 2.0 (early access). Threadlines is free, MIT-licensed and actively built on desktop, adding multi-agent rooms, Jujutsu, phone alerts and Fleet.",
    otherVersion: "1.2.19",
    status: {
      heading: "Emdash Classic vs Emdash 2.0",
      text: "On November 5, 2026, General Action renamed the open-source desktop app to Emdash Classic and opened early access for Emdash 2.0, a team product that runs agents on your own infrastructure or Emdash cloud. Emdash Classic stays Apache-2.0 and still gets fixes, while new development has moved to Emdash 2.0.",
      timeline: [
        {
          date: "Nov 5",
          text: "Emdash 2.0 announced (early access); desktop app renamed Emdash Classic.",
        },
        { date: "Dec 10", text: "Emdash Classic v1.2.19 released with bug fixes." },
      ],
      label: "New work moved to 2.0",
      announcement: {
        label: "Read Emdash's post",
        url: "https://emdash.com/blog/whats-next-for-emdash",
      },
    },
    rows: [
      {
        group: "Where they differ most",
        icon: "message",
        label: "Multi-agent rooms",
        threadlines: {
          mark: "yes",
          text: "Invite Claude Code, Codex and other providers into one room; Claude and Codex answer side questions, and supported providers run fresh parallel diff reviews",
        },
        other: {
          mark: "partial",
          text: "Several chats per task, one agent each",
        },
      },
      {
        group: "Where they differ most",
        icon: "issue",
        label: "Issue trackers",
        threadlines: {
          mark: "partial",
          text: "Built-in inbox for 7 trackers: GitHub, GitLab, Jira Cloud, Azure Boards, Gitea, Forgejo and Codeberg",
        },
        other: {
          mark: "yes",
          text: "Create tasks from 12 trackers: Linear, Asana, Monday.com, Trello, GitHub, Jira, GitLab, Plane, Forgejo, Featurebase, Plain and Notion",
        },
      },
      {
        group: "Where they differ most",
        icon: "branch",
        label: "Version control",
        threadlines: {
          mark: "yes",
          text: "Git and Jujutsu (jj), including standalone and colocated .jj repos",
        },
        other: {
          mark: "partial",
          text: "Git worktrees (on by default) or repo root; no Jujutsu",
        },
      },
      {
        group: "Where they differ most",
        icon: "phone",
        label: "Phone access and alerts",
        threadlines: {
          mark: "yes",
          text: "Free Home Screen web app on iOS and Android with E2E encrypted push alerts and no Threadlines account",
        },
        other: {
          mark: "no",
          text: "Desktop-only in Emdash Classic (phone handoff advertised for Emdash 2.0 early access)",
        },
      },
      {
        group: "Where they differ most",
        icon: "code",
        label: "Built-in editor and LSPs",
        threadlines: {
          mark: "partial",
          text: "Side-by-side diffs, inline file editing with autosave, sandboxed inline HTML pages, plus open in your own editor",
        },
        other: {
          mark: "yes",
          text: "Built-in code editor with file tree, preview tabs, CSV viewer and bundled LSP language intelligence locally and over SSH",
        },
      },
      {
        group: "Where they differ most",
        icon: "globe",
        label: "Browser and desktop control",
        threadlines: {
          mark: "yes",
          text: "Built-in browser with inline video clips across all platforms, plus built-in real Chrome 144+ tab control (no extension) and native app control on macOS and Windows",
        },
        other: {
          mark: "partial",
          text: "In-app tabbed browser with dev-server detection and remote SSH port forwarding; no real Chrome or native app control",
        },
      },
      {
        group: "Where they differ most",
        icon: "device",
        label: "Mobile simulators",
        threadlines: {
          mark: "yes",
          text: "Live iOS Simulator and Android Emulator with markup, logs and visual diffs",
        },
        other: {
          mark: "no",
          text: "No built-in iOS Simulator or Android Emulator pane",
        },
      },
      {
        group: "Remote, agents and automation",
        icon: "computers",
        label: "Your other computers",
        threadlines: {
          mark: "yes",
          text: "Fleet links Macs, Windows PCs and Linux over relay, LAN or SSH (no account) and moves rooms and child families across computers (wait or stop if busy)",
        },
        other: {
          mark: "yes",
          text: "SSH/SFTP Workspace Server with no public port, remote LSPs, port forwarding and tmux persistence; tasks stay on the host machine",
        },
      },
      {
        group: "Remote, agents and automation",
        icon: "clock",
        label: "Schedules and event triggers",
        threadlines: {
          mark: "partial",
          text: "Local schedules (1 catch-up within 7 days), GitHub issues, webhooks and cloud assistants (no account; schedules need the app running)",
        },
        other: {
          mark: "partial",
          text: "Cron schedules on local or remote machines (remote Workspace Server runs schedules with desktop closed); no webhook triggers",
        },
      },
      {
        group: "Remote, agents and automation",
        icon: "agents",
        label: "Coding agents",
        threadlines: {
          text: "Claude Code, Codex, OpenCode, Muse Code, Antigravity, Grok Build, fx, Pi and community ACP agents",
        },
        other: {
          text: "Auto-detects 35 coding agent CLIs (Claude Code, Codex, Cursor, OpenCode, Amp, Devin, Qwen Code, Droid, Copilot, Antigravity and more) in Chat UI or terminal",
        },
      },
      {
        group: "Remote, agents and automation",
        icon: "gauge",
        label: "Usage limits and accounts",
        threadlines: {
          mark: "yes",
          text: "5-hour/weekly pace meters, Continue at reset, multiple Claude and Codex accounts and opt-in automatic account switching on single-agent threads",
        },
        other: {
          mark: "partial",
          text: "Multiple GitHub accounts selectable per project; agent CLIs use local CLI sign-ins without built-in multi-account switching",
        },
      },
      {
        group: "Remote, agents and automation",
        icon: "undo",
        label: "Undo in a shared folder",
        threadlines: {
          mark: "yes",
          text: "Undoes only that thread's changes, even when several threads share one folder",
        },
        other: {
          mark: "partial",
          text: "Git worktrees isolate parallel tasks by default; no per-thread undo inside a shared checkout",
        },
      },
      {
        group: "Repositories, platforms and license",
        icon: "pullRequest",
        label: "Git hosts and pull requests",
        threadlines: {
          mark: "yes",
          text: "GitHub, GitLab, Bitbucket Cloud, Azure DevOps, Gitea, Forgejo and Codeberg with fix switches for checks and review comments, plus auto-merge on GitHub, GitLab and Azure DevOps",
        },
        other: {
          mark: "partial",
          text: "GitHub PR files, commits, Actions checks, review comments and merge, with per-project GitHub accounts",
        },
      },
      {
        group: "Repositories, platforms and license",
        icon: "monitor",
        label: "Desktop platforms",
        threadlines: {
          text: "macOS, Windows and Linux (x64 AppImage across distros)",
        },
        other: {
          text: "macOS (Intel, Apple Silicon, Homebrew), Windows (x64 .exe/.msi), Linux x64 and ARM64 (AppImage, .deb, .rpm)",
        },
      },
      {
        group: "Repositories, platforms and license",
        icon: "dollar",
        label: "Price, license and accounts",
        threadlines: { mark: "yes", text: "Free, MIT-licensed, no account needed" },
        other: {
          mark: "yes",
          text: "Free, Apache 2.0, no account needed locally (optional Emdash account or GitHub CLI/device flow for GitHub features)",
        },
      },
      {
        group: "Repositories, platforms and license",
        icon: "sliders",
        label: "Development status",
        threadlines: { mark: "yes", text: "Actively developed open-source desktop app" },
        other: {
          mark: "partial",
          text: "Emdash Classic still receives fixes; new development moved to Emdash 2.0 (early access)",
        },
      },
    ],
    pickThreadlines: [
      "You want an actively developed open-source desktop app rather than waiting on Emdash 2.0.",
      "You want Claude Code, Codex and other providers sharing one room, with side questions from Claude and Codex and fresh parallel diff reviews.",
      "You want phone access with E2E encrypted push alerts today, webhooks, and moving rooms across Fleet computers with no account.",
      "You use Jujutsu (jj), GitLab, Bitbucket Cloud, Azure DevOps, Gitea or Codeberg for pull requests, or want built-in real Chrome tab control (no extension) and live mobile simulators.",
    ],
    pickOther: [
      "You start most tasks from Linear, Asana, Monday.com, Trello, Plane, Featurebase, Plain or Notion issues.",
      "You want a built-in code editor with bundled LSP language intelligence (including over SSH) and tmux session persistence on remote servers.",
      "You want remote schedules that run on an SSH Workspace Server even while your laptop app is closed, or per-project multi-GitHub account switching.",
      "You need Linux ARM64 packages (.AppImage, .deb, .rpm) or rely on one of Emdash Classic's 35 agent CLIs like Amp, Qwen Code, Copilot or Junie.",
    ],
    switching: {
      heading: "Coming from Emdash Classic",
      steps: [
        {
          title: "Keep both apps installed while you try it",
          text: "Threadlines stores its own SQLite database and settings separately from Emdash Classic, so installing it won't touch your Emdash tasks, worktrees or config.",
        },
        {
          title: "Add your repositories",
          text: "Click Add project at the top of the sidebar and select your repo's main folder. Threadlines works with existing Git repos and detects Jujutsu (`.jj`) repos automatically.",
        },
        {
          title: "Pick up active Emdash worktrees",
          text: "Emdash Classic stores task worktrees under `~/emdash/worktrees` by default (unless overridden in Project Settings). Open the workspace picker under the message box and choose Existing worktree to add active ones as threads without touching uncommitted work. Don't delete the task in Emdash while you still use its worktree.",
        },
        {
          title: "Move .emdash.json scripts, env vars and preserve patterns",
          text: "If your repo uses `.emdash.json` or Project Settings for `prepare`, `setup` or `run` commands, click Add action in the top bar, combine any `prepare`/`setup` steps you need on new worktrees, test locally and turn on Run automatically on worktree creation. Move preserve patterns (like `.env`) into `.worktreeinclude` using `.gitignore` syntax with leading slashes for root-only paths (like `/.env`); files must be gitignored to be copied, and PR worktrees skip secret copies. Move any per-project environment variables from Emdash Project Settings into a gitignored `.env` file or your shell.",
        },
        {
          title: "Connect your agents",
          text: "Open Settings › Providers. Threadlines reuses local Claude Code, Codex, OpenCode, Pi, Muse Code and fx CLI sign-ins. Sign in inside Threadlines if you use Antigravity or Grok Build.",
        },
        {
          title: "Pair your phone or link other computers",
          text: "Open Settings › Connections to pair your phone for E2E encrypted push alerts or link Macs, Windows PCs and Linux boxes in Fleet over relay, LAN or SSH with no account.",
        },
      ],
      leftBehindHeading: "What stays in Emdash Classic",
      leftBehind: [
        "Past Emdash Classic chats, task lists, Prompt Library entries and local SQLite state. Your Git branches, commits and worktrees stay in your repos.",
        "Emdash Classic's SSH Workspace Server pairings, remote cron schedules, tmux session management, per-project environment variables and multi-GitHub account mappings.",
        "`.emdash.json` teardown scripts, shell setup overrides and connections to trackers Threadlines doesn't integrate natively (Linear, Asana, Monday.com, Trello, Plane, Featurebase, Plain, Notion).",
      ],
    },
    faq: [
      {
        question: "What happened to Emdash, and what is Emdash Classic?",
        answer:
          "On November 5, 2026, General Action renamed its open-source Apache-2.0 desktop app to Emdash Classic and opened early access for Emdash 2.0, a team product that runs agents on your own infrastructure or Emdash cloud. Emdash Classic stays open source and continues receiving fixes, while new feature development moved to Emdash 2.0.",
      },
      {
        question: "Are Emdash Classic and Threadlines both free and open source?",
        answer:
          "Yes. Emdash Classic is free and Apache-2.0 licensed, and Threadlines is free and MIT-licensed. Both run local coding agents on your own provider subscriptions or API keys with no account required locally.",
      },
      {
        question: "How do multi-agent rooms in Threadlines compare to Emdash tasks?",
        answer:
          "In Threadlines, you can invite Claude Code, Codex and other providers into the same room: participants share the conversation, Claude and Codex answer side questions, and supported providers run fresh parallel diff reviews without room history. In Emdash Classic, a task can hold several separate chats, one agent per chat.",
      },
      {
        question: "How does remote development compare between Threadlines Fleet and Emdash SSH?",
        answer:
          "Emdash Classic runs a Workspace Server on remote hosts over SSH/SFTP with remote LSPs, tmux persistence and remote cron schedules that run while your laptop app is closed. Threadlines Fleet links Macs, Windows PCs and Linux machines over relay, LAN or SSH with no account, lets you move rooms and child families across computers, and adds Home Screen phone push alerts.",
      },
      {
        question: "What carries over if I switch from Emdash Classic to Threadlines?",
        answer:
          "Your repositories, Git branches, active worktrees in ~/emdash/worktrees (via Existing worktree) and local CLI sign-ins for Claude Code, Codex, OpenCode, Pi, Muse Code and fx carry over. Move prepare, setup and run scripts from .emdash.json into Threadlines project actions and gitignored preserve patterns into .worktreeinclude. Past chats, per-project env settings, remote Workspace Server schedules and Linear/Asana/Notion links stay in Emdash Classic.",
      },
      {
        question: "Can I run Threadlines and Emdash Classic side by side?",
        answer:
          "Yes. They use separate databases and settings folders, and both can open the same Git repositories using your installed agent CLIs.",
      },
    ],
    checkedOn: "2026-12-16",
    sources: [
      { label: "Emdash Classic README", url: "https://github.com/generalaction/emdash" },
      {
        label: "v1.2.19 release",
        url: "https://github.com/generalaction/emdash/releases/tag/v1.2.19",
      },
      { label: "What's next for Emdash", url: "https://emdash.com/blog/whats-next-for-emdash" },
      { label: "Emdash homepage", url: "https://emdash.com" },
      { label: "installation", url: "https://emdash.com/docs/installation" },
      { label: "tasks", url: "https://emdash.com/docs/tasks" },
      { label: "passing issues", url: "https://emdash.com/docs/issues" },
      { label: "providers", url: "https://emdash.com/docs/providers" },
      { label: "project settings", url: "https://emdash.com/docs/project-config" },
      { label: "file editor", url: "https://emdash.com/docs/file-editor" },
      { label: "in-app browser", url: "https://emdash.com/docs/in-app-browser" },
      { label: "diff view", url: "https://emdash.com/docs/diff-view" },
      { label: "GitHub accounts", url: "https://emdash.com/docs/github-accounts" },
      { label: "remote development", url: "https://emdash.com/docs/remote-development" },
      { label: "tmux sessions", url: "https://emdash.com/docs/tmux-sessions" },
      { label: "automations", url: "https://emdash.com/docs/automations" },
      { label: "CI checks", url: "https://emdash.com/docs/ci-checks" },
    ],
  },
  {
    slug: "monocode",
    name: "MonoCode",
    maker: "hardbeat920",
    title: "MonoCode alternative: Threadlines vs MonoCode",
    description:
      "Comparing MonoCode alternatives? Both are free and MIT-licensed. Threadlines adds multi-agent rooms, Jujutsu, real Chrome control, simulators and Fleet.",
    headline: "A MonoCode alternative with multi-agent rooms and Fleet",
    summary:
      "Free, MIT-licensed Tauri app (plus experimental Rust/GPUI Native preview) with eleven agents, Monos and an Inbox. Threadlines adds rooms, Jujutsu, Chrome control and Fleet.",
    intro:
      "MonoCode is a free, MIT-licensed desktop app (React/Tauri, plus an experimental Rust + GPUI Native preview) with eleven agents, Monos and a pull-request Inbox. Threadlines is free and MIT-licensed too, adding multi-agent rooms, Jujutsu, real Chrome control, mobile simulators and Fleet.",
    otherVersion: "0.16.0",
    rows: [
      {
        group: "Where they differ most",
        icon: "message",
        label: "Multi-agent rooms",
        threadlines: {
          mark: "yes",
          text: "Invite Claude Code, Codex and other providers into one room; Claude and Codex answer side questions, and supported providers run fresh parallel diff reviews",
        },
        other: {
          mark: "partial",
          text: "One agent per session tab, with split panes, handoffs, lead-agent delegation (up to 4 workers across providers), /operator and experimental Monos",
        },
      },
      {
        group: "Where they differ most",
        icon: "globe",
        label: "Browser and desktop control",
        threadlines: {
          mark: "yes",
          text: "Built-in browser with inline video clips across all platforms, plus built-in real Chrome 144+ tab control (no extension) and native app control on macOS and Windows",
        },
        other: {
          mark: "no",
          text: "No built-in browser, real Chrome tab control or native app control (links open in your external browser)",
        },
      },
      {
        group: "Where they differ most",
        icon: "device",
        label: "Mobile simulators",
        threadlines: {
          mark: "yes",
          text: "Live iOS Simulator and Android Emulator with markup, logs and visual diffs",
        },
        other: {
          mark: "no",
          text: "No built-in iOS Simulator or Android Emulator pane",
        },
      },
      {
        group: "Where they differ most",
        icon: "branch",
        label: "Version control",
        threadlines: {
          mark: "yes",
          text: "Git and Jujutsu (jj), including standalone and colocated .jj repos",
        },
        other: {
          mark: "partial",
          text: "Git worktrees and a searchable Git history graph (no Jujutsu)",
        },
      },
      {
        group: "Where they differ most",
        icon: "computers",
        label: "Your other computers",
        threadlines: {
          mark: "yes",
          text: "Fleet links Macs, Windows PCs and Linux over relay, LAN or SSH (no account) and moves rooms and child families across computers (wait or stop if busy)",
        },
        other: {
          mark: "partial",
          text: "Experimental SSH remote hosts for macOS, Linux and Windows with auto-installed host services (sessions stay on that host)",
        },
      },
      {
        group: "Where they differ most",
        icon: "terminal",
        label: "Agents in your terminal",
        threadlines: {
          mark: "yes",
          text: "Built-in terminal plus threadlines CLI and MCP server so terminal agents can start and manage threads",
        },
        other: {
          mark: "partial",
          text: "In-app /operator CLI lets sessions inside MonoCode spawn and manage sibling sessions (not external terminal agents)",
        },
      },
      {
        group: "Where they differ most",
        icon: "phone",
        label: "Phone access and alerts",
        threadlines: {
          mark: "yes",
          text: "Free Home Screen web app on iOS and Android with E2E encrypted push alerts today and no account",
        },
        other: {
          mark: "partial",
          text: "Expo iPhone app (invite-only TestFlight beta, Android build from source) paired over QUIC; iPhone push alerts in experimental Native preview (Android stays in-app)",
        },
      },
      {
        group: "Agents, automation and accounts",
        icon: "agents",
        label: "Coding agents",
        threadlines: {
          text: "Claude Code, Codex, OpenCode, Muse Code, Antigravity, Grok Build, fx, Pi and community ACP agents",
        },
        other: {
          text: "Eleven built-in CLIs: Claude Code, Codex, Cursor, Grok Build, OpenCode, Antigravity (macOS/Linux), Pi, omp, fx, Hermes Agent and Devin",
        },
      },
      {
        group: "Agents, automation and accounts",
        icon: "clock",
        label: "Schedules and event tasks",
        threadlines: {
          mark: "yes",
          text: "Local schedules (1 catch-up within 7 days), GitHub issues, webhooks and cloud assistants, free with no account",
        },
        other: {
          mark: "yes",
          text: "Schedules, Monos recurring habits and background Inbox automations for GitHub, GitLab, Linear and Azure DevOps events",
        },
      },
      {
        group: "Agents, automation and accounts",
        icon: "gauge",
        label: "Usage limits and accounts",
        threadlines: {
          mark: "yes",
          text: "5-hour/weekly pace meters, Continue at reset, multiple Claude and Codex accounts and opt-in automatic account switching on single-agent threads",
        },
        other: {
          mark: "yes",
          text: "Continue on another provider account when hitting a usage limit (copies Claude/Codex sessions or hands off), plus Resource pressure process monitor",
        },
      },
      {
        group: "Agents, automation and accounts",
        icon: "undo",
        label: "Undo in a shared folder",
        threadlines: {
          mark: "yes",
          text: "Undoes only that thread's changes, including reverting non-overlapping hunks within a shared file",
        },
        other: {
          mark: "partial",
          text: "Per-session checkpoints undo one session's files without touching another session's edits to separate files (conflicting edits to the same file aren't split)",
        },
      },
      {
        group: "Agents, automation and accounts",
        icon: "code",
        label: "Architecture and editor",
        threadlines: {
          text: "Electron desktop app with side-by-side diffs, inline file editing with autosave, sandboxed inline HTML pages and live frosted-glass /theme art",
        },
        other: {
          text: "React/Tauri app (plus experimental Rust + GPUI Native preview) with built-in VS Code Dark+/Light+ file editor, sliding split panes and Git history graph",
        },
      },
      {
        group: "Repositories, platforms and license",
        icon: "pullRequest",
        label: "Git hosts and pull requests",
        threadlines: {
          mark: "yes",
          text: "GitHub, GitLab, Bitbucket Cloud, Azure DevOps, Gitea, Forgejo and Codeberg with fix switches for checks and review comments, plus auto-merge on GitHub, GitLab and Azure DevOps",
        },
        other: {
          mark: "partial",
          text: "Unified Inbox with checks, fixes and merge for GitHub, plus PR details, comments and diffs for GitLab (including self-hosted) and Azure Repos",
        },
      },
      {
        group: "Repositories, platforms and license",
        icon: "issue",
        label: "Issue trackers",
        threadlines: {
          text: "GitHub, GitLab, Jira Cloud, Azure Boards, Gitea, Forgejo and Codeberg",
        },
        other: {
          text: "GitHub, GitLab, Linear, Jira Cloud and Azure Boards in the Inbox",
        },
      },
      {
        group: "Repositories, platforms and license",
        icon: "monitor",
        label: "Desktop platforms",
        threadlines: {
          text: "macOS, Windows and Linux (x64 AppImage across distros)",
        },
        other: {
          text: "macOS (Intel and Apple Silicon), Windows (x64 installer) and Linux x64 (.deb, .rpm, AppImage)",
        },
      },
      {
        group: "Repositories, platforms and license",
        icon: "dollar",
        label: "Price, license and accounts",
        threadlines: { mark: "yes", text: "Free, MIT-licensed, no account needed" },
        other: { mark: "yes", text: "Free, MIT-licensed, no account needed" },
      },
    ],
    pickThreadlines: [
      "You want Claude Code, Codex and other providers working together in one room, with side questions from Claude and Codex and fresh parallel diff reviews.",
      "You want a built-in browser with video clips, real Chrome tab control (no extension) and native app control on macOS and Windows, or live iOS Simulator and Android Emulator panes.",
      "You want Jujutsu (jj), Bitbucket Cloud, Gitea, Forgejo or Codeberg PR support, or to move rooms across Fleet computers.",
      "You want external agents in your terminal to start and manage threads through a CLI and MCP server, or zero-account phone push alerts today.",
    ],
    pickOther: [
      "You use Hermes Agent, omp, Cursor CLI or Devin alongside Claude Code and Codex.",
      "You want lead-agent delegation across up to four workers, experimental cross-project Monos with persistent memory, or Linear and GitLab/Azure DevOps event automations in an Inbox.",
      "You prefer a Tauri app (or want to test an experimental Rust + GPUI Native preview) with sliding split panes, a Git history graph and a Resource pressure process monitor.",
      "You want an open-source Expo iPhone/Android companion paired directly over QUIC.",
    ],
    switching: {
      heading: "Coming from MonoCode",
      steps: [
        {
          title: "Keep both apps installed while you try it",
          text: "Threadlines stores its database and settings separately from MonoCode. Installing it won't touch your MonoCode database, Monos, or any Monocode Native preview data.",
        },
        {
          title: "Add your repositories",
          text: "Click Add project at the top of the sidebar and select your repo's main folder. Threadlines works with existing Git repos and detects Jujutsu (`.jj`) repos automatically.",
        },
        {
          title: "Pick up active worktrees",
          text: "Open the workspace picker under the message box and look under Existing worktree to add active MonoCode worktrees as threads without touching uncommitted work. Don't delete the worktree in MonoCode while you still use it.",
        },
        {
          title: "Connect your agents",
          text: "Open Settings › Providers. Threadlines reuses local Claude Code, Codex, OpenCode, Pi, Muse Code and fx CLI sign-ins. Sign in inside Threadlines if you use Antigravity or Grok Build.",
        },
        {
          title: "Pair your phone or link other computers",
          text: "Open Settings › Connections to pair your phone or link Macs, Windows PCs and Linux boxes in Fleet over relay, LAN or SSH with no account. To turn on phone push alerts, open Settings › Alerts on the phone (on iOS, add Threadlines to your Home Screen first).",
        },
      ],
      leftBehindHeading: "What stays in MonoCode",
      leftBehind: [
        "Past MonoCode sessions, Mono memories and recurring habits, Inbox automation rules and project notes stay in MonoCode. Your Git branches, commits and worktrees stay in your repos.",
        "MonoCode SSH host service pairings, QUIC mobile pairings and Linear Inbox connections.",
        "Support for Hermes Agent, omp, Cursor CLI and Devin (which Threadlines doesn't bundle as built-in providers).",
      ],
    },
    faq: [
      {
        question: "Are MonoCode and Threadlines both free and open source?",
        answer:
          "Yes. Both MonoCode and Threadlines are free and MIT-licensed on macOS, Windows and Linux, with no account required. Both run the coding agent CLIs on your own provider subscriptions or API keys.",
      },
      {
        question: "What is Monocode Native preview?",
        answer:
          "Alongside its production React/Tauri app (v0.16.0), MonoCode publishes an experimental Rust + GPUI Native preview that shares MonoCode's local database. Threadlines is a single Electron desktop app across macOS, Windows and Linux.",
      },
      {
        question:
          "How do multi-agent rooms in Threadlines differ from MonoCode's lead agents, /operator and Monos?",
        answer:
          "In Threadlines, you can invite Claude Code, Codex and other providers into the same room: participants share the conversation, Claude and Codex answer side questions, and supported providers run fresh parallel diff reviews without room history. MonoCode runs one agent per session tab, using lead-agent delegation (up to four workers across providers), /operator sibling sessions or experimental Monos to coordinate work across separate sessions.",
      },
      {
        question: "Does MonoCode have a built-in browser or mobile simulators like Threadlines?",
        answer:
          "No. MonoCode opens web links in your external browser and focuses on code tabs, diffs, terminals and its Inbox. Threadlines includes a built-in browser with inline video clips, real Chrome 144+ tab control (no extension) and native app control on macOS and Windows, plus live iOS Simulator and Android Emulator panes.",
      },
      {
        question: "Can I use MonoCode and Threadlines side by side?",
        answer:
          "Yes. They use separate databases and settings folders, and both reuse your local CLI sign-ins for Claude Code, Codex, OpenCode, Pi and fx on the same repositories.",
      },
    ],
    checkedOn: "2026-12-16",
    sources: [
      { label: "MonoCode's README", url: "https://github.com/hardbeat920/monocode" },
      {
        label: "v0.16.0 release",
        url: "https://github.com/hardbeat920/monocode/releases/tag/v0.16.0",
      },
      {
        label: "Native preview release",
        url: "https://github.com/hardbeat920/monocode/releases/tag/native-v0.16.0-preview.14",
      },
      {
        label: "changelog",
        url: "https://github.com/hardbeat920/monocode/blob/main/CHANGELOG.md",
      },
      {
        label: "providers",
        url: "https://github.com/hardbeat920/monocode/blob/main/docs/providers.md",
      },
      {
        label: "Native parity",
        url: "https://github.com/hardbeat920/monocode/blob/main/docs/native/parity.md",
      },
      {
        label: "remote access",
        url: "https://github.com/hardbeat920/monocode/blob/main/docs/remote-access.md",
      },
      {
        label: "agent access",
        url: "https://github.com/hardbeat920/monocode/blob/main/docs/agent-access.md",
      },
      {
        label: "mobile app",
        url: "https://github.com/hardbeat920/monocode/blob/main/mobile/README.md",
      },
    ],
  },
  {
    slug: "synara",
    name: "Synara",
    maker: "Emanuele-web04",
    title: "Synara alternative: Threadlines vs Synara",
    description:
      "Comparing Synara alternatives? Both are MIT apps that grew from T3 Code. Threadlines adds multi-agent rooms, Jujutsu, 7 Git hosts, and free Fleet and phone alerts.",
    headline: "A Synara alternative with multi-agent rooms and free Fleet",
    summary:
      "MIT desktop app that grew from T3 Code, with Hubs, iOS Simulator and paid Synara Alto for remote and iPhone. Threadlines adds rooms, Jujutsu, 7 Git hosts and free Fleet.",
    intro:
      "Synara began as a clone of T3 Code in March 2026, and Threadlines grew from T3 Code too. Synara adds Hubs, a code editor with a debugger, and paid Synara Alto for remote and iPhone. Threadlines adds multi-agent rooms, Jujutsu, seven Git hosts, and free Fleet and phone alerts.",
    otherVersion: "2.4.1",
    rows: [
      {
        group: "Where they differ most",
        icon: "message",
        label: "Multi-agent rooms",
        threadlines: {
          mark: "yes",
          text: "Invite Claude Code, Codex and other providers into one room; Claude and Codex answer side questions, and supported providers run fresh parallel diff reviews",
        },
        other: {
          mark: "partial",
          text: "One agent per chat with provider handoffs, plus Hubs where a coordinator delegates worker chats across providers and repos",
        },
      },
      {
        group: "Where they differ most",
        icon: "dollar",
        label: "Price, license and accounts",
        threadlines: {
          mark: "yes",
          text: "100% free (MIT) including Fleet, phone alerts, moving rooms, schedules and webhooks; no Threadlines account",
        },
        other: {
          mark: "partial",
          text: "Free local MIT app (no account); Synara Alto ($9.99/mo or $79.99/yr, Synara account) unlocks Remote Connections, iPhone/iPad beta, Mac Notch island, Design canvas and Mates (Beta)",
        },
      },
      {
        group: "Where they differ most",
        icon: "fork",
        label: "Multiple folders per project",
        threadlines: { mark: "no", text: "One repo per project" },
        other: {
          mark: "yes",
          text: "Multi-folder projects and Hubs coordinating work across multiple repositories",
        },
      },
      {
        group: "Where they differ most",
        icon: "code",
        label: "Built-in editor and debugger",
        threadlines: {
          mark: "partial",
          text: "Side-by-side diffs, inline file editing with autosave, sandboxed inline HTML pages, plus open in your own editor",
        },
        other: {
          mark: "yes",
          text: "Built-in code editor with JavaScript debugger, Mac Quick chat, Notch island and Design canvas (Alto), background compaction and zoomable Mermaid diagrams",
        },
      },
      {
        group: "Where they differ most",
        icon: "branch",
        label: "Version control",
        threadlines: {
          mark: "yes",
          text: "Git and Jujutsu (jj), including standalone and colocated .jj repos",
        },
        other: {
          mark: "partial",
          text: "Git worktrees per task (no Jujutsu)",
        },
      },
      {
        group: "Where they differ most",
        icon: "pullRequest",
        label: "Git hosts and pull requests",
        threadlines: {
          mark: "yes",
          text: "GitHub, GitLab, Bitbucket Cloud, Azure DevOps, Gitea, Forgejo and Codeberg with fix switches for checks and review comments, plus auto-merge on GitHub, GitLab and Azure DevOps",
        },
        other: {
          mark: "partial",
          text: "GitHub PRs via gh CLI with stacked PRs, Code review approval and CI auto-fix (read-only GitLab issue preview via glab)",
        },
      },
      {
        group: "Desktop, testing and automation",
        icon: "computers",
        label: "Your other computers",
        threadlines: {
          mark: "yes",
          text: "Free Fleet links Macs, Windows PCs and Linux over relay, LAN or SSH (no account) and moves rooms and child families even while busy (wait or stop)",
        },
        other: {
          mark: "yes",
          text: "Headless server and SSH runtimes locally, plus Remote Connections and Continue on another computer (settled single chats) with Synara Alto",
        },
      },
      {
        group: "Desktop, testing and automation",
        icon: "phone",
        label: "Phone access and alerts",
        threadlines: {
          mark: "yes",
          text: "Free Home Screen web app on iOS and Android with E2E encrypted push alerts and no Threadlines account",
        },
        other: {
          mark: "yes",
          text: "Web client via headless server, plus native iPhone and iPad app (TestFlight beta) with offline cache, setup actions and alerts on Synara Alto",
        },
      },
      {
        group: "Desktop, testing and automation",
        icon: "globe",
        label: "Browser and desktop control",
        threadlines: {
          mark: "yes",
          text: "Built-in browser with inline video clips across all platforms, plus built-in real Chrome 144+ tab control (no extension) and native app control on macOS and Windows",
        },
        other: {
          mark: "partial",
          text: "Shared in-app Chromium browser (docked or floating, WebMCP tools) and Computer Use beta on macOS only (Linux coming soon; no Windows Computer Use)",
        },
      },
      {
        group: "Desktop, testing and automation",
        icon: "device",
        label: "Mobile simulators",
        threadlines: {
          mark: "yes",
          text: "Live iOS Simulator and Android Emulator with markup, logs and visual diffs",
        },
        other: {
          mark: "partial",
          text: "Built-in iOS Simulator pane on macOS (no Android Emulator pane)",
        },
      },
      {
        group: "Desktop, testing and automation",
        icon: "clock",
        label: "Schedules and event triggers",
        threadlines: {
          mark: "yes",
          text: "Local schedules (1 catch-up within 7 days), GitHub issues, webhooks and cloud assistants, free with no account",
        },
        other: {
          mark: "partial",
          text: "Recurring Automations and Studio schedules (no webhook triggers)",
        },
      },
      {
        group: "Desktop, testing and automation",
        icon: "terminal",
        label: "Agents in your terminal",
        threadlines: {
          mark: "yes",
          text: "Built-in terminal plus threadlines CLI and MCP server so terminal agents can start and manage threads",
        },
        other: {
          mark: "yes",
          text: "Built-in terminal panels, External MCP server for Codex and Claude Code, Agent Gateway and headless server",
        },
      },
      {
        group: "Workspace, agents and platforms",
        icon: "download",
        label: "Import past agent chats",
        threadlines: {
          mark: "partial",
          text: "Imports local Codex and OpenCode conversations (no Claude Code chat import yet)",
        },
        other: {
          mark: "yes",
          text: "Imports both Claude Code and Codex conversation history",
        },
      },
      {
        group: "Workspace, agents and platforms",
        icon: "agents",
        label: "Coding agents",
        threadlines: {
          text: "Claude Code, Codex, OpenCode, Muse Code, Antigravity, Grok Build, fx, Pi and community ACP agents",
        },
        other: {
          text: "Ten built-in providers: Claude Code, Codex, Cursor, OpenCode, Antigravity, Grok Build, Devin CLI, Pi, Oh My Pi and Factory Droid",
        },
      },
      {
        group: "Workspace, agents and platforms",
        icon: "gauge",
        label: "Usage limits and accounts",
        threadlines: {
          text: "5-hour/weekly pace meters, Continue at reset, multiple Claude and Codex accounts and opt-in automatic account switching on single-agent threads",
        },
        other: {
          text: "Multiple accounts per provider with per-account model tabs, favorites and usage analytics (manual per-chat selection)",
        },
      },
      {
        group: "Workspace, agents and platforms",
        icon: "issue",
        label: "Issue trackers",
        threadlines: {
          mark: "yes",
          text: "Built-in inbox for GitHub, GitLab, Jira Cloud, Azure Boards, Gitea, Forgejo and Codeberg",
        },
        other: {
          mark: "partial",
          text: "GitHub issues and read-only GitLab issue preview via glab",
        },
      },
      {
        group: "Workspace, agents and platforms",
        icon: "undo",
        label: "Undo in a shared folder",
        threadlines: {
          mark: "yes",
          text: "Undoes only that thread's changes, including reverting non-overlapping hunks within a shared file",
        },
        other: {
          mark: "partial",
          text: "Git worktrees isolate parallel tasks; no per-thread hunk-level undo inside a shared checkout",
        },
      },
      {
        group: "Workspace, agents and platforms",
        icon: "monitor",
        label: "Desktop platforms",
        threadlines: {
          text: "macOS, Windows and Linux (x64 AppImage across distros)",
        },
        other: {
          text: "macOS (Intel and Apple Silicon), Windows (x64) and Linux x64 and ARM64 (AppImage)",
        },
      },
    ],
    pickThreadlines: [
      "You want Claude Code, Codex and other providers sharing one room, with side questions from Claude and Codex and fresh parallel diff reviews.",
      "You want remote computer access (Fleet), moving rooms across machines, and phone push alerts on iOS and Android completely free with no account.",
      "You use Jujutsu (jj), or manage pull requests and issues on GitLab, Bitbucket Cloud, Azure DevOps, Gitea, Forgejo or Codeberg.",
      "You want built-in real Chrome tab control (no extension) and native app control on both macOS and Windows, plus Android Emulator alongside iOS Simulator.",
    ],
    pickOther: [
      "You want Hubs (a coordinator delegating worker chats across providers and repos with shared memory and a versioned Library) or multi-folder projects.",
      "You want a built-in code editor with a JavaScript debugger, Mac Quick chat, Notch island (Alto), Synara Design canvas (Alto) or native iPhone/iPad TestFlight beta.",
      "You want to import Claude Code chat history, need Linux ARM64 AppImage builds, or want stacked GitHub PRs and background compaction.",
      "You rely on Devin CLI, Factory Droid or Oh My Pi as built-in providers.",
    ],
    switching: {
      heading: "Coming from Synara",
      steps: [
        {
          title: "Keep both apps installed while you try it",
          text: "Threadlines and Synara store their databases and settings separately, even though both grew from T3 Code. Installing Threadlines won't touch your Synara threads, Hubs or Alto pairing.",
        },
        {
          title: "Add your repositories",
          text: "Click Add project at the top of the sidebar and select your repo's main folder. Threadlines works with existing Git repos and detects Jujutsu (`.jj`) repos automatically.",
        },
        {
          title: "Pick up active worktrees",
          text: "Open the workspace picker under the message box and look under Existing worktree to add active Synara worktrees as threads without touching uncommitted work. Don't delete the worktree in Synara while you still use it.",
        },
        {
          title: "Connect your agents and bring in Codex chats",
          text: "Open Settings › Providers. Threadlines reuses local Claude Code, Codex, OpenCode, Pi, Muse Code and fx CLI sign-ins (sign in inside Threadlines for Antigravity or Grok Build). To continue local Codex CLI or Codex app sessions stored in your standard Codex folder, open the command palette and run Bring in Codex conversation.",
        },
        {
          title: "Link your phone or other computers without a subscription",
          text: "Open Settings › Connections to pair your phone or link Macs, Windows PCs and Linux boxes in Fleet over relay, LAN or SSH with no account or subscription. To turn on phone push alerts, open Settings › Alerts on the phone (on iOS, add Threadlines to your Home Screen first).",
        },
      ],
      leftBehindHeading: "What stays in Synara",
      leftBehind: [
        "Past Synara threads, Hubs, Library files, Mates, Tasks/Kanban boards and Synara Design canvases stay in Synara. Your Git branches, commits and worktrees stay in your repos.",
        "Synara Alto subscriptions, Mac Notch island integration, published `trysynara.com/@handle` Artifacts and native iPhone/iPad TestFlight pairings.",
        "Multi-folder project setups, the built-in JavaScript debugger, stacked GitHub PR metadata and built-in support for Devin CLI, Factory Droid and Oh My Pi.",
      ],
    },
    faq: [
      {
        question: "Did both Synara and Threadlines grow from T3 Code?",
        answer:
          "Yes. Synara's changelog notes it began as a clone of T3 Code in March 2026, and Threadlines grew from T3 Code as well. All three desktop apps are MIT-licensed, and they have since diverged significantly in architecture and features.",
      },
      {
        question: "Is Synara free, and what does Synara Alto cost?",
        answer:
          "Synara's local desktop app is free and MIT-licensed with no account. Synara Alto costs $9.99/month or $79.99/year (plus tax, with a Synara account) and unlocks Remote Connections, the iPhone and iPad TestFlight beta, Mac Notch island, Synara Design canvas, published Artifacts and Mates (Beta). Threadlines includes Fleet remote access, moving rooms across computers and phone push alerts free with no account.",
      },
      {
        question: "How do Threadlines rooms differ from Synara Hubs?",
        answer:
          "In Threadlines, multiple agents like Claude Code and Codex can join the same conversation room: participants see the shared chat, Claude and Codex answer side questions, and supported providers run fresh parallel diff reviews without room history. Synara runs one agent per chat and uses Hubs when you want a coordinator chat to delegate separate worker chats across providers and repos.",
      },
      {
        question: "How do browser, desktop control and simulators compare?",
        answer:
          "Synara includes a shared in-app Chromium browser (with WebMCP tools), an iOS Simulator pane on macOS, and Computer Use beta on macOS only. Threadlines includes a built-in browser with inline video clips across all platforms, built-in real Chrome 144+ tab control (no extension) and native app control on both macOS and Windows, plus live iOS Simulator and Android Emulator panes.",
      },
      {
        question: "Can I use Synara and Threadlines side by side?",
        answer:
          "Yes. They use separate databases and settings folders, and both can open the same Git repositories using your installed local CLI sign-ins for Claude Code, Codex, OpenCode and Pi.",
      },
    ],
    checkedOn: "2026-12-16",
    sources: [
      { label: "Synara's README", url: "https://github.com/Emanuele-web04/synara" },
      { label: "website", url: "https://www.trysynara.com/" },
      { label: "Synara Alto pricing", url: "https://www.trysynara.com/pricing" },
      {
        label: "v2.4.1 release",
        url: "https://github.com/Emanuele-web04/synara/releases/tag/v2.4.1",
      },
      { label: "handoffs", url: "https://www.trysynara.com/docs/workflows/handoffs" },
      { label: "hubs", url: "https://www.trysynara.com/docs/features/hubs" },
      {
        label: "remote connections",
        url: "https://www.trysynara.com/docs/features/remote-connections",
      },
      {
        label: "provider accounts",
        url: "https://www.trysynara.com/docs/features/provider-accounts",
      },
      { label: "pull requests", url: "https://www.trysynara.com/docs/workflows/pull-requests" },
      {
        label: "browser verification",
        url: "https://www.trysynara.com/docs/workflows/browser-verification",
      },
      { label: "automations", url: "https://www.trysynara.com/docs/workflows/automations" },
      { label: "iOS Simulator", url: "https://www.trysynara.com/docs/features/ios-simulator" },
      { label: "external MCP", url: "https://www.trysynara.com/docs/workflows/external-mcp" },
      { label: "headless server", url: "https://www.trysynara.com/docs/workflows/headless-server" },
      { label: "computer use", url: "https://www.trysynara.com/docs/features/computer-use" },
      {
        label: "changelog",
        url: "https://github.com/Emanuele-web04/synara/blob/main/CHANGELOG.md",
      },
    ],
  },
];
