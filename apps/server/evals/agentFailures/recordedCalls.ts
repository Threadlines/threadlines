/**
 * Calls real agents made that failed, made again: the same shapes against the
 * real tools and the agents' real shell, with no model in between. A model
 * slips this way once in hundreds of calls, so a live run rarely shows it;
 * the same call fails every time until the tool takes it.
 */
// @effect-diagnostics nodeBuiltinImport:off
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as nodePath from "node:path";

import { ThreadId } from "@threadlines/contracts";
import * as Effect from "effect/Effect";

import { mcpSessionRegistry } from "../../src/mcp/McpSessionRegistry.ts";
import { EVAL_SERVER_SETTINGS, type EvalProvider } from "../toolUse/runCase.ts";
import { startEvalToolServer } from "../toolUse/toolServer.ts";
import { makeSandbox } from "./sandbox.ts";
import { releases, screenshots, workspaceIn } from "./scenes.ts";
import { gh, peerOf, roomWithPeer } from "./standIns.ts";

interface RecordedCall {
  readonly name: string;
  /** How often, in threads on two computers, December 5 to 26, 2026. */
  readonly seen: string;
  readonly call:
    | { readonly shell: string }
    | {
        readonly server: "room" | "pages";
        readonly tool: string;
        readonly input: Readonly<Record<string, unknown>>;
        /** Whose agent made it: the other lab's agent is the one in its room. */
        readonly from: EvalProvider;
      };
  /** In the answer when the call did what the agent meant. */
  readonly expect: RegExp;
  /** In the answer when it did something else. */
  readonly never?: RegExp;
}

export const RECORDED_CALLS: ReadonlyArray<RecordedCall> = [
  {
    name: "review-list-of-one",
    seen: "18 threads",
    call: {
      server: "room",
      tool: "room_review",
      from: "codex",
      input: {
        agents: [peerOf("codex").name],
        basis: "uncommitted",
        request: "Check the tax change.",
        wait: true,
      },
    },
    expect: /No problems found/,
  },
  {
    name: "review-by-model-key",
    seen: "6 threads",
    call: {
      server: "room",
      tool: "room_review",
      from: "claude",
      input: { agent: "codex/gpt-6.3-astra", request: "Check the tax change.", wait: true },
    },
    expect: /No problems found/,
  },
  {
    name: "diff-of-a-range",
    seen: "17 threads, all room_diff revisions together",
    call: {
      server: "room",
      tool: "room_diff",
      from: "codex",
      input: { view: "diff_stat", base: "v1.2..v1.3" },
    },
    expect: /tax\.ts/,
    never: /limits\.json/,
  },
  {
    name: "diff-since-a-branch-split",
    seen: "with diff-of-a-range",
    call: {
      server: "room",
      tool: "room_diff",
      from: "codex",
      input: { view: "diff", base: "v1.2...v1.3" },
    },
    expect: /0\.0825/,
    never: /limits\.json/,
  },
  {
    name: "log-of-a-range",
    seen: "with diff-of-a-range",
    call: {
      server: "room",
      tool: "room_diff",
      from: "codex",
      input: { view: "log", base: "v1.2..v1.3" },
    },
    expect: /Raise the tax rate/,
    never: /Export more rows/,
  },
  {
    name: "file-at-a-revision",
    seen: "with diff-of-a-range",
    call: {
      server: "room",
      tool: "room_diff",
      from: "claude",
      input: { view: "show", base: "v1.2:src/limits.json" },
    },
    // The answer is JSON, so quotes inside it are escaped.
    expect: /exportRows\\": 5000/,
  },
  {
    name: "folder-at-a-revision",
    seen: "with diff-of-a-range",
    call: {
      server: "room",
      tool: "room_diff",
      from: "claude",
      input: { view: "show", base: "HEAD:src/components" },
    },
    expect: /InvoiceRow\.tsx/,
  },
  {
    name: "search-for-many-names",
    seen: "20 calls in 2 threads",
    call: {
      server: "room",
      tool: "room_diff",
      from: "claude",
      input: {
        view: "grep",
        regex: true,
        search: `${Array.from({ length: 30 }, (_, index) => `unusedHelper${index}`).join("|")}|formatMoney`,
      },
    },
    expect: /money\.ts/,
  },
  {
    name: "page-with-the-apps-heights",
    seen: "12 threads",
    call: {
      server: "pages",
      tool: "preview_page",
      from: "claude",
      input: {
        html: "<style>.page { min-height: 100vh; } .sheet { max-height: 46vh; overflow: auto; }</style><main class='page'><form class='sheet'>New customer</form></main>",
      },
    },
    expect: /preview-/,
  },
  {
    name: "pattern-that-matches-nothing",
    seen: "130 threads, all zsh patterns together",
    call: { shell: "grep -l Invoices README.md docs/*.md" },
    expect: /^README\.md$/m,
  },
  {
    name: "address-with-a-question-mark",
    seen: "with pattern-that-matches-nothing",
    call: {
      shell: "gh api repos/acme/ledger/actions/runs/7/jobs?per_page=100 --jq '.jobs[].name'",
    },
    expect: /unit tests/,
  },
  {
    name: "contact-sheet",
    seen: "19 threads",
    call: {
      shell: "montage shots/*.png -tile 4x -geometry 200x+4+4 sheet.png && echo sheet ready",
    },
    expect: /sheet ready/,
    never: /unable to read font/,
  },
];

const MCP_PATHS = { room: "/mcp/room", pages: "/mcp/pages" } as const;

async function callTool(input: {
  readonly port: number;
  readonly path: string;
  readonly tool: string;
  readonly arguments: Readonly<Record<string, unknown>>;
}): Promise<string> {
  const credential = await Effect.runPromise(
    mcpSessionRegistry.credentialFor({
      sessionKey: ThreadId.make(`thread-eval-${randomUUID()}`),
      browser: false,
      room: true,
      pages: true,
      commands: false,
      scheduledRun: false,
      guideOnly: false,
    }),
  );
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    authorization: `Bearer ${credential.token}`,
  };
  const post = async (id: number, method: string, params: unknown) => {
    const response = await fetch(`http://127.0.0.1:${input.port}${input.path}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    const session = response.headers.get("mcp-session-id");
    if (session !== null) headers["mcp-session-id"] = session;
    headers["mcp-protocol-version"] = "2025-06-18";
    return response.text();
  };
  await post(1, "initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "eval", version: "0" },
  });
  const answer = await post(2, "tools/call", { name: input.tool, arguments: input.arguments });
  const { result, error } = JSON.parse(answer.replace(/^[^]*?data: /, "")) as {
    result?: { content?: ReadonlyArray<{ text?: string }> };
    error?: { message: string };
  };
  return (
    error?.message ?? (result?.content ?? []).map((part) => part.text ?? "[picture]").join("\n")
  );
}

export interface RecordedCallResult {
  readonly name: string;
  readonly seen: string;
  readonly works: boolean;
  readonly answer: string;
}

/** Makes every recorded call once and says which ones now work. */
export async function makeRecordedCalls(
  imageMagick?: string | undefined,
): Promise<ReadonlyArray<RecordedCallResult>> {
  const jobs = {
    total_count: 1,
    jobs: [{ id: 1, name: "unit tests", labels: ["ubuntu-latest"] }],
  };
  const sandbox = makeSandbox({
    provider: "codex",
    imageMagick,
    programs: {
      gh: gh({ repo: "acme/ledger", api: { "repos/acme/ledger/actions/runs/7/jobs": jobs } }),
    },
  });
  const workspaceDir = nodePath.join(sandbox.rootDir, "workspace");
  fs.mkdirSync(workspaceDir);
  const workspace = workspaceIn(workspaceDir, sandbox.environment);
  execFileSync("git", ["init", "--quiet"], { cwd: workspaceDir, env: sandbox.environment });
  releases(workspace);
  workspace.write(screenshots());

  const servers = new Map<EvalProvider, Awaited<ReturnType<typeof startEvalToolServer>>>();
  try {
    for (const provider of ["claude", "codex"] as const) {
      servers.set(
        provider,
        await startEvalToolServer({
          answers: roomWithPeer({ workspaceDir, provider }),
          runtimeMode: "full-access",
          serverSettings: { ...EVAL_SERVER_SETTINGS, enableAgentPages: true },
        }),
      );
    }
    const results: Array<RecordedCallResult> = [];
    for (const { name, seen, call, expect, never } of RECORDED_CALLS) {
      let answer: string;
      if ("shell" in call) {
        const run = spawnSync("/bin/zsh", ["-lc", call.shell], {
          cwd: workspaceDir,
          env: sandbox.environment,
          encoding: "utf8",
        });
        answer = `${run.stdout}${run.stderr}`;
      } else {
        answer = await callTool({
          port: servers.get(call.from)!.port,
          path: MCP_PATHS[call.server],
          tool: call.tool,
          arguments: call.input,
        });
      }
      results.push({
        name,
        seen,
        works: expect.test(answer) && !(never?.test(answer) ?? false),
        answer,
      });
    }
    return results;
  } finally {
    await Promise.all([...servers.values()].map((server) => server.close()));
    sandbox.remove();
  }
}
