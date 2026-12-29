export const gamesGuidePath = "/guides/vibe-coding-video-games";

/** The finished game is version 6. Each earlier version is what the prompts up to it had made. */
export const gameVersionPath = (version: number) => `/games/robot-vs-bugs/${version}/index.html`;

/**
 * The words of /guides/vibe-coding-video-games, written for someone who has never coded. The prompts
 * in `first` and `steps` made the game on the page, one version each (public/games/robot-vs-bugs/1 to 6)
 * and the pictures of them: change a prompt and its version and picture have to be made again. Claims
 * about Threadlines have to hold for the stable app. Prices, Roblox, Unity, itch.io and Steam come
 * from the pages in `sources`: re-check them and bump `modified` and `checkedOn` together.
 */
export const gamesGuide = {
  title: "How to vibe code a game with Claude Code and Codex | Threadlines",
  description:
    "Make a video game by describing it in plain English. Copy six prompts, play what each one built, then share your game. Includes Roblox, Godot and Unity.",
  published: "2026-12-16",
  modified: "2026-12-29",
  checkedOn: "December 29, 2026",
  share: {
    headline: "How to vibe code a video game",
    line: "With Claude Code and Codex in Threadlines",
    alt: 'A dark Threadlines card reading "How to vibe code a video game" beside the Claude Code and Codex threads braiding into the app window.',
  },
  link: "Try vibe coding a video game with Claude Code and Codex",
  heading: "How to vibe code a game with Claude Code and Codex",
  lede: "Describe the game you want in plain English, and an AI agent writes the code. You don't need to know how to program. Six prompts made the game below. Play it, then make your own.",
  play: "Play Robot vs Bugs",
  download: "Download Threadlines",
  source: "Game code on GitHub",
  shortDownload: "Download",
  game: {
    name: "Robot vs Bugs",
    start: "Play",
    full: "Full screen",
    controls:
      "Move with the arrow keys or WASD, or drag your finger. Your robot shoots by itself. Collect gems to pick upgrades.",
    poster: {
      src: "/Screenshots/games/poster.webp",
      alt: "A small robot with a lamp in a dark garden, next to a giant purple beetle and glowing gems.",
    },
  },
  facts: [
    ["Made with", "The 6 prompts on this page"],
    ["Built by", "Claude Opus 5.6"],
    ["Took", "About 40 minutes"],
  ],
  loop: {
    heading: "How it works",
    body: "Vibe coding a game is a loop. You ask for one thing, play the result, then ask for the next.",
    steps: [
      {
        icon: "message",
        title: "You describe it",
        text: '"Make a game where a robot fights bugs."',
      },
      {
        icon: "code",
        title: "The agent builds it",
        text: "It writes the code and runs the game.",
      },
      { icon: "play", title: "You play it", text: "Is it fun? Does anything feel off?" },
      { icon: "sliders", title: "You ask for a change", text: '"Add a giant boss."' },
    ],
    again: "Go around again",
  },
  setup: {
    heading: "What you need",
    items: [
      {
        icon: "monitor",
        title: "A computer",
        description: "Mac, Windows or Linux. You can play the finished game on a phone too.",
      },
      {
        icon: "sparkles",
        title: "Claude Code or Codex",
        description:
          "Pick one. Claude Code needs a paid Claude plan or API credit. Codex works on a free ChatGPT account, with tight limits.",
      },
      {
        icon: "download",
        title: "Threadlines",
        description: "Our free app. It keeps the chat and your game side by side.",
      },
      {
        icon: "target",
        title: "A small idea",
        description: "If you can explain the game in two sentences, it's the right size.",
      },
    ],
    steps: [
      "Download Threadlines and open it",
      "Install Claude Code or Codex when it opens, then sign in",
      "Choose New project and give your game a name",
      "Paste the prompt below into the message box and send it",
    ],
  },
  first: {
    heading: "Your first prompt",
    body: "Start with the smallest game you can play. This prompt makes one robot, lots of bugs and three hearts.",
    prompt:
      "Make a survival game I can play in my web browser. I'm a small robot, and bugs crawl in from every side to get me. My robot shoots the closest bug by itself, so all I do is move, with the arrow keys, WASD or by dragging my finger. I have 3 hearts and lose one each time a bug touches me. When they're gone, show how long I lasted and let me play again. Make it fill the window and work on a phone too. Use plain HTML, CSS and JavaScript, with simple shapes for now. When it's ready, open it in the browser beside this chat so I can try it.",
    picture: {
      src: "/Screenshots/games/first.webp",
      alt: "A plain game: a small white robot on a green field, with red, pink and orange bugs closing in from every side.",
    },
    caption: "What Claude built from this prompt.",
    // Followed by a link to /download.
    ready: "Need somewhere to paste it?",
    get: "Download Threadlines for free",
  },
  playVersion: "Play this version",
  preview: {
    heading: "Play it next to the chat",
    body: "Your game opens in a browser panel beside the chat. Play a few rounds, then type what you'd change. The agent can see the game too, so it can check its own work.",
    alt: "Threadlines with a chat on the left, where the user asks for a night garden, and the robot game running in the built-in browser on the right.",
  },
  steps: {
    heading: "Make it better, one prompt at a time",
    body: "Ask for one change, try it, then ask for the next. Here's the same game after each prompt.",
    items: [
      {
        title: "Make it look amazing",
        prompt:
          "Make it look amazing. It's night in an overgrown garden, and the bugs glow in bright colors. Give my robot a face, little legs that move and a lamp that lights up the ground around it. Make the shots look like bolts of light. Draw everything with code, so there are no image files to find.",
        src: "/Screenshots/games/look.webp",
        alt: "The same game at night. The robot holds a lamp in a dark garden full of flowers, and the bugs around it glow blue, pink and purple.",
      },
      {
        title: "Make every hit feel great",
        prompt:
          "Make every hit feel great. Bugs flash when they're hit, then burst into glowing bits and leave a splat on the ground. Each shot knocks them back a little. When I get hurt, shake the screen and blast the nearby bugs away from me.",
        src: "/Screenshots/games/hits.webp",
        alt: "Bugs burst into sparks and leave bright splats on the ground around the robot.",
      },
      {
        title: "Add upgrades",
        prompt:
          "Add upgrades. Bugs drop glowing gems, and my robot pulls in the ones nearby. When I have enough, pause the game and let me pick 1 of 3 upgrades, like faster shots, more shots at once, saws that spin around me, or lightning that jumps from bug to bug. Picking the same one again makes it stronger. Give me my first pick within 15 seconds.",
        src: "/Screenshots/games/upgrades.webp",
        alt: "The game is paused with three cards to pick from: Extra shot, Gem magnet and Quick feet.",
      },
      {
        title: "Send in a boss",
        prompt:
          "Make it wilder the longer I last. Keep sending more bugs, then add fast ones and big ones with hard shells. Every 45 seconds, send a giant boss bug with a health bar across the top. When I beat it, it explodes into a pile of gems.",
        src: "/Screenshots/games/boss.webp",
        alt: "A giant red beetle with a health bar aims at the robot. A red path on the ground shows where it will charge.",
      },
      {
        title: "Finish with sound",
        prompt:
          "Finish it off. Add sound: soft zaps for my shots, a pop when a bug bursts, a chime for each gem and a deep rumble when a boss shows up. Add a button that turns the sound off. Pause when I press P or switch to another window. Save my best time so it's still there when I come back.",
        src: "/Screenshots/games/sound.webp",
        alt: "The robot fights a giant purple beetle among crowds of bugs, with saws spinning around it and a sound button in the top corner.",
      },
    ],
    after:
      "Claude Opus 5.6 built all six versions from the prompts above, in order. We ran them twice and kept the game we liked more. Yours will look different, because an agent never builds the same thing twice.",
  },
  save: {
    heading: "Save each version that works",
    body: "Do this before you ask for anything big. Git is a free tool that keeps old versions, so you can go back if a change goes badly.",
    prompt:
      'Save this version with Git and call it "first playable game". Tell me what to say if I want to come back to it.',
    after:
      "To undo your last change, hover over that message in the chat and choose Revert to this message.",
  },
  fix: {
    heading: "When something goes wrong",
    body: "Say what you did, what you expected and what happened. You can paste a screenshot too.",
    vague: "Instead of",
    clear: "Say",
    items: [
      [
        `"It's broken."`,
        `"I picked an upgrade, but my shots didn't get faster. It happens after the first boss."`,
      ],
      ['"Make it better."', `"I can't see the bugs in the dark. Make them glow brighter."`],
      [
        '"It looks weird on my phone."',
        `"On my phone, the upgrade cards don't fit. Stack them on top of each other."`,
      ],
    ],
  },
  second: {
    heading: "Still stuck? Add a second agent",
    body: "If Claude keeps trying the same fix, add Codex to the same chat. It can read the conversation so far, so you don't have to explain the problem again.",
    prompt:
      "The boss sometimes keeps moving after its health runs out, and the last fix didn't work. Read what we've tried, find the real cause and fix it. Then tell me in plain English what was wrong.",
    after: "Once a second agent joins, you can't use Revert to this message. Save your game first.",
    guide: "More ways to use Claude Code and Codex together",
  },
  publish: {
    heading: "Share your game",
    body: "You can put a browser game on itch.io for free. Friends only need a link to play.",
    prompt:
      "Pack my game into a ZIP file I can upload to itch.io. Put index.html at the top level and leave out anything the game doesn't need. Tell me where you saved it.",
    steps: [
      "Paste the prompt above and wait for the ZIP file",
      "Make a free itch.io account and create a new game",
      "Choose HTML as the kind of game and upload the ZIP",
      "Play it once on its page, then make the page public",
    ],
  },
  engines: {
    heading: "Making a Roblox, Godot or Unity game?",
    body: "Start in the browser if this is your first game, because there's nothing else to install. The same loop works in a game engine, but you play in the engine's own window.",
    items: [
      {
        name: "Roblox",
        body: "Roblox Studio can connect to Claude Code and Codex. In Studio, open Assistant, choose … › Manage MCP Servers and turn on Enable Studio as MCP server. Turn on your agent under Quick connect, then start a new chat in Threadlines. The agent can change any place you can open in Studio, so save a copy first.",
        prompt:
          "Make a Roblox obstacle course with 5 short stages. Put a checkpoint at the start of each stage, and send players back to the last one when they fall.",
      },
      {
        name: "Godot",
        body: "Godot is a free engine for 2D and 3D games. Its files are mostly text, so an agent can build the game for you. Then open the project folder in Godot and press Play.",
        prompt:
          "Make a small 2D platform game in Godot 4. I can run and jump, collect 10 coins and reach a flag to win. Use simple shapes. Then tell me how to open and play it.",
      },
      {
        name: "Unity",
        body: "An agent can write the code files, called scripts, and you add them in Unity. Unity's own connection lets an agent work in the editor too. It needs Unity 6 and a Unity AI trial or subscription.",
        prompt:
          "Write a Unity 6 script that rolls a ball with the arrow keys and makes it jump with Space. Then tell me, step by step, where to put it in the editor.",
      },
    ],
  },
  questions: "Common questions",
  faq: [
    {
      question: "What is vibe coding a game?",
      answer:
        "You describe the game in plain English, a coding agent writes the code, and you play each version to decide what changes next. You're the designer, and the agent does the programming.",
    },
    {
      question: "Do I need to know how to code?",
      answer:
        "No, not for a small game like the one on this page. Bigger games are harder, because you'll have more to test and more that can break. It helps to ask the agent to explain what it changed.",
    },
    {
      question: "Can I vibe code a game for free?",
      answer:
        "Yes, a small one. Threadlines is free, and Codex works with a free ChatGPT account, though its limits are tight. Claude Code needs a paid Claude plan or pay-as-you-go API credit.",
    },
    {
      question: "How long does it take?",
      answer:
        "Claude took about 40 minutes to build the game on this page, between 2 and 14 minutes for each prompt. You can do something else while it works. Playing each version and deciding what to change next is up to you.",
    },
    {
      question: "Do I need both Claude Code and Codex?",
      answer:
        "No. One agent can build the whole game. A second one helps when the first can't fix a bug. Threadlines also runs other agents, such as Antigravity, OpenCode and Grok Build.",
    },
    {
      question: "Can I sell a game I vibe coded?",
      answer:
        "Usually, as long as you have the rights to its art, sound and code. Steam charges $100 for each game and asks you to say if AI made anything players see or hear. On itch.io, a game that runs in the browser can only take donations, but you can sell one as a download.",
    },
  ],
  sources: [
    ["Claude Code", "https://support.claude.com/en/articles/11145838"],
    ["Codex", "https://chatgpt.com/codex/pricing/"],
    ["Roblox", "https://create.roblox.com/docs/studio/mcp"],
    ["Unity", "https://unity.com/blog/unity-ai-mcp-how-to-get-started"],
    ["itch.io", "https://itch.io/docs/creators/html5"],
    ["Steam", "https://partner.steamgames.com/doc/gettingstarted/contentsurvey"],
  ],
  links: [
    ["Claude Code", "/agents/claude-code"],
    ["Codex", "/agents/codex"],
    ["Compare apps", "/compare"],
  ],
} as const;
