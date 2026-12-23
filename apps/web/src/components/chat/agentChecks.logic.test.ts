import { describe, expect, it } from "vitest";

import {
  agentChecksResult,
  agentChecksTitle,
  agentCheckWords,
  checksToTurnOn,
  checkToSave,
  type AgentCheck,
} from "./agentChecks.logic";
import { analyzeShellCommand } from "./shellCommands";

const ROOT = "/Users/ada/.threadlines/worktrees/shop/1a2b";

function ran(command: string, overrides: Partial<AgentCheck> = {}): AgentCheck {
  return {
    id: command,
    kinds: analyzeShellCommand(command).checks,
    command,
    cwd: undefined,
    output: undefined,
    verdict: "passed",
    unfinished: undefined,
    ...overrides,
  };
}

describe("agentChecksTitle and agentChecksResult", () => {
  it("counts the checks and leads with what needs a look", () => {
    const title = (count: number, besideReceipt: boolean, agentName: string | null = "Claude") =>
      agentChecksTitle({ agentName, count, besideReceipt });
    expect(title(3, true)).toBe("Claude also ran 3 checks");
    expect(title(1, false)).toBe("Claude ran 1 check");
    expect(title(2, false, null)).toBe("The agent ran 2 checks");

    const passed = ran("npm test");
    const failed = ran("npm run lint", { verdict: "failed" });
    const unconfirmed = ran("npm test | tail", { verdict: "unconfirmed" });
    expect(agentChecksResult([passed, unconfirmed, failed])).toEqual({
      text: "1 failed",
      tone: "error",
    });
    expect(agentChecksResult([passed, unconfirmed])).toEqual({
      text: "1 not confirmed",
      tone: "muted",
    });
    expect(agentChecksResult([passed, passed])).toEqual({ text: "All passed", tone: "muted" });
    expect(agentChecksResult([unconfirmed]).text).toBe("Not confirmed");
  });
});

describe("agentCheckWords", () => {
  it("names a check and the command that ran it", () => {
    expect(
      agentCheckWords(ran(`cd ${ROOT}/apps/web && npx vitest run a.test.ts 2>&1 | tail -20`)),
    ).toMatchObject({ name: "Tests", command: "npx vitest run a.test.ts", detail: null });
    expect(agentCheckWords(ran("npm run typecheck; npm run lint; git status"))).toMatchObject({
      name: "Typecheck and lint",
      command: "npm run typecheck && npm run lint",
    });
    for (const command of [
      "git ls-files | xargs npx eslint",
      "npx vitest run $(git diff --name-only)",
    ]) {
      expect(agentCheckWords(ran(command)).command).toBe(command);
    }
  });
});

describe("agentCheckWords for a check in the background", () => {
  it("says whether its result came", () => {
    const output = "Command running in background with ID: b1. Output is being written to: /tmp/b1";
    const detail = (overrides: Partial<AgentCheck>) =>
      agentCheckWords(ran("npm test", { output, ...overrides })).detail;
    expect(detail({ verdict: "passed" })).toMatch(/finished there/u);
    expect(detail({ verdict: "unconfirmed", unfinished: "running" })).toMatch(/hadn't finished/u);
    expect(detail({ verdict: "unconfirmed", unfinished: "stopped" })).toMatch(/was stopped/u);
  });
});

describe("checkToSave", () => {
  it("offers nothing for a command without a check it can read", () => {
    expect(checkToSave(ran("cd web", { kinds: ["test"] }), ROOT)).toBeNull();
  });

  const saved = (command: string, overrides?: Partial<AgentCheck>) =>
    checkToSave(ran(command, overrides), ROOT)?.command ?? null;

  it("keeps what the check needs and drops what the agent added", () => {
    for (const [command, check] of [
      ["npm test", "npm test"],
      ["npm test 2>&1 | tail -20", "npm test"],
      [`cd ${ROOT} && npm test`, "npm test"],
      [`cd ${ROOT}/apps/web && npm test`, "cd apps/web && npm test"],
      ["cd apps/web && npm run lint; npm test", "cd apps/web && npm run lint && npm test"],
      ["(cd ./apps/web && npm test)", "cd apps/web && npm test"],
      [`cd "${ROOT}/my app" && npm test`, 'cd "my app" && npm test'],
      ['export PATH="$PATH:/opt/bin"; npm test', "npm test"],
      ["npm test && git push", "npm test"],
      ["time npm test 2>&1 | tail -3", "npm test"],
      ["/usr/bin/time -p npm test", "npm test"],
      ["npx eslint . --ext .ts", "npx eslint . --ext .ts"],
      [
        'npx vitest run -t "adds one|removes one" | tail',
        'npx vitest run -t "adds one|removes one"',
      ],
    ] as const) {
      expect(saved(command), command).toBe(check);
    }
    expect(saved("npm test", { cwd: `${ROOT}/apps/web` })).toBe("cd apps/web && npm test");
    expect(saved("cd web && npm test", { cwd: `${ROOT}/apps` })).toBe("cd apps/web && npm test");
    expect(checkToSave(ran("cd c:\\Repo\\web && npm test"), "C:\\repo")?.command).toBe(
      "cd web && npm test",
    );
  });

  it("names it as Set up checks does", () => {
    expect(checkToSave(ran("npx tsc --noEmit"), ROOT)).toEqual({
      name: "Typecheck",
      command: "npx tsc --noEmit",
      icon: "build",
    });
    expect(checkToSave(ran("npm run lint && npm test"), ROOT)?.name).toBe("Check");
  });

  it("offers nothing for a command that only makes sense where it ran", () => {
    for (const command of [
      "cd /Users/ada/other && npm test",
      `cd ${ROOT}-2 && npm test`,
      "cd ../other && npm test",
      "cd ~/shop && npm test",
      'cd "$DIR" && npm test',
      "cd $DIR/../web && npm test",
      "cd 'web;pwd' && npm test",
      "cd my\\ app && npm test",
      "cd - && npm test",
      "env bash -c 'npm test && git push'",
      "npx vitest run $(git diff --name-only)",
      "cd api && npm test; cd ../web && npm test",
      "npm test; cd web && ls",
      "export DATABASE_URL=x; npm test",
      "source .venv/bin/activate && pytest",
      'npm test -- "$FILE"',
      "npx vitest run /tmp/a.test.ts",
      `npx vitest run ${ROOT}/a.test.ts`,
      "git ls-files | xargs npx eslint",
      `npm test -- ${"a".repeat(3_990)}`,
    ]) {
      expect(saved(command), command.slice(0, 80)).toBeNull();
    }
    expect(saved("npm test", { cwd: "/Users/ada/other" })).toBeNull();
    expect(checkToSave(ran("npm test"), undefined)).toBeNull();
  });
});

describe("checksToTurnOn", () => {
  const offered = (
    answer: string,
    ran: ReadonlyArray<AgentCheck> = [],
    saved: ReadonlyArray<string> = [],
  ) => checksToTurnOn({ answer, ran, root: ROOT, saved }).map(({ command }) => command);
  const block = (...lines: ReadonlyArray<string>) => ["```sh", ...lines, "```"].join("\n");

  it("takes the commands in the last code block, one per line", () => {
    const example = block("npm run e2e");
    const answer = `To run one:\n\n${example}\n\nTurn these on:\n\n${block(
      "# about 9s",
      "$ npm run typecheck",
      `cd ${ROOT}/apps/web && npm test`,
    )}\n\nThey take 9s.`;
    expect(offered(answer)).toEqual(["npm run typecheck", "cd apps/web && npm test"]);
    expect(offered(answer, [], ["npm run typecheck"])).toEqual(["cd apps/web && npm test"]);
    // It doesn't pass, so it isn't ready.
    expect(offered(answer, [ran("npm run typecheck", { verdict: "failed" })])).toEqual([
      "cd apps/web && npm test",
    ]);
    expect(offered(block("cd apps/web", "npm test"))).toEqual(["cd apps/web && npm test"]);
    // Nor does the one that failed and was then stopped halfway through a second run.
    const stopped = ran("npm run lint", { unfinished: "stopped" });
    expect(offered(block("npm run lint"), [stopped])).toEqual(["npm run lint"]);
    expect(
      offered(block("npm run lint"), [ran("npm run lint", { verdict: "failed" }), stopped]),
    ).toEqual([]);
    // Reading this one took half a second.
    expect(offered(block(`${"$(".repeat(300)}npm test`))).toEqual([]);
  });

  it("knows the commands setup suggests, and leaves out ones that rewrite files or never end", () => {
    const suggested = ["uv run pytest", "poetry run mypy .", "uv run --group dev ruff check ."];
    expect(offered(block(...suggested, "npm run validate"))).toEqual([
      ...suggested,
      "npm run validate",
    ]);
    const unfit = ["npx prettier --write .", "npx eslint . --fix", "npm run test:watch"];
    expect(offered(block(...unfit, "npm test"))).toEqual(["npm test"]);
  });

  it("goes by what the agent ran when the answer has no such block", () => {
    const answer = "`npm test` takes 4s. `npm run e2e` is too slow, and `src/a.ts` changed.";
    expect(offered(answer)).toEqual([]);
    expect(offered(answer, [ran("time npm test 2>&1 | tail -3")])).toEqual(["npm test"]);
    expect(offered(`${answer}\n\n${block('{ "a": 1 }')}`, [ran("npm test")])).toEqual(["npm test"]);
    expect(offered(answer, [ran("npm test"), ran("npm test", { verdict: "failed" })])).toEqual([]);
  });
});
