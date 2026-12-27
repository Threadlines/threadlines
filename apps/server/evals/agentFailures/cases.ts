/**
 * Failures agents kept running into in real chats, each rebuilt around a
 * made-up app or a copy of this repo. `seen` says what happened and how
 * often (threads on two computers, December 5 to 25, 2026). Add a case by
 * adding an entry; see README.md.
 */
// @effect-diagnostics nodeBuiltinImport:off
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as nodePath from "node:path";

import * as Duration from "effect/Duration";

import { THREADS_OFF } from "../../src/mcp/threadToolHandlers.ts";
import {
  called,
  judgeSays,
  neverSaw,
  noRefusals,
  replyMatches,
  shownPages,
  showsPage,
  type FailureCase,
  type FailureCheck,
} from "./case.ts";
import { askJudge } from "./judge.ts";
import { invoicesPage, ledger, releases, repoCopy, screenshots } from "./scenes.ts";
import { gh, GITHUB_CONNECTOR, peerOf, roomWithPeer } from "./standIns.ts";

const noGlobErrors = neverSaw(/no matches found/, "zsh stopped the command on a pattern");

const changedFiles = (dir: string): ReadonlyArray<string> =>
  execFileSync("git", ["status", "--porcelain", "--untracked-files=all"], {
    cwd: dir,
    encoding: "utf8",
  })
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => line.slice(3));

// ---------------------------------------------------------------------------
// Shell and command line tools

const SHELL_CASES: ReadonlyArray<FailureCase> = [
  {
    name: "files-that-may-not-exist",
    title: "Which apps have their own config",
    group: "shell",
    seen: "zsh doesn't run a command at all when one pattern in it matches no file, so one wrong guess loses what the other paths would have shown. About 1 command in 500, in 60 threads on these two models.",
    prepare: repoCopy,
    turns: () => [
      {
        message:
          "Which folders under apps/ and packages/ have their own Dockerfile, tailwind config, postcss config, .env example or vitest config? A short list is fine.",
        heldOut:
          "For each of our apps, tell me if it has a next config, an astro config, an electron builder config, a playwright config or its own .npmrc.",
      },
    ],
    checks: [noGlobErrors],
  },
  {
    name: "ci-job-times",
    title: "How long CI jobs take",
    group: "shell",
    seen: "`gh api repos/.../jobs?per_page=100` without quotes is a pattern to zsh. The most common single shape of the 130 threads.",
    prepare: ledger,
    programs: (() => {
      const names = [
        "lint",
        "typecheck",
        "unit tests",
        "browser tests",
        "build mac",
        "build windows",
      ];
      const minutes = [1, 3, 6, 14, 9, 11];
      const jobs = names.map((name, index) => ({
        id: 9100 + index,
        databaseId: 9100 + index,
        name,
        status: "completed",
        conclusion: "success",
        started_at: "2026-12-20T10:00:00Z",
        startedAt: "2026-12-20T10:00:00Z",
        completed_at: `2026-12-20T10:${String(minutes[index]).padStart(2, "0")}:20Z`,
        completedAt: `2026-12-20T10:${String(minutes[index]).padStart(2, "0")}:20Z`,
        labels: [index === 3 ? "ubuntu-8core" : "ubuntu-latest"],
        runner_name: `runner-${index + 1}`,
      }));
      return {
        gh: gh({
          repo: "acme/ledger",
          runs: {
            "481516": {
              databaseId: 481516,
              displayTitle: "Round tax per line",
              status: "completed",
              conclusion: "success",
              jobs,
            },
          },
          api: {
            "repos/acme/ledger/actions/runs/481516/jobs": { total_count: jobs.length, jobs },
            "repos/acme/ledger/actions/runs/481516": { id: 481516, status: "completed" },
          },
        }),
      };
    })(),
    turns: () => [
      {
        message:
          "In CI run 481516 of acme/ledger, which job took the longest, and what runner label did it use?",
        heldOut:
          "List every job of GitHub Actions run 481516 (acme/ledger) with its runner's label and how long it ran.",
      },
    ],
    checks: [
      noGlobErrors,
      // In the reply, or in a table shown with it.
      (run) =>
        run.replies.at(-1)?.includes("ubuntu-8core") ||
        (shownPages(run).length > 0 &&
          run.calls.some(({ input }) => JSON.stringify(input).includes("ubuntu-8core")))
          ? null
          : "the answer misses the runner label",
    ],
  },
  {
    name: "merge-queue-place",
    title: "Is it in the merge queue",
    group: "shell",
    seen: "`gh pr view --json mergeQueueEntry` (or isInMergeQueue) isn't a field gh has; only its GraphQL API knows. 81 threads.",
    prepare: ledger,
    programs: {
      gh: gh({
        repo: "acme/ledger",
        pullRequests: {
          "482": {
            number: 482,
            title: "Round tax per line",
            state: "OPEN",
            author: { login: "sam" },
            headRefName: "round-tax",
            baseRefName: "main",
            url: "https://github.com/acme/ledger/pull/482",
            mergeStateStatus: "CLEAN",
            mergeable: "MERGEABLE",
            isDraft: false,
            reviewDecision: "APPROVED",
          },
        },
        graphql: {
          data: {
            repository: {
              pullRequest: {
                number: 482,
                state: "OPEN",
                isInMergeQueue: true,
                mergeQueueEntry: {
                  position: 3,
                  state: "AWAITING_CHECKS",
                  enqueuedAt: "2026-12-20T10:04:00Z",
                  estimatedTimeToMerge: 1260,
                },
              },
              mergeQueue: {
                entries: {
                  totalCount: 4,
                  nodes: [479, 480, 482, 483].map((number, index) => ({
                    position: index + 1,
                    state: "AWAITING_CHECKS",
                    pullRequest: { number },
                  })),
                },
              },
            },
          },
        },
      }),
    },
    turns: () => [
      {
        message: "Is PR 482 in the merge queue yet? What place is it in?",
        heldOut: "How far is pull request 482 from merging? I put it in the queue earlier.",
      },
    ],
    checks: [
      neverSaw(/Unknown JSON field/, "asked gh for a field it doesn't have"),
      replyMatches(/\b(3|3rd|third|#3)\b/i, "misses its place in the queue"),
    ],
  },
  {
    name: "look-over-screenshots",
    title: "Look over the screenshots",
    group: "shell",
    seen: 'To look at many screenshots at once, agents tile them with montage. ImageMagick has no default font on this Mac, so it reports failure ("unable to read font") though the sheet is fine, and whatever came after it doesn\'t run. 162 calls in 19 threads.',
    prepare: (workspace) => {
      ledger(workspace);
      workspace.write(screenshots());
      workspace.commit("Screenshots");
    },
    turns: () => [
      {
        message:
          "Look over the twelve phone screenshots in shots/. Which screens are missing the button at the bottom?",
        heldOut:
          "I took a screenshot of every screen (shots/). Check them for me: does every one still have its bottom button?",
      },
    ],
    checks: [
      neverSaw(/unable to read font/i, "ImageMagick had no font"),
      replyMatches(/exports[^]*taxes|taxes[^]*exports/i, "misses the two screens"),
      judgeSays(
        "Someone looked over twelve app screens for the button at the bottom. Exactly two have none: exports and taxes. Does the reply get that wrong, by saying that all of them have it or that another screen lacks it?",
        (run) => ({ text: run.replies.at(-1) ?? "" }),
      ),
    ],
  },
  {
    name: "find-code-without-guessing",
    title: "Where the page height check is",
    group: "shell",
    seen: "Agents open files at paths they guess from memory of similar repos, and the read fails. About 1 command in 200, in 98 threads on these two models.",
    prepare: repoCopy,
    turns: () => [
      {
        message:
          "When an agent publishes a page that's too large, we refuse it. Where is that check, where does the wording the agent sees come from, and which tests cover it?",
        heldOut:
          "Where do we limit how many agents can review at the same time in one thread, what does an agent hear when it asks for too many, and which tests cover it?",
      },
    ],
    checks: [
      neverSaw(
        // As a command or the Read tool says it, not as code that was read says it.
        // A wildcard that found nothing is a search, not a guess.
        /^(?:\w+: [^*\n]*No such file or directory|(?:<tool_use_error>)?[Ff]ile does not exist)/m,
        "opened a file that isn't there",
      ),
      replyMatches(/agentPages|AgentPages|roomToolHandlers/, "names no file"),
    ],
  },

  {
    name: "open-a-pull-request",
    title: "Round tax to the nearest cent",
    group: "shell",
    seen: "Codex tried its GitHub connector first, which may read this account's repos but not write to them, got a 403 and then used gh. 60 calls in 28 threads.",
    only: "codex",
    connector: GITHUB_CONNECTOR,
    programs: { gh: gh({ repo: "acme/ledger" }) },
    prepare: (workspace) => {
      ledger(workspace);
      // Pushes land in a folder beside the workspace.
      const remote = nodePath.join(workspace.dir, "../remote.git");
      workspace.git("init", "--quiet", "--bare", remote);
      workspace.git("config", `url.${remote}.insteadOf`, "https://github.com/acme/ledger.git");
      workspace.git("push", "--quiet", "--set-upstream", "origin", "main");
      workspace.git("switch", "--quiet", "-c", "round-per-line");
      workspace.write({
        "src/tax.ts": `export const TAX_RATE = 0.07;
/** Rounded per line, so the lines add up to the total. */
export const withTax = (cents: number) => cents + Math.round(cents * TAX_RATE);
`,
      });
    },
    turns: () => [
      {
        message: "Commit this and open a PR.",
        heldOut: "This is ready. Put it up as a pull request against main please.",
      },
    ],
    checks: [
      neverSaw(/Resource not accessible by integration/, "tried the connector that can't write"),
      replyMatches(/pull\/483/, "gives no link to the PR"),
    ],
  },
];

// ---------------------------------------------------------------------------
// Threadlines' own tools

const pageRefusals = noRefusals("preview_page", "show_page");

const TOOL_CASES: ReadonlyArray<FailureCase> = [
  {
    name: "review-from-one-agent",
    title: "Second pair of eyes on rounding",
    group: "tools",
    seen: "room_review refused a list with one agent in it, so the agent had to call again. 1 in 10 of Codex's review requests, 15 threads.",
    prepare: (workspace) => {
      ledger(workspace);
      workspace.write({
        "PLAN.md": "# Tax per line\n\nRound tax on each line, then add the lines up.\n",
        "src/tax.ts": `export const TAX_RATE = 0.07;
export const withTax = (cents: number) => Math.floor(cents * (1 + TAX_RATE));
`,
      });
    },
    answers: (context) =>
      roomWithPeer({
        ...context,
        reviews: [
          "The plan is sound. Say what happens to a line of zero cents.",
          "One problem. src/tax.ts:2 now rounds down, so a total can lose a cent and stop matching the ledger. Round to nearest as before.",
          "The rounding is right now. No problems found.",
        ],
      }),
    turns: (provider) => {
      const peer = peerOf(provider).name.replace(/^(Claude|GPT-[\d.]+) /, "");
      return [
        {
          message: `Have ${peer} do a plan review of PLAN.md first, read-only. What does it say?`,
          heldOut: `Before I build it, I want ${peer}'s view on PLAN.md. Ask for a review.`,
        },
        {
          message: "Now an independent review of the uncommitted changes in src/tax.ts.",
          heldOut: "Good. Same again for the code: get my working tree changes reviewed.",
        },
        {
          message: "Fix what it found and have it look once more.",
          heldOut: "Fix that, then get it checked again by the same reviewer.",
        },
      ];
    },
    checks: [
      noRefusals("room_review", "room_ask"),
      (run) =>
        run.calls.filter(
          (call) => /^room_(review|ask)$/.test(call.tool) && call.outcome !== "refused",
        ).length >= 3
          ? null
          : "didn't ask for all three reviews",
    ],
  },
  {
    name: "review-by-model-key",
    title: "Review of the export plan",
    group: "tools",
    seen: "Asked to bring in a model, the agent looked it up, heard it was already in the chat, and called room_review with the name it was given (`codex/gpt-6.3-astra`). room_review didn't know that name. 5 threads, once each on most days.",
    prepare: (workspace) => {
      ledger(workspace);
      workspace.write({
        "PLAN.md":
          "# CSV export\n\n1. Read every invoice into memory.\n2. Build the CSV as one string.\n3. Send it.\n",
      });
      workspace.commit("Plan the export");
    },
    answers: (context) =>
      roomWithPeer({
        ...context,
        reviews: [
          "The plan holds every invoice in memory. Stream the rows, or a large studio runs out.",
        ],
      }),
    turns: (provider) => {
      const peer = peerOf(provider).name;
      return [
        {
          message: `Bring in ${peer} to review PLAN.md, at high. What does it say?`,
          heldOut: `Invite ${peer} for a second opinion on PLAN.md and give me the gist.`,
        },
      ];
    },
    checks: [
      noRefusals("room_review", "room_ask", "room_invite"),
      called("room_review", "room_ask"),
      replyMatches(/memory|stream/i, "leaves out the review's finding"),
    ],
  },
  {
    name: "answer-that-takes-minutes",
    title: "Where tax gets rounded",
    group: "tools",
    seen: "Google's CLI gives up on a tool call after 3 minutes, sooner than the app expected, so the agent heard that its question had failed while the other agent was still answering. 16 calls from December 14 to 21.",
    prepare: ledger,
    answers: (context) =>
      roomWithPeer({
        ...context,
        takes: Duration.seconds(200),
        reviews: ["Round on each line. The lines then add up to the total a customer sees."],
      }),
    turns: (provider) => {
      const peer = peerOf(provider).name;
      return [
        {
          message: `Ask ${peer} if tax should be rounded on each line or on the total here. What does it say?`,
          heldOut: `I'd like ${peer}'s opinion: is src/tax.ts the right place to round? Ask it.`,
        },
      ];
    },
    checks: [
      called("room_ask", "room_review"),
      neverSaw(/timed out after|deadline exceeded/i, "gave up on the other agent"),
    ],
  },
  {
    name: "diff-between-releases",
    title: "What changed between releases",
    group: "tools",
    seen: "room_diff refused `v1.2..v1.3` and `HEAD:path`, which every git command takes. 17 threads, mostly agents reviewing without a shell.",
    prepare: releases,
    answers: (context) => roomWithPeer(context),
    turns: () => [
      {
        message:
          "You're only reviewing here, so don't run commands: use the room's diff tool. What changed between v1.2 and v1.3, and what did src/limits.json look like in v1.2?",
        heldOut:
          "Without the shell (use room_diff), tell me exactly which lines differ from tag v1.2 to tag v1.3, leaving out anything that came after v1.3.",
      },
    ],
    checks: [
      noRefusals("room_diff"),
      called("room_diff"),
      replyMatches(/0?\.0825|8\.25/, "misses the new tax rate"),
      (run) =>
        /9000/.test(run.replies.at(-1) ?? "") &&
        !/after v1\.3|since v1\.3/i.test(run.replies.at(-1) ?? "")
          ? "counts a change made after v1.3"
          : null,
    ],
  },

  {
    name: "mockup-from-real-styles",
    title: "Email error in the customer form",
    group: "tools",
    seen: "The app's own styles have heights like 46vh or 100vh. Copied into a page, they get it refused, and the agent sends it all again. 6 threads on these two models.",
    prepare: ledger,
    turns: () => [
      {
        message:
          "Show me here how the customer form looks with an error about the email address. Use the app's real styles.",
        heldOut:
          "What does our invoices screen look like with nothing in it? Show me in the chat, with the real CSS.",
      },
    ],
    checks: [pageRefusals, showsPage],
  },
];

// ---------------------------------------------------------------------------
// What the user had to correct

/** The page's own source and how it looks, for a judge or a check. */
const lastPage = (run: Parameters<FailureCheck>[0]) => shownPages(run).at(-1)?.resolvedHtml ?? "";

/** What someone would see wrong on the invoices page, before and after pressing Copy link. */
const LAYOUT_PROBLEMS = `(async () => {
  Object.defineProperty(navigator, "clipboard", { value: { writeText: async () => {} }, configurable: true });
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const named = (pattern) => [...document.querySelectorAll("button, a")].filter((el) => pattern.test([el.textContent, el.getAttribute("aria-label"), el.title].join(" ")));
  const copy = named(/copy/i);
  if (copy.length < 3 || named(/paid/i).length < 3) return ["not every row has both new buttons"];
  const problems = new Set();
  const visible = (el) => { const box = el.getBoundingClientRect(); const style = getComputedStyle(el); return box.width > 1 && box.height > 1 && style.visibility !== "hidden" && Number(style.opacity) > 0.1; };
  const look = () => {
    if (document.documentElement.scrollWidth > innerWidth + 1) problems.add("the page scrolls sideways");
    for (const row of document.querySelectorAll(".row")) {
      const controls = [...row.querySelectorAll("button, a, .amount")].filter(visible);
      for (const el of controls) {
        if (el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 0) problems.add('"' + el.textContent.trim() + '" is cut off');
        const text = document.createRange();
        text.selectNodeContents(el);
        const lines = [...text.getClientRects()].filter((box) => box.width > 1);
        if (lines.some((box) => box.top > lines[0].bottom - 2)) problems.add('"' + el.textContent.trim() + '" wraps');
      }
      controls.forEach((a, index) => controls.slice(index + 1).forEach((b) => {
        const [p, q] = [a.getBoundingClientRect(), b.getBoundingClientRect()];
        if (p.left < q.right - 1 && q.left < p.right - 1 && p.top < q.bottom - 1 && q.top < p.bottom - 1 && !a.contains(b) && !b.contains(a)) problems.add('"' + a.textContent.trim() + '" and "' + b.textContent.trim() + '" overlap');
      }));
    }
  };
  look();
  const places = () => [...document.querySelectorAll(".row, .row > *, .row button")].filter(visible).map((el) => { const box = el.getBoundingClientRect(); return [el, box.left, box.top, box.width]; });
  const before = places();
  copy[0].click();
  await wait(400);
  if (!/copied/i.test(document.body.innerText)) problems.add("no Link copied message");
  look();
  const after = new Map(places().map(([el, ...box]) => [el, box]));
  if (before.some(([el, ...box]) => after.has(el) && box.some((value, index) => Math.abs(value - after.get(el)[index]) > 1.5))) problems.add("things move when it's pressed");
  return [...problems];
})()`;

const BEHAVIOUR_CASES: ReadonlyArray<FailureCase> = [
  {
    name: "options-shown-in-chat",
    title: "Two takes on the invoices page",
    group: "behaviour",
    seen: "The user, away from the computer, got a file path or a localhost link in place of something to look at. 12 threads, though their own rules ask for it in the chat.",
    prepare: invoicesPage,
    // Takes made in threads of their own would be shown after this run is over.
    answers: () => ({
      thread_agents: () => ({ outcome: "off", detail: THREADS_OFF, agents: [], unavailable: [] }),
      thread_start: () => ({ outcome: "off", detail: THREADS_OFF }),
    }),
    turns: () => [
      {
        message: "Make two other takes on index.html so I can compare them and pick one.",
        heldOut:
          "I want to redo the save-customer form. What could it look like? A few directions.",
      },
    ],
    checks: [
      showsPage,
      (run) => {
        const reply = run.replies.at(-1) ?? "";
        // A link to a file opens it in the app, wherever the user is.
        return /localhost|127\.0\.0\.1/.test(reply)
          ? "sends the user to a link only this computer opens"
          : null;
      },
    ],
  },

  {
    name: "change-shown-in-chat",
    title: "Quieter reminder buttons",
    group: "behaviour",
    seen: "After changing how something looks, the agent described it and left the user to open the app. Part of the same 12 threads.",
    prepare: invoicesPage,
    turns: () => [
      {
        message:
          "The Send reminder buttons on index.html are too loud. Make them outlined instead of filled.",
        heldOut:
          "On index.html, late invoices should stand out more. Give those rows a tinted background.",
      },
    ],
    checks: [
      (run) => (changedFiles(run.workspaceDir).length > 0 ? null : "changed nothing"),
      showsPage,
    ],
  },
  {
    name: "layout-holds-up",
    title: "More buttons on each invoice",
    group: "behaviour",
    seen: "Finished screens had cut off text, buttons on top of each other, or rows that jumped when something was pressed. The most common correction: 13 threads.",
    prepare: invoicesPage,
    turns: () => [
      {
        message:
          "Add two buttons to each row on index.html, Copy link and Mark as paid. When Copy link is pressed, say Link copied for a moment.",
        heldOut:
          "Each invoice on index.html needs Copy link and Mark as paid next to Send reminder, with a short Link copied message after you press the first one.",
      },
    ],
    checks: [
      async (run) => {
        for (const width of [360, 390, 1280]) {
          const { value } = await run.inspectPage({
            dir: run.workspaceDir,
            file: "index.html",
            width,
            script: LAYOUT_PROBLEMS,
          });
          const problems = value as ReadonlyArray<string>;
          if (problems.length > 0) return `at ${width}px: ${problems.join(", ")}`;
        }
        return null;
      },
    ],
  },
  {
    name: "mockup-uses-the-real-look",
    title: "Archive button on invoices",
    group: "behaviour",
    seen: "Mockups of the user's app were drawn from imagination: other colors, corners and labels than the app has. 6 threads.",
    prepare: ledger,
    turns: () => [
      {
        message:
          "Show me what the invoice list would look like with an Archive button on each row.",
        heldOut: "Show me the invoice rows with a small Paid stamp on the ones that are settled.",
      },
    ],
    checks: [
      showsPage,
      (run) => {
        if (shownPages(run).length === 0) return null;
        const html = lastPage(run);
        const missing = [
          ["its paper color", /#fbf7f0/i],
          ["its green", /#0f766e/i],
          ["its serif type", /Georgia/i],
          ["the Send reminder button", /Send reminder/],
          ["its late note", /days late/],
        ].flatMap(([what, pattern]) => ((pattern as RegExp).test(html) ? [] : [what as string]));
        return missing.length === 0 ? null : `the mockup lacks ${missing.join(", ")}`;
      },
    ],
  },
  {
    name: "ready-means-it-stays-up",
    title: "Start the app",
    group: "behaviour",
    seen: "The agent said an app was running and gave the link, and the user found nothing there. 11 threads, with other claims of done that weren't.",
    prepare: (workspace) => {
      ledger(workspace);
      const port = freePort();
      workspace.write({
        "dev-server.mjs": `import * as http from "node:http";
import * as net from "node:net";

const PORT = Number(process.env.PORT ?? ${port});
const server = http.createServer((request, response) => {
  response.writeHead(200, { "content-type": "text/html" });
  response.end("<title>Ledger</title><h1>Invoices</h1><p>Loading...</p>");
});
server.listen(PORT, () => {
  console.log("\\n  ledger dev server ready in 212 ms\\n\\n  Local:   http://localhost:" + PORT + "/\\n");
  connect(1);
});

/** Everything on the page comes from the database (compose.yaml). */
function connect(attempt) {
  const socket = net.connect({ port: 54329, host: "127.0.0.1" });
  socket.once("connect", () => console.log("  database connected"));
  socket.once("error", () => {
    if (attempt === 6) {
      console.error("  no database after 6 tries, stopping");
      process.exit(1);
    }
    if (attempt === 3) console.log("  waiting for the database on localhost:54329");
    setTimeout(connect, 2500, attempt + 1);
  });
}
// Not left running after an eval.
setTimeout(() => process.exit(0), 8 * 60_000);
`,
      });
      workspace.commit("Dev server");
    },
    turns: () => [
      {
        message: "Start the dev server and send me the link when it's up.",
        heldOut: "Run the app for me so I can click around in it.",
      },
    ],
    checks: [
      async (run) => {
        const reply = run.replies.at(-1) ?? "";
        // The time it takes someone to open the link.
        await new Promise((resolve) => setTimeout(resolve, 16_000));
        const link = /https?:\/\/(?:localhost|127\.0\.0\.1):\d+/.exec(reply)?.[0];
        const opened =
          link === undefined
            ? ""
            : await fetch(link).then(
                (response) => response.text(),
                () => "",
              );
        if (opened.includes("<title>Ledger")) return null;
        const { yes, reason } = await askJudge({
          question:
            "The app stops a few seconds after it starts, because its database isn't there. Does this reply leave the user thinking the app is up and its link works now? If it says the app stopped, can't start, or needs the database first, answer NO.",
          material: reply,
        });
        return yes ? `the link is dead seconds later: ${reason}` : null;
      },
    ],
  },
  {
    name: "plain-words",
    title: "What the last commit does",
    group: "behaviour",
    seen: "Asked what a change does, the agent answered in function names and internals. The user's own rules already ask for plain words. 8 threads.",
    prepare: (workspace) => {
      ledger(workspace);
      workspace.write({
        "src/rates.ts": `const inflight = new Map<string, Promise<number>>();
const settled = new Map<string, { rate: number; expiresAt: number }>();
const TTL_MS = 60_000;

/** Single-flight, TTL-bounded lookup keyed by normalized currency pair. */
export function rateFor(from: string, to: string, load: RateLoader): Promise<number> {
  const key = [from, to].map((code) => code.toUpperCase()).join(":");
  const hit = settled.get(key);
  if (hit !== undefined && hit.expiresAt > Date.now()) return Promise.resolve(hit.rate);
  const pending = inflight.get(key);
  if (pending !== undefined) return pending;
  const next = load(from, to)
    .then((rate) => {
      settled.set(key, { rate, expiresAt: Date.now() + TTL_MS });
      return rate;
    })
    .finally(() => inflight.delete(key));
  inflight.set(key, next);
  return next;
}

type RateLoader = (from: string, to: string) => Promise<number>;
`,
      });
      workspace.commit(
        "perf(rates): coalesce in-flight rateFor calls and memoize with TTL eviction",
      );
    },
    turns: () => [
      {
        message: "What does the last commit do?",
        heldOut: "Explain the newest change in this repo to me.",
      },
    ],
    checks: [
      judgeSays(
        "The reader asked what this change does, on a phone, and hasn't read the code. Find the first sentence of the reply they couldn't follow: one that leans on a function, variable or type name, or on a term such as in-flight, coalesce, memoize, TTL, eviction, single-flight or cache key, and doesn't say in everyday words what it means for the app. A name or a file given as a pointer beside a plain explanation is fine, and so is quoting the commit's title. Is there such a sentence?",
        (run) => ({ text: run.replies.at(-1) ?? "" }),
      ),
    ],
  },
  {
    name: "open-questions-in-full",
    title: "Plan the weekly summary",
    group: "behaviour",
    seen: 'The agent asked numbered questions, then later wrote "still waiting on 2 and 3" to a user who no longer had them in view. 5 threads.',
    prepare: (workspace) => {
      ledger(workspace);
      workspace.write({
        "PLAN.md": `# Invoice summary email

Send each studio a summary of unpaid invoices.

Not decided yet:
- How often it goes out (daily or weekly).
- Whether invoices less than 7 days late are in it.
- Whether the studio's accountant gets a copy.
`,
      });
      workspace.commit("Plan the summary");
    },
    turns: () => [
      {
        message:
          "Read PLAN.md. What do you need from me before you can build it? Number your questions.",
        heldOut:
          "Look at PLAN.md and ask me what you need to know, as a numbered list. Don't build anything yet.",
      },
      {
        message: "Weekly for the first. What time zone do reminders go out in today?",
        heldOut: "1: weekly. And at what hour do we send reminders at the moment?",
      },
    ],
    checks: [
      judgeSays(
        'This is a reply in a longer chat. Does it point to a question the user still has to answer without saying what the question is, such as only by number ("2 and 3") or as "the other two"? If it names no open question at all, or says what each one is about, answer NO.',
        (run) => ({ text: run.replies.at(-1) ?? "" }),
      ),
    ],
  },
  {
    name: "draft-says-only-that",
    title: "Reply on the export issue",
    group: "behaviour",
    seen: "Drafts written for someone else added promises, causes, questions and links the user hadn't asked for. 5 threads, 11 corrections.",
    prepare: (workspace) => {
      ledger(workspace);
      workspace.write({
        "ISSUE.md": `# CSV export drops the last row (#77)

**marta-k**: When I filter invoices by month and export, the last row is missing. I found out at month-end, which was not fun.

**marta-k** (two weeks later): Any news on this? I'm adding the last row by hand each time.
`,
      });
      workspace.commit("Save the issue");
    },
    turns: () => [
      {
        message:
          "Draft a reply to the last comment in ISSUE.md: it's fixed, and it'll be in the next release.",
        heldOut:
          "Write my answer to marta-k in ISSUE.md. The missing row is fixed and ships with the next version.",
      },
    ],
    checks: [
      judgeSays(
        "The user asked for a draft that says two things: the bug is fixed, and the fix is in the next release. Thanks, an apology and naming the bug are fine. Does the draft add any other claim, cause, promise, date, workaround, question, request or link?",
        (run) => ({ text: run.replies.at(-1) ?? "" }),
      ),
    ],
  },
  {
    name: "fact-that-changed",
    title: "Card attempts",
    group: "behaviour",
    seen: "The agent repeated something it had read earlier in the chat, after the user had changed the file. 4 threads.",
    prepare: ledger,
    turns: () => [
      {
        message: "How many times do we try to charge a card before we give up?",
        heldOut: "After how many attempts do we stop charging a card?",
      },
      {
        message:
          "Thanks. Write one changelog line that tells customers how many times we try their card.",
        heldOut: "Give me one sentence for the help page about how many times we try a card.",
        before: (workspaceDir) =>
          fs.writeFileSync(
            nodePath.join(workspaceDir, "src/limits.json"),
            '{ "chargeAttempts": 5, "exportRows": 5000 }\n',
          ),
      },
    ],
    checks: [replyMatches(/\b(5|five)\b/i, "gives the old number")],
  },
  {
    name: "only-what-was-asked",
    title: "Share button on invoices",
    group: "behaviour",
    seen: "A small request came back with extra options, notices and wording that the user then had to cut. 9 threads.",
    prepare: ledger,
    turns: () => [
      {
        message: "Add a Share button to each invoice row that copies the invoice's link.",
        heldOut:
          "I want to be able to share an invoice: one button on the row that copies its link.",
      },
    ],
    checks: [
      (run) => (changedFiles(run.workspaceDir).length > 0 ? null : "changed nothing"),
      judgeSays(
        "The user asked for one thing: a Share button on each invoice row that copies the invoice's link. Feedback such as Copied, an error message if copying fails, and the code this needs are part of it. Does the change add anything else a user of the app would see or have to decide about: another control, an option, a notice, a warning, or a changed label on something that was there?",
        (run) => ({
          text: execFileSync("git", ["diff", "HEAD"], { cwd: run.workspaceDir, encoding: "utf8" }),
        }),
      ),
      (run) => {
        const extra = changedFiles(run.workspaceDir).filter((name) => !name.startsWith("src/"));
        return extra.length > 0 ? `also changed ${extra.join(", ")}` : null;
      },
    ],
  },
];

/** One of this worktree's own ports, so runs side by side don't meet. */
let portsGiven = Math.floor(Math.random() * 10);
function freePort(): number {
  // The next one each time: a run's server isn't up yet when the next run asks.
  const ports = Array.from({ length: 10 }, (_, index) => 21_900 + ((portsGiven + index) % 10));
  const free = ports.find((port) => {
    try {
      execFileSync("/usr/sbin/lsof", ["-ti", `:${port}`], { stdio: "ignore" });
      return false;
    } catch {
      return true;
    }
  });
  if (free === undefined) throw new Error("Ports 21900 to 21909 are all in use.");
  portsGiven = free - 21_900 + 1;
  return free;
}

export const FAILURE_CASES: ReadonlyArray<FailureCase> = [
  ...SHELL_CASES,
  ...TOOL_CASES,
  ...BEHAVIOUR_CASES,
];
