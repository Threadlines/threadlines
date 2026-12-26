import { EventId, TurnId } from "@threadlines/contracts";
import { THREADLINES_MCP_TOOL_INVENTORY } from "@threadlines/shared/threadlinesMcpTools";
import { describe, expect, it } from "vite-plus/test";

import { deriveWorkLogEntries, type WorkLogEntry } from "../../session-logic";
import {
  activityStepFromTranscriptTool,
  activityStepFromWorkLogEntry,
  commandCheckKey,
  currentWorkLine,
  liveActivityLabel,
  liveStretchLines,
  mcpCallLiveLabel,
  newestThoughtSentence,
  partitionActivitySteps,
  plainAgentStep,
  summarizeRoutineSteps,
  summarizeStretch,
  threadlinesRoomToolOf,
  type ActivityStep,
} from "./activitySteps";
import { describeAgentLabel } from "./activityWording";
import { analyzeShellCommand } from "./shellCommands";

function entry(overrides: Partial<WorkLogEntry>): WorkLogEntry {
  return {
    id: overrides.id ?? `entry-${Math.random()}`,
    createdAt: "2026-09-24T02:50:00.000Z",
    label: "Tool call",
    tone: "tool",
    executionState: "completed",
    ...overrides,
  };
}

function command(
  commandText: string,
  overrides: Partial<WorkLogEntry> = {},
): ReturnType<typeof activityStepFromWorkLogEntry> {
  return activityStepFromWorkLogEntry(
    entry({
      label: "Ran command",
      itemType: "command_execution",
      command: commandText,
      ...overrides,
    }),
  );
}

describe("shell commands", () => {
  it("uses the failure instead of progress, JSON or script source", () => {
    expect(
      command("cat > build <<'EOF'\nlet logos = []\nEOF\nbash build", {
        executionState: "failed",
        outputPreview:
          '{"body":"Error: wrong error"}\nProgress: resolved 1\nbash: root: unbound variable',
      }),
    ).toMatchObject({ label: "Couldn't run a shell script", note: "bash: root: unbound variable" });
    expect(command("cat > build <<'EOF'\nvp lint\nEOF\nvp run typecheck")?.label).toBe(
      "Typecheck passed",
    );
    expect(
      command("node build", {
        executionState: "failed",
        outputPreview: '{"request":"posted"}\nProgress: resolved 1',
        exitCode: 1,
      })?.note,
    ).toBe("Exit code 1");
    const result = JSON.stringify({
      error_data: { status: "403", message: "Resource not accessible by integration" },
    });
    expect(
      activityStepFromWorkLogEntry(
        entry({
          itemType: "mcp_tool_call",
          executionState: "failed",
          detail: "codex_apps · github.create_pull_request: title=Fix",
          toolResult: result,
        }),
      ),
    ).toMatchObject({
      note: "HTTP 403: Resource not accessible by integration",
      label: "Couldn't create pull request in GitHub",
    });
  });

  it("keeps failures until the identical command finishes successfully", () => {
    const failed = command("node build.mjs", { executionState: "failed" })!;
    const hasFailure = (next: NonNullable<ReturnType<typeof command>>) =>
      summarizeStretch([failed, next]).some((part) => part.tone === "fail");
    expect(summarizeStretch([failed], true)).toMatchObject([
      { text: "1 step failed", tone: "fail" },
    ]);
    expect(summarizeStretch([failed, command("node build.mjs")!])).toContainEqual(
      expect.objectContaining({ text: "1 retry succeeded", tone: "neutral" }),
    );
    expect(hasFailure(command("node build.mjs")!)).toBe(false);
    expect(hasFailure(command("node build.mjs", { commandCwd: "/other" })!)).toBe(true);
    expect(hasFailure(command("node build.mjs", { rawCommand: "node build.mjs --dry-run" })!)).toBe(
      true,
    );
    expect(hasFailure(command("node build.mjs --dry-run")!)).toBe(true);
    expect(hasFailure(command("node build.mjs", { executionState: "running" })!)).toBe(true);
  });
  it("folds a read-only lookup under the label the agent wrote", () => {
    const step = command(
      "cd /c/repo && gh pr view 292 --json number,headRefName && gh pr view 291 --json number",
      { description: "Check both PRs' branches on GitHub" },
    );

    expect(step).toMatchObject({
      routine: true,
      label: "Checked both PRs' branches on GitHub",
      liveLabel: "Checking both PRs' branches on GitHub",
      tallies: [{ tally: "github" }, { tally: "github" }],
    });
  });

  it("reads Codex's unlabeled PowerShell batches statement by statement", () => {
    const step = command(
      "git status --short; Get-Content package.json; rg --files -g AGENTS.md | Select-Object -First 20",
    );

    expect(step).toMatchObject({
      routine: true,
      label: "Checked git status, read package.json, and 1 more step",
    });
    expect(step?.tallies.map((mark) => mark.tally)).toEqual(["git", "read", "list"]);
  });

  it("gives commands that change something a line of their own", () => {
    expect(
      command('git add -A && git commit -m "fix(web): stale PR status" && git push origin fix/pr')
        ?.label,
    ).toBe("Pushed fix/pr and 2 more steps");
    expect(command("gh pr merge 292 --squash")).toMatchObject({
      routine: false,
      label: "Merged PR #292",
    });
    expect(command("pnpm install --frozen-lockfile")?.label).toBe("Installed dependencies");
    expect(command("node C:/Temp/pr-probe/count-prs.mjs")?.label).toBe("Ran count-prs.mjs");
    expect(command("sed -i 's/a/b/' src/app.ts")?.label).toBe("Edited app.ts");
  });

  it("treats setup statements and harmless redirects as looking around", () => {
    const step = command(
      '$env:PATH = "C:\\node24;$env:PATH"; cd apps/web; rg -n "useQuery" src 2>&1',
    );

    expect(step).toMatchObject({ routine: true, label: "Searched for useQuery" });
    expect(command("rg -n TODO src > todos.txt")?.routine).toBe(false);
  });

  it("reports a check by its result, with the failing test on the second line", () => {
    const failed = command(
      "pnpm exec vp run --cache '@threadlines/server#test' PullRequestAutomationWatcher",
      {
        executionState: "failed",
        description: "Run the PR watcher tests",
        outputPreview: [
          "FAIL  src/orchestration/PullRequestAutomationWatcher.test.ts > refreshes status after a server-side merge",
          "AssertionError: expected 'open' to be 'merged'",
          " Test Files  1 failed (1)",
          "      Tests  1 failed | 11 passed (12)",
        ].join("\n"),
      },
    );

    expect(failed).toMatchObject({
      routine: false,
      tone: "fail",
      label: "1 of 12 tests failed",
      liveLabel: "Running the PR watcher tests",
      note: "refreshes status after a server-side merge: expected 'open' to be 'merged'",
    });

    const passed = command("pnpm exec vp run typecheck && pnpm exec vp lint", {
      outputPreview: "Found 0 warnings and 0 errors.",
    });
    expect(passed).toMatchObject({ tone: "pass", label: "Typecheck and lint passed" });
  });

  it("reads a failed check out of its output when the command itself ends well", () => {
    // Each of these exits 0: it ends as `tail`, `git status` or `true` does.
    for (const [run, outputPreview, label] of [
      ["npx vitest run | tail -5", " Tests  1 failed | 2 passed (3)", "1 of 3 tests failed"],
      ["npm test; git status", "Tests: 2 failed, 9 passed, 11 total", "2 of 11 tests failed"],
      ["pytest -q | tail -3", "1 failed, 4 passed in 0.31s", "1 of 5 tests failed"],
      ["cargo test | tail", "test result: FAILED. 3 passed; 1 failed; 0", "1 of 4 tests failed"],
      ["pytest -q | tail -1", "4 passed, 1 error in 0.31s", "Tests failed"],
      ["go test ./... | tail", "--- FAIL: TestAdd (0.00s)", "Tests failed"],
      ["go test ./... | tail -1", "FAIL", "Tests failed"],
      ["node --test | tail -8", "ℹ pass 4\nℹ fail 1", "Tests failed"],
      ["npx playwright test | tail", "  2 failed\n  5 passed (3.1s)", "Tests failed"],
      // A test file that cannot load leaves every test that ran passing.
      [
        "npx vitest run | tail -4",
        " Test Files  1 failed | 1 passed (2)\n Tests  5 passed (5)",
        "Tests failed",
      ],
      // One suite after another: the second one passing does not settle the first.
      [
        "vp test run a | tail -2; vp test run b | tail -2",
        "Tests  1 failed | 3 passed (4)\nTests  9 passed (9)",
        "1 of 4 tests failed",
      ],
      [
        "npx tsc --noEmit | head -20",
        "src/a.ts(3,1): error TS2304: Cannot find name 'x'.",
        "Typecheck found 1 error",
      ],
      ["npx tsc -b 2>&1 | head", "src/a.ts:3:1 - error TS2304: Cannot find", "Build failed"],
      ["npx eslint . | tail -3", "✖ 3 problems (2 errors, 1 warning)", "Lint found 3 problems"],
      ["vp lint | tail -1", "Found 1 warning and 2 errors.", "Lint found 2 problems"],
      [
        "npx prettier --check . | tail -1",
        "[warn] Code style issues found in 2 files.",
        "Formatting check failed",
      ],
      [
        "npm run fmt:check | tail -1",
        "Format issues found in 2 files. Run without `--check` to fix.",
        "Formatting check failed",
      ],
      [
        "npx vitest run | tail -1; node --test | tail -1",
        "Tests  5 passed (5)\n# fail 1",
        "Tests failed",
      ],
      [
        "mypy src | tail -1; npx eslint .",
        "Found 2 errors in 1 file (checked 3 source files)",
        "Typecheck found 2 errors",
      ],
      ["npx tsc | tail -1; ruff check .", "Found 3 errors.", "Lint failed"],
      ["pnpm build | tail -2", " ELIFECYCLE  Command failed with exit code 1.", "Build failed"],
      // Only the ones that failed are named.
      [
        "npm test | tail -1; npx tsc --noEmit | head; vp lint | tail -1",
        "Tests  1 failed | 11 passed (12)\na.ts(1,2): error TS1005: ';' expected.\nFound 0 warnings and 0 errors.",
        "1 of 12 tests failed and typecheck found 1 error",
      ],
      // The command prints how the check ended.
      ["npm test > test.log 2>&1; echo EXIT $?", "EXIT 1", "Tests failed"],
      ['npm test > test.log 2>&1; echo EXIT "$?"', "EXIT 1", "Tests failed"],
      ['npm test | tail -1; echo "code ${PIPESTATUS[0]}"', "ok\ncode 1", "Tests failed"],
      [
        "npm test > a.log; echo done $?; vp lint > b.log; echo done $?",
        "done 0\ndone 1",
        "Lint failed",
      ],
    ] as const) {
      expect(command(run, { outputPreview }), run).toMatchObject({ tone: "fail", label });
    }
  });

  it("does not take other output for a failed check", () => {
    for (const [run, outputPreview, label] of [
      ["npx vitest run | tail -5", " Tests  3 passed | 1 expected fail (4)", "Ran tests"],
      // A retry saved it. Vitest still prints what went wrong the first time.
      [
        "npx vitest run | tail -9",
        "FAIL  a.test.ts > adds\n Test Files  1 passed (1)\n Tests  4 passed (4)",
        "Ran tests",
      ],
      ["pytest -q | tail -1", "4 passed, 1 xfailed in 0.31s", "Ran tests"],
      [
        "npx tsc --noEmit | tail; rg 'error TS' docs",
        "docs/a.md: `error TS2304:`",
        "Ran typecheck",
      ],
      ["npx tsc | tail -1", "Found 0 errors. Watching for file changes.", "Ran typecheck"],
      ["vp lint | tail -1", "Found 3 warnings and 0 errors.", "Ran lint"],
      ["npx eslint . | tail -1", "✖ 2 problems (0 errors, 2 warnings)", "Ran lint"],
      // It puts right what the check found.
      [
        "npx prettier --check . ; npx prettier --write .",
        "[warn] Code style issues found in 2 files.",
        "Ran the formatter",
      ],
      // `$?` is how grep ended, and a bare number could be anything.
      ["npm test | grep FAIL; echo EXIT $?", "EXIT 1", "Ran tests"],
      ['npm test | grep FAIL; echo "EXIT ${PIPESTATUS[1]}"', "EXIT 1", "Ran tests"],
      ["npm test; echo $?; wc -l < a.txt", "1", "Ran tests"],
      [
        "npx tsc --noEmit && rg -n Found docs",
        "docs/a.md:12:Found 2 errors in 1 file.",
        "Ran typecheck",
      ],
      ["npm test && rg -c foo a.ts; echo EXIT $?", "3\nEXIT 1", "Ran tests"],
    ] as const) {
      expect(command(run, { outputPreview }), run).toMatchObject({ tone: "neutral", label });
    }
    // Half of the output says nothing yet.
    expect(
      command("npx vitest run | cat", {
        executionState: "running",
        outputPreview: "FAIL  a.test.ts > adds",
      }),
    ).toMatchObject({ running: true, tone: "neutral", liveLabel: "Running tests" });
  });

  it("does not call a check passed when the command hid its result", () => {
    const summary = (run: string, overrides = {}) =>
      summarizeStretch([command(run, overrides)!]).map((part) => [part.text, part.tone]);
    expect(command("npm test 2>&1 | tail -5", { outputPreview: "done" })).toMatchObject({
      tone: "neutral",
      label: "Ran tests",
      note: null,
    });
    expect(summary("npm test 2>&1 | tail -5")).toEqual([["Ran tests", "neutral"]]);
    expect(summary("npm run build | tail")).toEqual([["Ran the build", "neutral"]]);
    expect(summary("(npm test; npm run build) | tail")).toEqual([
      ["Ran tests and the build", "neutral"],
    ]);
    expect(summary("npx prettier --write . | tail")).toEqual([["Ran the formatter", "neutral"]]);
    const failed = { outputPreview: "      Tests  1 failed | 11 passed (12)" };
    expect(command("npm test 2>&1 | tail -5", failed)).toMatchObject({
      tone: "fail",
      label: "1 of 12 tests failed",
    });
    // Antigravity records a command that exits 1 as completed.
    expect(command("npm run typecheck", { exitCode: 1 })).toMatchObject({
      tone: "fail",
      label: "Typecheck failed",
    });
    expect(command("npm test > test.log && touch ok &")).toMatchObject({
      tone: "neutral",
      label: "Ran tests",
    });
    // Only the check that failed is named, when the output says which.
    const both = "npm run lint && npm test";
    expect(command(both, { executionState: "failed" })?.label).toBe("Lint or tests failed");
    expect(command(both, { ...failed, executionState: "failed" })?.label).toBe(
      "1 of 12 tests failed",
    );
    const codes = 'npm run lint; a=$?; npm test; b=$?; echo "lint $a test $b"';
    expect(command(codes, { outputPreview: "lint 0 test 1" })?.label).toBe("Lint or tests failed");
    expect(command("npm test && git push", { executionState: "failed" })).toMatchObject({
      tone: "fail",
      label: "Ran tests, but the command failed",
    });
    expect(command("npm test | grep FAIL", { executionState: "failed" })).toMatchObject({
      tone: "neutral",
      label: "Ran tests",
    });
  });

  it("never words a failed step as if it worked", () => {
    expect(
      command('Remove-Item "C:\\repo\\scratch.md"', { executionState: "failed" }),
    ).toMatchObject({
      tone: "fail",
      label: "Couldn't delete scratch.md",
    });
    expect(
      command("gh pr view 292", {
        executionState: "failed",
        description: "Check both PRs' branches on GitHub",
      })?.label,
    ).toBe("Couldn't check both PRs' branches on GitHub");
    // rg exits non-zero when nothing matches: an answer, not a failure.
    expect(command("rg -n useQuery src", { executionState: "failed" })?.label).toBe(
      "Searched for useQuery (no matches)",
    );
    // One that printed results found something, whatever the exit code says.
    expect(
      command("rg -n useQuery src missing-dir", {
        executionState: "failed",
        outputPreview: "src/App.tsx:4:import { useQuery } from '@tanstack/react-query';",
      })?.label,
    ).toBe("Searched for useQuery");
  });

  it("words a step that never ran by who turned it down", () => {
    // A reviewer's block gets its own amber line, like Codex's auto-review.
    expect(
      command("gh pr merge 320 --squash", {
        executionState: "failed",
        description: "Enqueue the PR",
        blocked: { by: "auto-mode", reason: "Merge Without Review" },
      }),
    ).toMatchObject({
      routine: false,
      tone: "warning",
      label: "Auto mode blocked a step",
      note: "Enqueue the PR (Merge Without Review)",
    });
    // A guard's or the user's stays quiet in the opened list, uncounted.
    expect(
      command("sleep 240; tail -5 dev.log", {
        executionState: "failed",
        description: "Check the server log",
        blocked: { by: "other" },
      }),
    ).toMatchObject({
      routine: true,
      tone: "neutral",
      tallies: [],
      label: "Blocked: check the server log",
    });
    expect(
      command("rm scratch.md", { executionState: "failed", blocked: { by: "user" } }),
    ).toMatchObject({ routine: true, tone: "neutral", label: "You declined to delete scratch.md" });
  });

  it("shows an approved command once, on its own row", () => {
    const steps = deriveWorkLogEntries(
      [
        {
          kind: "approval.requested",
          summary: "Command approval requested",
          tone: "approval" as const,
          payload: { requestId: "r1", requestKind: "command", detail: "npm test" },
        },
        {
          kind: "approval.resolved",
          summary: "Approval resolved",
          tone: "approval" as const,
          payload: { requestId: "r1", requestKind: "command", decision: "accept" },
        },
        {
          kind: "tool.completed",
          summary: "Command",
          tone: "tool" as const,
          payload: {
            itemType: "command_execution",
            status: "completed",
            data: { item: { command: "npm test", exitCode: 0 } },
          },
        },
      ].map((activity, index) => ({
        ...activity,
        id: EventId.make(`activity-${index}`),
        createdAt: `2026-09-24T02:50:0${index}.000Z`,
        turnId: TurnId.make("turn-1"),
      })),
      undefined,
    )
      .map((workEntry) => activityStepFromWorkLogEntry(workEntry))
      .filter((step) => step !== null);
    expect(steps.map((step) => step.label)).toEqual(["Tests passed"]);
  });

  it("counts a turn's edited lines once when its edits carry their own counts", () => {
    // Muse 1.4.9's shape and order: each edit reports its lines, and the
    // turn's checkpoint list is first written while the first edit runs, so
    // the server's order puts it between that edit's start and end.
    const edit = (id: string, path: string, additions: number, times: ReadonlyArray<string>) => {
      const base = {
        itemType: "file_change",
        toolCallId: id,
        title: "File change",
        detail: path,
        data: { toolName: "edit_file", input: { path, find: "a", replace: "b" } },
      };
      return [
        { kind: "tool.started", createdAt: times[0]!, payload: { ...base, status: "inProgress" } },
        { kind: "tool.updated", createdAt: times[1]!, payload: { ...base, status: "inProgress" } },
        {
          kind: "tool.completed",
          createdAt: times[2]!,
          payload: {
            ...base,
            status: "completed",
            data: { ...base.data, changes: [{ path, kind: "update", additions, deletions: 0 }] },
          },
        },
      ];
    };
    const [startTip, updateTip, finishTip] = edit("call-1", "tip.js", 3, [
      "2026-10-15T18:42:54.317Z",
      "2026-10-15T18:42:54.365Z",
      "2026-10-15T18:42:54.404Z",
    ]);
    const checkpointList = {
      id: "checkpoint-files:thread-1:turn-1:1",
      kind: "tool.completed",
      createdAt: "2026-10-15T18:43:24.285Z",
      payload: {
        itemType: "file_change",
        status: "completed",
        title: "File change",
        data: {
          files: [
            { path: "tip.js", kind: "modified", additions: 3, deletions: 0 },
            { path: "tip.test.js", kind: "modified", additions: 1, deletions: 0 },
          ],
        },
      },
    };
    const ordered = [
      startTip,
      updateTip,
      checkpointList,
      finishTip,
      ...edit("call-2", "tip.test.js", 1, [
        "2026-10-15T18:43:00.094Z",
        "2026-10-15T18:43:00.145Z",
        "2026-10-15T18:43:00.182Z",
      ]),
    ];
    const activities = ordered.map((activity, index) => ({
      id: EventId.make(
        activity && "id" in activity ? (activity.id as string) : `activity-${index}`,
      ),
      kind: activity!.kind,
      summary: "File change",
      tone: "tool" as const,
      payload: activity!.payload,
      turnId: TurnId.make("turn-1"),
      createdAt: activity!.createdAt,
      eventSequence: index + 1,
    }));
    const edits = deriveWorkLogEntries(activities).filter(
      (workEntry) => workEntry.itemType === "file_change",
    );
    // One row per edit, each with its own file; the list joins neither.
    expect(edits.map((workEntry) => workEntry.changedFiles)).toEqual([["tip.js"], ["tip.test.js"]]);
  });

  it("keeps the files only the checkpoint knows about when edits carry counts", () => {
    const activities = [
      {
        id: "edit-a",
        kind: "tool.completed",
        payload: {
          itemType: "file_change",
          toolCallId: "call-a",
          status: "completed",
          title: "File change",
          detail: "a.ts",
          data: { changes: [{ path: "a.ts", kind: "update", additions: 2, deletions: 1 }] },
        },
      },
      {
        // A command deleted b.ts: only the checkpoint list has it.
        id: "checkpoint-files:thread-1:turn-1:1",
        kind: "tool.completed",
        payload: {
          itemType: "file_change",
          status: "completed",
          title: "File change",
          data: {
            files: [
              { path: "a.ts", kind: "modified", additions: 2, deletions: 1 },
              { path: "b.ts", kind: "deleted", additions: 0, deletions: 9 },
            ],
          },
        },
      },
    ].map((activity, index) => ({
      ...activity,
      id: EventId.make(activity.id),
      summary: "File change",
      tone: "tool" as const,
      turnId: TurnId.make("turn-1"),
      createdAt: `2026-09-24T02:50:0${index}.000Z`,
    }));
    const edits = deriveWorkLogEntries(activities).filter(
      (workEntry) => workEntry.itemType === "file_change",
    );
    expect(edits.map((workEntry) => workEntry.changedFiles)).toEqual([["a.ts"], ["b.ts"]]);
  });

  it("recognizes a rerun of the same check", () => {
    const first = command("pnpm exec vp run typecheck", { executionState: "failed" });
    const rerun = command("cd apps/web && pnpm exec vp run typecheck");
    const other = command("pnpm exec vp run --cache '@threadlines/web#test'");

    expect(first?.checkKey).toBe(rerun?.checkKey);
    expect(other?.checkKey).not.toBe(first?.checkKey);
  });

  it("counts typecheck errors from tsc output", () => {
    const step = command("npx tsc --noEmit", {
      executionState: "failed",
      outputPreview:
        "src/a.ts(3,1): error TS2322: Type 'string' is not assignable.\nFound 3 errors in 2 files.",
    });

    expect(step).toMatchObject({ label: "Typecheck found 3 errors" });
    expect(step?.note).toContain("error TS2322");
  });

  it("recognizes test runs started through a script runner", () => {
    expect(analyzeShellCommand("pnpm exec tsx --test scripts/pdf-stamps.test.ts").checks).toEqual([
      "test",
    ]);
    expect(analyzeShellCommand("python -m pytest tests").checks).toEqual(["test"]);
  });

  it("reads what runs inside $(...) instead of splitting it at spaces", () => {
    const label = (text: string) => analyzeShellCommand(text).phrase.past;

    expect(label("n=$(wc -l < codex-log.txt 2>/dev/null || echo 0)")).toBe("Read codex-log.txt");
    expect(label('N=$(grep -n "sendTurn" src/adapter.ts | head -1 | cut -d: -f1)')).toBe(
      "Searched for sendTurn",
    );
    expect(label("ID=$(gh pr checks 12 --json link -q '.[] | .link') && cat notes.md")).toBe(
      "Checked CI for PR #12 and read notes.md",
    );
    // Arithmetic, and the folder a path is in, are setup.
    expect(label('n=$((n + 1)); d=$(dirname "$(pwd)"); cat notes.md')).toBe("Read notes.md");
    // A shortened command can end before it closes.
    expect(label("n=$(wc -l codex-log.txt")).toBe("Read codex-log.txt");
  });

  it("counts every command inside $(...), not only the first", () => {
    expect(
      analyzeShellCommand("out=$(cd app && npm test && npm run lint && npm run build)").checks,
    ).toEqual(["test", "lint", "build"]);
    for (const command of [
      "echo $(cd build && rm -f artifact.zip && pwd); cat notes.md",
      'n="$(rm -f artifact.zip)"; cat notes.md',
      "cat $(rm -f artifact.zip; ls)",
    ]) {
      expect(analyzeShellCommand(command)).toMatchObject({
        routine: false,
        phrase: { past: "Deleted artifact.zip" },
      });
    }
  });

  it("labels a loop, condition, group or function by what runs inside it", () => {
    const poll = `for i in $(seq 1 80); do
  r=$(gh pr checks 12 | grep pending)
  if [ -z "$r" ]; then echo "done"; exit 0; fi
  case "$r" in
    *fail*|*cancel*) echo failed; exit 1 ;;
    *) sleep 30 ;;
  esac
done
exit 2`;
    for (const [command, past, routine] of [
      [poll, "Checked CI for PR #12", true],
      ["for f in *.log; do tail -5 build.log; done", "Read build.log", true],
      ["for ((i = 0; i < 3; i++)); do cat notes.md; done", "Read notes.md", true],
      ['for f in a.ts b.ts; do nl -ba "$f"; done', "Read a.ts and b.ts", true],
      ["while read -r f; do rm notes.md; done < list.txt", "Deleted notes.md", false],
      ["until curl -s http://localhost:3000; do sleep 1; done", "Fetched localhost:3000", true],
      ["while kill -0 4242; do sleep 5; done; tail -5 build.log", null, true],
      [
        "for f in \\\n  scripts/a.ts \\\n  scripts/b.ts; do cat notes.md; done",
        "Read notes.md",
        true,
      ],
      ["if ! grep -q ready app.log; then cat notes.md; fi", null, true],
      ['src() { git show "main:$1"; }', "Looked at a commit", true],
      ["(cd app && ls src) | head", "Listed src", true],
      ["(cat notes.md; ls src) & (cat todo.md) & wait", null, true],
      ["trap 'rm -f tmp.txt' EXIT; cat notes.md", "Deleted tmp.txt", false],
      ['f() { local n="$(rm -f tmp.txt)"; }', "Deleted tmp.txt", false],
      // What a loop or group prints can still go into a file.
      ["for f in a b; do cat notes.md; done > all.txt", "Wrote all.txt", false],
      ["{ cat notes.md; cat todo.md; } >> all.txt", "Wrote all.txt", false],
      ["for f in a b; do cat notes.md | tee all.txt; done", "Wrote output to a file", false],
      ["seq 10 > numbers.txt", "Wrote numbers.txt", false],
      ["cat notes.md &rm todo.md", "Deleted todo.md", false],
      ["cat notes.md; echo \\\\\nrm todo.md", "Deleted todo.md", false],
      // PowerShell
      ["foreach ($f in $files) { Get-Content notes.md }", "Read notes.md", true],
      ["if ($LASTEXITCODE -ne 0) { Get-Content notes.md }", "Read notes.md", true],
      ["if (New-Item -Path flag.txt) { Get-Content notes.md }", "Created flag.txt", false],
      [
        "if (Test-Path notes.md) { Remove-Item notes.md } else { exit 1 }",
        "Deleted notes.md",
        false,
      ],
    ] as const) {
      const analysis = analyzeShellCommand(command);
      expect(analysis.routine, command).toBe(routine);
      if (past) expect(analysis.phrase.past, command).toBe(past);
      expect(analysis.phrase.past, command).not.toMatch(
        /Ran|Stopped|[(){}]|\b(?:do|done|fi|esac|then|else|exit|wait)\b/u,
      );
    }
  });

  it("names the files behind a variable, and never shows the variable", () => {
    for (const [command, past] of [
      ['for f in a.log b.log; do rm "$f"; done', "Deleted a.log and b.log"],
      ["for f in a.log b.log c.log; do rm $f; done", "Deleted a.log and 2 more"],
      ["for f in *.log; do rm $f; done", "Deleted *.log"],
      ["for f (a.log b.log) { rm $f }", "Deleted a.log and b.log"],
      ["foreach ($f in 'a.log', 'b.log') { Remove-Item $f }", "Deleted a.log and b.log"],
      ["$t = 'dist'; Remove-Item $t -Recurse", "Deleted dist"],
      [
        'for s in answer brand; do node "scripts/regression-$s.ts"; done > results.txt',
        "Ran regression-answer.ts and regression-brand.ts, and 1 more step",
      ],
      [
        'for i in 1 2 3; do ffmpeg -y -i "in$i.mp4" "out$i.webm"; done',
        "Ran ffmpeg in1.mp4 and 2 more",
      ],
      ["for n in 12 13; do gh pr view $n; done", "Looked up PR #12 and #13"],
      ["for a in x y; do for b in 1 2; do rm $a$b.log; done; done", "Deleted x1.log and 3 more"],
      ["for p in 'foo|bar' baz; do rg \"$p\" src; done", "Searched for foo and 2 more"],
      ["for d in web server; do cat apps/$d/package.json; done", "Read package.json"],
      [
        "for f in a.ts b.ts; do cat $f; done; for f in c.ts; do cat $f; done",
        "Read a.ts and b.ts and read c.ts",
      ],
      ["T=/tmp/run; F=$T/out.log; rm -rf $F", "Deleted out.log"],
      ["export LIST='a.ts b.ts'; for f in $LIST; do cat $f; done", "Read a.ts and b.ts"],
      // A name only the shell knows gets a general label.
      ["T=$(dirname run.sh); rm -rf $T", "Deleted files"],
      ["T=$(dirname run.sh); rm -rf $T/out.log", "Deleted out.log"],
      ['for f in $(ls *.log); do rm "$f"; done', "Deleted files"],
      ["for f in {1..9}.log; do rm $f; done", "Deleted files"],
      ['rm "${files[@]}"', "Deleted files"],
      ["while read -r f; do cat $f; done", "Read a file"],
      ["for s in $(ls); do node scripts/run-$s.ts; done", "Ran a Node script"],
      ["for i in $(seq 3); do ffmpeg -i in$i.mp4; done", "Ran ffmpeg"],
      ["mkdir -p $OUT", "Created a folder"],
      ["touch $OUT", "Created a file"],
      ["git push origin $branch", "Pushed changes"],
      ["git switch $branch", "Switched to a branch"],
      ["git branch $branch", "Created a branch"],
      ['git commit -m "Fix $name"', "Committed changes"],
      ["gh pr view $n", "Looked up a pull request"],
      ["npm run $script", "Ran a script"],
      ["curl https://example.com/$page", "Fetched example.com"],
      ['"$BIN" --help', "Ran a command"],
      ['rg "sendMessage|$name" src', "Searched for sendMessage"],
      // One that changes on the way could name the wrong file.
      ["f=a.log; [ -f b.log ] && f=b.log; rm $f", "Deleted files"],
      ["i=0; for x in a b; do rm $i.log; i=$((i+1)); done", "Deleted files"],
      ["i=0; while ((i < 3)); do rm $i.log; ((i++)); done", "Deleted files"],
      ["F=other.log rm $F", "Deleted files"],
      ["f=a.log; printf -v f b.log; rm $f", "Deleted files"],
      ["rm cache$suffix.log; suffix=-old", "Deleted files"],
      ["i=7; for ((i=0; i<2; i++)); do rm $i.log; done", "Deleted files"],
      ["for f in a.log b.log; do echo $f; done; rm $f", "Deleted files"],
      ['f="$(printf report).log"; rm "$f"', "Deleted files"],
      ['cat "status-$?.txt"', "Read a file"],
      ["git reset --hard $sha", "Reset to a commit"],
      ["cp $from notes.md", "Copied files"],
      // Quotes and folders around the variable still leave a name to read.
      ['for f in a b; do rm "$f".log; done', "Deleted a.log and b.log"],
      ["for f in 'a b.log' 'a c.log'; do rm \"$f\"; done", "Deleted a b.log and 1 more"],
      ["$f = 'a.log'; Remove-Item \"C:\\logs\\$f\"", "Deleted a.log"],
      ["foreach ($f in @('a.log', 'b.log')) { Remove-Item $f }", "Deleted a.log and b.log"],
      ['git checkout "$dir/a.ts"', "Restored a.ts"],
      ['M="Fix the menu"; git commit -m "$M"', 'Committed "Fix the menu"'],
      ["sed -n '/^export/,$p' src/a.ts", "Read a.ts"],
      ["npm test 2>$null", "Ran tests"],
      // PowerShell copies and prints a string, and runs nothing.
      ["$tool = 'pytest'; $copy = $tool; Get-Content notes.md", "Read notes.md"],
      ["$tool = 'pytest'; $tool", "Ran a command"],
      // Single quotes keep a dollar sign as it is.
      ["cat 'src/_chat.$threadId.tsx'", "Read _chat.$threadId.tsx"],
    ] as const) {
      expect(analyzeShellCommand(command).phrase.past, command).toBe(past);
    }
    expect(analyzeShellCommand("for f in a b c; do rm $f; done").phrase.live).toBe(
      "Deleting a and 2 more",
    );
    expect(analyzeShellCommand("for b in x y; do git branch -D $b; done").phrase).toEqual({
      past: "Deleted branch x and y",
      live: "Deleting a branch",
    });
    const reads = [command("for f in a.ts b.ts; do cat $f; done")!, command("cat c.ts")!];
    expect(summarizeRoutineSteps(reads)).toBe("Read 3 files");
  });

  it("labels a wrapped command by what it runs, not by its settings", () => {
    for (const [command, past, checks] of [
      ["env CI=1 npm test", "Ran tests", ["test"]],
      ["env -u HOME -u CI FOO='a b' npm test", "Ran tests", ["test"]],
      ['env -u LC_ALL TMPDIR=$(cd "$TMPDIR" && pwd -P) vp test run', "Ran tests", ["test"]],
      ["env -i PATH=/usr/bin git status", "Checked git status", []],
      ["env FOO=1", "Checked the environment", []],
      ["for d in a b; do env X=$d vp lint; done", "Ran lint", ["lint"]],
      ["time CI=1 npm test", "Ran tests", ["test"]],
      ["nice -n 10 npm test", "Ran tests", ["test"]],
      ["sudo -u www rm a.log", "Deleted a.log", []],
      ["timeout -k 5 60 npm test", "Ran tests", ["test"]],
      ["timeout 60 env CI=1 npm test", "Ran tests", ["test"]],
      ["timeout 60 git branch -D old", "Deleted branch old", []],
      // These ask whether there is a tsc or a pnpm, and run neither.
      ["command -v tsc", "Checked the environment", []],
      ["command -v pnpm && cat notes.md", "Checked the environment and read notes.md", []],
      ["command ls", "Listed files", []],
    ] as const) {
      const analysis = analyzeShellCommand(command);
      expect(analysis.phrase.past, command).toBe(past);
      expect(analysis.checks, command).toEqual(checks);
    }
    expect(analyzeShellCommand("timeout 60 prettier --check .").formatWrites).toBe(false);
  });

  it("labels exec by the command it hands over to", () => {
    for (const [command, past, checks] of [
      ["exec npm test", "Ran tests", ["test"]],
      ["exec -a web node server.js", "Ran server.js", []],
      ["cd site && exec env -u HOME npx astro dev --port 4420", "Ran astro dev", []],
      ['exec "$@"', "Ran a command", []],
      // These only say where later output goes.
      ["exec > run.log 2>&1", "Checked the environment", []],
      ["exec 3>&1; git status", "Checked git status", []],
      ["exec {lock}>/tmp/lock; npm run build", "Ran build", ["build"]],
    ] as const) {
      const analysis = analyzeShellCommand(command);
      expect(analysis.phrase.past, command).toBe(past);
      expect(analysis.checks, command).toEqual(checks);
    }
  });

  it("labels a pipe into xargs by what xargs runs", () => {
    for (const [command, past, checks] of [
      ["lsof -ti :3000 | xargs kill -9 2>/dev/null", "Stopped a process", []],
      ["find . -name '*.log' | xargs rm -f 2>/dev/null", "Deleted files", []],
      ["xargs rm < list.txt", "Deleted files", []],
      ["xargs < list.txt rm", "Deleted files", []],
      ["xargs rm < <(find src -name a.ts)", "Deleted files", []],
      ["ls | sudo xargs -0n 1 rm", "Deleted files", []],
      ["for f in a b; do echo $f; done | xargs rm", "Deleted files", []],
      ["rg -l foo src | xargs sed -i '' 's/foo/bar/'", "Edited files", []],
      ["rg -l foo src | xargs sed --in-place=.bak 's/foo/bar/'", "Edited files", []],
      ["ls *.png | xargs -I{} cp {} out/", "Copied files", []],
      ["ls | xargs -J % mv % done/", "Moved files", []],
      ["git diff --name-only | xargs vp lint > lint.log 2>&1", "Ran lint", ["lint"]],
      ["printf '%s\\0' a.ts | xargs -0 -P 4 -n1 eslint", "Ran lint", ["lint"]],
      ["git ls-files | timeout 60 xargs vp test run | tail -5", "Ran tests", ["test"]],
      ["cat ids | xargs -P 5 -I{} sh -c 'rm logs/{}.log'", "Deleted files", []],
      ["rg -l a | xargs grep -l b | xargs rm", "Deleted files", []],
    ] as const) {
      const analysis = analyzeShellCommand(command);
      expect(analysis.phrase.past, command).toBe(past);
      expect(analysis.checks, command).toEqual(checks);
      expect(analysis.routine, command).toBe(false);
    }
  });

  it("knows a rerun of a check through another tail or into another log", () => {
    const key = commandCheckKey("npx vitest run a.test.ts 2>&1 | tail -80");
    for (const rerun of [
      "npx vitest run a.test.ts",
      "npx vitest run a.test.ts 2>&1 | tail -5",
      "npx vitest run a.test.ts > /tmp/2.log 2>&1; tail -5 /tmp/2.log",
      "cd web && npx vitest run a.test.ts | grep -E 'FAIL|Tests'",
    ]) {
      expect(commandCheckKey(rerun), rerun).toBe(key);
    }
    expect(commandCheckKey("npx vitest run b.test.ts 2>&1 | tail -80")).not.toBe(key);
    // The same first check, then a different one.
    expect(commandCheckKey("npx tsc; npx eslint a.ts | tail -2")).not.toBe(
      commandCheckKey("npx tsc; npx eslint b.ts | tail -2"),
    );
    // What is in quotes is what to run, not where its output goes.
    expect(commandCheckKey("npx vitest run -t 'a > b'")).not.toBe(
      commandCheckKey("npx vitest run -t 'a > c'"),
    );
    expect(commandCheckKey("git ls-files a | xargs eslint | tail -1")).not.toBe(
      commandCheckKey("git ls-files b | xargs eslint | tail -1"),
    );
  });

  it("tells two loops that feed the same xargs check apart", () => {
    const [unit, integration] = ["unit", "integration"].map((folder) =>
      commandCheckKey(`for f in ${folder}/*; do echo "$f"; done | xargs node --test`),
    );
    expect(unit).toContain("unit/*");
    expect(unit).not.toBe(integration);
  });

  it("does not hide the file env prints into", () => {
    expect(analyzeShellCommand("env > .env").phrase.past).toBe("Wrote output to a file");
    expect(analyzeShellCommand("env > .env").routine).toBe(false);
    expect(analyzeShellCommand("env 2>/dev/null").phrase.past).toBe("Checked the environment");
  });

  it("keeps a pipe into xargs a look when nothing in it changes anything", () => {
    for (const [command, past] of [
      ["find src | xargs grep -n useState", "Searched for useState"],
      ["find src -name '*.ts' | xargs cat", "Read files"],
      ["cat ids | xargs -I % gh run view %", "Checked a CI run"],
      // What `xargs` runs says less than what feeds it.
      ["rg -l foo | xargs head -5", "Searched for foo"],
      ["ls src | xargs stat -f %m", "Listed src"],
      ["ls src | xargs -n1 basename", "Listed src"],
      ["cat notes.md | xargs", "Read notes.md"],
      // Only text that mentions it.
      ["rg '| xargs rm' src", "Searched for rm"],
      ["echo 'ls | xargs rm'", "Checked the environment"],
      ["echo ls \\| xargs npm test", "Checked the environment"],
    ] as const) {
      const analysis = analyzeShellCommand(command);
      expect(analysis.phrase.past, command).toBe(past);
      expect(analysis.routine, command).toBe(true);
    }
  });

  it("never lets a variable turn a failed check into a passed one", () => {
    // The loop ends with the last one's exit code, whatever the first one did.
    expect(analyzeShellCommand("for s in test lint; do npm run $s; done")).toMatchObject({
      checks: [],
      phrase: { past: "Ran tests and lint" },
    });
    const failed = command('s=test:unit; npm run "$s"', { executionState: "failed" })!;
    const passed = command('s=test:integration; npm run "$s"')!;
    expect(summarizeStretch([failed, passed]).map((part) => [part.text, part.tone])).toEqual([
      ["Tests failed", "fail"],
      ["tests passed", "neutral"],
    ]);
  });

  describe("a failed check and a later one that passes", () => {
    const failsAfter = (
      first: string,
      later: string,
      overrides: Partial<WorkLogEntry> = {},
      firstOverrides: Partial<WorkLogEntry> = {},
    ) =>
      summarizeStretch([
        command(first, { executionState: "failed", ...firstOverrides })!,
        command(later, overrides)!,
      ]).some((part) => part.tone === "fail");

    it.each([
      ["npx vitest run src/a.test.ts", "npm test"],
      ["npx vitest run src/a.test.ts", "npx vitest run"],
      ["npx vitest run src/a.test.ts", "npx vitest run src/a.test.ts src/b.test.ts"],
      ["npx vitest run src/chat/a.test.ts", "npx vitest run src/chat"],
      ["npx vitest run src/chat/a.test.ts --bail 1", "npx vitest run a.test --reporter=dot"],
      ['npx vitest run a.test.ts -t "adds a user"', "npx vitest run a.test.ts 2>&1 | tail -5"],
      ["vp run '@app/web#test' a.test.ts", "vp run --cache '@app/web#test'"],
      ["npx eslint src/a.ts", "npm run lint"],
      ["npx tsc --noEmit --pretty false", "pnpm typecheck"],
      ["vp fmt --check", "vp fmt"],
      ["pytest tests/test_a.py::test_adds", "pytest tests"],
      ["go test ./pkg/a -run TestAdd", "go test ./..."],
      ["CI=1 npx vitest run a.test.ts", "npx vitest run"],
      ["cargo test -p api adds", "cargo test -p api"],
      ["npx vitest run a.test.ts", "npm test > test.log 2>&1; echo EXIT $?"],
      ["npx vitest run a.test.ts", "npm test > test.log 2>&1; code=$?; tail test.log; exit $code"],
      ["export PATH=/opt/bin:$PATH; npx vitest run a.test.ts", "npm test 2>/dev/null; date"],
      // The shell can still be in the folder of the first one.
      ["cd apps/web && npm test", "npm test"],
    ])("lets %s go once %s passes", (first, later) => {
      expect(failsAfter(first, later)).toBe(false);
    });

    it.each([
      // Fewer tests.
      ["npm test", "npx vitest run a.test.ts"],
      ["npx vitest run a.test.ts b.test.ts", "npx vitest run a.test.ts"],
      ["npx vitest run a.test.ts", 'npx vitest run a.test.ts -t "adds a user"'],
      ["go test ./pkg/a", "go test"],
      ["go test ./pkg/a", "go test ."],
      // Other tests.
      ["npx vitest run a.test.ts", "npx vitest run b.test.ts"],
      ["vp run '@app/web#test'", "vp run '@app/server#test'"],
      ["pnpm --filter web test", "pnpm --filter server test"],
      ["npx playwright test a.spec.ts", "npm test"],
      ["pytest app/tests/test_a.py", "pytest tests"],
      // Another way to run them.
      ["npx vitest run a.test.ts --config browser.config.ts", "npx vitest run"],
      ["E2E=1 npm test", "npm test"],
      ["env E2E=1 npm test", "npm test"],
      ["env -C apps/web npm test", "env -C apps/server npm test"],
      ["export E2E=1; npx vitest run a.test.ts", "npm test"],
      ["cargo test", "cargo test --no-run"],
      ["cargo test -p api-server", "cargo test -p api"],
      ["npx vitest run --config browser.config.ts", "npx vitest run --config config.ts"],
      ["pytest -m smoke", "pytest -k smoke"],
      ["npx eslint . --max-warnings 0", "npx eslint ."],
      ["npx vitest run --coverage", "npx vitest run"],
      // It checked nothing, or nobody can say how it ended.
      ["npx tsc --noEmit", "npx tsc -v"],
      ["npx vitest run a.test.ts", "true || npm test"],
      ["npx vitest run a.test.ts", "npm test > /dev/null 2>&1 || true"],
      ["npx vitest run a.test.ts", "npm test > test.log 2>&1; date"],
      ["npx vitest run a.test.ts", "npm test > test.log; date; code=$?; exit $code"],
      ["npx vitest run a.test.ts", "if npm test; then date; fi"],
      ["npx tsc -p tsconfig.node.json", "npx tsc"],
      // Another folder or kind of check.
      ["cd apps/web && npm test", "cd apps/server && npm test"],
      ["cd apps/web && npm test", "cd apps/server && npm test -- --bail"],
      ["npm run typecheck", "npm test"],
      // Only part of it ran again.
      ["npx vitest run a.test.ts && npx tsc", "npx vitest run"],
      // Nobody can say what it ran.
      ['npx vitest run "$FILE"', "npm test"],
      ["npx vitest run $(cat failing.txt)", "npx vitest run $(cat other.txt)"],
      ["for f in a b; do npx vitest run $f; done", "npm test"],
      ["npx vitest run a.test.ts", "npx vitest run $(git diff --name-only)"],
      ["npx vitest run a.test.ts", 'npx vitest run -t "$(cat name.txt)"'],
      ["npx vitest run a.test.ts", "for f in a b; do npx vitest run $f; done"],
      ["npx vitest run a.test.ts", "git diff --name-only | xargs npx vitest run"],
    ])("keeps %s after %s passes", (first, later) => {
      expect(failsAfter(first, later)).toBe(true);
    });

    it("needs the later one to finish well in the same folder", () => {
      const first = "npx vitest run a.test.ts";

      expect(failsAfter(first, "npm test", { executionState: "running" })).toBe(true);
      expect(failsAfter(first, "npm test", { executionState: "failed" })).toBe(true);
      expect(
        failsAfter(first, "npm test | tail -5", { outputPreview: "Tests  1 failed (3)" }),
      ).toBe(true);
      expect(
        failsAfter(first, "npm test", { commandCwd: "/repo/b" }, { commandCwd: "/repo/a" }),
      ).toBe(true);
      expect(failsAfter(first, first, { commandCwd: "/repo/b" }, { commandCwd: "/repo/a" })).toBe(
        true,
      );
      expect(
        failsAfter(first, "npm test", { commandCwd: "/repo/a" }, { commandCwd: "/repo/a" }),
      ).toBe(false);
    });

    it("waits for the result of a run that did not end", () => {
      const failed = command("npm test", { executionState: "failed" })!;
      const unfinished = command("npm test", { unfinished: "running" })!;
      const texts = (...steps: ReadonlyArray<ActivityStep>) =>
        summarizeStretch(steps).map((part) => [part.text, part.tone]);

      expect(texts(failed, unfinished)).toEqual([
        ["Tests failed", "fail"],
        ["started tests", "neutral"],
      ]);
      expect(
        texts(command("npx vitest run a.test.ts", { executionState: "failed" })!, unfinished),
      ).toEqual([
        ["Tests failed", "fail"],
        ["started tests", "neutral"],
      ]);
      // A rerun that ended says it all.
      expect(texts(failed, unfinished, command("npm test")!)).toEqual([
        ["Tests passed", "neutral"],
      ]);
      expect(texts(unfinished, command("npx vitest run", { unfinished: "running" })!)).toEqual([
        ["Started tests", "neutral"],
      ]);
      // One that failed before it was left alone did fail.
      expect(
        texts(
          command("npm test", { unfinished: "running", outputPreview: "Tests  1 failed (3)" })!,
        ),
      ).toEqual([["1 of 3 tests failed", "fail"]]);
    });

    it("keeps what failed before when a rerun did not get that far", () => {
      const both = "npm test && npm run lint";
      const failed = command(both, { executionState: "failed" })!;
      const partial = command(both, {
        unfinished: "running",
        outputPreview: "Tests  1 failed | 2 passed (3)",
      })!;
      const tones = (...steps: ReadonlyArray<ActivityStep>) =>
        summarizeStretch(steps)
          .map((part) => part.tone)
          .toSorted();

      expect(tones(failed, partial, command("npm test")!)).toEqual(["fail", "neutral"]);
      expect(tones(failed, partial, command("npm test")!, command("npm run lint")!)).toEqual([
        "neutral",
      ]);
      expect(tones(failed, partial, command(both)!)).toEqual(["neutral"]);
    });

    it("names a run that goes on beside one that was stopped", () => {
      const parts = summarizeStretch([
        command("npm test", { unfinished: "running" })!,
        command("npm test", { unfinished: "stopped" })!,
      ]);

      expect(parts.map((part) => part.text)).toEqual(["Started tests", "stopped tests"]);
    });

    it("stays quick with many runs without a result", () => {
      const steps = Array.from({ length: 2_000 }, (_, index) =>
        command(`npx vitest run src/a${index}.test.ts`, { unfinished: "running" })!,
      );

      const start = performance.now();
      expect(summarizeStretch(steps)).toHaveLength(1);
      expect(performance.now() - start).toBeLessThan(500);
    });

    it("does not count an earlier pass", () => {
      const parts = summarizeStretch([
        command("npm test")!,
        command("npx vitest run a.test.ts", { executionState: "failed" })!,
      ]);

      expect(parts.map((part) => part.tone).toSorted()).toEqual(["fail", "neutral"]);
    });

    it("takes several runs to settle a command with several checks", () => {
      const both = command("npx vitest run a.test.ts && npx tsc", { executionState: "failed" })!;
      const parts = summarizeStretch([both, command("npm test")!, command("npm run typecheck")!]);

      expect(parts.map((part) => [part.text, part.tone])).toEqual([
        ["Tests and typecheck passed", "neutral"],
      ]);
    });
  });

  it("does not say how a check without a result ended", () => {
    const label = (text: string, unfinished: "running" | "stopped") => {
      const step = command(text, { unfinished })!;
      return [step.label, step.tone, step.icon];
    };

    expect(label("npm test", "running")).toEqual(["Started tests", "neutral", "command"]);
    expect(label("npm test", "stopped")).toEqual(["Stopped tests", "neutral", "command"]);
    expect(label("npm run build && npx tsc", "running")[0]).toBe("Started the build and typecheck");
    expect(label("vp fmt", "running")[0]).toBe("Started formatting");
    // Its output stays the notice after its result has come.
    const outputPreview = "Command running in background with ID: b1.";
    expect(command("npm test", { outputPreview })!.label).toBe("Tests passed");
    expect(command("npm test | tail", { outputPreview })!.label).toBe("Ran tests");
    // Only checks have a result to wait for.
    expect(label("node deploy.mjs", "running")[0]).toBe(command("node deploy.mjs")!.label);
  });

  it("does not count a retry without a result as one that worked", () => {
    const failed = command("node deploy.mjs", { executionState: "failed" })!;
    const texts = summarizeStretch([
      failed,
      command("node deploy.mjs", { unfinished: "running" })!,
    ]);

    expect(texts.some((part) => part.tone === "fail")).toBe(true);
    expect(texts.some((part) => part.text.includes("succeeded"))).toBe(false);
  });

  it("finds the checks inside a loop or a group", () => {
    for (const [command, checks] of [
      ["for i in 1 2 3; do vp test run; done", ["test"]],
      ["(cd apps/web && vp run typecheck) > types.log 2>&1", ["typecheck"]],
      ["((cd a && vp run typecheck) && (cd b && vp lint)) 2>&1 | tail", ["typecheck", "lint"]],
      [
        "(vp lint > lint.log 2>&1; echo $? >> sum) & (vp test run > test.log) & wait",
        ["lint", "test"],
      ],
      ["test -d node_modules || npm run ci", ["check"]],
      ["(cd app && pytest)", ["test"]],
      ["(pytest) & (tsc) & wait", ["test", "typecheck"]],
      ["if (npm test) { Get-Content log.txt }", ["test"]],
      ["cd C:\\\nnpm test", ["test"]],
      ["echo foo \\& npm test", []],
      ["echo foo ^& npm test", []],
      ["yarn ci", ["check"]],
      [
        'case "$1" in lint) vp lint ;; a | b) (cd app && pytest) ;; esac; tsc',
        ["lint", "test", "typecheck"],
      ],
    ] as const) {
      expect(analyzeShellCommand(command).checks, command).toEqual(checks);
    }
    // The brackets are not part of the check, so a rerun without them matches.
    expect(analyzeShellCommand("(vp lint)").checkStatement).toBe("vp lint");
    expect(analyzeShellCommand("npm --silent ci").phrase.past).toBe("Installed dependencies");
  });

  it("stays quick on long commands that never close what they open", () => {
    const start = performance.now();
    for (const text of [
      "(",
      "(( ",
      'a="$(x)" ',
      "function f    ",
      "case x in ",
      "a & ",
      'a="$b',
      "for a in b c; do cat $a; ",
    ]) {
      analyzeShellCommand(text.repeat(2_000));
    }
    // Variables made of each other would grow a thousandfold each time.
    const grows = (to: string, from: string) => `; ${to}=${`$${from}`.repeat(1_000)}`;
    const nested = `a=x${grows("b", "a")}${grows("c", "b")}${grows("d", "c")}; cat notes.md $d`;
    expect(analyzeShellCommand(nested).phrase.past).toBe("Read notes.md");
    expect(performance.now() - start).toBeLessThan(2_000);
  });

  it("tells a GitHub GraphQL read from a change", () => {
    const read = `{repository(owner:"o",name:"r"){pullRequest(number:12){state}}}`;
    for (const [command, past, routine] of [
      [`gh api graphql -f query='${read}'`, "Called the GitHub API", true],
      [`r=$(gh api graphql -f query='query${read}' --jq .data)`, "Called the GitHub API", true],
      [
        `gh api graphql -F n=12 -f query='\n  query {\n    viewer { login }\n  }'`,
        "Called the GitHub API",
        true,
      ],
      [
        `gh api graphql -f query='fragment A on User { id } mutation { b { c } }'`,
        "Changed something through the GitHub API",
        false,
      ],
      [
        `gh api graphql -f query='mutation { enqueuePullRequest(input: {}) { clientMutationId } }'`,
        "Changed something through the GitHub API",
        false,
      ],
      // The query is out of sight, so the row claims neither.
      ['gh api graphql -f query="$q"', "Called the GitHub API", false],
      ["gh api repos/o/r/issues -f title=Bug", "Changed something through the GitHub API", false],
    ] as const) {
      expect(analyzeShellCommand(command)).toMatchObject({ routine, phrase: { past } });
    }
  });

  it("says a command writes a file when it prints into one", () => {
    const analysis = analyzeShellCommand(
      `sleep 6; n=$(wc -l < codex-log.txt 2>/dev/null || echo 0); printf '%s\\n' "$((n + 1))" >> codex-log.txt`,
    );
    expect(analysis.phrase).toEqual({ past: "Wrote codex-log.txt", live: "Writing codex-log.txt" });
    expect(analysis.routine).toBe(false);

    for (const [command, past] of [
      [`printf 'done\\n' > "codex-log.txt"`, "Wrote codex-log.txt"],
      ['echo done > "$OUT/codex log/run.txt"', "Wrote run.txt"],
      ["echo done > $OUT", "Wrote a file"],
      [`printf 'exit=%s\\n' "$?" >> audit.log`, "Wrote audit.log"],
      ["dirname src/app.ts > directory.txt; cat notes.md", "Wrote directory.txt"],
      // Keeping another command's exit status is not what the command is for.
      ["echo $? > lint.status; tail -5 lint.log", "Read lint.log"],
    ] as const) {
      expect(analyzeShellCommand(command).phrase.past).toBe(past);
    }
    expect(analyzeShellCommand('echo "no file" >&2; cat notes.md').routine).toBe(true);
    expect(analyzeShellCommand('cat notes.md > "/dev/null"').routine).toBe(true);
  });
});

describe("agent labels", () => {
  it("turns the lead verb when nothing else in the label needs it", () => {
    expect(describeAgentLabel("Rerun the shot with the Pull request tab")).toEqual({
      past: "Reran the shot with the Pull request tab",
      live: "Rerunning the shot with the Pull request tab",
    });
    expect(describeAgentLabel("Confirm #279 merged and none remain open").past).toBe(
      "Confirmed #279 merged and none remain open",
    );
  });

  it("keeps labels that join a second verb exactly as written", () => {
    for (const label of [
      "Push the branch and open the pull request",
      "Verify the branch, update the PR description, check auto-merge",
      "Read s3-manager client setup; check upload headers",
      "Update the memory index and return the checkout to main",
    ]) {
      expect(describeAgentLabel(label)).toEqual({ past: label, live: label });
    }
  });
});

describe("other steps", () => {
  it("words reads, searches and edits the way a person would", () => {
    const read = activityStepFromWorkLogEntry(
      entry({
        itemType: "dynamic_tool_call",
        toolTitle: "Read file",
        detail: "C:/repo/apps/web/src/ChatWebLink.tsx",
      }),
    );
    const search = activityStepFromWorkLogEntry(
      entry({
        itemType: "dynamic_tool_call",
        toolTitle: "Search",
        detail:
          "export function resolveThreadPullRequest|export interface ThreadPullRequest in apps/web/src",
      }),
    );
    const edit = activityStepFromWorkLogEntry(
      entry({
        itemType: "file_change",
        changedFiles: ["apps/server/src/Watcher.ts"],
        changedFileStats: [{ path: "apps/server/src/Watcher.ts", additions: 31, deletions: 8 }],
      }),
    );

    expect(read).toMatchObject({
      routine: true,
      label: "Read ChatWebLink.tsx",
      liveLabel: "Reading ChatWebLink.tsx",
    });
    expect(search).toMatchObject({
      routine: true,
      label: "Searched for resolveThreadPullRequest and 1 more",
    });
    expect(edit).toMatchObject({
      routine: false,
      label: "Edited Watcher.ts",
      diff: { additions: 31, deletions: 8 },
    });
  });

  it("keeps an edit that did not apply out of the reader's way", () => {
    const step = activityStepFromWorkLogEntry(
      entry({ itemType: "file_change", executionState: "failed", changedFiles: ["src/a.ts"] }),
    );

    expect(step).toMatchObject({ routine: true, label: "Couldn't edit a.ts", tallies: [] });
  });

  it("says the agent asked you to run a command, from Codex and Claude alike", () => {
    const step = (detail: string) =>
      activityStepFromWorkLogEntry(
        entry({ itemType: "mcp_tool_call", executionState: "completed", detail }),
      );
    for (const detail of [
      "threadlines_commands.ask_user_to_run: command=pnpm install",
      "threadlines_commands · ask_user_to_run: command=pnpm install",
    ]) {
      expect(step(detail), detail).toMatchObject({ label: "Asked you to run a command" });
    }
  });

  it("words room tools by what the agent does in the room, from every provider", () => {
    const room = (detail: string, overrides: Partial<WorkLogEntry> = {}) =>
      activityStepFromWorkLogEntry(
        entry({ itemType: "mcp_tool_call", executionState: "running", detail, ...overrides }),
      );

    expect(
      room("threadlines_room · room_review", {
        executionState: "completed",
        toolResult: JSON.stringify({
          reviews: [
            { outcome: "continuing", agent: { name: "Fable" } },
            { outcome: "refused", agent: { name: "Gemini" }, detail: "Sign in first." },
          ],
        }),
      }),
    ).toMatchObject({ label: "Gemini couldn't review", tone: "warning", note: "Sign in first." });
    // Claude names the call `server · tool: args`.
    expect(room("threadlines_room · room_review: agent=GPT-6-Astra 2")).toMatchObject({
      routine: false,
      label: "Asked GPT-6-Astra 2 for a review",
      liveLabel: "Asking GPT-6-Astra 2 for a review",
    });
    // Codex names it `server.tool: args`.
    expect(
      room("threadlines_room.room_ask: agent=GPT-6.1-Sol text=Is the retry safe?"),
    ).toMatchObject({ label: "Asked GPT-6.1-Sol", liveLabel: "Asking GPT-6.1-Sol" });
    // Without arguments, the agent goes unnamed rather than showing the id.
    expect(room("threadlines_room.room_diff")).toMatchObject({
      routine: true,
      liveLabel: "Checking the changes",
    });
    // Its code search reads as one, and `?.` in it is no file pattern.
    for (const [search, liveLabel] of [
      ["room_diff: view=grep search=makeRoomGit path=apps/server", "Searching for makeRoomGit"],
      ['room_diff {"search":"user?.name","view":"grep"}', "Searching for name"],
    ] as const) {
      expect(room(`threadlines_room · ${search}`), search).toMatchObject({
        routine: true,
        tallies: [{ tally: "search" }],
        liveLabel,
      });
    }
    expect(room("threadlines_room.app_guide: query=link my pc")).toMatchObject({
      routine: true,
      label: "Looked it up in the Threadlines guide",
    });
    for (const action of ["archive", "unarchive", "delete"]) {
      expect(room(`threadlines_room.thread_request_action: action=${action}`)).toMatchObject({
        routine: false,
        label: "Requested a thread action",
      });
    }
    expect(room("threadlines_room · thread_archived")).toMatchObject({
      routine: true,
      label: "Checked archived threads",
    });
    expect(room("threadlines_room.settings_change: place=appearance.theme")).toMatchObject({
      routine: false,
      label: "Asked to change settings",
      liveLabel: "Asking to change settings",
    });
    expect(
      activityStepFromWorkLogEntry(
        entry({
          itemType: "mcp_tool_call",
          executionState: "running",
          toolTitle: "mcp__threadlines_room__room_hand_off",
        }),
      ),
    ).toMatchObject({ label: "Handed off to another agent" });
    expect(
      activityStepFromTranscriptTool({
        id: "1",
        name: "mcp__threadlines_room__room_history",
        summary: "",
      }),
    ).toMatchObject({ routine: true, label: "Read the room's earlier messages" });
    // Codex transcripts preview the arguments as JSON.
    expect(
      activityStepFromTranscriptTool({
        id: "2",
        name: "threadlines_room.room_review",
        summary: '{"agent":"GPT-6-Astra 2","request":"Check agent=Claude"}',
      }),
    ).toMatchObject({ label: "Asked GPT-6-Astra 2 for a review" });
    // Cursor titles the call `server-tool: tool`, as a dynamic tool call.
    expect(
      activityStepFromWorkLogEntry(
        entry({
          itemType: "dynamic_tool_call",
          tone: "tool",
          executionState: "running",
          toolTitle: "threadlines_room-room_ask: room_ask",
        }),
      ),
    ).toMatchObject({ routine: false, liveLabel: "Asking another agent" });
    // An agent's reported step and an approval request carry only the id.
    expect(plainAgentStep("Using mcp__threadlines_room__room_review")).toBe(
      "Asking another agent for a review",
    );
    // Free text that merely looks dotted is not a call.
    expect(room("package.json")).toMatchObject({ label: "Used a tool" });
  });

  it("shows what a running MCP call last said, and drops it once the call ends", () => {
    const row = (n: number, kind: string, payload: Record<string, unknown>) => ({
      id: EventId.make(`scan-${n}`),
      createdAt: "2026-12-23T00:00:00.000Z",
      kind,
      summary: "MCP tool call",
      tone: "tool" as const,
      payload: { itemType: "mcp_tool_call", toolCallId: "call-scan", ...payload },
      turnId: TurnId.make("turn-scan"),
      sequence: n,
    });
    const item = { server: "scanner", tool: "scan", arguments: { path: "/srv" } };
    const started = row(1, "tool.started", { status: "inProgress", data: { item } });
    const progress = (n: number, detail: string) =>
      row(n, "tool.progress", { status: "inProgress", detail });
    const step = (...rows: ReadonlyArray<ReturnType<typeof row>>) => {
      const entries = deriveWorkLogEntries(rows);
      expect(entries).toHaveLength(1);
      return activityStepFromWorkLogEntry(entries[0]!)!;
    };

    const quiet = step(started);
    expect(step(started, progress(2, "Scanning 3 of 10")).liveLabel).toBe(
      `${quiet.liveLabel} · Scanning 3 of 10`,
    );
    // A later update of the same call says nothing about progress.
    expect(
      step(
        started,
        progress(2, "Scanning 3 of 10"),
        row(3, "tool.updated", { status: "inProgress", detail: "scan", data: { item } }),
      ).liveLabel,
    ).toBe(`${quiet.liveLabel} · Scanning 3 of 10`);
    // Codex's filler for a tool that gave no words, and a Claude tick's task id.
    expect(step(started, progress(2, "Working")).liveLabel).toBe(quiet.liveLabel);
    expect(step(started, progress(2, "task:a46aeb71")).liveLabel).toBe(quiet.liveLabel);
    const done = step(
      started,
      progress(2, "Scanning 3 of 10"),
      row(3, "tool.completed", { status: "completed", data: { item } }),
    );
    expect(done.running).toBe(false);
    expect(done.liveLabel).toBe(quiet.liveLabel);
  });

  it("words Claude's own tools by what they did, in the chat and in an agent's transcript", () => {
    const step = (
      itemType: "dynamic_tool_call" | "mcp_tool_call",
      toolTitle: string,
      detail: string,
    ) => activityStepFromWorkLogEntry(entry({ itemType, toolTitle, detail }));
    expect(step("dynamic_tool_call", "Tool call", "TaskStop: task_id=b75iow87o")).toMatchObject({
      routine: true,
      label: "Stopped a background task",
    });
    // Messaging an agent stays in view.
    expect(
      step("dynamic_tool_call", "Tool call", 'SendMessage: {"to":"a12bbf4fee5d91d9c"}'),
    ).toMatchObject({ routine: false, label: "Sent a message to an agent" });
    expect(step("dynamic_tool_call", "Tasks", "Task list")).toMatchObject({
      label: "Looked at the task list",
    });
    // Claude classes its resource tools as MCP calls.
    expect(step("mcp_tool_call", "MCP tool call", "ListMcpResourcesTool")).toMatchObject({
      label: "Listed what its tool servers offer",
    });
    expect(
      activityStepFromTranscriptTool({ id: "t1", name: "Monitor", summary: "" }),
    ).toMatchObject({ label: "Started watching a command's output" });
    // A tool nobody worded yet still says which it was, without raw casing.
    expect(step("dynamic_tool_call", "Tool call", "SomethingNew: a=1")).toMatchObject({
      label: "Used something new",
    });
    expect(step("dynamic_tool_call", "Tool call", "Playwright: a=1")).toMatchObject({
      label: "Used Playwright",
    });
  });

  it("unwraps Antigravity MCP calls and compact tool_call dispatchers", () => {
    const [reviewEntry] = deriveWorkLogEntries([
      {
        id: "ag-review" as never,
        createdAt: "2026-10-04T00:00:00.000Z",
        kind: "tool.started",
        summary: "tool_call",
        tone: "tool",
        turnId: null,
        payload: {
          itemType: "mcp_tool_call",
          toolCallId: "call-1",
          status: "inProgress",
          title: "tool_call",
          detail:
            'MCP tool threadlines_room · tool_call {"tool":"room_review","arguments":{"agent":"GPT-6.2-Astra"}}',
          data: {
            server: "threadlines_room",
            tool: "tool_call",
            arguments: { tool: "room_review", arguments: { agent: "GPT-6.2-Astra" } },
          },
        },
      },
    ]);

    expect(threadlinesRoomToolOf(reviewEntry!)).toBe("room_review");
    expect(activityStepFromWorkLogEntry(reviewEntry!)).toMatchObject({
      routine: false,
      label: "Asked GPT-6.2-Astra for a review",
      liveLabel: "Asking GPT-6.2-Astra for a review",
    });

    // Older persisted entries without structured mcpCall still parse and unwrap.
    const legacyEntry = entry({
      itemType: "mcp_tool_call",
      executionState: "running",
      toolTitle: "tool_call",
      detail:
        'MCP tool threadlines_room · tool_call {"tool":"schedule_create","arguments":{"name":"Check CI"}}',
    });
    expect(threadlinesRoomToolOf(legacyEntry)).toBe("schedule_create");
    expect(activityStepFromWorkLogEntry(legacyEntry)).toMatchObject({
      routine: false,
      liveLabel: "Scheduling a task",
    });

    // Pages compact dispatchers unwrap cleanly and never falsely say "Previewing a page".
    const themeEntry = entry({
      itemType: "mcp_tool_call",
      executionState: "running",
      toolTitle: "tool_call",
      detail: 'MCP tool threadlines_pages · tool_call {"tool":"show_theme","arguments":{}}',
    });
    expect(activityStepFromWorkLogEntry(themeEntry)).toMatchObject({
      routine: false,
      liveLabel: "Offering a theme",
    });

    const pagesHelp = entry({
      itemType: "mcp_tool_call",
      executionState: "running",
      detail: 'MCP tool threadlines_pages · tool_help {"tool":"preview_theme"}',
    });
    expect(activityStepFromWorkLogEntry(pagesHelp)).toMatchObject({
      routine: true,
      tallies: [],
      label: "Looked up tools",
      liveLabel: "Looking up tools",
    });

    // Antigravity MCP calls without arguments strip the "MCP tool " prefix.
    expect(
      activityStepFromWorkLogEntry(
        entry({
          itemType: "mcp_tool_call",
          executionState: "running",
          detail: "MCP tool threadlines_room · room_agents",
        }),
      ),
    ).toMatchObject({
      routine: true,
      liveLabel: "Checking who's in the room",
    });

    // Approval headings unwrap compact dispatchers and bare Antigravity tool names.
    expect(
      mcpCallLiveLabel(
        "tool_call",
        'MCP tool threadlines_room · tool_call {"tool":"room_review","arguments":{"agent":"GPT-6.2-Astra"}}',
      ),
    ).toBe("Asking GPT-6.2-Astra for a review");
    expect(
      mcpCallLiveLabel(
        "mcp__threadlines_room__room_review",
        'MCP tool threadlines_room · tool_call {"tool":"room_review","arguments":{"agent":"GPT-6.2-Astra"}}',
      ),
    ).toBe("Asking GPT-6.2-Astra for a review");
    expect(mcpCallLiveLabel("device_open", "MCP tool threadlines_device · device_open {}")).toBe(
      "Opening a simulator",
    );
    // Arbitrary non-MCP tool details containing a middle dot never hijack an approval heading.
    expect(mcpCallLiveLabel("Bash", "echo 'foo · bar'")).toBeNull();
    expect(mcpCallLiveLabel("custom_tool", "foo · bar")).toBeNull();
    // Non-MCP command entries never route as room tools even if their text mentions one.
    expect(
      threadlinesRoomToolOf(
        entry({
          itemType: "command_execution",
          detail: "echo 'threadlines_room · room_review'",
        }),
      ),
    ).toBeNull();
    // Compact tool_call with no arguments omits the wrapper JSON from expanded detail.
    expect(
      activityStepFromWorkLogEntry(
        entry({
          itemType: "mcp_tool_call",
          executionState: "completed",
          mcpCall: {
            server: "threadlines_room",
            tool: "tool_call",
            arguments: { tool: "room_agents" },
          },
        }),
      ),
    ).toMatchObject({
      label: "Checked who's in the room",
      detail: { call: "threadlines_room · room_agents" },
    });
  });

  it.each([
    ["computer_apps", "Checked open apps", "Checking open apps"],
    ["computer_snapshot", "Read an app window", "Reading an app window"],
    ["computer_screenshot", "Took a window screenshot", "Taking a window screenshot"],
    ["computer_click", "Clicked in an app", "Clicking in an app"],
    ["computer_type", "Typed in an app", "Typing in an app"],
    ["computer_press", "Pressed a key in an app", "Pressing a key in an app"],
    ["computer_drag", "Dragged in an app", "Dragging in an app"],
    ["computer_scroll", "Scrolled an app window", "Scrolling an app window"],
    ["computer_app", "Controlled an app", "Controlling an app"],
  ])("describes %s without guessing the computer's OS", (tool, label, liveLabel) => {
    expect(
      activityStepFromWorkLogEntry(
        entry({
          itemType: "mcp_tool_call",
          executionState: "running",
          mcpCall: { server: "threadlines_computer", tool },
        }),
      ),
    ).toMatchObject({ label, liveLabel });
  });

  it("names a launch without guessing the OS", () => {
    expect(
      activityStepFromWorkLogEntry(
        entry({
          itemType: "mcp_tool_call",
          executionState: "running",
          mcpCall: {
            server: "threadlines_computer",
            tool: "computer_app",
            arguments: { action: "launch", launchId: "opaque" },
          },
        }),
      ),
    ).toMatchObject({ label: "Launched an app", liveLabel: "Launching an app" });
  });

  it("words every Threadlines MCP tool in plain English", () => {
    for (const [server, tools] of Object.entries(THREADLINES_MCP_TOOL_INVENTORY)) {
      for (const tool of tools) {
        const step = activityStepFromWorkLogEntry(
          entry({
            itemType: "mcp_tool_call",
            executionState: "running",
            mcpCall: { server, tool },
            detail: `${server} · ${tool}`,
          }),
        );
        expect(step, `${server}.${tool}`).not.toBeNull();
        expect(step!.liveLabel, `${server}.${tool}`).not.toMatch(/^Us(?:ed|ing) Threadlines/iu);
        expect(step!.liveLabel, `${server}.${tool}`).not.toContain("_");
        expect(step!.label, `${server}.${tool}`).not.toMatch(/^Us(?:ed|ing) Threadlines/iu);
        expect(step!.label, `${server}.${tool}`).not.toContain("_");
      }
    }

    // Specific newer tools get tailored phrases.
    expect(
      activityStepFromWorkLogEntry(
        entry({
          itemType: "mcp_tool_call",
          executionState: "running",
          mcpCall: { server: "threadlines_device", tool: "device_open" },
        }),
      ),
    ).toMatchObject({
      routine: false,
      label: "Opened a simulator",
      liveLabel: "Opening a simulator",
    });
    expect(
      activityStepFromWorkLogEntry(
        entry({
          itemType: "mcp_tool_call",
          executionState: "running",
          mcpCall: { server: "threadlines_room", tool: "secret_request" },
        }),
      ),
    ).toMatchObject({ routine: false, label: "Asked for a key", liveLabel: "Asking for a key" });
    expect(
      activityStepFromWorkLogEntry(
        entry({
          itemType: "mcp_tool_call",
          executionState: "running",
          mcpCall: { server: "threadlines_room", tool: "project_note_write" },
        }),
      ),
    ).toMatchObject({
      routine: false,
      icon: "tool",
      label: "Saved a project note",
      liveLabel: "Saving a project note",
    });
    expect(
      activityStepFromWorkLogEntry(
        entry({
          itemType: "mcp_tool_call",
          executionState: "running",
          mcpCall: { server: "threadlines_room", tool: "thread_move" },
        }),
      ),
    ).toMatchObject({ routine: false, label: "Moved the thread", liveLabel: "Moving the thread" });
    expect(
      activityStepFromWorkLogEntry(
        entry({
          itemType: "mcp_tool_call",
          executionState: "running",
          mcpCall: { server: "threadlines_room", tool: "alert_assistants" },
        }),
      ),
    ).toMatchObject({
      routine: true,
      label: "Alerted your assistants",
      liveLabel: "Alerting your assistants",
    });
  });

  it("extracts browser_navigate URLs from JSON arguments as well as key=value previews", () => {
    expect(
      activityStepFromWorkLogEntry(
        entry({
          itemType: "mcp_tool_call",
          executionState: "running",
          detail: 'threadlines_browser · browser_navigate: {"url":"https://example.com/docs"}',
        }),
      ),
    ).toMatchObject({
      label: "Opened example.com/docs",
      liveLabel: "Opening example.com/docs",
    });
  });

  it("conjugates provider tool titles, swarm actions, and raw identifiers cleanly", () => {
    const dyn = (toolTitle: string, detail?: string) =>
      activityStepFromWorkLogEntry(
        entry({
          itemType: "dynamic_tool_call",
          executionState: "running",
          toolTitle,
          ...(detail !== undefined ? { detail } : {}),
        }),
      );

    expect(dyn("Update todos")).toMatchObject({
      label: "Updated the plan",
      liveLabel: "Updating the plan",
    });
    expect(dyn("List files", "apps/web")).toMatchObject({
      label: "Listed web",
      liveLabel: "Listing web",
    });
    expect(dyn("Find files", "*.tsx")).toMatchObject({
      label: "Found files matching *.tsx",
      liveLabel: "Finding files matching *.tsx",
    });
    expect(dyn("Read lints", "src/a.ts")).toMatchObject({
      label: "Checked lint errors",
      liveLabel: "Checking lint errors",
    });
    expect(dyn("Workflow")).toMatchObject({
      routine: false,
      label: "Ran a workflow",
      liveLabel: "Running a workflow",
    });
    expect(dyn("Script")).toMatchObject({
      routine: false,
      label: "Ran a script",
      liveLabel: "Running a script",
    });
    expect(dyn("Add swarm worker @reviewer")).toMatchObject({
      label: "Added swarm worker @reviewer",
      liveLabel: "Adding swarm worker @reviewer",
    });
    expect(dyn("Check swarm status")).toMatchObject({
      label: "Checked swarm status",
      liveLabel: "Checking swarm status",
    });
    expect(dyn("Post to swarm board")).toMatchObject({
      label: "Posted to swarm board",
      liveLabel: "Posting to swarm board",
    });
    expect(dyn("Wait for swarm board")).toMatchObject({
      label: "Waited for swarm board",
      liveLabel: "Waiting for swarm board",
    });
    expect(dyn("tool_call")).toMatchObject({
      label: "Used a tool",
      liveLabel: "Using a tool",
    });
    expect(dyn("manage_task")).toMatchObject({
      label: "Managed task",
      liveLabel: "Managing task",
    });
  });

  it("formats third-party MCP tools with brand casing, prefix stripping, and verb conjugation", () => {
    const mcp = (detail: string) =>
      activityStepFromWorkLogEntry(
        entry({ itemType: "mcp_tool_call", executionState: "running", detail }),
      );

    expect(mcp("github · github_list_issues: state=open")).toMatchObject({
      routine: true,
      label: "Listed issues in GitHub",
      liveLabel: "Listing issues in GitHub",
    });
    expect(mcp("supabase-staging · execute_sql: query=select 1")).toMatchObject({
      routine: false,
      label: "Executed SQL in Supabase staging",
      liveLabel: "Executing SQL in Supabase staging",
    });
    expect(mcp("postgres · query")).toMatchObject({
      routine: true,
      label: "Used Postgres: query",
      liveLabel: "Using Postgres: query",
    });
  });

  it("says an agent set a check-back when Claude schedules itself", () => {
    const steps = deriveWorkLogEntries(
      [
        {
          kind: "tool.started",
          summary: "Tool call",
          tone: "tool" as const,
          payload: {
            itemType: "dynamic_tool_call",
            toolCallId: "toolu_1",
            status: "inProgress",
            title: "Tool call",
            detail: "ScheduleWakeup",
            data: { toolName: "ScheduleWakeup", input: {} },
          },
        },
        {
          kind: "tool.completed",
          summary: "Tool call",
          tone: "tool" as const,
          payload: {
            itemType: "dynamic_tool_call",
            toolCallId: "toolu_1",
            status: "completed",
            title: "Tool call",
            detail: "ScheduleWakeup: prompt=Check CI",
            data: {
              toolName: "ScheduleWakeup",
              input: { delaySeconds: 900, reason: "Waiting for CI", prompt: "Check CI" },
            },
          },
        },
      ].map((activity, index) => ({
        ...activity,
        id: EventId.make(`activity-${index}`),
        createdAt: `2026-09-24T02:50:0${index}.000Z`,
        turnId: TurnId.make("turn-1"),
      })),
      undefined,
    ).map((workEntry) => activityStepFromWorkLogEntry(workEntry));
    expect(steps).toMatchObject([{ routine: false, icon: "clock", label: "Set a check-back" }]);
  });

  it("names the agent a room tool call gave by its id the way the room does", () => {
    const sol = "3b978ce5-f00c-44e6-9bda-6caee5545ba2";
    const gone = "6f1d2a0c-58b7-4c0e-9a51-0d5c3a9b7e44";
    const roomAgentNames = new Map([
      ["primary", "Opus 5.5"],
      // Left the room since.
      [gone, "GPT-6.1-Sol"],
      [sol, "GPT-6.1-Sol 2 (Reviewer)"],
    ]);
    const review = (agent: string, names: typeof roomAgentNames | null = roomAgentNames) =>
      activityStepFromWorkLogEntry(
        entry({
          itemType: "mcp_tool_call",
          executionState: "running",
          detail: `threadlines_room · room_review: agent=${agent} request=Check the stop bypass`,
        }),
        { roomAgentNames: names },
      )?.liveLabel;

    expect(review(sol)).toBe("Asking GPT-6.1-Sol 2 (Reviewer) for a review");
    expect(review(sol.toUpperCase())).toBe("Asking GPT-6.1-Sol 2 (Reviewer) for a review");
    expect(review(`"${sol}",`)).toBe("Asking GPT-6.1-Sol 2 (Reviewer) for a review");
    expect(review("primary")).toBe("Asking Opus 5.5 for a review");
    // An agent that left keeps its name on the steps that asked it.
    expect(review(gone)).toBe("Asking GPT-6.1-Sol for a review");
    // An id the room cannot place is never shown.
    expect(review("0a1b2c3d-0000-4000-8000-123456789abc")).toBe(
      "Asking another agent for a review",
    );
    expect(review(sol, null)).toBe("Asking another agent for a review");
    // A name stays as the call wrote it, even one a different agent goes by now.
    expect(review("gpt-6.1-sol")).toBe("Asking gpt-6.1-sol for a review");
    expect(review("primary!")).toBe("Asking primary! for a review");
    // The line under a plan's current step names it the same way.
    expect(
      currentWorkLine(
        [
          entry({
            itemType: "mcp_tool_call",
            executionState: "running",
            detail: `threadlines_room.room_ask: agent=${sol} text=Is the retry safe?`,
          }),
        ],
        { roomAgentNames },
      ),
    ).toMatchObject({ label: "Asking GPT-6.1-Sol 2 (Reviewer)" });
  });

  it("words the browser panel the same for every provider", () => {
    // Codex reports its MCP calls as items with the server, tool and arguments.
    const [codexOpen] = deriveWorkLogEntries([
      {
        id: "codex-open" as never,
        createdAt: "2026-10-04T00:00:00.000Z",
        kind: "tool.completed",
        summary: "MCP tool call",
        tone: "tool",
        turnId: null,
        payload: {
          itemType: "mcp_tool_call",
          title: "MCP tool call",
          data: {
            item: {
              type: "mcpToolCall",
              server: "threadlines_browser",
              tool: "browser_navigate",
              arguments: { url: "http://localhost:4173/settings" },
            },
          },
        },
      },
    ]);
    expect(activityStepFromWorkLogEntry(codexOpen!)).toMatchObject({
      label: "Opened localhost:4173/settings",
    });
    // Cursor titles the call `server-tool: tool`.
    expect(
      activityStepFromWorkLogEntry(
        entry({
          itemType: "dynamic_tool_call",
          toolTitle: "threadlines_browser-browser_screenshot: browser_screenshot",
        }),
      ),
    ).toMatchObject({ routine: true, label: "Took a screenshot" });
  });

  it("words a tool call that failed as a failure", () => {
    const step = activityStepFromWorkLogEntry(
      entry({
        itemType: "mcp_tool_call",
        executionState: "failed",
        detail: "github · create_issue: title=Crash on save",
      }),
    );

    expect(step).toMatchObject({
      routine: false,
      tone: "fail",
      label: "Couldn't create issue in GitHub",
    });
  });

  it("folds approved auto-reviews and surfaces denied ones", () => {
    const approved = activityStepFromWorkLogEntry(
      entry({ label: "Auto-approved command", tone: "info", activityKind: "task.completed" }),
    );
    const denied = activityStepFromWorkLogEntry(
      entry({
        label: "Auto-review denied mcpToolCall",
        tone: "info",
        activityKind: "task.completed",
      }),
    );

    expect(approved).toMatchObject({ routine: true, tallies: [] });
    expect(denied).toMatchObject({
      routine: false,
      tone: "warning",
      label: "Auto-review blocked a step",
    });
  });

  it("opens a warning, a blocked step and an error to all they said", () => {
    const said = "The reviewer could not check this command. ".repeat(12).trim();
    for (const fields of [
      { tone: "warning", label: "Careful" },
      { tone: "error", label: "Lost the connection" },
      { tone: "info", label: "Auto-review denied command", activityKind: "task.completed" },
    ] as const) {
      const step = activityStepFromWorkLogEntry(entry({ ...fields, detail: said }));
      expect(step?.note?.length).toBeLessThan(said.length);
      expect(step?.detail).toEqual({ output: said });
    }
  });

  it("stays quiet about progress chatter the live line already covers", () => {
    expect(
      activityStepFromWorkLogEntry(
        entry({ label: "Reasoning update", tone: "thinking", activityKind: "task.progress" }),
      ),
    ).toBeNull();
    expect(
      activityStepFromWorkLogEntry(
        entry({ label: "Thinking", tone: "thinking", redactedThinking: true }),
      ),
    ).toBeNull();
  });
});

describe("groups", () => {
  it("sums up the looking around in one sentence", () => {
    const steps = [
      command("cat apps/a.ts"),
      command("rg foo src"),
      command("Get-Content apps/b.ts"),
      command("rg bar src"),
      command("gh pr view 12"),
      command("cat apps/a.ts"),
    ].filter((step) => step !== null);

    expect(summarizeRoutineSteps(steps)).toBe("Read 2 files, searched twice, and checked GitHub");
    expect(summarizeRoutineSteps(steps.slice(0, 1))).toBe("Read a.ts");
  });

  it("splits a group into the summary and the lines worth noticing, leaving running steps to the live line", () => {
    const steps = [
      command("cat a.ts"),
      command("pnpm install"),
      command("rg foo src", { executionState: "running" }),
    ].filter((step) => step !== null);
    const { routine, notable } = partitionActivitySteps(steps);

    expect(routine.map((step) => step.label)).toEqual(["Read a.ts"]);
    expect(notable.map((step) => step.label)).toEqual(["Installed dependencies"]);
    expect(liveActivityLabel(steps)).toBe("Searching for foo");
  });

  it("names the main agent's current step for the plan, else the step it just finished", () => {
    const commandEntry = (commandText: string, overrides: Partial<WorkLogEntry> = {}) =>
      entry({
        label: "Ran command",
        itemType: "command_execution",
        command: commandText,
        ...overrides,
      });
    const finished = commandEntry("pnpm install", { createdAt: "2026-09-24T02:50:01.000Z" });
    const running = commandEntry("rg foo src", {
      createdAt: "2026-09-24T02:50:02.000Z",
      executionState: "running",
    });
    // A spawned agent's own step belongs to the Agents tab, not the plan.
    const childStep = commandEntry("cat child.ts", {
      createdAt: "2026-09-24T02:50:03.000Z",
      executionState: "running",
      sourceAgentThreadId: "child-thread",
    });

    expect(currentWorkLine([finished, running, childStep])).toMatchObject({
      label: "Searching for foo",
      running: true,
    });
    expect(currentWorkLine([finished, childStep])).toMatchObject({
      label: "Installed dependencies",
      running: false,
    });
    // Work from before the step started is not this step's.
    expect(
      currentWorkLine([finished], { sinceMs: Date.parse("2026-09-24T02:50:05.000Z") }),
    ).toBeNull();
  });

  it("says how many files are being read at once", () => {
    const steps = ["a.ts", "b.ts", "c.ts"].map((file) =>
      activityStepFromWorkLogEntry(
        entry({
          itemType: "dynamic_tool_call",
          toolTitle: "Read file",
          detail: file,
          executionState: "running",
        }),
      ),
    );

    expect(liveActivityLabel(steps.filter((step) => step !== null))).toBe("Reading 3 files");
  });

  it("sums a finished stretch up as one line, failures and blocks first", () => {
    const edit = (path: string, additions: number, deletions: number) =>
      activityStepFromWorkLogEntry(
        entry({
          itemType: "file_change",
          changedFiles: [path],
          changedFileStats: [{ path, additions, deletions }],
        }),
      );
    const tests = "pnpm exec vp run --cache '@threadlines/web#test'";
    const steps = [
      command("cat apps/a.ts"),
      command("rg foo src"),
      edit("src/a.ts", 31, 8),
      edit("src/b.ts", 12, 3),
      edit("src/a.ts", 2, 0),
      command(tests, {
        executionState: "failed",
        outputPreview: "Tests  1 failed | 11 passed (12)",
      }),
      // The rerun passed, so the check counts once, as passed.
      command(tests, { outputPreview: "Tests  12 passed (12)" }),
      command("pnpm exec vp run typecheck"),
      command("git push origin feature", { description: "Push the branch" }),
      command("node shot.mjs", {
        executionState: "failed",
        description: "Take the screenshots",
        outputPreview: "Error: boom",
      }),
      command("gh pr merge 12", {
        executionState: "failed",
        blocked: { by: "auto-mode", reason: "Merge Without Review" },
      }),
    ].filter((step) => step !== null);

    expect(summarizeStretch(steps).map((part) => [part.text, part.tone, part.diff])).toEqual([
      ["Couldn't take the screenshots", "fail", null],
      ["auto mode blocked a step", "warning", null],
      ["read a.ts and searched once", "neutral", null],
      ["edited 2 files", "neutral", { additions: 45, deletions: 11 }],
      ["pushed the branch", "neutral", null],
      ["tests and typecheck passed", "neutral", null],
    ]);
  });

  it("draws the stretch the agent is on as its newest steps, in order, and leaves the rest to fold", () => {
    const steps = [
      command("cat a.ts"),
      command("rg foo src"),
      command("cat b.ts"),
      activityStepFromWorkLogEntry(
        entry({ label: "Thinking", tone: "thinking", detail: "The caller passes it in." }),
      ),
      command("pnpm install"),
      command("cat c.ts"),
      command("cat d.ts", { executionState: "running" }),
    ].filter((step) => step !== null);
    const { earlier, tail } = liveStretchLines(steps);

    // Looking around takes a line like any other step. A finished thought
    // does not, and a running step is the live line's.
    expect(tail.map((step) => step.label)).toEqual([
      "Searched for foo",
      "Read b.ts",
      "Installed dependencies",
      "Read c.ts",
    ]);
    expect(earlier.map((step) => step.label)).toEqual(["Read a.ts", "The caller passes it in."]);
  });

  it("keeps a live thought to its newest sentence, without dropping to a word or two", () => {
    const thought =
      "The logs only span about 21 minutes since they rotate quickly. Converting the UTC timestamp to local time shows the server restarted.";

    expect(newestThoughtSentence(thought)).toBe(
      "Converting the UTC timestamp to local time shows the server restarted.",
    );
    // A sentence that has barely started keeps the one before it.
    expect(newestThoughtSentence("Reading service.ts closely. So the")).toBe(
      "Reading service.ts closely. So the",
    );
  });
});

describe("agent transcripts", () => {
  it("words an agent's stored tool calls like the conversation's", () => {
    expect(
      activityStepFromTranscriptTool({
        id: "1",
        name: "Bash",
        summary: "git status",
        description: "Check git status",
      }),
    ).toMatchObject({ routine: true, label: "Checked git status" });
    expect(
      activityStepFromTranscriptTool({ id: "2", name: "Edit", summary: "src/game/van.ts" }),
    ).toMatchObject({
      routine: false,
      label: "Edited van.ts",
    });
    expect(
      activityStepFromTranscriptTool({
        id: "3",
        name: "mcp__threadlines_browser__browser_screenshot",
        summary: "",
      }),
    ).toMatchObject({ routine: true, label: "Took a screenshot", tallies: [{ tally: "browser" }] });
    expect(
      activityStepFromTranscriptTool({
        id: "4",
        name: "mcp__threadlines__mark_long_running",
        summary: "",
      }),
    ).toMatchObject({ routine: true, label: "Left a command running in the background" });
  });

  it("keeps a call's result one click away and words a failed call as a failure", () => {
    const read = activityStepFromTranscriptTool({
      id: "1",
      name: "Read",
      summary: "Read: src/router.tsx",
      output: "export const routes = []",
    });
    const missing = activityStepFromTranscriptTool({
      id: "2",
      name: "Read",
      summary: "src/gone.ts",
      output: "<tool_use_error>File does not exist.</tool_use_error>",
      failed: true,
    });
    const issue = activityStepFromTranscriptTool({
      id: "3",
      name: "mcp__github__create_issue",
      summary: "",
      output: "<tool_use_error>Bad credentials</tool_use_error>",
      failed: true,
    });

    expect(read).toMatchObject({
      label: "Read router.tsx",
      detail: { output: "export const routes = []" },
    });
    expect(missing).toMatchObject({ routine: true, label: "Couldn't read gone.ts" });
    expect(issue).toMatchObject({
      tone: "fail",
      label: "Couldn't create issue in GitHub",
      note: "Bad credentials",
    });
  });

  it("shortens an agent's reported step to the words the conversation uses", () => {
    expect(plainAgentStep("Editing src\\game\\hq\\paint\\workVan.ts")).toBe("Editing workVan.ts");
    expect(plainAgentStep("Running Render all three tiers at phone size")).toBe(
      "Rendering all three tiers at phone size",
    );
    expect(plainAgentStep("Running Recheck and re-time after switching to rectangles")).toBe(
      "Recheck and re-time after switching to rectangles",
    );
    expect(plainAgentStep("Running Check the van tests")).toBe("Checking the van tests");
    // A task's own label reads in the present while it runs. A verb whose past
    // looks the same, or one we do not know, stays as written.
    expect(plainAgentStep("Run the timing script once with debug output")).toBe(
      "Running the timing script once with debug output",
    );
    expect(plainAgentStep("Read the config")).toBe("Read the config");
    expect(plainAgentStep("Repaint building exterior art")).toBe("Repaint building exterior art");
  });

  it("formats context compaction steps with warning tone on failure and expandable details", () => {
    const completed = activityStepFromWorkLogEntry(
      entry({
        activityKind: "context-compaction",
        tone: "info",
        label: "Context compacted",
        detail: "Auto · 184k to 18.2k tokens",
        executionState: "completed",
      }),
    );
    const failed = activityStepFromWorkLogEntry(
      entry({
        activityKind: "context-compaction",
        tone: "warning",
        label: "Context compaction failed",
        detail: "Auto · Rate limit exceeded",
        executionState: "failed",
      }),
    );

    expect(completed).toMatchObject({
      routine: false,
      icon: "info",
      tone: "neutral",
      label: "Context compacted",
      liveLabel: "Compacting context",
      note: "Auto · 184k to 18.2k tokens",
      detail: { call: "Auto · 184k to 18.2k tokens" },
    });
    expect(failed).toMatchObject({
      routine: false,
      icon: "warning",
      tone: "warning",
      label: "Context compaction failed",
      note: "Auto · Rate limit exceeded",
      detail: { call: "Auto · Rate limit exceeded" },
    });
  });
});
