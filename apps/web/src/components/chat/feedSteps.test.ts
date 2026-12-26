import { describe, expect, it } from "vite-plus/test";

import type { WorkLogEntry } from "../../session-logic";
import { readFeedFacts } from "./feedSteps";

let second = 0;
function ran(command: string, ended: "completed" | "failed", output = ""): WorkLogEntry {
  second += 1;
  const at = new Date(Date.UTC(2026, 3, 13, 12, 0, second)).toISOString();
  return {
    id: `run-${second}`,
    createdAt: at,
    completedAt: at,
    label: "Command run",
    tone: "tool",
    itemType: "command_execution",
    command,
    outputPreview: output,
    executionState: ended,
  };
}

const checksOf = (...entries: WorkLogEntry[]) =>
  readFeedFacts([entries], { diff: undefined, workspaceRoot: undefined }).checks;

describe("readFeedFacts", () => {
  it("says the last checks failed only while nothing like them ran again", () => {
    const failed = () => ran("npx vitest run a.test.ts b.test.ts", "failed");
    expect(checksOf(failed())).toBe("failed");
    // Another kind of check says nothing about the tests.
    expect(checksOf(failed(), ran("npx tsc --noEmit", "completed"))).toBe("failed");
    // Some of the same tests pass, which does not prove the rest do.
    expect(checksOf(failed(), ran("npx vitest run a.test.ts", "completed"))).toBe("earlier");
    expect(checksOf(failed(), ran("npx vitest run a.test.ts", "completed"), failed())).toBe(
      "failed",
    );
    expect(checksOf(failed(), ran("npx vitest run a.test.ts b.test.ts", "completed"))).toBe(
      "passed",
    );
    // It would end well with every test failing.
    expect(checksOf(failed(), ran("npx vitest run a.test.ts || true", "completed"))).toBe("failed");
  });

  it("goes by when a check ended, not when it started", () => {
    const background = ran("npm test", "failed");
    const passed = ran("npm test", "completed");
    const endedLast = { ...background, completedAt: ran("ls", "completed").createdAt };
    expect(checksOf(endedLast, passed)).toBe("failed");
  });
});
