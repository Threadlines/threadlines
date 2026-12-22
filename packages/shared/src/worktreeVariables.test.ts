import { describe, expect, it } from "vite-plus/test";

import {
  expandWorktreeVariable,
  worktreeEnvironment,
  worktreePortsInstruction,
} from "./worktreeVariables.ts";

describe("worktree variables", () => {
  it("fills in the worktree's ports and leaves everything else as it is", () => {
    expect(expandWorktreeVariable("{port}", 20_010)).toBe("20010");
    expect(expandWorktreeVariable("http://localhost:{port+1}/api", 20_010)).toBe(
      "http://localhost:20011/api",
    );
    expect(expandWorktreeVariable("{port}-{port+9}", 20_010)).toBe("20010-20019");
    expect(expandWorktreeVariable("{port+10} {name} $PORT", 20_010)).toBe("{port+10} {name} $PORT");
  });

  it("always says the first port, and never lets a project change Threadlines' own names", () => {
    expect(worktreeEnvironment([], 20_010)).toEqual({ THREADLINES_WORKTREE_PORT: "20010" });
    expect(
      worktreeEnvironment(
        [
          { name: "PORT", value: "{port}" },
          { name: "MODE", value: "development" },
          { name: "threadlines_worktree_port", value: "1" },
          { name: "THREADLINES_PORT", value: "{port}" },
          { name: "Path", value: "/tmp" },
        ],
        20_010,
      ),
    ).toEqual({ THREADLINES_WORKTREE_PORT: "20010", PORT: "20010", MODE: "development" });
  });

  it("tells an agent the port range, and the project's variables with their values", () => {
    expect(worktreePortsInstruction([], 20_010)).toContain("Ports 20010 to 20019");
    expect(worktreePortsInstruction([], 20_010)).not.toContain("variables");
    expect(
      worktreePortsInstruction(
        [
          { name: "PORT", value: "{port}" },
          { name: "API_PORT", value: "{port+1}" },
        ],
        20_010,
      ),
    ).toContain("PORT=20010 API_PORT=20011");
  });
});
