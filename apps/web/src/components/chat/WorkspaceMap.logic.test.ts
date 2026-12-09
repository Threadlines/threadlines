import { describe, expect, it } from "vite-plus/test";

import { quietProjectsLabel, splitQuietProjects } from "./WorkspaceMap.logic";

interface Row {
  readonly name: string;
  readonly active: boolean;
}

const split = (rows: readonly Row[], target: string | null) =>
  splitQuietProjects(rows, {
    isActive: (row) => row.active,
    isTarget: (row) => row.name === target,
  });

describe("splitQuietProjects", () => {
  it("keeps projects that moved this week on lines and folds the rest, closed", () => {
    const { lines, quiet, quietOpenByDefault } = split(
      [
        { name: "a", active: true },
        { name: "b", active: false },
        { name: "c", active: true },
        { name: "d", active: false },
      ],
      "a",
    );
    expect(lines.map((row) => row.name)).toEqual(["a", "c"]);
    expect(quiet.map((row) => row.name)).toEqual(["b", "d"]);
    expect(quietOpenByDefault).toBe(false);
  });

  it("keeps a quiet project the composer is aimed at on its line, in order", () => {
    const { lines, quiet } = split(
      [
        { name: "a", active: true },
        { name: "b", active: false },
        { name: "c", active: false },
      ],
      "b",
    );
    expect(lines.map((row) => row.name)).toEqual(["a", "b"]);
    expect(quiet.map((row) => row.name)).toEqual(["c"]);
  });

  it("opens the fold when nothing moved, so Home never hides every project", () => {
    const { lines, quiet, quietOpenByDefault } = split(
      [
        { name: "a", active: false },
        { name: "b", active: false },
        { name: "c", active: false },
      ],
      "a",
    );
    expect(lines.map((row) => row.name)).toEqual(["a"]);
    expect(quiet.map((row) => row.name)).toEqual(["b", "c"]);
    expect(quietOpenByDefault).toBe(true);
  });

  it("has nothing to fold when every project moved", () => {
    const { quiet } = split(
      [
        { name: "a", active: true },
        { name: "b", active: true },
      ],
      null,
    );
    expect(quiet).toEqual([]);
  });
});

describe("quietProjectsLabel", () => {
  it("counts in words", () => {
    expect(quietProjectsLabel(1)).toBe("1 quiet project");
    expect(quietProjectsLabel(6)).toBe("6 quiet projects");
  });
});
