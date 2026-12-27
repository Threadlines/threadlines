import { compareVersions } from "./changelog";
import type { IconName } from "./icons";

/**
 * The coding agents Threadlines runs, in the order the homepage shows them. Each one gets a
 * page at /agents/<slug>, a link in the homepage's agent row and a sitemap entry. Every claim
 * here has to hold for the stable app: mark anything newer with `since`, and update an entry
 * when its driver changes. Keep feature and step text to one short line; the pages lead with
 * icons and pictures.
 */
export type AgentSlug =
  | "codex"
  | "claude-code"
  | "opencode"
  | "grok"
  | "antigravity"
  | "fx"
  | "muse-code"
  | "pi";

/** Something that first shipped in a stable release; without `since` it's in every one. */
interface Versioned {
  since?: string;
}

export interface AgentFeature extends Versioned {
  icon: IconName;
  title: string;
  description: string;
}

/** A full-window capture from the Marketing Capture Studio, in public/Screenshots/app. */
export interface AgentScreenshot {
  file: string;
  alt: string;
  caption: string;
}

export interface AgentStep {
  icon: IconName;
  text: string;
}

export interface Agent extends Versioned {
  slug: AgentSlug;
  name: string;
  /** Who makes the agent, for the page's "not affiliated" line. */
  maker: string;
  /** The logo already spells the name, so the homepage row shows the logo alone. */
  markIsWordmark?: boolean;
  title: string;
  description: string;
  headline: string;
  intro: string;
  /** One line for the /agents grid. */
  summary: string;
  screenshot: AgentScreenshot;
  features: AgentFeature[];
  setup: AgentStep[];
  faq: { question: string; answer: string }[];
}

export function agentPath(agent: Pick<Agent, "slug">): string {
  return `/agents/${agent.slug}`;
}

/** Whether an agent or feature is in the stable app, given the newest stable version. */
export function isInStableRelease(item: Versioned, latestStable: string): boolean {
  return item.since === undefined || compareVersions(latestStable, item.since) >= 0;
}

/** Steps one and four are the same for every agent. */
const DOWNLOAD_STEP: AgentStep = { icon: "download", text: "Download Threadlines" };
const START_STEP: AgentStep = { icon: "play", text: "Open a project and start a thread" };

export const AGENTS: readonly Agent[] = [
  {
    slug: "codex",
    name: "Codex",
    maker: "OpenAI",
    title: "Open-Source Codex GUI for Linux, Windows and Mac | Threadlines",
    description:
      "A free, MIT-licensed desktop GUI for OpenAI Codex on Linux (x64 AppImage), Windows and Mac. Uses your ChatGPT sign-in, with diffs, subagents and Claude Code.",
    headline: "A Codex GUI for Linux, Windows and Mac",
    intro:
      "Threadlines is a free, open-source desktop app that runs OpenAI's Codex with your ChatGPT sign-in. Each thread keeps your plan, subagents, diffs and pull request in view, and you can add Claude Code to the same thread for a second opinion.",
    summary: "Goals, subagents you can message, and your ChatGPT limits on screen.",
    screenshot: {
      file: "codex-checks-claude",
      alt: "A Threadlines thread where the user asks GPT-6.1-Sol to check a fix and Sol answers",
      caption: "Ask Codex to check a fix, right in the same thread.",
    },
    features: [
      {
        icon: "gauge",
        title: "Your ChatGPT plan",
        description: "Turns use your plan, and meters show what's left.",
      },
      {
        icon: "target",
        title: "Goals with budgets",
        description: "Give Codex a goal and a token budget.",
      },
      {
        icon: "agents",
        title: "Subagents you can message",
        description: "Watch them live and message one while it works.",
      },
      {
        icon: "message",
        title: "Steer mid-turn",
        description: "Codex reads your message in the same turn.",
      },
      {
        icon: "fork",
        title: "Fork and undo",
        description: "Fork from any message. Undo rolls Codex back too.",
      },
      {
        icon: "download",
        title: "Bring in old sessions",
        description: "Import threads you started in the Codex CLI.",
      },
      {
        icon: "plug",
        title: "Skills, plugins and MCP",
        description: "Manage them all from Settings.",
      },
      {
        icon: "monitor",
        title: "Mac, Windows and Linux",
        description: "Signed macOS .dmg and Windows .exe installers, plus a Linux x64 AppImage.",
      },
    ],
    setup: [
      { icon: "download", text: "Download for macOS, Windows or Linux x64 AppImage" },
      { icon: "package", text: "Install Codex from Settings › Providers" },
      { icon: "key", text: "Sign in with ChatGPT or an API key" },
      START_STEP,
    ],
    faq: [
      {
        question: "Is Threadlines OpenAI's Codex app?",
        answer:
          "No. OpenAI's own Codex app is now part of the ChatGPT desktop app. Threadlines is a separate, free and open-source app that runs the Codex CLI with your ChatGPT sign-in, and can put Claude Code or another agent in the same thread.",
      },
      {
        question: "Does OpenAI have a Codex app for Linux?",
        answer:
          "Yes, in preview. It's OpenAI's ChatGPT desktop app, with x64 and ARM64 packages for Ubuntu 24.04 and 26.04, Debian 13, Fedora 43 and 44, and Arch. Threadlines is open source, runs on older systems such as Ubuntu 22.04 and Debian 12 too, and can put Claude Code in the same thread. Threadlines has no ARM64 build for Linux yet.",
      },
      {
        question: "The Linux AppImage doesn't open. What can I check?",
        answer:
          "First, allow the file to run with chmod +x in a terminal. Next, check that your computer is x64 (uname -m prints x86_64) and has glibc 2.34 or newer (run ldd --version). Versions up to 0.15.2 also need FUSE 2. Install libfuse2t64 on Ubuntu 24.04+ or Debian 13+, libfuse2 on Ubuntu 22.04 or Debian 12, or fuse and fuse-libs on Fedora or RHEL.",
      },
      {
        question: "Can I run Codex on my other computers?",
        answer:
          "Yes. Link your Mac, a Windows PC or a Linux box, and Fleet shows what Codex is doing on each. An agent on one computer can start a thread on another when it needs that machine, after asking you first unless you allow it.",
      },
      {
        question: "Does Threadlines use my ChatGPT subscription?",
        answer:
          "Yes. It runs the Codex CLI with your ChatGPT sign-in, so it uses the same limits as Codex anywhere else. An OpenAI API key works too, and that bills per token.",
      },
      {
        question: "Can I move a Codex thread to Claude Code?",
        answer:
          "Yes. Switch the thread's agent and Threadlines gives Claude Code a recap of the conversation along with your current working tree. Or keep Codex and add Claude Code to the same thread.",
      },
      {
        question: "What does it cost?",
        answer:
          "Threadlines is free and MIT-licensed. You only pay for your ChatGPT plan or API usage.",
      },
    ],
  },
  {
    slug: "claude-code",
    name: "Claude Code",
    maker: "Anthropic",
    title: "Claude Code GUI for Mac, Windows and Linux | Threadlines",
    description:
      "Run Claude Code in a free, open-source desktop app with your Claude plan. Plan mode, live subagents, steering and usage meters, plus Codex in the same thread.",
    headline: "A desktop GUI for Claude Code",
    intro:
      "Threadlines runs Anthropic's Claude Code with your own sign-in, so your Claude plan, MCP servers and skills come along. Add Codex to the same thread whenever you want a second opinion.",
    summary: "Plan mode, live subagents, and your 5-hour and weekly limits.",
    screenshot: {
      file: "picker-claude",
      alt: "The model picker on a Claude thread, showing Claude's models and a tab for each agent",
      caption: "Pick any Claude model, or switch tabs to another agent.",
    },
    features: [
      {
        icon: "gauge",
        title: "Your Claude plan",
        description: "5-hour and weekly meters show what's left.",
      },
      {
        icon: "plan",
        title: "Plan mode",
        description: "Plan first, then choose how much Claude does alone.",
      },
      {
        icon: "agents",
        title: "Live subagents",
        description: "Watch each one and open its transcript.",
      },
      {
        icon: "message",
        title: "Steer mid-turn",
        description: "Claude reads your message without waiting for the end.",
      },
      {
        icon: "sliders",
        title: "Models and effort",
        description: "Any Claude Code model, with effort set per thread.",
      },
      {
        icon: "plug",
        title: "MCP servers and skills",
        description: "Yours load as usual, and Settings manages them.",
      },
      {
        icon: "workflow",
        title: "Workflows",
        description: "Run live in the chat, with a Stop button.",
        since: "0.7.0",
      },
      {
        icon: "target",
        title: "Goals",
        description: "Follow Claude's progress in the goal bar.",
        since: "0.7.0",
      },
    ],
    setup: [
      DOWNLOAD_STEP,
      { icon: "package", text: "Install Claude Code from Settings › Providers" },
      { icon: "key", text: "Sign in with Claude, or paste a setup token" },
      START_STEP,
    ],
    faq: [
      {
        question: "Is Threadlines Anthropic's Claude Code app?",
        answer:
          "No. Anthropic's own Claude Code app is the Code tab in the Claude desktop app. Threadlines is a separate, free and open-source app that runs Claude Code with your sign-in, and can put Codex or another agent in the same thread.",
      },
      {
        question: "Can I run Claude Code on my other computers?",
        answer:
          "Yes. Link your Mac, a Windows PC or a Linux box, and Fleet shows what Claude Code is doing on each. An agent on one computer can start a thread on another when it needs that machine, after asking you first unless you allow it.",
      },
      {
        question: "Does Threadlines use my Claude subscription?",
        answer:
          "Yes. It runs Anthropic's Claude Code with your sign-in, the same way a terminal does. If you set an Anthropic API key in your environment, Claude Code bills that key instead, and Threadlines warns you when that happens.",
      },
      {
        question: "Can I use Claude Code and Codex together?",
        answer:
          "Yes. Add Codex to a Claude thread and ask it to review Claude's work, or switch the thread to Codex and it gets a recap plus your working tree.",
      },
      {
        question: "Can I check on threads from Claude?",
        answer:
          "Yes. Add Threadlines from Claude's connector directory to check your inbox, read threads, see which files changed, or start new threads on your computer from Claude on the web, desktop or mobile.",
      },
      {
        question: "Does my code go anywhere new?",
        answer:
          "No. Your prompts and code go to Anthropic exactly as they do from the terminal. Threadlines runs on your computer and doesn't upload your code to a server of its own.",
      },
      {
        question: "What does it cost?",
        answer:
          "Threadlines is free and MIT-licensed. You pay Anthropic for your Claude plan, or for API usage if you use a key.",
      },
    ],
  },
  {
    slug: "opencode",
    name: "OpenCode",
    maker: "Anomaly",
    since: "0.6.0",
    title: "OpenCode GUI for Mac, Windows and Linux | Threadlines",
    description:
      "Run OpenCode 2 in a free, open-source desktop app. Use any model you've connected, with plan mode, subagents, steering and forks.",
    headline: "A desktop GUI for OpenCode",
    intro:
      "OpenCode lets you bring your own model accounts. Threadlines runs OpenCode 2 and gives each conversation a thread with its plan, subagents and diffs.",
    summary: "Your own model accounts, with plan mode, subagents and forks.",
    screenshot: {
      file: "picker-opencode",
      alt: "The model picker showing OpenCode's models in a Threadlines thread",
      caption: "OpenCode's models, right in the model picker.",
    },
    features: [
      {
        icon: "sliders",
        title: "Any model you've connected",
        description: "With its reasoning variants, picked per thread.",
      },
      {
        icon: "plan",
        title: "Plan mode",
        description: "OpenCode's plan agent plans before any edits.",
      },
      {
        icon: "agents",
        title: "Subagents",
        description: "Shown live in the thread.",
      },
      {
        icon: "fork",
        title: "Steer, fork and resume",
        description: "Message it mid-turn, fork, and pick up after a restart.",
      },
      {
        icon: "image",
        title: "Images and files",
        description: "Attachments reach OpenCode inline.",
      },
      {
        icon: "terminal",
        title: "Slash commands",
        description: "Run them from the composer.",
      },
    ],
    setup: [
      DOWNLOAD_STEP,
      { icon: "package", text: "Install OpenCode 2 from Settings › Providers" },
      { icon: "key", text: "Connect a model provider account" },
      START_STEP,
    ],
    faq: [
      {
        question: "Which OpenCode version do I need?",
        answer:
          "OpenCode 2. Threadlines talks to it through opencode serve and helps you upgrade if you're still on 1.x.",
      },
      {
        question: "Which models can I use?",
        answer:
          "Whatever you've connected in OpenCode. Threadlines lists the models OpenCode reports for your accounts.",
      },
      {
        question: "Are there usage meters for OpenCode?",
        answer:
          "Yes, if you have an OpenCode Go plan or set a budget in OpenCode. Threadlines shows Go's rolling, weekly and monthly limits, and how much of your budget is left. For models you connect from another provider, check that provider's own dashboard.",
      },
      {
        question: "What does it cost?",
        answer:
          "Threadlines and OpenCode are both free. You pay your model providers for what you use.",
      },
    ],
  },
  {
    slug: "grok",
    name: "Grok Build",
    maker: "SpaceXSI",
    since: "0.7.0",
    title: "Grok Build GUI: a desktop app for Grok Build | Threadlines",
    description:
      "Run Grok Build in a free, open-source desktop app with your Grok Build sign-in or API key. One-click install, plan mode, steering, revert and multi-account support.",
    headline: "A desktop GUI for Grok Build",
    intro:
      "Grok Build is SpaceXSI's coding agent, formerly Cursor. Threadlines downloads the Grok Build runtime for you, signs you in through the browser, and puts its models beside Claude Code and Codex.",
    summary: "One-click install, plan mode, mid-turn steering and revert.",
    screenshot: {
      file: "picker-grok",
      alt: "The model picker on the Grok Build tab, showing Grok models and a tab for each agent",
      caption: "Pick any Grok Build model, or switch tabs to another agent.",
    },
    features: [
      {
        icon: "package",
        title: "One-click install",
        description: "Threadlines downloads the runtime on demand. No separate CLI to install.",
      },
      {
        icon: "account",
        title: "Your Grok Build account",
        description: "Sign in through the browser, or use an API key. Free plans work.",
      },
      {
        icon: "plan",
        title: "Plan mode",
        description: "Get a plan before Grok Build edits files.",
      },
      {
        icon: "message",
        title: "Steer mid-turn",
        description: "Grok Build reads your message in the same turn.",
      },
      {
        icon: "fork",
        title: "Fork and revert",
        description: "Reverting restores files and rewinds checkpoints.",
      },
      {
        icon: "accounts",
        title: "More than one account",
        description: "Separate sign-ins, sessions and Team ID per account.",
      },
      {
        icon: "target",
        title: "Goals",
        description: "Give Grok Build a goal and follow progress in the thread.",
      },
    ],
    setup: [
      DOWNLOAD_STEP,
      { icon: "package", text: "Enable Grok Build in Settings › Providers" },
      { icon: "key", text: "Sign in with Grok Build, or add an API key" },
      START_STEP,
    ],
    faq: [
      {
        question: "Do I need the Grok Build or Cursor desktop app?",
        answer:
          "No. Threadlines downloads the Grok Build SDK runtime on its own and runs a warm background worker per account. You don't need to install a separate CLI or editor first.",
      },
      {
        question: "Does it use my Grok Build or Cursor plan?",
        answer:
          "Yes. Sign in through the browser with your Grok Build account, and turns count against your plan. Free plans work too, or you can set CURSOR_API_KEY or GROK_BUILD_API_KEY.",
      },
      {
        question: "Which access levels does Grok Build support?",
        answer:
          "Auto and Full access. Auto uses automatic review for risky actions and runs in a sandbox on macOS and Linux. Full access turns off review and the sandbox.",
      },
      {
        question: "What happened to my old Grok or Cursor threads?",
        answer:
          "Cursor settings and threads carry over into Grok Build. Threads from the retired Grok CLI stay readable in read-only mode, with one-click handoff to continue in Grok Build or another agent.",
      },
      {
        question: "What does it cost?",
        answer:
          "Threadlines is free and MIT-licensed. You only pay for your Grok Build plan or API usage.",
      },
    ],
  },
  {
    slug: "antigravity",
    name: "Antigravity",
    maker: "Google",
    since: "0.6.0",
    title: "Google Antigravity agent in a desktop app | Threadlines",
    description:
      "Run Google Antigravity's agent with Gemini models in a free, open-source desktop app. One-click install, four sign-in options and plan mode.",
    headline: "Antigravity's agent, without the IDE",
    intro:
      "Antigravity is Google's agent-first IDE, and its agent also runs on its own. Threadlines installs and runs that agent for you, so Gemini models sit next to Claude Code and Codex.",
    summary: "Gemini models, a one-click install and four ways to sign in.",
    screenshot: {
      file: "picker-antigravity",
      alt: "The model picker on the Antigravity tab, showing Gemini models and a tab for each agent",
      caption: "Pick any Antigravity model, or switch tabs to another agent.",
    },
    features: [
      {
        icon: "package",
        title: "One-click install",
        description: "Downloaded, verified and updated from Settings.",
      },
      {
        icon: "key",
        title: "Four ways to sign in",
        description: "Google account, Gemini Enterprise, API key or Vertex AI.",
      },
      {
        icon: "plan",
        title: "Plan mode",
        description: "Get a plan before any edits.",
      },
      {
        icon: "shield",
        title: "Access levels",
        description: "Mapped onto Antigravity's own modes.",
      },
      {
        icon: "accounts",
        title: "More than one account",
        description: "Pick which Google account each thread uses.",
      },
      {
        icon: "zap",
        title: "Reasoning options",
        description: "Choose how hard Gemini thinks.",
      },
    ],
    setup: [
      DOWNLOAD_STEP,
      { icon: "package", text: "Install Antigravity from Settings › Providers" },
      { icon: "key", text: "Sign in with Google, an API key or Vertex AI" },
      START_STEP,
    ],
    faq: [
      {
        question: "Do I need the Antigravity IDE?",
        answer: "No. Threadlines installs only the agent server it needs.",
      },
      {
        question: "Does a Gemini API key cost money?",
        answer:
          "It can. API keys and Vertex AI bill per use past any free tier Google gives you, and that usage doesn't appear on Threadlines' Usage page. Signing in with a Google account uses your plan instead.",
      },
      {
        question: "Which models can I pick?",
        answer:
          "The ones Google offers your account. Some plans only see Gemini models, and Threadlines shows what Google returns.",
      },
      {
        question: "What does it cost?",
        answer:
          "Threadlines is free and MIT-licensed. Antigravity's cost depends on how you sign in.",
      },
    ],
  },
  {
    slug: "fx",
    name: "fx",
    maker: "Vercel",
    markIsWordmark: true,
    since: "0.5.0",
    title: "fx coding agent GUI | Threadlines",
    description:
      "Run Vercel's fx coding agent in a free, open-source desktop app, with AI Gateway models and their prices in the picker. Works on Windows through WSL.",
    headline: "A desktop GUI for fx",
    intro:
      "fx is Vercel Labs' small, open-source coding agent. Threadlines runs it with Vercel AI Gateway models and shows each model's price in the picker.",
    summary: "AI Gateway models, with their prices in the picker.",
    screenshot: {
      file: "picker-fx",
      alt: "The model picker showing fx's AI Gateway models with their prices",
      caption: "fx's AI Gateway models with their prices, in the picker.",
    },
    features: [
      {
        icon: "tag",
        title: "Prices in the picker",
        description: "See what each model costs. Free ones are marked.",
      },
      {
        icon: "key",
        title: "Simple sign-in",
        description: "Click Sign in, or add an AI Gateway key.",
      },
      {
        icon: "shield",
        title: "Access levels",
        description: "Approve each step, or give full access.",
      },
      {
        icon: "zap",
        title: "Reasoning effort",
        description: "On models that offer it.",
      },
      {
        icon: "monitor",
        title: "Windows through WSL",
        description: "Threadlines runs fx inside WSL for you.",
      },
    ],
    setup: [
      DOWNLOAD_STEP,
      { icon: "package", text: "Install fx from Settings › Providers" },
      { icon: "key", text: "Sign in to the Vercel AI Gateway" },
      START_STEP,
    ],
    faq: [
      {
        question: "Does fx work on Windows?",
        answer:
          "Yes, through WSL. Threadlines runs fx inside your default WSL distro. The built-in browser and the tools agents use to talk to each other can't reach fx there yet.",
      },
      {
        question: "Is there a plan mode?",
        answer: "No. fx doesn't offer one, so Threadlines hides the plan toggle for it.",
      },
      {
        question: "What does it cost?",
        answer:
          "Threadlines and fx are free. Models bill through the Vercel AI Gateway, and some cost nothing.",
      },
    ],
  },
  {
    slug: "muse-code",
    name: "Muse Code",
    maker: "Meta",
    since: "0.7.0",
    title: "Muse Code GUI: a desktop app for Meta's agent | Threadlines",
    description:
      "Run Meta's Muse Code in a free, open-source desktop app with your Meta sign-in. Read-only plan mode, subagents, workflows, steering and usage meters.",
    headline: "A desktop GUI for Muse Code",
    intro:
      "Meta ships Muse Code as a terminal tool. Threadlines gives it a desktop home, with plans you approve, subagents you can follow and your limits on screen.",
    summary: "Read-only plan mode, workflows, and your 5-hour and weekly limits.",
    screenshot: {
      file: "picker-muse",
      alt: "The model picker showing Muse Code's models in a Threadlines thread",
      caption: "Muse Code's models in the picker, next to your other agents.",
    },
    features: [
      {
        icon: "gauge",
        title: "Your Muse plan",
        description: "5-hour and weekly meters show your limits.",
      },
      {
        icon: "plan",
        title: "Read-only plan mode",
        description: "Muse plans without touching files, then builds.",
      },
      {
        icon: "workflow",
        title: "Subagents and workflows",
        description: "Follow them as they run.",
      },
      {
        icon: "message",
        title: "Steer mid-turn",
        description: "Muse reads your message in the same turn.",
      },
      {
        icon: "eye",
        title: "Contributor mode is your call",
        description: "Choose once whether Meta can train on your chats.",
      },
      {
        icon: "lock",
        title: "No surprise API bills",
        description: "API keys run only if you turn billing on.",
      },
    ],
    setup: [
      DOWNLOAD_STEP,
      { icon: "package", text: "Install Muse Code from Settings › Providers" },
      { icon: "key", text: "Sign in and choose contributor mode" },
      START_STEP,
    ],
    faq: [
      {
        question: "What is contributor mode?",
        answer:
          "A Muse setting that lets Meta use your chats for training, in exchange for longer plan limits. Meta's terms say confidential code shouldn't go there. Threadlines asks before your first chat, and you can change it in Settings.",
      },
      {
        question: "Does Muse Code work on Windows?",
        answer:
          "Muse supports Windows, but we haven't tested Threadlines with it there yet. Mac is tested.",
      },
      {
        question: "Can Muse join a thread with other agents?",
        answer:
          "Yes. It can't answer side questions while another agent is working, though, because Muse loads your own hooks and MCP servers in every chat.",
      },
      {
        question: "What does it cost?",
        answer:
          "Threadlines is free and MIT-licensed. You pay Meta for your Muse plan, or for API usage if you turn that on.",
      },
    ],
  },
  {
    slug: "pi",
    name: "Pi",
    maker: "Earendil",
    since: "0.7.0",
    title: "Pi coding agent GUI | Threadlines",
    description:
      "Run the Pi coding agent in a free, open-source desktop app with your own Pi setup. Approvals, plan mode, steering, forks and any model Pi can use.",
    headline: "A desktop GUI for the Pi coding agent",
    intro:
      "Pi is an open-source coding agent from Earendil that works with almost any model provider. Threadlines runs one Pi per chat, with your own Pi settings, extensions and sign-ins.",
    summary: "Almost any model provider, with approvals and plan mode.",
    screenshot: {
      file: "picker-pi",
      alt: "The model picker on the Pi tab, showing the models of the providers Pi is connected to and a tab for each agent",
      caption: "Pick any model Pi can reach, or switch tabs to another agent.",
    },
    features: [
      {
        icon: "account",
        title: "Your Pi setup",
        description: "Settings, extensions, skills and sign-ins carry over.",
      },
      {
        icon: "package",
        title: "No Node.js needed",
        description: "Uses your Pi 1.3 or newer, or installs its own copy.",
      },
      {
        icon: "shield",
        title: "Approvals and plan mode",
        description: "Choose when Pi asks first, or get a plan with no changes.",
      },
      {
        icon: "sliders",
        title: "Any model Pi can use",
        description: "Grouped by provider, with thinking levels.",
      },
      {
        icon: "fork",
        title: "Steer, revert and fork",
        description: "Message Pi mid-turn, revert a turn, or fork.",
      },
      {
        icon: "gauge",
        title: "Spending on the Usage page",
        description: "Right next to your other agents.",
      },
    ],
    setup: [
      DOWNLOAD_STEP,
      { icon: "package", text: "Turn Pi on in Settings › Providers, or install it there" },
      { icon: "key", text: "Choose Sign in, then pick an account or an API key" },
      START_STEP,
    ],
    faq: [
      {
        question: "Does Pi ask before it runs commands?",
        answer:
          "In Threadlines it does, unless you give it full access. Supervised asks before commands and file changes, and auto-accept edits asks only before commands and other tools. These approvals aren't a sandbox, though: Pi's own ! shell commands and tools from other Pi extensions skip them.",
      },
      {
        question: "Do I need to install Pi first?",
        answer:
          "No. If you have Pi 1.3 or newer, Threadlines uses it. If you don't, choose Install in Settings › Providers and Threadlines adds its own copy. If you used Pi as a community agent (pi-acp) before, its row offers to move you to the built-in Pi.",
      },
      {
        question: "What doesn't work with Pi yet?",
        answer:
          "Extra accounts and side answers in rooms. Pi can review changes in a room, but it sees only the diff and you need to pick a specific model. Pi's terminal-only commands such as /model and /login don't run from the composer, so sign in from Settings instead. A turn a Pi extension starts on its own can't be reverted exactly.",
      },
      {
        question: "What does it cost?",
        answer: "Threadlines and Pi are both free. You pay the model providers you connect to Pi.",
      },
    ],
  },
];

/**
 * An agent's thread color, `var(--t<n>)`: its place in the full AGENTS list, the homepage's
 * order, so a page that leaves agents out never moves another agent onto their color.
 */
export function agentThreadIndex(agent: Pick<Agent, "slug">): number {
  const index = AGENTS.findIndex((candidate) => candidate.slug === agent.slug);
  if (index < 0) throw new Error(`Unknown agent: ${agent.slug}`);
  return index;
}

export function agentThreadColor(agent: Pick<Agent, "slug">): string {
  return `var(--t${agentThreadIndex(agent)})`;
}

/**
 * Where each agent joins the changelog's timeline: at the published release whose version is its
 * `since`, keyed by that version. An agent whose `since` has no published entry (a release still
 * to come, or a version with no notes) joins nowhere; agents with no `since` were there from the
 * start and come back as `roots`.
 */
export function agentJoins(
  agents: ReadonlyArray<Agent>,
  publishedVersions: ReadonlyArray<string>,
): { joins: ReadonlyMap<string, ReadonlyArray<Agent>>; roots: ReadonlyArray<Agent> } {
  const published = new Set(publishedVersions);
  const joins = new Map<string, Agent[]>();
  const roots: Agent[] = [];
  for (const agent of agents) {
    if (agent.since === undefined) roots.push(agent);
    else if (published.has(agent.since)) {
      joins.set(agent.since, [...(joins.get(agent.since) ?? []), agent]);
    }
  }
  return { joins, roots };
}
