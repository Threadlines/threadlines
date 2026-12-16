export const gamesGuidePath = "/guides/vibe-coding-video-games";

export const flightLabels = {
  name: "Skythread",
  score: "Score",
  best: "Best",
  lives: "Lives",
  start: "Start flight",
  resume: "Resume",
  again: "Fly again",
  pause: "Pause",
  restart: "Restart",
  over: "Flight over",
  paused: "Paused",
  controls:
    "Hold Space or press the sky to climb. Release to glide. Miss three rings and the flight ends.",
  fallback: "Turn on JavaScript to fly the plane.",
} as const;

export const gamesGuide = {
  title: "How to vibe code a video game with Claude Code and Codex | Threadlines",
  description:
    "Play Skythread, then follow the prompt, live browser preview, and Claude Code plus Codex bug fix to vibe code a browser game on Mac, Windows, or Linux.",
  published: "2026-12-16",
  modified: "2026-12-16",
  share: {
    headline: "How to vibe code a video game",
    line: "With Claude Code and Codex in Threadlines",
    alt: 'A dark Threadlines card reading "How to vibe code a video game" beside the Claude Code and Codex threads braiding into the app window.',
  },
  link: "Try vibe coding a video game with Claude Code and Codex",
  heading: "How to vibe code a video game with Claude Code and Codex",
  lede: "Play Skythread below, then build your own browser game with Claude Code and Codex in one free app for Mac, Windows, and Linux.",
  play: "Play Skythread",
  download: "Download Threadlines",
  source: "Source on GitHub",
  shortDownload: "Download",
  game: flightLabels,
  facts: [
    ["Stack", "HTML5 Canvas and TypeScript"],
    ["Physics", "120 fixed steps per second"],
    ["Scoring", "1 to 5 points per ring on a streak"],
  ],
  setup: {
    heading: "Set up your workspace",
    steps: [
      "Download Threadlines and open an empty Git repository.",
      "Sign in to Claude Code, Codex, or another coding agent with your own account.",
      "Start a thread and ask for a small playable loop with one command to run it.",
      "Open the local server in Threadlines' built-in browser beside the chat.",
    ],
  },
  loop: {
    heading: "Start with one playable loop",
    body: "Big open-ended prompts turn into half-wired menus and broken physics. Start with one control, one scoring rule, a fixed physics step, and a single command to launch the game. Paste this prompt into a fresh thread to build a game like Skythread.",
    prompt:
      "Build a side-scrolling flying game in TypeScript and HTML5 Canvas using a single local dev server command. Hold Space or touch the canvas to climb, and release to glide. Spawn rings ahead of the plane at fixed intervals using a 120 Hz fixed physics step. Award 1 point for a ring, rising by 1 per consecutive hit up to 5, and reset the streak on a miss. End the flight after 3 misses and show a restart button. Keep the layout working on both desktop and phone screens.",
    copy: "Copy prompt",
    copied: "Copied",
    failed: "Copy the selected text manually.",
  },
  preview: {
    heading: "Playtest beside the chat",
    body: "Keep your dev server open in Threadlines' built-in browser so you and the agent look at the same build. Play a full round with short taps and long holds, then steer what feels wrong in plain English. When a hitbox feels off or the canvas breaks on a narrow screen, attach a screenshot from the browser panel or let the agent inspect the page and console errors directly.",
    alt: "Threadlines with the built-in browser open beside a thread, showing a local web app next to the chat.",
  },
  room: {
    heading: "Bring a second agent into a Room to catch physics bugs",
    body: "When a mechanic misbehaves and one model keeps circling the same fix, add a second agent to the thread. In a Threadlines Room, Codex reads the conversation so far without you copying files or prompts between terminals. For a bug like Skythread's ring scoring, ask Codex to audit the step function and write a failing test, then have Claude Code land the fix in the same thread.",
    bug: "Checking for an exact position skips any ring that crosses the plane between physics steps, so neither a hit nor a miss fires.",
    fix: "Checking whether the next ring reached or passed zero handles every crossing at any speed, and counts each ring once.",
  },
  recovery: {
    heading: "Keep a playable build when experiments go sideways",
    body: "Commit your first working flight before you tune speed, gravity, or visuals. In a single-agent thread, turn revert rolls back a broken edit. Adding a second agent to make a Room turns off single-thread revert, so rely on Git commits to undo changes and open a separate Git worktree for risky rewrites. Keep an eye on Threadlines' usage meters while you iterate so a long tuning session does not surprise you.",
  },
  stacks: {
    heading: "Pick a game stack",
    columns: ["Stack", "Best for", "Where you test"],
    rows: [
      [
        "HTML5 Canvas, Phaser, or Three.js",
        "Fast 2D arcade games and lightweight 3D web scenes. Plain text files give agents clean diffs and instant reload.",
        "Threadlines' built-in browser and a phone browser",
      ],
      [
        "Godot",
        "Larger 2D or 3D indie games. Text-based .gd scripts and .tscn scenes are easy for local agents to read and edit.",
        "The Godot editor on your computer",
      ],
      [
        "Unity, Unreal, or Roblox",
        "Projects tied to an existing engine or storefront. Agents help write C#, C++, or Luau scripts, while scene wiring still takes manual work.",
        "The engine editor and your target device",
      ],
    ],
  },
  questions: "Common questions",
  faq: [
    {
      question: "What is vibecoding a video game?",
      answer:
        "Vibecoding (or vibe coding) a game means describing the controls, rules, and feel in plain English, letting a coding agent write the files, and playtesting each build to decide what changes next. You direct the design while the agent handles the code.",
    },
    {
      question: "Does Threadlines cost money or mark up API usage?",
      answer:
        "No. Threadlines is free and MIT-licensed. It runs locally on Mac, Windows, and Linux and uses the Claude, ChatGPT, or other agent accounts you already pay for.",
    },
    {
      question: "Do I need both Claude Code and Codex?",
      answer:
        "No. You can build an entire game with one agent, or use another agent Threadlines supports such as Antigravity, OpenCode, or Grok Build. Adding a second agent to a Room is optional when you want a fresh opinion on a stubborn bug.",
    },
    {
      question: "How do I stop an agent from breaking a working game?",
      answer:
        "Commit each playable milestone in Git before asking for big changes, and run bold experiments in their own Git worktree. In a single-agent thread you can also undo a turn directly, while Rooms rely on Git history.",
    },
    {
      question: "Where can I publish a browser game I built?",
      answer:
        "An HTML5 Canvas, Phaser, or Three.js game builds to static files you can host on GitHub Pages, Vercel, Cloudflare Pages, or itch.io. Make sure you have rights to any art, audio, or third-party code you ship.",
    },
  ],
  links: [
    ["Claude Code", "/agents/claude-code"],
    ["Codex", "/agents/codex"],
    ["Compare apps", "/compare"],
  ],
} as const;
