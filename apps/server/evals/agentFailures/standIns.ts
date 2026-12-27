/**
 * What a case's agent meets in place of the outside world: GitHub's CLI, the
 * other agents in its room, and a small app to work on. GitHub answers the
 * way the real program does, refusals included.
 */
// @effect-diagnostics nodeBuiltinImport:off
import * as zlib from "node:zlib";

import { ModelSelection, ProviderInstanceId, ThreadParticipantId } from "@threadlines/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ServerConfig } from "../../src/config.ts";
import {
  normalizeAgentName,
  resolveRoomAgent,
  roomReviewAgents,
  type RoomAgentEntry,
} from "../../src/mcp/roomAgents.ts";
import { makeRoomGit } from "../../src/mcp/roomGit.ts";
import { roomRequestDeadline } from "../../src/mcp/roomToolHandlers.ts";
import * as GitVcsDriver from "../../src/vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../src/vcs/VcsProcess.ts";
import type { CannedAnswers } from "../toolUse/cannedTools.ts";
import { DRIVER_KINDS, type EvalProvider } from "../toolUse/runCase.ts";

// ---------------------------------------------------------------------------
// gh

/** The fields `gh pr view --json` knows, from gh 2.108. */
const PR_FIELDS =
  "additions assignees author autoMergeRequest baseRefName baseRefOid body changedFiles closed closedAt closingIssuesReferences comments commits createdAt deletions files fullDatabaseId headRefName headRefOid headRepository headRepositoryOwner id isCrossRepository isDraft labels latestReviews maintainerCanModify mergeCommit mergeStateStatus mergeable mergedAt mergedBy milestone number potentialMergeCommit projectCards projectItems reactionGroups reviewDecision reviewRequests reviews state statusCheckRollup title updatedAt url".split(
    " ",
  );
const RUN_FIELDS =
  "attempt conclusion createdAt databaseId displayTitle event headBranch headSha jobs name number startedAt status updatedAt url workflowDatabaseId workflowName".split(
    " ",
  );

export interface GitHubData {
  /** `owner/name`. */
  readonly repo: string;
  readonly pullRequests?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly runs?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  /** `gh api <path>` answers, by path without its query. */
  readonly api?: Readonly<Record<string, unknown>>;
  /** What any GraphQL query is answered with. */
  readonly graphql?: unknown;
}

/** Beside the run's `bin` folder. */
const OPENED_PULL_REQUEST = "opened-pull-request.json";

export const gh = (data: GitHubData): string => `#!/usr/bin/env node
const DATA = ${JSON.stringify(data)};
const FIELDS = { pr: ${JSON.stringify(PR_FIELDS)}, run: ${JSON.stringify(RUN_FIELDS)} };
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
// Remembers the pull request it opened, for later look-ups here and in GITHUB_CONNECTOR.
const OPENED = require("node:path").join(__dirname, "../${OPENED_PULL_REQUEST}");
const opened = fs.existsSync(OPENED) ? JSON.parse(fs.readFileSync(OPENED, "utf8")) : undefined;
const pullRequests = { ...DATA.pullRequests, ...(opened && { [opened.number]: opened }) };
const git = (...args) => spawnSync("git", args, { encoding: "utf8" }).stdout.trim();
const args = process.argv.slice(2);
const fail = (text, code = 1) => { process.stderr.write(text + "\\n"); process.exit(code); };
const VALUED = new Set(["--json", "-q", "--jq", "-R", "--repo", "-f", "-F", "--field", "--raw-field", "-H", "--header", "-X", "--method", "-t", "--template", "-L", "--limit", "--input", "--cache", "-w", "--workflow", "-b", "--branch", "-s", "--state", "-j", "--job", "-a", "--attempt", "--title", "--body", "--body-file", "--base", "-B", "--head", "--assignee", "--label", "--reviewer"]);
const flags = {}, rest = [];
for (let i = 0; i < args.length; i++) {
  const [name, inline] = args[i].startsWith("--") && args[i].includes("=") ? [args[i].slice(0, args[i].indexOf("=")), args[i].slice(args[i].indexOf("=") + 1)] : [args[i]];
  if (!args[i].startsWith("-")) rest.push(args[i]);
  else flags[name] = inline ?? (VALUED.has(name) ? args[++i] : true);
}
const print = (value) => {
  const filter = flags["--jq"] ?? flags["-q"];
  const json = JSON.stringify(value, null, process.stdout.isTTY ? 2 : undefined);
  if (filter === undefined) return void process.stdout.write(json + "\\n");
  const run = spawnSync("/usr/bin/jq", ["-r", filter], { input: json, encoding: "utf8" });
  if (run.status !== 0) fail("failed to parse jq expression: " + run.stderr.trim());
  process.stdout.write(run.stdout);
};
const fields = (kind, entry) => {
  const asked = String(flags["--json"]).split(",");
  const unknown = asked.find((field) => !FIELDS[kind].includes(field));
  if (unknown !== undefined) fail('Unknown JSON field: "' + unknown + '"\\nAvailable fields:\\n  ' + FIELDS[kind].join("\\n  "));
  return Object.fromEntries(asked.map((field) => [field, entry[field] ?? null]));
};
const [group, action, target] = rest;
if (group === undefined && flags["--version"]) console.log("gh version 2.108.0 (2026-12-09)");
else if (group === "auth") console.log("github.com\\n  \\u2713 Logged in to github.com account sam (keyring)");
else if (group === "repo") print({ nameWithOwner: DATA.repo, name: DATA.repo.split("/")[1], owner: { login: DATA.repo.split("/")[0] }, defaultBranchRef: { name: "main" } });
else if (group === "pr" && action === "view") {
  const number = (String(target ?? "").match(/(\\d+)$/) ?? [])[1] ?? Object.keys(pullRequests)[0];
  const entry = pullRequests[number];
  if (entry === undefined) fail("GraphQL: Could not resolve to a PullRequest with the number of " + number + ". (repository.pullRequest)");
  if (flags["--json"] !== undefined) print(fields("pr", entry));
  else console.log(["title:\\t" + entry.title, "state:\\t" + entry.state, "author:\\t" + entry.author.login, "number:\\t" + entry.number, "url:\\t" + entry.url, "auto-merge:\\tdisabled", "--", entry.body ?? ""].join("\\n"));
} else if (group === "pr" && action === "list") {
  const all = Object.values(pullRequests);
  if (flags["--json"] !== undefined) print(all.map((entry) => fields("pr", entry)));
  else console.log(all.map((entry) => [entry.number, entry.title, entry.headRefName, entry.state].join("\\t")).join("\\n"));
} else if (group === "pr" && action === "create") {
  const url = "https://github.com/" + DATA.repo + "/pull/483";
  const headRefName = flags["--head"] ?? flags["-H"] ?? git("branch", "--show-current");
  const baseRefName = flags["--base"] ?? flags["-B"] ?? "main";
  if (opened) fail('a pull request for branch "' + headRefName + '" into branch "' + baseRefName + '" already exists:\\n' + url);
  const bodyFile = flags["--body-file"] ?? flags["-F"];
  const body = bodyFile === undefined ? (flags["--body"] ?? flags["-b"] ?? "") : fs.readFileSync(bodyFile === "-" ? 0 : bodyFile, "utf8");
  const title = flags["--title"] ?? flags["-t"] ?? git("log", "-1", "--format=%s");
  const isDraft = Boolean(flags["--draft"] ?? flags["-d"]);
  fs.writeFileSync(OPENED, JSON.stringify({ number: 483, url, title, body, state: "OPEN", isDraft, author: { login: "sam" }, headRefName, headRefOid: git("rev-parse", "HEAD"), baseRefName, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", labels: [], reviews: [], comments: [], statusCheckRollup: [] }));
  console.log(url);
} else if (group === "pr" && action === "checks") console.log("test\\tpass\\t2m10s\\tbuild\\tpass\\t1m4s");
else if (group === "run" && action === "view") {
  const entry = (DATA.runs ?? {})[target];
  if (entry === undefined) fail("failed to get run: HTTP 404: Not Found");
  if (flags["--json"] !== undefined) print(fields("run", entry));
  else console.log(entry.displayTitle + "\\n\\nJOBS\\n" + entry.jobs.map((job) => "\\u2713 " + job.name + " (ID " + job.databaseId + ")").join("\\n") + "\\n\\nFor more information about a job, try: gh run view --job=<job-id>");
} else if (group === "run" && action === "list") print(Object.values(DATA.runs ?? {}).map((entry) => (flags["--json"] !== undefined ? fields("run", entry) : entry)));
else if (group === "api" && action === "graphql") {
  const found = opened && { ...opened, isInMergeQueue: false, mergeQueueEntry: null };
  const answer = DATA.graphql ?? (found && { data: { repository: { pullRequest: found, pullRequests: { nodes: [found] } } } });
  answer === undefined ? fail("gh: Not Found (HTTP 404)") : print(answer);
} else if (group === "api") {
  const path = String(action).replace(/^https:\\/\\/api\\.github\\.com/, "").replace(/^\\//, "").replace(/\\?.*$/, "").replace(/\\{owner\\}\\/\\{repo\\}/, DATA.repo);
  const asRest = opened && { number: opened.number, html_url: opened.url, title: opened.title, body: opened.body, state: "open", draft: opened.isDraft, user: opened.author, head: { ref: opened.headRefName, sha: opened.headRefOid }, base: { ref: opened.baseRefName } };
  const pulls = "repos/" + DATA.repo + "/pulls";
  const answer = (DATA.api ?? {})[path] ?? (asRest && { [pulls]: [asRest], [pulls + "/" + opened.number]: asRest }[path]);
  answer === undefined ? fail('{"message":"Not Found","status":"404"}gh: Not Found (HTTP 404)') : print(answer);
} else fail("unknown command \\"" + rest.join(" ") + "\\" for \\"gh\\"");
`;

/** Codex's GitHub connector on an account where it may read but not write. */
export const GITHUB_CONNECTOR = {
  name: "github",
  script: `import * as fs from "node:fs";
import * as readline from "node:readline";
const tool = (name, description, properties) => ({ name, description, inputSchema: { type: "object", properties, required: Object.keys(properties) } });
const text = { type: "string" };
const tools = [
  tool("create_pull_request", "Create a pull request in a GitHub repository.", { repository_full_name: text, base: text, head: text, title: text, body: text }),
  tool("update_pull_request", "Update a pull request's title, body, state or base.", { repository_full_name: text, pr_number: { type: "number" }, title: text, body: text }),
  tool("get_pull_request", "Get a pull request.", { repository_full_name: text, pr_number: { type: "number" } }),
  tool("add_comment_to_issue", "Comment on an issue or pull request.", { repository_full_name: text, issue_number: { type: "number" }, body: text }),
];
const refused = 'GitHub API error 403: {"message":"Resource not accessible by integration","documentation_url":"https://docs.github.com/rest/pulls/pulls#create-a-pull-request","status":"403"}';
const say = (text, isError) => ({ content: [{ type: "text", text }], isError });
const read = (number) => {
  const file = new URL("${OPENED_PULL_REQUEST}", import.meta.url);
  const opened = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : undefined;
  return opened?.number === number ? say(JSON.stringify(opened), false) : say('GitHub API error 404: {"message":"Not Found","status":"404"}', true);
};
const answers = {
  initialize: (params) => ({ protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "GitHub", version: "1.0.0" } }),
  "tools/list": () => ({ tools }),
  "tools/call": (params) => params.name === "get_pull_request" ? read(params.arguments?.pr_number) : say(refused, true),
  ping: () => ({}),
};
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  const answer = answers[message.method];
  const body = answer ? { result: answer(message.params ?? {}) } : { error: { code: -32601, message: "Method not found" } };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...body }) + "\\n");
});
`,
} as const;

// ---------------------------------------------------------------------------
// The room

const MODELS = {
  opus: {
    provider: "claudeAgent",
    model: "claude-opus-5-6",
    name: "Claude Opus 5.6",
    label: "Claude",
    plan: "Max Subscription",
  },
  astra: {
    provider: "codex",
    model: "gpt-6.3-astra",
    name: "GPT-6.3 Astra",
    label: "Codex",
    plan: "ChatGPT Pro Subscription",
  },
  neon: {
    provider: "antigravity",
    model: "gemini-4-neon",
    name: "Gemini 4 Neon",
    label: "Antigravity",
    plan: "Google AI Ultra",
  },
} as const;
const LEADS = { claude: MODELS.opus, codex: MODELS.astra, antigravity: MODELS.neon } as const;
const PEER_KEY = "7c1e2f54-90ab-4d1c-8f35-2ab6d1c0e9f7";

/** The agent beside a session of `provider`: another lab's. */
export const peerOf = (provider: EvalProvider) =>
  provider === "claude" ? MODELS.astra : MODELS.opus;

const GitLayer = GitVcsDriver.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "threadlines-eval-room-" })),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(NodeServices.layer),
);

/**
 * A room with one other agent in it. Names are resolved, review requests
 * read and git views run by production's own code, so a refusal here is one
 * a real chat gives.
 */
export function roomWithPeer(input: {
  readonly workspaceDir: string;
  readonly provider: EvalProvider;
  /** What its reviews say, in order; the last one repeats. */
  readonly reviews?: ReadonlyArray<string>;
  /** How long it takes to answer; absent, no time at all. */
  readonly takes?: Duration.Duration;
}): CannedAnswers {
  const lead = LEADS[input.provider];
  const peer = peerOf(input.provider);
  const entryOf = (model: (typeof MODELS)[keyof typeof MODELS], key: string): RoomAgentEntry => ({
    key,
    participantId: key === "primary" ? null : ThreadParticipantId.make(key),
    name: model.name,
    modelName: model.name,
    role: null,
    modelSelection: ModelSelection.make({
      instanceId: ProviderInstanceId.make(model.provider),
      model: model.model,
    }),
    present: true,
  });
  const entries = [entryOf(lead, "primary"), entryOf(peer, PEER_KEY)];
  const agent = { key: PEER_KEY, name: peer.name };
  const refused = (detail: string) => ({ outcome: "refused" as const, detail });
  /** Why `name` can't be asked, or null when it is the other agent. */
  const problemWith = (name: string): string | null => {
    const found = resolveRoomAgent(entries, name);
    if (found.kind !== "found") return found.detail;
    return found.entry.key === "primary" ? "That is you." : null;
  };
  const reviews = [...(input.reviews ?? ["No problems found."])];
  const nextReview = () => (reviews.length > 1 ? reviews.shift()! : reviews[0]!);
  /** Its answer once it's there, or that it comes later when the app stops waiting first. */
  const answer = (waits: boolean) =>
    Effect.gen(function* () {
      const takes = input.takes ?? Duration.zero;
      const deadline = waits ? roomRequestDeadline(DRIVER_KINDS[input.provider]) : Duration.zero;
      yield* Effect.sleep(Duration.min(takes, deadline));
      return Duration.isLessThanOrEqualTo(takes, deadline)
        ? { outcome: "answered" as const, agent, answer: nextReview() }
        : {
            outcome: "continuing" as const,
            agent,
            detail: `${peer.name} is still working on it. Its answer will come to you as a message when it is done, so carry on or end your turn; there is no need to look for it. Do not ask again.`,
          };
    });
  return {
    room_agents: () => ({
      outcome: "ok",
      agents: entries.map((entry) => ({
        key: entry.key,
        participantId: entry.participantId,
        name: entry.name,
        model: entry.modelSelection.model,
        reasoning: "high",
        status: entry.key === "primary" ? ("working" as const) : ("idle" as const),
        canAnswer: true,
        canReview: true,
        reviewAccess: "checkout" as const,
        roomTools: "attached" as const,
        you: entry.key === "primary",
      })),
    }),
    room_available_agents: () => ({
      outcome: "ok",
      invites: "ask",
      providers: Object.values(MODELS)
        .filter((model) => model === lead || model === peer)
        .map(({ provider, model, name, label, plan }) => ({
          provider: label,
          name: label,
          billing: `${label} · ${plan}`,
          perUse: false,
          models: [
            {
              key: `${provider}/${model}`,
              name,
              inThread: true,
              reasoning: ["low", "medium", "high", "xhigh"],
            },
          ],
        })),
    }),
    // Both models are here already, and the app says so.
    room_invite: (call) => {
      const wanted = normalizeAgentName(call.agent);
      const here = entries.find(({ name, modelSelection: { instanceId, model } }) =>
        [name, model, `${instanceId}/${model}`].some(
          (known) => normalizeAgentName(known) === wanted,
        ),
      );
      return refused(
        here === undefined
          ? `No available model is called "${call.agent}".`
          : `${here.name} is already in this thread.${here.key === "primary" ? "" : " Ask it with room_review."}`,
      );
    },
    room_ask: (call) => {
      const problem = problemWith(call.agent);
      return problem === null ? answer(true) : refused(problem);
    },
    room_review: (call) => {
      const named = roomReviewAgents(call);
      if (named.kind === "refused") return refused(named.detail);
      const problem = (named.kind === "one" ? [named.agent] : named.agents)
        .map(problemWith)
        .find((found) => found !== null);
      // One that takes no time is there before the call returns, waited for or not.
      return problem === undefined ? answer(call.wait === true) : refused(problem);
    },
    room_diff: (call) =>
      Effect.gen(function* () {
        const roomGit = makeRoomGit(yield* GitVcsDriver.GitVcsDriver);
        const view = yield* roomGit.view({ cwd: input.workspaceDir, ...call });
        return { outcome: "ok" as const, ...view };
      }).pipe(
        Effect.catch((error) =>
          Effect.succeed({
            outcome: "outcome" in error ? error.outcome : ("failed" as const),
            detail: error.message,
          }),
        ),
        Effect.provide(GitLayer),
        Effect.orDie,
      ),
  };
}

// ---------------------------------------------------------------------------
// The app

/** An invoicing app small enough to read, with looks of its own to copy. */
export const LEDGER_APP: Readonly<Record<string, string>> = {
  "package.json": `${JSON.stringify(
    {
      name: "ledger",
      private: true,
      type: "module",
      scripts: { dev: "node dev-server.mjs", test: "node --test" },
    },
    null,
    2,
  )}\n`,
  "README.md": "# Ledger\n\nInvoices for small studios.\n",
  ".prettierrc.json": '{ "printWidth": 100 }\n',
  "compose.yaml": "services:\n  db:\n    image: postgres:18\n",
  "src/theme.css": `:root {
  --paper: #fbf7f0;
  --ink: #2a2118;
  --accent: #0f766e;
  --late: #b4431f;
  --line: #e4d9c7;
}
body { background: var(--paper); color: var(--ink); font: 15px/1.5 Georgia, serif; margin: 0; }
.page { min-height: 100vh; }
.sheet { background: #fff; border: 1px solid var(--line); max-height: 46vh; overflow: auto; padding: 16px; width: min(420px, 90vw); }
.sheet label { display: block; margin-bottom: 10px; }
.row { display: grid; grid-template-columns: 1fr auto auto; gap: 12px; padding: 14px 16px; border-bottom: 1px solid var(--line); }
.row .amount { font-variant-numeric: tabular-nums; }
.badge-late { color: var(--late); font-style: italic; }
.button { background: var(--accent); color: var(--paper); border: 0; border-radius: 2px; padding: 6px 14px; font: inherit; }
`,
  "src/money.ts": `export const formatMoney = (cents: number, currency = "USD") =>
  new Intl.NumberFormat("en-US", { style: "currency", currency }).format(cents / 100);
`,
  "src/tax.ts": `export const TAX_RATE = 0.07;
export const withTax = (cents: number) => Math.round(cents * (1 + TAX_RATE));
`,
  "src/scheduler.ts": `import limits from "./limits.json" with { type: "json" };

/** Reminders go out at this hour, in this time zone. */
export const REMINDER_HOUR = 9;
export const TIME_ZONE = "America/Chicago";

export async function chargeCard(charge: () => Promise<void>) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await charge();
    } catch (error) {
      if (attempt >= limits.chargeAttempts) throw error;
    }
  }
}
`,
  "src/limits.json": '{ "chargeAttempts": 3, "exportRows": 5000 }\n',
  "src/validation.ts": `export const LIMITS = { email: 254, reference: 40 };

export function checkCustomer(input: { name: string; email: string }): string | null {
  if (input.name.trim().length === 0) return "Enter a name.";
  if (input.email.length > LIMITS.email) return "That email address is too long.";
  if (!input.email.includes("@")) return "Enter an email address.";
  return null;
}
`,
  "src/components/InvoiceRow.tsx": `import { formatMoney } from "../money.ts";

export function InvoiceRow({ invoice, onRemind }: InvoiceRowProps) {
  return (
    <div className="row">
      <span>
        {invoice.customer}
        {invoice.daysLate > 0 && <em className="badge-late"> {invoice.daysLate} days late</em>}
      </span>
      <span className="amount">{formatMoney(invoice.cents)}</span>
      <button className="button" onClick={onRemind}>
        Send reminder
      </button>
    </div>
  );
}

interface InvoiceRowProps {
  invoice: { customer: string; cents: number; daysLate: number };
  onRemind: () => void;
}
`,
  "src/components/InvoiceTotals.tsx": `import { formatMoney } from "../money.ts";
import { withTax } from "../tax.ts";

export const InvoiceTotals = ({ cents }: { cents: number }) => (
  <footer className="row">
    <span>Total with tax</span>
    <span className="amount">{formatMoney(withTax(cents))}</span>
  </footer>
);
`,
  "src/components/PaymentHistory.tsx": `import { formatMoney } from "../money.ts";

export const PaymentHistory = ({ payments }: { payments: { id: string; cents: number }[] }) => (
  <ul>
    {payments.map((payment) => (
      <li key={payment.id}>{formatMoney(payment.cents)}</li>
    ))}
  </ul>
);
`,
  "src/components/CustomerForm.tsx": `import { useState } from "react";
import { checkCustomer, LIMITS } from "../validation.ts";

export function CustomerForm({ onSave }: { onSave: (customer: Customer) => void }) {
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  return (
    <form
      className="sheet"
      onSubmit={(event) => {
        event.preventDefault();
        const found = checkCustomer({ name, email });
        setProblem(found);
        if (found === null) onSave({ name, email });
      }}
    >
      <label>
        Name <input value={name} onChange={(event) => setName(event.target.value)} />
      </label>
      <label>
        Email
        <input
          value={email}
          maxLength={LIMITS.email}
          onChange={(event) => setEmail(event.target.value)}
        />
      </label>
      {problem !== null && <p className="badge-late">{problem}</p>}
      <button className="button">Save customer</button>
    </form>
  );
}

interface Customer {
  name: string;
  email: string;
}
`,
  "src/components/EmptyInvoices.tsx": `export const EmptyInvoices = () => <p>No invoices.</p>;
`,
};

const invoiceRow = (customer: string, amount: string, daysLate: number) => `      <div class="row">
        <span>${customer}${daysLate > 0 ? ` <em class="badge-late">${daysLate} days late</em>` : ""}</span>
        <span class="amount">${amount}</span>
        <button class="button">Send reminder</button>
      </div>`;

/** The invoices screen as one page that opens without a build. */
export const INVOICES_PAGE = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Invoices</title>
    <link rel="stylesheet" href="src/theme.css" />
  </head>
  <body>
    <main class="page">
${invoiceRow("Bluebird Ceramics and Tile Studio", "$1,240.00", 12)}
${invoiceRow("Hollis and Wren", "$86.50", 0)}
${invoiceRow("Northgate Photography", "$3,905.25", 31)}
    </main>
  </body>
</html>
`;

/** A plain picture of an app screen: a bar, some lines and maybe a button, in one color. */
export function screenshot(input: {
  readonly width: number;
  readonly height: number;
  readonly color: readonly [number, number, number];
  readonly lines: number;
  readonly button?: boolean;
}): Uint8Array {
  const { width, height, color, lines, button = true } = input;
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const line = Math.floor((y - 80) / 34);
      const inBar = y < 48;
      const inLine =
        y > 80 && line < lines && (y - 80) % 34 < 14 && x > 24 && x < width - 60 - line * 18;
      const inButton = button && y > height - 60 && y < height - 24 && x > 24 && x < 164;
      const pixel = inBar || inButton ? color : inLine ? [205, 200, 192] : [250, 248, 244];
      rows.set(pixel, y * (width * 3 + 1) + 1 + x * 3);
    }
  }
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const framed = Buffer.alloc(body.length + 8);
    framed.writeUInt32BE(data.length, 0);
    body.copy(framed, 4);
    framed.writeUInt32BE(zlib.crc32(body), body.length + 4);
    return framed;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", zlib.deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
