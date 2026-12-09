import { ProjectId } from "@threadlines/contracts";
import { assert, describe, it } from "@effect/vitest";

import { matchProjectIdForCheckout } from "./resolveProjectForCheckout.ts";

describe("matchProjectIdForCheckout", () => {
  const projectA = ProjectId.make("project-a");
  const projectB = ProjectId.make("project-b");
  const projectC = ProjectId.make("project-c");

  it("returns explicitProjectId immediately without consulting paths", () => {
    assert.strictEqual(
      matchProjectIdForCheckout({
        explicitProjectId: projectB,
        cwd: "/repos/a",
        projects: [{ projectId: projectA, workspaceRoot: "/repos/a" }],
        threadWorktrees: [],
      }),
      projectB,
    );
  });

  it("prefers exact thread worktree match over workspace containment when custom worktrees dir sits inside another project", () => {
    assert.strictEqual(
      matchProjectIdForCheckout({
        cwd: "/repos/a/.worktrees/b/feat-1",
        mainCheckoutPath: "/repos/b",
        projects: [
          { projectId: projectA, workspaceRoot: "/repos/a", mainCheckoutPath: "/repos/a" },
          { projectId: projectB, workspaceRoot: "/repos/b", mainCheckoutPath: "/repos/b" },
        ],
        threadWorktrees: [{ projectId: projectB, worktreePath: "/repos/a/.worktrees/b/feat-1" }],
      }),
      projectB,
    );
  });

  it("does not misattribute an unrelated nested repo checkout to a containing project when main checkouts differ", () => {
    assert.strictEqual(
      matchProjectIdForCheckout({
        cwd: "/repos/a/.worktrees/unregistered/feat-1",
        mainCheckoutPath: "/repos/unregistered",
        projects: [
          { projectId: projectA, workspaceRoot: "/repos/a", mainCheckoutPath: "/repos/a" },
        ],
        threadWorktrees: [],
      }),
      undefined,
    );
  });

  it("returns undefined when two active projects share the same workspaceRoot", () => {
    assert.strictEqual(
      matchProjectIdForCheckout({
        cwd: "/repos/shared",
        projects: [
          { projectId: projectA, workspaceRoot: "/repos/shared" },
          { projectId: projectB, workspaceRoot: "/repos/shared" },
        ],
        threadWorktrees: [],
      }),
      undefined,
    );
  });

  it("resolves deepest unambiguous monorepo subproject when main checkouts agree", () => {
    assert.strictEqual(
      matchProjectIdForCheckout({
        cwd: "/monorepo/apps/web/src",
        mainCheckoutPath: "/monorepo",
        projects: [
          { projectId: projectA, workspaceRoot: "/monorepo", mainCheckoutPath: "/monorepo" },
          {
            projectId: projectB,
            workspaceRoot: "/monorepo/apps/web",
            mainCheckoutPath: "/monorepo",
          },
          {
            projectId: projectC,
            workspaceRoot: "/monorepo/apps/api",
            mainCheckoutPath: "/monorepo",
          },
        ],
        threadWorktrees: [],
      }),
      projectB,
    );
  });

  it("resolves a linked worktree via its unique main checkout when no active thread row matches", () => {
    assert.strictEqual(
      matchProjectIdForCheckout({
        cwd: "/tmp/worktrees/b/restored",
        mainCheckoutPath: "/repos/b",
        projects: [
          { projectId: projectA, workspaceRoot: "/repos/a" },
          { projectId: projectB, workspaceRoot: "/repos/b" },
        ],
        threadWorktrees: [],
      }),
      projectB,
    );
  });

  it("returns undefined when conflicting threads from different projects share one worktreePath", () => {
    assert.strictEqual(
      matchProjectIdForCheckout({
        cwd: "/tmp/worktrees/shared",
        projects: [
          { projectId: projectA, workspaceRoot: "/repos/a" },
          { projectId: projectB, workspaceRoot: "/repos/b" },
        ],
        threadWorktrees: [
          { projectId: projectA, worktreePath: "/tmp/worktrees/shared" },
          { projectId: projectB, worktreePath: "/tmp/worktrees/shared" },
        ],
      }),
      undefined,
    );
  });

  it("returns undefined for an untracked linked worktree when multiple monorepo projects share the same main checkout", () => {
    assert.strictEqual(
      matchProjectIdForCheckout({
        cwd: "/tmp/worktrees/monorepo-feat",
        mainCheckoutPath: "/monorepo",
        projects: [
          { projectId: projectA, workspaceRoot: "/monorepo", mainCheckoutPath: "/monorepo" },
          {
            projectId: projectB,
            workspaceRoot: "/monorepo/apps/web",
            mainCheckoutPath: "/monorepo",
          },
        ],
        threadWorktrees: [],
      }),
      undefined,
    );
  });

  it("matches a subdirectory inside a thread's linked worktree to the owning monorepo project", () => {
    assert.strictEqual(
      matchProjectIdForCheckout({
        cwd: "/tmp/worktrees/monorepo-feat/apps/web/src",
        mainCheckoutPath: "/monorepo",
        projects: [
          { projectId: projectA, workspaceRoot: "/monorepo", mainCheckoutPath: "/monorepo" },
          {
            projectId: projectB,
            workspaceRoot: "/monorepo/apps/web",
            mainCheckoutPath: "/monorepo",
          },
        ],
        threadWorktrees: [{ projectId: projectB, worktreePath: "/tmp/worktrees/monorepo-feat" }],
      }),
      projectB,
    );
  });
});
