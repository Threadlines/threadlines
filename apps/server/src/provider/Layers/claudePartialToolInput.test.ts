import { describe, expect, it } from "vite-plus/test";

import {
  estimateFileChangeStatFromInput,
  estimatePartialFileChangeStat,
  supportsPartialFileChangeStat,
} from "./claudePartialToolInput.ts";

describe("supportsPartialFileChangeStat", () => {
  it("matches only supported built-in file tools and ignores Object prototype keys", () => {
    expect(supportsPartialFileChangeStat("Edit")).toBe(true);
    expect(supportsPartialFileChangeStat("MultiEdit")).toBe(true);
    expect(supportsPartialFileChangeStat("Write")).toBe(true);
    expect(supportsPartialFileChangeStat("NotebookEdit")).toBe(true);
    expect(supportsPartialFileChangeStat("Bash")).toBe(false);
    expect(supportsPartialFileChangeStat("mcp__files__write_file")).toBe(false);
    expect(supportsPartialFileChangeStat("toString")).toBe(false);
    expect(supportsPartialFileChangeStat("constructor")).toBe(false);
  });
});

describe("estimatePartialFileChangeStat", () => {
  it("returns null for non-file tools and until the path has fully streamed", () => {
    expect(estimatePartialFileChangeStat("Bash", '{"command":"ls"}')).toBeNull();
    expect(estimatePartialFileChangeStat("Edit", '{"file_path":"/tmp/a.')).toBeNull();
  });

  it("estimates an appending edit as pure additions once the copied prefix streams through", () => {
    // old_string complete; new_string starts with the same two lines, then
    // keeps streaming new material (unterminated value).
    const buffer =
      '{"file_path":"/tmp/a.ts","old_string":"line1\\nline2","new_string":"line1\\nline2\\nline3\\nline4';
    const estimate = estimatePartialFileChangeStat("Edit", buffer);
    expect(estimate?.stat).toEqual({
      path: "/tmp/a.ts",
      kind: "update",
      additions: 2,
      deletions: 0,
    });
    expect(estimate?.input).toEqual({ file_path: "/tmp/a.ts" });
  });

  it("counts the old side as deletions while the replacement has not streamed yet", () => {
    const buffer = '{"file_path":"/tmp/a.ts","old_string":"a\\nb\\nc';
    const estimate = estimatePartialFileChangeStat("Edit", buffer);
    expect(estimate?.stat.additions).toBe(0);
    expect(estimate?.stat.deletions).toBe(3);
  });

  it("trims the common suffix once both sides of a pair are complete", () => {
    const buffer = '{"file_path":"/tmp/a.ts","old_string":"a\\nb\\nc","new_string":"a\\nX\\nc"}';
    const estimate = estimatePartialFileChangeStat("Edit", buffer);
    expect(estimate?.stat.additions).toBe(1);
    expect(estimate?.stat.deletions).toBe(1);
  });

  it("pairs MultiEdit old/new values by occurrence order", () => {
    const buffer =
      '{"file_path":"/tmp/a.ts","edits":[{"old_string":"x","new_string":"y"},{"old_string":"p\\nq","new_string":"p';
    const estimate = estimatePartialFileChangeStat("MultiEdit", buffer);
    expect(estimate?.stat.additions).toBe(1);
    expect(estimate?.stat.deletions).toBe(2);
  });

  it("counts streamed Write content as additions", () => {
    const buffer = '{"file_path":"/tmp/new.ts","content":"l1\\nl2\\nl3';
    const estimate = estimatePartialFileChangeStat("Write", buffer);
    expect(estimate?.stat.additions).toBe(3);
    expect(estimate?.stat.deletions).toBe(0);
  });

  it("decodes JSON escapes when comparing lines", () => {
    // a is "a": the escaped old line must match the plain new line so
    // the prefix trim sees them as identical.
    const buffer =
      '{"file_path":"/tmp/a.ts","old_string":"\\u0061\\n\\"quoted\\"","new_string":"a\\n\\"quoted\\"\\nadded"}';
    const estimate = estimatePartialFileChangeStat("Edit", buffer);
    expect(estimate?.stat.additions).toBe(1);
    expect(estimate?.stat.deletions).toBe(0);
  });

  it("handles dangling escapes and many escaped newlines cleanly", () => {
    const lines = Array.from({ length: 50 }, (_, index) => `const x${index} = "v${index}";`);
    const escaped = lines.map((line) => line.replaceAll('"', '\\"')).join("\\n");
    const buffer = `{"file_path":"/tmp/many.ts","content":"${escaped}\\`;
    const estimate = estimatePartialFileChangeStat("Write", buffer);
    expect(estimate?.stat).toEqual({
      path: "/tmp/many.ts",
      kind: "update",
      additions: 50,
      deletions: 0,
    });
  });

  it("handles large escape-free MultiEdit inputs in linear time", () => {
    const count = 4_000;
    const edits = Array.from(
      { length: count },
      (_, index) => `{"old_string":"old_${index}","new_string":"new_${index}"}`,
    ).join(",");
    const buffer = `{"file_path":"/tmp/big.ts","edits":[${edits}`;
    const estimate = estimatePartialFileChangeStat("MultiEdit", buffer);
    expect(estimate?.stat).toEqual({
      path: "/tmp/big.ts",
      kind: "update",
      additions: count,
      deletions: count,
    });
  });

  it("counts unicode newline escapes, dangling-only values, and NotebookEdit sources accurately", () => {
    expect(
      estimatePartialFileChangeStat(
        "Write",
        '{"file_path":"/tmp/u.ts","content":"a\\u000ab\\u000Ac"}',
      )?.stat.additions,
    ).toBe(3);
    expect(
      estimatePartialFileChangeStat("Write", '{"file_path":"/tmp/d.ts","content":"\\')?.stat
        .additions,
    ).toBe(0);
    expect(
      estimatePartialFileChangeStat("Write", '{"file_path":"/tmp/d.ts","content":"\\u00')?.stat
        .additions,
    ).toBe(0);
    expect(
      estimatePartialFileChangeStat(
        "NotebookEdit",
        '{"notebook_path":"/tmp/nb.ipynb","new_source":"x\\ny',
      ),
    ).toEqual({
      stat: { path: "/tmp/nb.ipynb", kind: "update", additions: 2, deletions: 0 },
      input: { notebook_path: "/tmp/nb.ipynb" },
    });
  });

  it("returns null while content streams before file_path, then counts once file_path arrives", () => {
    const contentOnly = '{"content":"line1\\nline2\\nline3",';
    expect(estimatePartialFileChangeStat("Write", contentOnly)).toBeNull();
    expect(
      estimatePartialFileChangeStat("Write", `${contentOnly}"file_path":"/tmp/late.ts"}`),
    ).toEqual({
      stat: { path: "/tmp/late.ts", kind: "update", additions: 3, deletions: 0 },
      input: { file_path: "/tmp/late.ts" },
    });
  });

  it("handles large single-line escaped JSON writes without splitting lines", () => {
    const minified = JSON.stringify(
      Array.from({ length: 1_000 }, (_, index) => ({ id: index, label: `item "${index}"` })),
    );
    const buffer = JSON.stringify({ file_path: "/tmp/data.min.json", content: minified }).slice(
      0,
      -2,
    );
    expect(estimatePartialFileChangeStat("Write", buffer)).toEqual({
      stat: { path: "/tmp/data.min.json", kind: "update", additions: 1, deletions: 0 },
      input: { file_path: "/tmp/data.min.json" },
    });
  });

  it("handles large deletion-only MultiEdit inputs in linear time", () => {
    const count = 4_000;
    const edits = Array.from(
      { length: count },
      (_, index) => `{"old_string":"line_a_${index}\\nline_b_${index}","new_string":""}`,
    ).join(",");
    const buffer = `{"file_path":"/tmp/deletes.ts","edits":[${edits}`;
    expect(estimatePartialFileChangeStat("MultiEdit", buffer)).toEqual({
      stat: {
        path: "/tmp/deletes.ts",
        kind: "update",
        additions: 0,
        deletions: count * 2,
      },
      input: { file_path: "/tmp/deletes.ts" },
    });
  });
});

describe("estimateFileChangeStatFromInput", () => {
  it("matches estimatePartialFileChangeStat for parsed Write, Edit, MultiEdit, and NotebookEdit inputs", () => {
    const cases: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
      ["Write", { file_path: "/tmp/new.ts", content: "a\nb\nc" }],
      ["Edit", { file_path: "/tmp/edit.ts", old_string: "a\nb\nc", new_string: "a\nX\nc" }],
      [
        "MultiEdit",
        {
          file_path: "/tmp/multi.ts",
          edits: [
            { old_string: "x", new_string: "y" },
            { old_string: "p\nq", new_string: "p\nq\nr" },
          ],
        },
      ],
      ["NotebookEdit", { notebook_path: "/tmp/nb.ipynb", new_source: "cell1\ncell2" }],
    ];

    for (const [toolName, input] of cases) {
      expect(estimateFileChangeStatFromInput(toolName, input)).toEqual(
        estimatePartialFileChangeStat(toolName, JSON.stringify(input)),
      );
    }

    expect(estimateFileChangeStatFromInput("Bash", { command: "ls" })).toBeNull();
    expect(estimateFileChangeStatFromInput("Write", null)).toBeNull();
    expect(estimateFileChangeStatFromInput("Write", { file_path: "   ", content: "x" })).toBeNull();
  });
});
