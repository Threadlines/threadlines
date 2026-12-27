/**
 * The words of /guides/claude-code-and-codex. Claims about Threadlines have to hold for the stable
 * app. Facts about the plugin, the two CLIs and AGENTS.md come from the pages in `sources`:
 * re-check them and bump `modified` and `checkedOn` together.
 */
export const claudeCodexGuidePath = "/guides/claude-code-and-codex";

export const claudeCodexGuide = {
  title: "How to use Claude Code and Codex together | Threadlines",
  description:
    "Three ways to run Claude Code and Codex on one project: OpenAI's plugin, two terminals or one shared chat. With setup, a review prompt and what it costs.",
  published: "2026-12-27",
  modified: "2026-12-27",
  checkedOn: "December 27, 2026",
  share: {
    headline: "How to use Claude Code and Codex together",
    line: "One builds, the other reviews",
    alt: 'A dark Threadlines card reading "How to use Claude Code and Codex together" beside the Claude Code and Codex threads braiding into the app window.',
  },
  link: "How to use Claude Code and Codex together",
  heading: "How to use Claude Code and Codex together",
  lede: "Let one agent make a change and the other check it. Run them with OpenAI's plugin for Claude Code, in two terminals or in one Threadlines chat. Threadlines is our free app for Mac, Windows and Linux.",
  download: "Download Threadlines",
  jump: "Without Threadlines",
  demo: {
    base: "/Screenshots/rooms/rooms",
    play: "Play the demo, 46 seconds",
    label:
      "A Threadlines demo. Claude can't find why some customers are charged twice, so the user adds Codex. Codex finds the cause, Claude fixes it, and Codex checks the fix.",
    caption:
      "A demo project. Claude (Opus 5.5) can't find why some customers are charged twice. Codex (GPT-6.1-Sol) spots that the payment goes through but its reply times out, so the retry charges again. Claude fixes it, and Codex checks the fix.",
  },
  ways: {
    heading: "Three ways to run them",
    columns: ["Setup", "Good for", "What to know"],
    rows: [
      [
        "OpenAI's plugin for Claude Code",
        "You work in Claude Code and want Codex to review a change or take on a task.",
        "You talk to Claude, and Codex reports back into that session.",
      ],
      [
        "Two terminals",
        "You already have both CLIs and don't want to install anything else.",
        "They share your files but not the conversation, so you pass the context along.",
      ],
      [
        "One thread in Threadlines",
        "You want both agents in the same conversation, with either one in the lead.",
        "One agent edits at a time. You can't undo a turn once a second agent joins.",
      ],
    ],
  },
  setup: {
    heading: "Set up both agents in Threadlines",
    steps: [
      "Download Threadlines and open your project",
      "Install Claude Code and Codex from Settings › Providers",
      "Sign in to each with your own account or API key",
      "Start a thread with the agent you want to lead",
    ],
  },
  review: {
    heading: "Let one build and the other review",
    body: "Start with this pattern. The two models come from different companies, so one can catch what the other missed.",
    steps: [
      "Commit your work so far, then ask Claude Code for a change. Leave that change uncommitted, because that's what Codex will review.",
      "Open the model button in the message box, choose Add agent and pick a Codex model.",
      "Pick Claude again and send it the prompt below. For an independent review, Codex sees your changes and can read the project, but it can't edit files or see the conversation.",
      "Claude checks each finding, fixes the real ones and tells you what it left alone.",
    ],
    prompt:
      "Ask Codex for an independent review of the uncommitted changes. It should report only problems that would break something for a user, lose data or miss what I asked for, each with the file, the line and a case where it goes wrong. Check every finding against the code before you fix it. Then tell me which ones you rejected and why.",
    after:
      "It works the other way round too: start with Codex, then add Claude. If one agent gets stuck on a bug, pick the other and ask it to take over in the same thread. It can read the conversation so far.",
  },
  // From the maintainer's own review benchmark, December 2026, over all ten changes. A problem counts
  // when two of three graders called it real; a known bug counts when the review explained it fully.
  // Each range adds one more review to the same "Claude alone" review: lowest and highest result.
  test: {
    heading: "Does a second review find more?",
    body: "We tested this on ten past changes to Threadlines, each with a bug we found and fixed later. Claude (Opus 5.6) and Codex (GPT-6.3-Astra) worked in fresh sessions and never saw each other's reviews. The table counts every real problem they found, then how many of the ten known bugs they fully explained.",
    columns: ["Who reviewed", "Problems", "Known bugs"],
    rows: [
      ["Codex alone", "24", "6"],
      ["Claude alone", "31", "4"],
      ["Claude twice", "33 to 38", "4"],
      ["Claude and Codex", "37 to 40", "4 to 6"],
    ],
    after:
      "Every second review found more problems. Another Claude review added 2 to 7, and a Codex review added 6 to 9. Even the best pair missed three of the known bugs completely, so keep testing your changes.",
    method: [
      "This is a small sample from one project, run in December 2026. The changes were already finished, not code an agent had just written.",
      "The single reviews used high reasoning. The ranges pair that Claude review with one more, from Claude (three at medium, one at extra high) or from Codex (two at medium, one at high). Claude, Codex and Gemini graded every finding without knowing who wrote it, and a finding counted when at least two called it real. They rejected 4 to 8 findings from each Codex run and at most one from each Claude run. Codex grouped the duplicates.",
    ],
  },
  instructions: {
    heading: "Give both the same instructions",
    body: "Codex reads AGENTS.md. Claude Code 2.1.277 and later reads it too, but only when the project has no CLAUDE.md or CLAUDE.local.md. If there's a CLAUDE.md in the same folder, add this line to it so your rules live in one file:",
    code: "@AGENTS.md",
    after:
      "Keep test commands and project rules in AGENTS.md. Put anything meant only for Claude below that line.",
  },
  parallel: {
    heading: "Give each its own worktree when both edit",
    body: "Two agents editing the same folder can overwrite each other. A Git worktree is a second copy of the project on its own branch. In Threadlines, start a thread for each agent and choose New worktree. By hand, it's one command:",
    code: "git worktree add -b codex-tests ../my-app-codex",
    after:
      "Split the work so the two don't touch the same files. For example, one builds the feature while the other fixes an unrelated bug. Merge one branch before you start the next round.",
  },
  without: {
    heading: "Without Threadlines",
    items: [
      {
        name: "OpenAI's plugin",
        body: "Run these inside Claude Code. The plugin needs Node.js 18.18 or later and a ChatGPT account or OpenAI API key.",
        code: "/plugin marketplace add openai/codex-plugin-cc\n/plugin install codex@openai-codex\n/reload-plugins\n/codex:setup",
        next: "Then ask for a review of your uncommitted changes:",
        nextCode: "/codex:review",
        after:
          "The plugin can also have Codex review Claude's work before Claude stops. OpenAI warns that this can loop for a long time and use up your limits, so keep an eye on it.",
      },
      {
        name: "Two terminals",
        body: "Have Codex review what Claude Code just changed:",
        code: "codex review --uncommitted",
        next: "Or have Claude review what Codex changed. Plan mode asks it to read and report, not edit:",
        nextCode:
          'claude -p "Review the uncommitted changes. Report real bugs with file and line." --permission-mode plan',
        after: "Paste the findings back to the agent that wrote the code.",
      },
    ],
  },
  costs: {
    heading: "Costs and limits",
    items: [
      {
        icon: "gauge",
        title: "Each agent uses its own account",
        description: "A subscription uses that plan's limits. An API key bills per token.",
      },
      {
        icon: "eye",
        title: "Reviews count as usage too",
        description: "Save them for changes that could break something.",
      },
      {
        icon: "dollar",
        title: "Threadlines is free",
        description: "It's MIT-licensed and shows what's left on each subscription.",
      },
      {
        icon: "undo",
        title: "Commit before you start",
        description: "Threadlines can't undo turns in a two-agent thread, so use Git to go back.",
      },
    ],
  },
  questions: "Questions",
  faq: [
    {
      question: "Is there a desktop app that runs Claude Code and Codex side by side?",
      answer:
        "Yes. Threadlines is a free, MIT-licensed app for Mac, Windows and Linux (x64). It can put both in one thread or run them in separate threads. Other apps run both too. See Compare apps below for how they differ.",
    },
    {
      question: "Can I use my Claude and ChatGPT subscriptions?",
      answer:
        "Yes. Each agent runs with your own sign-in and uses that plan's limits. API keys work too, and those bill per token.",
    },
    {
      question: "Can both agents edit at the same time?",
      answer:
        "Not safely in one folder. Give each agent its own Git worktree. In Threadlines, one agent edits at a time in a thread, so start a separate thread for each.",
    },
    {
      question: "Which one should write the code?",
      answer:
        "Start with the one you already like for that kind of work and let the other review. If the first gets stuck, swap them. Both companies ship new models often, so test this on your own project now and then.",
    },
    {
      question: "Do I need both?",
      answer:
        "No. One agent is enough for small changes. A second one helps with risky changes, and with bugs the first can't find. If you only have one, ask it for another review in a new session.",
    },
  ],
  sources: [
    ["OpenAI's plugin", "https://github.com/openai/codex-plugin-cc"],
    ["AGENTS.md in Codex", "https://learn.chatgpt.com/docs/agent-configuration/agents-md"],
    ["AGENTS.md in Claude Code", "https://code.claude.com/docs/en/memory#agents-md"],
  ],
  links: [
    ["Claude Code", "/agents/claude-code"],
    ["Codex", "/agents/codex"],
    ["Compare apps", "/compare"],
  ],
} as const;
