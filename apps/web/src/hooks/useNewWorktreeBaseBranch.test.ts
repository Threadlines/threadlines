import { ProjectId } from "@threadlines/contracts";
import { describe, expect, it } from "vitest";

import { resolveProjectIdForCwd } from "./useNewWorktreeBaseBranch";

describe("resolveProjectIdForCwd", () => {
  const rootProject = ProjectId.make("project-root");
  const subProject = ProjectId.make("project-sub");
  const generalChat = ProjectId.make("project-general");

  const projects = [
    { id: rootProject, cwd: "/repo/monorepo", kind: "workspace" },
    { id: subProject, cwd: "/repo/monorepo/packages/web", kind: "workspace" },
    { id: generalChat, cwd: "/repo/general", kind: "general-chat" },
  ];

  it("matches an exact project cwd and ignores general-chat projects", () => {
    expect(resolveProjectIdForCwd(projects, "/repo/monorepo")).toBe(rootProject);
    expect(resolveProjectIdForCwd(projects, "/repo/monorepo/packages/web/")).toBe(subProject);
    expect(resolveProjectIdForCwd(projects, "/repo/general")).toBeNull();
  });

  it("picks the deepest containing project for nested subdirectories", () => {
    expect(resolveProjectIdForCwd(projects, "/repo/monorepo/packages/web/src")).toBe(subProject);
    expect(resolveProjectIdForCwd(projects, "/repo/monorepo/packages/api")).toBe(rootProject);
    expect(resolveProjectIdForCwd(projects, "/other/repo")).toBeNull();
  });

  it("returns null when two workspace projects share the same cwd", () => {
    expect(
      resolveProjectIdForCwd(
        [
          { id: rootProject, cwd: "/repo/shared", kind: "workspace" },
          { id: subProject, cwd: "/repo/shared", kind: "workspace" },
        ],
        "/repo/shared",
      ),
    ).toBeNull();
  });
});
