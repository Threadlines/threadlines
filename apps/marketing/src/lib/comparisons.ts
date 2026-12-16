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
          text: "Usage meters, Continue at reset and manual account switching",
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
        label: "Mac and Chrome control",
        threadlines: {
          mark: "yes",
          text: "Approved Mac apps and Chrome 144+ tabs without an extension",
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
    title: "Jules alternative with Gemini, Claude Code and Codex | Threadlines",
    description:
      "Google's Jules winds down on December 31, 2026. Threadlines is a free, open-source app that runs Antigravity's Gemini agent, Claude Code and Codex on your computer.",
    headline: "A Jules alternative that runs on your computer",
    summary:
      "Google's cloud coding agent, winding down Dec 31. Threadlines runs Gemini, Claude Code and Codex on your own computers.",
    intro:
      "Jules is Google's coding agent that works on your GitHub repos in its own cloud machines, and Google is winding it down. Threadlines runs agents on your own computer instead. That includes Antigravity's agent with Gemini models, next to Claude Code and Codex, and the app is free and MIT-licensed.",
    status: {
      heading: "Jules is winding down",
      text: "On October 29, 2026, Google said it's winding down Jules as part of its work to unify its agentic coding efforts. Google says what it learned from Jules is shaping products including Google Antigravity.",
      timeline: [
        { date: "Nov 11", text: "Last day to finish sessions. Jules became read-only after that." },
        { date: "Dec 31", text: "Jules winds down." },
      ],
      label: "Winding down Dec 31",
      announcement: {
        label: "Read Google's notice",
        url: "https://jules.google/docs/changelog/2026-10-29/",
      },
    },
    rows: [
      {
        icon: "download",
        label: "Availability",
        threadlines: { mark: "yes", text: "Free download" },
        other: { mark: "partial", text: "Read-only since Nov 11, ends Dec 31" },
      },
      {
        icon: "cloud",
        label: "Cloud agents",
        threadlines: { mark: "no", text: "Agents run on your computers" },
        other: { mark: "partial", text: "Ran tasks in cloud machines (read-only since Nov 11)" },
      },
      {
        icon: "monitor",
        label: "Platforms",
        threadlines: THREADLINES_DESKTOP,
        other: { mark: "yes", text: "A web app, plus a CLI" },
      },
      {
        icon: "dollar",
        label: "Price",
        threadlines: { mark: "yes", text: "Free app, your own plans" },
        other: { mark: "yes", text: "Free tier, more with Google AI Pro or Ultra" },
      },
      {
        icon: "code",
        label: "Open source",
        threadlines: { mark: "yes", text: "MIT license" },
        other: { mark: "no", text: "Closed source" },
      },
      {
        icon: "agents",
        label: "Agents",
        threadlines: THREADLINES_AGENTS,
        other: { text: "Jules, on Gemini models" },
      },
      {
        icon: "message",
        label: "Two agents in one chat",
        threadlines: { mark: "yes", text: "One can review the other's work" },
        other: { mark: "partial", text: "Jules, checked by its own critic" },
      },
      {
        icon: "folder",
        label: "Repos",
        threadlines: { mark: "yes", text: "Any Git repo on your computer" },
        other: { mark: "partial", text: "GitHub repos" },
      },
      {
        icon: "sliders",
        label: "Setup scripts",
        threadlines: { mark: "yes", text: "Per project, in each new worktree" },
        other: { mark: "yes", text: "Per repo, in each cloud machine" },
      },
      {
        icon: "clock",
        label: "Scheduled and event tasks",
        threadlines: THREADLINES_TASKS,
        other: { mark: "partial", text: "Schedules and labeled GitHub issues (ended Nov 11)" },
      },
      {
        icon: "pullRequest",
        label: "Pull requests and CI",
        threadlines: { mark: "yes", text: "Beside the thread, with fix and merge switches" },
        other: {
          mark: "partial",
          text: "Opened pull requests and fixed CI (read-only since Nov 11)",
        },
      },
    ],
    pickThreadlines: [
      "You want agents to work on your own computer, with your own tools.",
      "You want Gemini, Claude Code and Codex in one app.",
      "You want two agents in the same thread.",
      "Your code isn't on GitHub.",
    ],
    pickOther: [
      "You still need to read or export past sessions before Jules winds down on December 31.",
    ],
    switching: {
      heading: "Coming from Jules",
      steps: [
        {
          title: "Export what's in Jules",
          text: "Google's notice has an export that saves setup scripts, environment variables, scheduled tasks, memories and every session to a folder on your computer.",
        },
        {
          title: "Clone your repo and add it",
          text: "Your code, branches and pull requests are on GitHub already. Clone the repo, then click Add project at the top of the Threadlines sidebar and pick its folder.",
        },
        {
          title: "Move your setup script",
          text: "Click Add action in the top bar, paste the script and turn on Run automatically on worktree creation. Put exported environment variables where your project reads them, like a `.env` file the script copies in.",
        },
        {
          title: "Recreate scheduled tasks",
          text: "Open Scheduled and add each task with its prompt and timing. Tasks run while Threadlines is running on that computer.",
        },
        {
          title: "Pick an agent",
          text: "Install Antigravity from Settings › Providers to keep using Gemini models, or use Claude Code, Codex or another agent.",
        },
      ],
      leftBehindHeading: "What stays in Jules",
      leftBehind: [
        "Sessions, with their plans and logs. The export keeps a copy.",
        "Memories. Put what matters in `AGENTS.md` or `CLAUDE.md`, under Settings › Agent Instructions.",
        "Cloud machines. Agents in Threadlines work on your computer.",
      ],
    },
    faq: [
      {
        question: "When does Jules shut down?",
        answer:
          "Google ended active sessions on November 11, 2026. Jules is read-only until it winds down on December 31, 2026.",
      },
      {
        question: "How do I export my Jules data?",
        answer:
          "Install Jules Tools, sign in, and paste the export prompt from Google's notice into a command-line agent like Claude Code. Your code, branches and pull requests are already on GitHub.",
      },
      {
        question: "Can Threadlines run Gemini models?",
        answer:
          "Yes. Threadlines installs Google Antigravity's agent from Settings › Providers. You sign in with a Google account, Gemini Enterprise, an API key or Vertex AI.",
      },
      {
        question: "Does Threadlines work while my computer is off?",
        answer:
          "No. Agents run on your own computers, so the computer has to be on with Threadlines running. A scheduled task missed in the last 7 days gets one catch-up run when it's back.",
      },
    ],
    checkedOn: "2026-12-06",
    sources: [
      { label: "Google's notice", url: "https://jules.google/docs/changelog/2026-10-29/" },
      { label: "Jules FAQ", url: "https://jules.google/docs/faq/" },
      { label: "limits and plans", url: "https://jules.google/docs/usage-limits/" },
      { label: "scheduled tasks", url: "https://jules.google/docs/scheduled-tasks/" },
      {
        label: "GitHub issues",
        url: "https://jules.google/docs/changelog/2025-06-26/",
      },
      { label: "CI fixes", url: "https://jules.google/docs/changelog/2026-02-19/" },
    ],
  },
  {
    slug: "t3-code",
    name: "T3 Code",
    maker: "T3 Tools",
    title: "T3 Code alternative: Threadlines vs T3 Code",
    description:
      "Threadlines began as a fork of T3 Code. Compare both free, MIT-licensed apps across multi-agent rooms, Mac and Chrome control, Jujutsu, Fleet, and mobile apps.",
    headline: "A T3 Code alternative with rooms, Jujutsu, and Mac control",
    summary:
      "The open-source app Threadlines began from. Threadlines adds multi-agent rooms, Mac and Chrome control, Jujutsu, and zero-account Fleet; T3 Code adds native phone apps and Linear.",
    intro:
      "Threadlines began as a fork of T3 Code, and both are free, MIT-licensed apps for the agents you pay for. Threadlines adds multi-agent rooms, Mac app and Chrome control, Jujutsu, and zero-account Fleet. T3 Code goes further on native phone apps, Linear, and multi-repo projects.",
    otherVersion: "0.1.16",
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
        label: "Mac app and Chrome control",
        threadlines: {
          mark: "yes",
          text: "Approved Mac apps (OCR) and real Chrome tabs, no extension",
        },
        other: {
          mark: "partial",
          text: "Window SnapShots and built-in browser with cookie import",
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
        threadlines: { mark: "yes", text: "Undoes only that thread's changes" },
        other: { mark: "partial", text: "Worktrees only, restores your edits too" },
      },
      {
        group: "Agents and automation",
        icon: "agents",
        label: "Agents",
        threadlines: THREADLINES_AGENTS,
        other: {
          text: "Nine built-in (adds Kiro), plus ACP registry agents",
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
          text: "Meters, pace, Continue at reset, manual account switch",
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
        other: { mark: "yes", text: "Those, plus GitCafe, Cursor Origin, TanStack Source (beta)" },
      },
      {
        group: "Code, workspace, and basics",
        icon: "issue",
        label: "Issues",
        threadlines: {
          mark: "partial",
          text: "7 trackers, including GitHub, GitLab, Jira, Azure, Forgejo",
        },
        other: { mark: "yes", text: "Those, plus Linear and TanStack Source (beta)" },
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
      "You want multiple agents sharing one room to debug, answer side questions, and review each other's work.",
      "You want agents to control approved native Mac apps or real Chrome tabs with no browser extension.",
      "You use Jujutsu (jj) alongside or instead of Git.",
      "You want phone alerts, cloud assistants, and Fleet across your computers with no account or host cap.",
      "You want to move rooms and child thread families across computers (starting even while busy), or undo one thread's work in a shared folder.",
    ],
    pickOther: [
      "You want native iOS and Android apps with widgets, Live Activities, or a hosted web client (app.t3.codes).",
      "You work from Linear issues, multi-repo projects, or durable TypeScript workflows.",
      "You want pooled subscription limits across machines and hubs, or 1Password secrets integration.",
      "You drive physical Android devices, Simlock pools, or host code on GitCafe or Cursor Origin.",
      "You'd rather use the bigger project, with over 102,000 GitHub stars.",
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
    checkedOn: "2026-12-16",
    sources: [
      { label: "T3 Code's README", url: "https://github.com/pingdotgg/t3code" },
      {
        label: "v0.1.16 release notes",
        url: "https://github.com/pingdotgg/t3code/releases/tag/v0.1.16",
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
    title: "Codex app alternative that runs Claude Code too | Threadlines",
    description:
      "OpenAI's Codex app now lives in the ChatGPT desktop app. Threadlines is a free, open-source app that runs Codex with your ChatGPT sign-in, with Claude Code and other agents in the same thread.",
    headline: "A Codex app alternative that runs other agents too",
    summary:
      "OpenAI's own app, now inside ChatGPT. Threadlines is open source and puts Codex and Claude Code in one thread.",
    intro:
      "OpenAI's Codex app is now a mode in the ChatGPT desktop app, with Codex Cloud, computer use and a pull request inbox. Threadlines runs the same Codex with your ChatGPT sign-in. It's free and open source, and Claude Code or another agent can work in the same thread.",
    rows: [
      {
        icon: "monitor",
        label: "Platforms",
        threadlines: THREADLINES_DESKTOP,
        other: { mark: "yes", text: "macOS, Windows, Linux in preview" },
      },
      {
        icon: "dollar",
        label: "Price",
        threadlines: { mark: "yes", text: "Free app, your ChatGPT plan" },
        other: { mark: "yes", text: "Part of ChatGPT, from the free plan" },
      },
      {
        icon: "code",
        label: "Open source",
        threadlines: { mark: "yes", text: "MIT license" },
        other: { mark: "no", text: "Closed, the Codex CLI is open source" },
      },
      {
        icon: "agents",
        label: "Agents",
        threadlines: THREADLINES_AGENTS,
        other: { text: "Codex only" },
      },
      {
        icon: "message",
        label: "Two agents in one chat",
        threadlines: { mark: "yes", text: "Codex and Claude Code together" },
        other: { mark: "no", text: "Codex subagents only" },
      },
      {
        icon: "computers",
        label: "Your other computers",
        threadlines: THREADLINES_COMPUTERS,
        other: { mark: "yes", text: "SSH hosts, hand a chat to another Mac or PC" },
      },
      {
        icon: "clock",
        label: "Scheduled and event tasks",
        threadlines: THREADLINES_TASKS,
        other: { mark: "yes", text: "Schedules, plus events on web and phone" },
      },
      {
        icon: "branch",
        label: "Git worktree per task",
        threadlines: { mark: "yes", text: "Per thread" },
        other: { mark: "yes", text: "Optional per chat" },
      },
      {
        icon: "pullRequest",
        label: "Pull requests and CI",
        threadlines: { mark: "yes", text: "Beside the thread" },
        other: { mark: "yes", text: "A pull request inbox with checks" },
      },
      {
        icon: "globe",
        label: "Built-in browser",
        threadlines: { mark: "yes", text: "Built in" },
        other: { mark: "yes", text: "Built in, plus computer use" },
      },
      {
        icon: "cloud",
        label: "Cloud agents",
        threadlines: { mark: "no", text: "Agents run on your computers" },
        other: { mark: "yes", text: "Codex Cloud on Plus and up" },
      },
      {
        icon: "phone",
        label: "Phone",
        threadlines: THREADLINES_PHONE,
        other: { mark: "yes", text: "The ChatGPT app, with alerts" },
      },
    ],
    pickThreadlines: [
      "You want Codex and Claude Code in the same thread.",
      "You want an open-source app.",
      "You also use OpenCode, Grok Build, Pi or another agent.",
      "You want tasks that start from a GitHub issue or a webhook on your own computer.",
    ],
    pickOther: [
      "You want tasks to keep going in Codex Cloud with your computer off.",
      "You want computer use, or ChatGPT's chat in the same app.",
      "You want a native phone app.",
    ],
    faq: [
      {
        question: "Is the Codex app part of ChatGPT now?",
        answer:
          "Yes. On July 9 OpenAI merged the Codex app into the ChatGPT desktop app for macOS and Windows, where Codex is a mode beside chat. A Linux version has been in preview since August.",
      },
      {
        question: "Does Threadlines use my ChatGPT plan?",
        answer:
          "Yes. It runs the Codex CLI with your ChatGPT sign-in, so it counts against the same limits. An OpenAI API key works too, and that bills per token.",
      },
      {
        question: "Can I use both?",
        answer:
          "Yes. They're separate apps. Threadlines runs the Codex CLI, which reads the same Codex config, so your MCP servers and settings come along.",
      },
    ],
    checkedOn: "2026-10-29",
    sources: [
      { label: "Codex app docs", url: "https://learn.chatgpt.com/docs/app" },
      { label: "what's new", url: "https://learn.chatgpt.com/docs/whats-new" },
      { label: "pricing", url: "https://learn.chatgpt.com/docs/pricing" },
      { label: "Linux app", url: "https://learn.chatgpt.com/docs/linux/linux-app" },
      { label: "remote connections", url: "https://learn.chatgpt.com/docs/remote-connections" },
      { label: "automations", url: "https://learn.chatgpt.com/docs/automations" },
      { label: "open-source components", url: "https://learn.chatgpt.com/docs/open-source" },
    ],
  },
  {
    slug: "claude-code-desktop",
    name: "Claude Code desktop",
    maker: "Anthropic",
    title: "Claude Code desktop alternative that runs Codex too | Threadlines",
    description:
      "Claude Code's desktop app is the Code tab in the Claude app. Threadlines is a free, open-source app that runs Claude Code with your sign-in, with Codex and other agents in the same thread.",
    headline: "A Claude Code desktop alternative that runs other agents too",
    summary:
      "Anthropic's own app, inside Claude. Threadlines is open source and puts Claude Code and Codex in one thread.",
    intro:
      "Claude Code's desktop app is the Code tab in the Claude app, with cloud sessions, computer use and auto-fix for pull requests. Threadlines runs the same Claude Code with your sign-in. It's free and open source, and Codex or another agent can work in the same thread.",
    rows: [
      {
        icon: "monitor",
        label: "Platforms",
        threadlines: THREADLINES_DESKTOP,
        other: { mark: "yes", text: "macOS, Windows, Linux beta on Ubuntu and Debian" },
      },
      {
        icon: "dollar",
        label: "Price",
        threadlines: { mark: "yes", text: "Free app, your Claude plan or an API key" },
        other: { mark: "partial", text: "The Code tab needs a paid Claude plan" },
      },
      {
        icon: "code",
        label: "Open source",
        threadlines: { mark: "yes", text: "MIT license" },
        other: { mark: "no", text: "Closed source" },
      },
      {
        icon: "agents",
        label: "Agents",
        threadlines: THREADLINES_AGENTS,
        other: { text: "Claude only" },
      },
      {
        icon: "message",
        label: "Two agents in one chat",
        threadlines: { mark: "yes", text: "Claude Code and Codex together" },
        other: { mark: "no", text: "Claude sessions only" },
      },
      {
        icon: "computers",
        label: "Your other computers",
        threadlines: THREADLINES_COMPUTERS,
        other: { mark: "yes", text: "SSH sessions and Remote Control" },
      },
      {
        icon: "clock",
        label: "Scheduled and event tasks",
        threadlines: THREADLINES_TASKS,
        other: { mark: "yes", text: "Schedules, plus GitHub and API triggers in the cloud" },
      },
      {
        icon: "branch",
        label: "Git worktree per task",
        threadlines: { mark: "yes", text: "Per thread" },
        other: { mark: "yes", text: "Optional per session" },
      },
      {
        icon: "pullRequest",
        label: "Pull requests and CI",
        threadlines: { mark: "yes", text: "Beside the thread, with fix and merge switches" },
        other: { mark: "yes", text: "With auto-fix and merge when ready" },
      },
      {
        icon: "globe",
        label: "Built-in browser",
        threadlines: { mark: "yes", text: "Built in" },
        other: { mark: "yes", text: "Built in, plus computer use" },
      },
      {
        icon: "cloud",
        label: "Cloud agents",
        threadlines: { mark: "no", text: "Agents run on your computers" },
        other: { mark: "yes", text: "Cloud sessions keep going" },
      },
      {
        icon: "phone",
        label: "Phone",
        threadlines: THREADLINES_PHONE,
        other: { mark: "yes", text: "The Claude app, with alerts" },
      },
    ],
    pickThreadlines: [
      "You want Codex to check Claude's work in the same thread.",
      "You want an open-source app.",
      "You run Linux beyond Ubuntu and Debian, like Fedora or Arch.",
      "You also use OpenCode, Grok Build, Pi or another agent.",
    ],
    pickOther: [
      "You want sessions to keep going in the cloud with your computer off.",
      "You want computer use or the iOS Simulator pane.",
      "You use Claude's chat and Cowork in the same app.",
    ],
    faq: [
      {
        question: "Where is Claude Code's desktop app?",
        answer:
          "It's the Code tab in the Claude desktop app, which also holds chat and Cowork. The Code tab needs a Pro, Max, Team or Enterprise plan.",
      },
      {
        question: "Does Threadlines use my Claude plan?",
        answer:
          "Yes. It runs Claude Code with your sign-in, the same way a terminal does. An Anthropic API key works too, and that bills per token.",
      },
      {
        question: "Can I use both?",
        answer:
          "Yes. They're separate apps. Threadlines runs the Claude Code CLI on your computer, so the skills and MCP servers you set up for it come along.",
      },
    ],
    checkedOn: "2026-10-29",
    sources: [
      { label: "Claude Code desktop docs", url: "https://code.claude.com/docs/en/desktop" },
      { label: "desktop quickstart", url: "https://code.claude.com/docs/en/desktop-quickstart" },
      { label: "Linux beta", url: "https://code.claude.com/docs/en/desktop-linux" },
      {
        label: "scheduled tasks",
        url: "https://code.claude.com/docs/en/desktop-scheduled-tasks",
      },
      { label: "routines", url: "https://code.claude.com/docs/en/routines" },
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
    title: "Paradev (Superset) alternative for Windows and Linux | Threadlines",
    description:
      "Paradev, formerly Superset, supports macOS, with Linux experimental and Windows planned. Threadlines is a free, open-source app for Mac, Windows and Linux that puts several coding agents in one thread.",
    headline: "A Paradev (Superset) alternative for Windows and Linux",
    summary:
      "Formerly Superset. A Mac app with paid plans. Threadlines also runs on Windows and Linux, and it's MIT-licensed.",
    intro:
      "Paradev, called Superset until October, runs coding agents side by side on the Mac, with automations, cloud workspaces and team plans. Threadlines runs agents side by side on Mac, Windows and Linux. It's free and MIT-licensed, and it puts several agents in one thread.",
    rows: [
      {
        icon: "monitor",
        label: "Platforms",
        threadlines: THREADLINES_DESKTOP,
        other: { mark: "partial", text: "macOS, Linux experimental, Windows planned" },
      },
      {
        icon: "dollar",
        label: "Price",
        threadlines: { mark: "yes", text: "Free" },
        other: { mark: "partial", text: "Free, Pro is $20 a month" },
      },
      {
        icon: "code",
        label: "License",
        threadlines: { mark: "yes", text: "MIT" },
        other: { mark: "partial", text: "Source-available, Elastic License 2.0" },
      },
      {
        icon: "agents",
        label: "Agents",
        threadlines: THREADLINES_AGENTS,
        other: {
          text: "Claude, Codex, Gemini, Copilot and more, plus any CLI agent",
        },
      },
      {
        icon: "message",
        label: "Several agents in one thread",
        threadlines: { mark: "yes", text: "One can review the other's work" },
        other: { mark: "no", text: "One agent per session" },
      },
      {
        icon: "computers",
        label: "Your other computers",
        threadlines: THREADLINES_COMPUTERS,
        other: { mark: "partial", text: "Remote Access on Pro" },
      },
      {
        icon: "clock",
        label: "Scheduled and event tasks",
        threadlines: THREADLINES_TASKS,
        other: { mark: "yes", text: "Schedules, GitHub, Slack, Linear and more, on Pro" },
      },
      {
        icon: "terminal",
        label: "Agents in your terminal",
        threadlines: THREADLINES_TERMINAL_AGENTS,
        other: { mark: "yes", text: "A CLI, an SDK and an MCP server" },
      },
      {
        icon: "branch",
        label: "Git worktree per task",
        threadlines: { mark: "yes", text: "Per thread" },
        other: { mark: "yes", text: "Per workspace" },
      },
      {
        icon: "pullRequest",
        label: "Pull requests and CI",
        threadlines: { mark: "yes", text: "Beside the thread" },
        other: { mark: "yes", text: "Every check, and merge" },
      },
      {
        icon: "globe",
        label: "Built-in browser",
        threadlines: { mark: "yes", text: "Built in" },
        other: { mark: "yes", text: "Built in, plus Design Mode" },
      },
      {
        icon: "cloud",
        label: "Cloud agents",
        threadlines: { mark: "no", text: "Agents run on your computers" },
        other: { mark: "partial", text: "Early access on Team" },
      },
      {
        icon: "phone",
        label: "Phone",
        threadlines: THREADLINES_PHONE,
        other: { mark: "partial", text: "iPhone and iPad app on Pro, alerts coming" },
      },
    ],
    pickThreadlines: [
      "You work on Windows or Linux.",
      "You want a free, MIT-licensed app.",
      "You want two agents in the same thread.",
      "You want phone alerts today.",
    ],
    pickOther: [
      "You want automations that start from Slack, Linear or Sentry.",
      "Your team wants hosted cloud workspaces and organization features.",
      "You want a native iPad app.",
    ],
    faq: [
      {
        question: "Is Paradev the same as Superset?",
        answer:
          "Yes. Superset renamed itself Paradev in October 2026, and its command-line tool is still called superset.",
      },
      {
        question: "Is Paradev open source?",
        answer:
          "Its code is public under the Elastic License 2.0, which isn't an OSI-approved open-source license. Threadlines is MIT-licensed.",
      },
      {
        question: "Does Paradev run on Windows?",
        answer:
          "Not yet. Its FAQ lists Windows as planned with no date, and Linux as experimental. Threadlines has a Windows installer and a Linux AppImage today.",
      },
    ],
    checkedOn: "2026-10-29",
    sources: [
      { label: "Paradev's FAQ", url: "https://docs.paradev.com/faq" },
      { label: "pricing", url: "https://paradev.com/pricing" },
      { label: "GitHub repository", url: "https://github.com/ParadevAI/Paradev" },
      { label: "agent sessions", url: "https://docs.paradev.com/agent-sessions" },
      { label: "automations", url: "https://docs.paradev.com/automations" },
      { label: "remote access", url: "https://docs.paradev.com/remote-access" },
      { label: "MCP server", url: "https://docs.paradev.com/mcp-server" },
      { label: "cloud workspaces", url: "https://docs.paradev.com/cloud-workspaces" },
    ],
  },
  {
    slug: "emdash",
    name: "Emdash",
    maker: "General Action",
    title: "Emdash alternative with several agents in one thread | Threadlines",
    description:
      "Emdash and Threadlines are both free, open-source desktop apps for running coding agents on Mac, Windows and Linux. Here's where they differ.",
    headline: "An Emdash alternative with several agents in one thread",
    summary:
      "A free, open-source app that starts tasks from your issue tracker. Threadlines puts several agents in one thread.",
    intro:
      "Emdash is a free, Apache-licensed app that runs dozens of coding agents, each task in its own Git worktree, and starts tasks from Linear, Jira or GitHub issues. Threadlines is free and MIT-licensed. It puts several agents in one thread, and an agent on one of your computers can start a thread on another.",
    rows: [
      {
        icon: "dollar",
        label: "Price and license",
        threadlines: { mark: "yes", text: "Free, MIT" },
        other: { mark: "yes", text: "Free, Apache 2.0" },
      },
      {
        icon: "monitor",
        label: "Desktop",
        threadlines: THREADLINES_DESKTOP,
        other: { mark: "yes", text: "macOS, Windows, Linux" },
      },
      {
        icon: "agents",
        label: "Agents",
        threadlines: THREADLINES_AGENTS,
        other: { text: "35 agent CLIs" },
      },
      {
        icon: "message",
        label: "Several agents in one thread",
        threadlines: { mark: "yes", text: "One can review the other's work" },
        other: { mark: "partial", text: "Several chats per task, one agent each" },
      },
      {
        icon: "computers",
        label: "Your other computers",
        threadlines: THREADLINES_COMPUTERS,
        other: { mark: "yes", text: "Over SSH, with a server on the other machine" },
      },
      {
        icon: "clock",
        label: "Scheduled and event tasks",
        threadlines: THREADLINES_TASKS,
        other: { mark: "partial", text: "Schedules, and tasks from issue trackers" },
      },
      {
        icon: "branch",
        label: "Git worktree per task",
        threadlines: { mark: "yes", text: "Per thread" },
        other: { mark: "yes", text: "Per task, on by default" },
      },
      {
        icon: "pullRequest",
        label: "Pull requests and CI",
        threadlines: { mark: "yes", text: "Beside the thread" },
        other: { mark: "yes", text: "A checks tab for GitHub Actions" },
      },
      {
        icon: "globe",
        label: "Built-in browser",
        threadlines: { mark: "yes", text: "Built in" },
        other: { mark: "yes", text: "Built in, with remote ports" },
      },
      {
        icon: "account",
        label: "Accounts",
        threadlines: { mark: "yes", text: "None needed" },
        other: { mark: "yes", text: "None needed" },
      },
    ],
    pickThreadlines: [
      "You want two agents in the same thread.",
      "You want Codex to check Claude's work without leaving the chat.",
      "You want tasks that start from a webhook.",
    ],
    pickOther: [
      "You start most work from Linear, Jira or Asana issues.",
      "You want schedules that keep running on a remote machine with the app closed.",
      "You use one of the agents only Emdash runs.",
    ],
    faq: [
      {
        question: "Is Emdash open source?",
        answer:
          "Yes. Emdash is Apache 2.0 and Threadlines is MIT. Both are free and need no account.",
      },
      {
        question: "Can I use both?",
        answer:
          "Yes. They're separate apps, and both run the agent CLIs already on your computer with your own sign-ins.",
      },
    ],
    checkedOn: "2026-10-29",
    sources: [
      { label: "Emdash's README", url: "https://github.com/generalaction/emdash" },
      { label: "installation", url: "https://emdash.com/docs/installation" },
      { label: "tasks", url: "https://emdash.com/docs/tasks" },
      { label: "providers", url: "https://emdash.com/docs/providers" },
      { label: "remote development", url: "https://emdash.com/docs/remote-development" },
      { label: "automations", url: "https://emdash.com/docs/automations" },
      { label: "CI checks", url: "https://emdash.com/docs/ci-checks" },
    ],
  },
  {
    slug: "monocode",
    name: "MonoCode",
    maker: "hardbeat920",
    title: "MonoCode alternative with several agents in one thread | Threadlines",
    description:
      "MonoCode and Threadlines are both free, MIT-licensed apps for running coding agents on Mac, Windows and Linux. Here's where they differ, including where MonoCode is ahead.",
    headline: "A MonoCode alternative with several agents in one thread",
    summary:
      "A fast-moving MIT app with eleven agents and an inbox for automations. Threadlines puts several agents in one thread.",
    intro:
      "MonoCode is a free, MIT-licensed app that runs eleven coding agents in tabs and split panes, with an inbox for pull requests and issues. Threadlines is free and MIT-licensed too. It puts several agents in one thread, and an agent on one of your computers can start a thread on another.",
    rows: [
      {
        icon: "dollar",
        label: "Price and license",
        threadlines: { mark: "yes", text: "Free, MIT" },
        other: { mark: "yes", text: "Free, MIT" },
      },
      {
        icon: "monitor",
        label: "Desktop",
        threadlines: THREADLINES_DESKTOP,
        other: { mark: "yes", text: "macOS, Windows, Linux" },
      },
      {
        icon: "phone",
        label: "Phone",
        threadlines: THREADLINES_PHONE,
        other: { mark: "partial", text: "iPhone app in beta" },
      },
      {
        icon: "agents",
        label: "Agents",
        threadlines: THREADLINES_AGENTS,
        other: { text: "Eleven, including Hermes Agent and Devin" },
      },
      {
        icon: "message",
        label: "Two agents in a thread at once",
        threadlines: { mark: "yes", text: "One can review the other's work" },
        other: { mark: "no", text: "One at a time, by handoff" },
      },
      {
        icon: "computers",
        label: "Your other computers",
        threadlines: THREADLINES_COMPUTERS,
        other: { mark: "partial", text: "SSH hosts, experimental" },
      },
      {
        icon: "clock",
        label: "Scheduled and event tasks",
        threadlines: THREADLINES_TASKS,
        other: { mark: "yes", text: "Schedules, plus GitHub, GitLab and Linear events" },
      },
      {
        icon: "terminal",
        label: "Agents in your terminal",
        threadlines: THREADLINES_TERMINAL_AGENTS,
        other: { mark: "partial", text: "Only agents inside MonoCode" },
      },
      {
        icon: "branch",
        label: "Git worktree per task",
        threadlines: { mark: "yes", text: "Per thread" },
        other: { mark: "yes", text: "For parallel tasks" },
      },
      {
        icon: "pullRequest",
        label: "Pull requests and CI",
        threadlines: { mark: "yes", text: "Beside the thread" },
        other: { mark: "yes", text: "An inbox with checks, fixes and merge" },
      },
    ],
    pickThreadlines: [
      "You want two agents working in the same thread at once.",
      "You want Claude Code or Codex in your terminal to start threads in the app.",
    ],
    pickOther: [
      "You use Hermes Agent, omp or Devin.",
      "You want a lead agent that hands work to agents from other providers.",
      "You start work from GitLab, Jira or Azure DevOps issues.",
    ],
    faq: [
      {
        question: "Is MonoCode open source?",
        answer:
          "Yes. MonoCode is MIT-licensed, like Threadlines. Both are free and use the agent sign-ins you already have.",
      },
      {
        question: "Does MonoCode run on Windows?",
        answer: "Yes. MonoCode has a Windows installer, plus builds for Mac and Linux.",
      },
      {
        question: "Can I use both?",
        answer:
          "Yes. They're separate apps, and both run the agent CLIs already on your computer with your own sign-ins.",
      },
    ],
    checkedOn: "2026-10-29",
    sources: [
      { label: "MonoCode's README", url: "https://github.com/hardbeat920/monocode" },
      {
        label: "changelog",
        url: "https://github.com/hardbeat920/monocode/blob/main/CHANGELOG.md",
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
        label: "iPhone app",
        url: "https://github.com/hardbeat920/monocode/blob/main/mobile/README.md",
      },
    ],
  },
  {
    slug: "synara",
    name: "Synara",
    maker: "Emanuele-web04",
    title: "Synara alternative with several agents in one thread | Threadlines",
    description:
      "Synara and Threadlines are both free, MIT-licensed apps that grew from T3 Code. Here's where they differ, including where Synara is ahead.",
    headline: "A Synara alternative with several agents in one thread",
    summary:
      "Another app that grew from T3 Code, with hubs and a shared browser. Threadlines puts several agents in one thread.",
    intro:
      "Synara began as a clone of T3 Code in March, and Threadlines grew from T3 Code too. Both are free and MIT-licensed. Synara adds hubs, where a coordinator runs workers on different agents, and a browser it shares with the agent. Threadlines lets two agents work in one thread at the same time.",
    rows: [
      {
        icon: "dollar",
        label: "Price and license",
        threadlines: { mark: "yes", text: "Free, MIT" },
        other: { mark: "yes", text: "Free, MIT" },
      },
      {
        icon: "monitor",
        label: "Desktop",
        threadlines: THREADLINES_DESKTOP,
        other: { mark: "yes", text: "macOS, Windows, Linux" },
      },
      {
        icon: "phone",
        label: "Phone",
        threadlines: THREADLINES_PHONE,
        other: { mark: "yes", text: "Web client, iPhone app in early access" },
      },
      {
        icon: "agents",
        label: "Agents",
        threadlines: THREADLINES_AGENTS,
        other: { text: "Ten, including Devin and Factory Droid" },
      },
      {
        icon: "message",
        label: "Two agents in a thread at once",
        threadlines: { mark: "yes", text: "One can review the other's work" },
        other: { mark: "no", text: "One at a time, by handoff" },
      },
      {
        icon: "computers",
        label: "Your other computers",
        threadlines: THREADLINES_COMPUTERS,
        other: { mark: "yes", text: "Headless server, Remote in early access" },
      },
      {
        icon: "clock",
        label: "Scheduled and event tasks",
        threadlines: THREADLINES_TASKS,
        other: { mark: "partial", text: "Schedules" },
      },
      {
        icon: "terminal",
        label: "Agents in your terminal",
        threadlines: THREADLINES_TERMINAL_AGENTS,
        other: { mark: "yes", text: "An MCP server for Codex or Claude Code" },
      },
      {
        icon: "branch",
        label: "Git worktree per task",
        threadlines: { mark: "yes", text: "Per thread" },
        other: { mark: "yes", text: "Per task" },
      },
      {
        icon: "pullRequest",
        label: "Pull requests and CI",
        threadlines: { mark: "yes", text: "Beside the thread" },
        other: { mark: "yes", text: "Stacked PRs and auto-fix for CI" },
      },
      {
        icon: "globe",
        label: "Built-in browser",
        threadlines: { mark: "yes", text: "Built in" },
        other: { mark: "yes", text: "Shared with the agent, computer use on macOS" },
      },
    ],
    pickThreadlines: [
      "You want two agents working in the same thread at once.",
      "You want phone alerts without signing in to anything.",
    ],
    pickOther: [
      "You want hubs, where a coordinator runs workers on different agents.",
      "You want the iOS Simulator, or computer use on macOS, beside the chat.",
      "You want a built-in code editor with a JavaScript debugger.",
    ],
    faq: [
      {
        question: "Is Synara a fork of T3 Code?",
        answer:
          "Its changelog says it started as a clone of T3 Code in March 2026. Threadlines also grew from T3 Code, and all three are MIT-licensed.",
      },
      {
        question: "Can I use both?",
        answer:
          "Yes. They're separate apps, and both run the agent CLIs already on your computer with your own sign-ins.",
      },
    ],
    checkedOn: "2026-10-29",
    sources: [
      { label: "Synara's README", url: "https://github.com/Emanuele-web04/synara" },
      { label: "website", url: "https://trysynara.com" },
      { label: "handoffs", url: "https://trysynara.com/docs/workflows/handoffs" },
      { label: "hubs", url: "https://trysynara.com/docs/features/hubs" },
      { label: "pull requests", url: "https://trysynara.com/docs/workflows/pull-requests" },
      {
        label: "browser verification",
        url: "https://trysynara.com/docs/workflows/browser-verification",
      },
      { label: "automations", url: "https://trysynara.com/docs/workflows/automations" },
      { label: "external MCP", url: "https://trysynara.com/docs/workflows/external-mcp" },
      { label: "headless server", url: "https://trysynara.com/docs/workflows/headless-server" },
      { label: "computer use", url: "https://trysynara.com/docs/features/computer-use" },
      { label: "releases", url: "https://github.com/Emanuele-web04/synara/releases" },
      {
        label: "changelog",
        url: "https://github.com/Emanuele-web04/synara/blob/main/CHANGELOG.md",
      },
    ],
  },
];
