import { describe, expect, it } from "vite-plus/test";
import type { WorkLogEntry } from "../../session-logic";
import { partitionActivitySteps, summarizeRoutineSteps } from "./activitySteps";
import {
  buildSubagentTranscriptActivityRun,
  buildSubagentTranscriptView,
  foldedToolRunIds,
  groupSubagentTranscriptSteps,
  resolveSubagentTranscriptInstruction,
  shouldShowSubagentLiveTail,
  splitSubagentTranscriptLead,
  type SubagentTranscriptEntryLike,
} from "./SubagentTranscript.logic";

const entry = (
  overrides: Partial<SubagentTranscriptEntryLike> & Pick<SubagentTranscriptEntryLike, "role">,
): SubagentTranscriptEntryLike => ({
  text: "",
  toolUses: [],
  ...overrides,
});

describe("buildSubagentTranscriptView", () => {
  it("pairs a tool call with the result record that follows it", () => {
    const view = buildSubagentTranscriptView([
      entry({ role: "assistant", text: "Looking for the handler.", toolUses: [] }),
      entry({
        role: "assistant",
        toolUses: [{ name: "Bash", summary: "rg -n centerOf" }],
        at: "2026-07-27T03:37:37.216Z",
      }),
      entry({ role: "user", outputPreview: "src/preview.ts:42" }),
    ]);

    expect(view).toEqual([
      {
        kind: "message",
        id: "0:message",
        role: "assistant",
        text: "Looking for the handler.",
        at: null,
      },
      {
        kind: "tools",
        id: "1:tools",
        tools: [{ id: "1:Bash\u0000rg -n centerOf:0", name: "Bash", summary: "rg -n centerOf" }],
        output: "src/preview.ts:42",
        outputFailed: false,
        at: "2026-07-27T03:37:37.216Z",
      },
    ]);
  });

  it("keeps batched results together and does not attach them to a later call", () => {
    const view = buildSubagentTranscriptView([
      entry({
        role: "assistant",
        toolUses: [
          { name: "Read", summary: "a.ts" },
          { name: "Read", summary: "b.ts" },
        ],
      }),
      entry({ role: "user", outputPreview: "contents of a\ncontents of b" }),
      entry({ role: "assistant", toolUses: [{ name: "Bash", summary: "ls" }] }),
    ]);

    expect(view.map((item) => item.kind)).toEqual(["tools", "tools"]);
    expect(view[0]).toMatchObject({ output: "contents of a\ncontents of b" });
    expect(view[1]).toMatchObject({ output: null, tools: [{ name: "Bash", summary: "ls" }] });
    // Identical calls in one batch keep distinct keys.
    expect(view[0]).toMatchObject({
      tools: [{ id: "0:Read\u0000a.ts:0" }, { id: "0:Read\u0000b.ts:0" }],
    });
  });

  it("renders an unpaired result on its own instead of dropping it", () => {
    const view = buildSubagentTranscriptView(
      [entry({ role: "user", outputPreview: "orphaned output" })],
      12,
    );

    expect(view).toEqual([
      {
        kind: "tools",
        id: "12:output",
        tools: [],
        output: "orphaned output",
        outputFailed: false,
        at: null,
      },
    ]);
  });

  it("closes an open tool group when the agent speaks again", () => {
    const view = buildSubagentTranscriptView([
      entry({ role: "assistant", toolUses: [{ name: "Bash", summary: "ls" }] }),
      entry({ role: "assistant", text: "Found it." }),
      entry({ role: "user", outputPreview: "late result" }),
    ]);

    expect(view.map((item) => item.kind)).toEqual(["tools", "message", "tools"]);
    expect(view[0]).toMatchObject({ output: null });
    expect(view[2]).toMatchObject({ tools: [], output: "late result" });
  });

  it("offsets ids by the page position so paging keeps keys stable", () => {
    const view = buildSubagentTranscriptView(
      [entry({ role: "thinking", text: "Considering options." })],
      80,
    );

    expect(view).toEqual([
      { kind: "thinking", id: "80:thinking", text: "Considering options.", at: null },
    ]);
  });

  it("prefers provider item ids across cursor-paginated pages", () => {
    const view = buildSubagentTranscriptView([
      entry({ id: "provider-item-7", role: "assistant", text: "Stable item." }),
    ]);

    expect(view).toEqual([
      {
        kind: "message",
        id: "provider-item-7:message",
        role: "assistant",
        text: "Stable item.",
        at: null,
      },
    ]);
  });
});

describe("groupSubagentTranscriptSteps", () => {
  it("folds a run of tool calls into one group of plain steps and leaves the prose alone", () => {
    const view = buildSubagentTranscriptView([
      entry({ role: "assistant", text: "Looking for the handler." }),
      entry({
        role: "assistant",
        toolUses: [
          { name: "Read", summary: "src/router.ts" },
          { name: "Grep", summary: "centerOf in src" },
          { name: "Read", summary: "src/preview.ts" },
        ],
      }),
      entry({
        role: "assistant",
        toolUses: [{ name: "Edit", summary: "src/router.ts" }],
      }),
      entry({ role: "assistant", text: "Fixed it." }),
    ]);

    const grouped = groupSubagentTranscriptSteps(view);
    expect(grouped.map((step) => step.kind)).toEqual(["item", "tool-run", "item"]);
    const run = grouped[1];
    const { routine, notable } = partitionActivitySteps(run?.kind === "tool-run" ? run.steps : []);
    expect(summarizeRoutineSteps(routine)).toBe("Read 2 files and searched once");
    expect(notable.map((step) => step.label)).toEqual(["Edited router.ts"]);
  });

  it("does not say that a check in the background passed", () => {
    const notice =
      "Command running in background with ID: b1. Output is being written to: /tmp/b1.output";
    const labels = (outputPreview: string, ...commands: ReadonlyArray<string>) =>
      groupSubagentTranscriptSteps(
        buildSubagentTranscriptView([
          entry({
            role: "assistant",
            toolUses: commands.map((summary) => ({ name: "Bash", summary })),
          }),
          entry({ role: "user", outputPreview }),
        ]),
      ).flatMap((step) => (step.kind === "tool-run" ? step.steps.map(({ label }) => label) : []));

    expect(labels(notice, "npm test")).toEqual(["Started tests"]);
    // The output of calls made together does not say which one it is from.
    expect(labels(`${notice}\n/repo`, "npm test", "pwd")[0]).toBe("Started tests");
    expect(labels("Tests  3 passed (3)", "npm test")).toEqual(["3 tests passed"]);
    const openCodeNotice = "Command moved to the background (shell ID: sh_1).\nPID: 7";
    expect(labels(openCodeNotice, "npm test")).toEqual(["Started tests"]);
  });

  it("words a shell call with the agent's own label and marks a failed check", () => {
    const view = buildSubagentTranscriptView([
      entry({
        role: "assistant",
        toolUses: [{ name: "Bash", summary: "pnpm test", description: "Run the van tests" }],
      }),
      entry({
        role: "user",
        outputPreview: "Tests  1 failed | 11 passed (12)",
        outputIsError: true,
      }),
    ]);

    const [run] = groupSubagentTranscriptSteps(view);
    expect(run?.kind === "tool-run" ? run.steps[0] : null).toMatchObject({
      tone: "fail",
      label: "1 of 12 tests failed",
      liveLabel: "Running the van tests",
    });
  });

  it("keeps a result whose call is on an earlier page reachable", () => {
    const view = buildSubagentTranscriptView([entry({ role: "user", outputPreview: "42 files" })]);

    const [run] = groupSubagentTranscriptSteps(view);
    expect(run?.kind === "tool-run" ? run.steps[0] : null).toMatchObject({
      label: "Output from an earlier step",
      detail: { output: "42 files" },
    });
  });

  it("breaks a run at the prose between two batches", () => {
    const view = buildSubagentTranscriptView([
      entry({ role: "assistant", toolUses: [{ name: "Read", summary: "a.ts" }] }),
      entry({ role: "assistant", text: "Halfway." }),
      entry({ role: "assistant", toolUses: [{ name: "Edit", summary: "a.ts" }] }),
    ]);

    expect(groupSubagentTranscriptSteps(view).map((step) => step.kind)).toEqual([
      "tool-run",
      "item",
      "tool-run",
    ]);
  });

  it("folds the runs the agent has written after, not the one it is on", () => {
    const grouped = groupSubagentTranscriptSteps(
      buildSubagentTranscriptView([
        entry({ role: "assistant", toolUses: [{ name: "Read", summary: "a.ts" }] }),
        entry({ role: "assistant", text: "Halfway." }),
        entry({ role: "assistant", toolUses: [{ name: "Edit", summary: "a.ts" }] }),
      ]),
    );
    const firstRun = grouped.find((step) => step.kind === "tool-run");

    expect([...foldedToolRunIds(grouped)]).toEqual([firstRun?.id]);
  });
});

describe("buildSubagentTranscriptActivityRun", () => {
  const command = (overrides: Partial<WorkLogEntry> = {}): WorkLogEntry => ({
    id: "command-1",
    createdAt: "2026-08-13T20:30:00.000Z",
    completedAt: "2026-08-13T20:30:02.000Z",
    label: "Ran command",
    command: "rg -n handler apps/web",
    rawCommand: "rg -n handler apps/web",
    outputPreview: "apps/web/router.ts:42",
    tone: "tool",
    itemType: "command_execution",
    executionState: "completed",
    sourceAgentThreadId: "agent-1",
    toolCallId: "call-1",
    ...overrides,
  });

  it("builds one group of plain steps from child work missing in the provider transcript", () => {
    const run = buildSubagentTranscriptActivityRun(
      [
        command(),
        command({
          id: "command-2",
          toolCallId: "call-2",
          createdAt: "2026-08-13T20:30:05.000Z",
          command: "vp run typecheck",
          rawCommand: "vp run typecheck",
          executionState: "running",
        }),
      ],
      buildSubagentTranscriptView([
        entry({ role: "assistant", text: "Checking the route first." }),
      ]),
    );

    expect(run).toMatchObject({ kind: "activity-run", running: true });
    expect(run?.steps[0]).toMatchObject({
      label: "Searched for handler",
      detail: { command: "rg -n handler apps/web", output: "apps/web/router.ts:42" },
    });
    expect(run?.steps[1]).toMatchObject({ running: true, liveLabel: "Typechecking" });
  });

  it("does not repeat a call the provider transcript already contains", () => {
    const transcript = buildSubagentTranscriptView([
      entry({
        role: "assistant",
        toolUses: [{ name: "shell_command", summary: "rg -n handler apps/web" }],
      }),
    ]);

    expect(buildSubagentTranscriptActivityRun([command()], transcript)).toBeNull();
  });
});

describe("shouldShowSubagentLiveTail", () => {
  const message = (text: string) =>
    buildSubagentTranscriptView([entry({ role: "assistant", text })]);

  it("shows streamed text the written transcript has not caught up to", () => {
    expect(shouldShowSubagentLiveTail(message("Earlier step."), "Now checking migrations")).toBe(
      true,
    );
  });

  it("drops the tail once the transcript records the same message", () => {
    expect(shouldShowSubagentLiveTail(message("Now checking migrations"), "Now checking")).toBe(
      false,
    );
    expect(shouldShowSubagentLiveTail(message("Now checking"), "Now checking migrations")).toBe(
      false,
    );
  });

  it("has nothing to show without streamed text", () => {
    expect(shouldShowSubagentLiveTail(message("Earlier step."), null)).toBe(false);
    expect(shouldShowSubagentLiveTail([], "  ")).toBe(false);
  });
});

describe("splitSubagentTranscriptLead", () => {
  const instruction = entry({ role: "user", text: "Survey the repo." });
  const step = entry({ role: "assistant", text: "Working on it." });

  it("lifts the spawn prompt out of the thread", () => {
    const view = buildSubagentTranscriptView([instruction, step]);
    const { lead, steps } = splitSubagentTranscriptLead(view, true);

    expect(lead).toMatchObject({ role: "user", text: "Survey the repo." });
    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatchObject({ text: "Working on it." });
  });

  it("keeps a mid-run message on the thread", () => {
    const view = buildSubagentTranscriptView([step, instruction]);

    expect(splitSubagentTranscriptLead(view, true).lead).toBeNull();
    expect(splitSubagentTranscriptLead(view, true).steps).toHaveLength(2);
  });

  it("leaves a page that starts mid-transcript alone", () => {
    const view = buildSubagentTranscriptView([instruction, step], 40);

    expect(splitSubagentTranscriptLead(view, false).lead).toBeNull();
    expect(splitSubagentTranscriptLead(view, false).steps).toHaveLength(2);
  });

  it("takes the separately read first record as the lead of a mid-transcript page", () => {
    const view = buildSubagentTranscriptView([step], 40);
    const spawnPrompt = entry({
      role: "user",
      text: "Survey the repo.",
      at: "2026-08-11T10:00:00.000Z",
    });

    const { lead, steps } = splitSubagentTranscriptLead(view, false, spawnPrompt);
    expect(lead).toMatchObject({
      role: "user",
      text: "Survey the repo.",
      at: "2026-08-11T10:00:00.000Z",
    });
    expect(steps).toHaveLength(1);

    // A forked child's first record is its own work, which is no instruction.
    expect(splitSubagentTranscriptLead(view, false, step).lead).toBeNull();
  });
});

describe("resolveSubagentTranscriptInstruction", () => {
  const lead = (role: "user" | "system") =>
    splitSubagentTranscriptLead(
      buildSubagentTranscriptView([
        entry({ role, text: "Survey the repo.", at: "2026-08-11T10:00:00.000Z" }),
        entry({ role: "assistant", text: "Working on it." }),
      ]),
      true,
    ).lead;

  it("prefers the transcript's own leading message", () => {
    expect(resolveSubagentTranscriptInstruction(lead("user"), "Spawn objective")).toEqual({
      text: "Survey the repo.",
      at: "2026-08-11T10:00:00.000Z",
      label: "Instruction",
    });
    expect(resolveSubagentTranscriptInstruction(lead("system"), null)?.label).toBe("System");
  });

  it("stands in the objective when the transcript has no leading message", () => {
    expect(resolveSubagentTranscriptInstruction(null, "  Survey the repo.  ")).toEqual({
      text: "Survey the repo.",
      at: null,
      label: "Instruction",
    });
  });

  it("shows nothing without a leading message or an objective", () => {
    expect(resolveSubagentTranscriptInstruction(null, null)).toBeNull();
    expect(resolveSubagentTranscriptInstruction(null, "   ")).toBeNull();
  });
});
