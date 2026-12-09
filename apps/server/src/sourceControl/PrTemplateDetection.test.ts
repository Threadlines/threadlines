import { assert, it } from "@effect/vitest";
import { GitCommandError } from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import { ChildProcessSpawner } from "effect/process";

import type { ExecuteGitResult } from "../vcs/GitVcsDriver.ts";
import {
  detectPrTemplate,
  listPrTemplates,
  type ExecuteGitCommand,
} from "./PrTemplateDetection.ts";

const CWD = "/repo";
const TREEISH = "main";

const gitResult = (
  stdout: string,
  options?: { readonly stdoutTruncated?: boolean },
): ExecuteGitResult => ({
  exitCode: ChildProcessSpawner.ExitCode(0),
  stdout,
  stderr: "",
  stdoutTruncated: options?.stdoutTruncated ?? false,
  stderrTruncated: false,
});

interface TreeEntry {
  readonly path: string;
  readonly objectId: string;
  readonly content: string;
  readonly mode?: string;
  readonly type?: string;
}

/** Stub git that serves a fixed tree listing plus its blobs. */
function makeExecuteGit(input: {
  readonly entries: ReadonlyArray<TreeEntry>;
  readonly listingTruncated?: boolean;
}): ExecuteGitCommand {
  const listing = input.entries
    .map(
      (entry) =>
        `${entry.mode ?? "100644"} ${entry.type ?? "blob"} ${entry.objectId}\t${entry.path}\0`,
    )
    .join("");
  const blobs = new Map(input.entries.map((entry) => [entry.objectId, entry.content] as const));

  return (command) => {
    if (command.args[0] === "ls-tree") {
      return Effect.succeed(
        gitResult(listing, { stdoutTruncated: input.listingTruncated ?? false }),
      );
    }
    if (command.args[0] === "cat-file") {
      return Effect.succeed(gitResult(blobs.get(command.args[2] ?? "") ?? ""));
    }
    return Effect.succeed(gitResult(""));
  };
}

const objectId = (seed: string) => seed.padEnd(40, "0");

it.effect("prefers the highest priority exact template path", () =>
  Effect.gen(function* () {
    const template = yield* detectPrTemplate({
      cwd: CWD,
      treeish: TREEISH,
      executeGit: makeExecuteGit({
        entries: [
          {
            path: "docs/pull_request_template.md",
            objectId: objectId("d"),
            content: "## Docs template",
          },
          {
            path: ".github/pull_request_template.md",
            objectId: objectId("a"),
            content: "## Root template",
          },
        ],
      }),
    });

    assert.equal(template, "## Root template");
  }),
);

it.effect("skips blobs that are not regular files", () =>
  Effect.gen(function* () {
    const template = yield* detectPrTemplate({
      cwd: CWD,
      treeish: TREEISH,
      executeGit: makeExecuteGit({
        entries: [
          {
            path: ".github/pull_request_template.md",
            objectId: objectId("a"),
            content: "/etc/passwd",
            mode: "120000",
          },
        ],
      }),
    });

    assert.equal(template, null);
  }),
);

it.effect("reads a single template out of a template directory", () =>
  Effect.gen(function* () {
    const template = yield* detectPrTemplate({
      cwd: CWD,
      treeish: TREEISH,
      executeGit: makeExecuteGit({
        entries: [
          {
            path: ".github/PULL_REQUEST_TEMPLATE/bug.md",
            objectId: objectId("b"),
            content: "## Bug report",
          },
          // Nested files are not offered by GitHub, so they are not templates.
          {
            path: ".github/PULL_REQUEST_TEMPLATE/nested/other.md",
            objectId: objectId("c"),
            content: "## Nested",
          },
        ],
      }),
    });

    assert.equal(template, "## Bug report");
  }),
);

it.effect("applies no template when a directory holds several variants", () =>
  Effect.gen(function* () {
    const template = yield* detectPrTemplate({
      cwd: CWD,
      treeish: TREEISH,
      executeGit: makeExecuteGit({
        entries: [
          {
            path: ".github/PULL_REQUEST_TEMPLATE/bug.md",
            objectId: objectId("b"),
            content: "## Bug report",
          },
          {
            path: ".github/PULL_REQUEST_TEMPLATE/feature.md",
            objectId: objectId("f"),
            content: "## Feature",
          },
        ],
      }),
    });

    assert.equal(template, null);
  }),
);

it.effect("applies no template when the tree listing was truncated", () =>
  Effect.gen(function* () {
    const template = yield* detectPrTemplate({
      cwd: CWD,
      treeish: TREEISH,
      executeGit: makeExecuteGit({
        entries: [
          {
            path: ".github/pull_request_template.md",
            objectId: objectId("a"),
            content: "## Root template",
          },
        ],
        listingTruncated: true,
      }),
    });

    assert.equal(template, null);
  }),
);

it.effect("applies no template when git fails", () =>
  Effect.gen(function* () {
    const template = yield* detectPrTemplate({
      cwd: CWD,
      treeish: TREEISH,
      executeGit: () =>
        Effect.fail(
          new GitCommandError({
            operation: "PrTemplateDetection.listTemplates",
            command: "git ls-tree",
            cwd: CWD,
            detail: "fatal: not a valid object name",
          }),
        ),
    });

    assert.equal(template, null);
  }),
);

it.effect("lists GitLab merge request templates and marks Default.md as default", () =>
  Effect.gen(function* () {
    const executeGit = makeExecuteGit({
      entries: [
        {
          path: ".gitlab/merge_request_templates/Bug.md",
          objectId: objectId("1"),
          content: "## Bug fix",
        },
        {
          path: ".gitlab/merge_request_templates/Default.md",
          objectId: objectId("2"),
          content: "## Standard MR",
        },
        // Nested files under merge_request_templates are ignored.
        {
          path: ".gitlab/merge_request_templates/nested/ignored.md",
          objectId: objectId("3"),
          content: "## Ignored",
        },
      ],
    });

    const templates = yield* listPrTemplates({
      cwd: CWD,
      treeish: TREEISH,
      providerKind: "gitlab",
      executeGit,
    });
    assert.deepStrictEqual(
      templates.map((entry) => ({
        path: entry.path,
        name: entry.name,
        isDefault: entry.isDefault,
      })),
      [
        {
          path: ".gitlab/merge_request_templates/Default.md",
          name: "Default",
          isDefault: true,
        },
        {
          path: ".gitlab/merge_request_templates/Bug.md",
          name: "Bug",
          isDefault: false,
        },
      ],
    );

    const detected = yield* detectPrTemplate({
      cwd: CWD,
      treeish: TREEISH,
      providerKind: "gitlab",
      executeGit,
    });
    assert.equal(detected, "## Standard MR");
  }),
);

it.effect("discovers Azure DevOps single and variant pull request templates", () =>
  Effect.gen(function* () {
    const executeGit = makeExecuteGit({
      entries: [
        {
          path: ".azuredevops/pull_request_template.md",
          objectId: objectId("a"),
          content: "## Azure Default",
        },
        {
          path: ".vsts/pull_request_template/release.md",
          objectId: objectId("b"),
          content: "## Release Checklist",
        },
      ],
    });

    const templates = yield* listPrTemplates({
      cwd: CWD,
      treeish: TREEISH,
      providerKind: "azure-devops",
      executeGit,
    });
    assert.equal(templates.length, 2);
    assert.equal(templates[0]?.path, ".azuredevops/pull_request_template.md");
    assert.equal(templates[0]?.isDefault, true);
    assert.equal(templates[1]?.path, ".vsts/pull_request_template/release.md");
    assert.equal(templates[1]?.isDefault, false);

    const detected = yield* detectPrTemplate({
      cwd: CWD,
      treeish: TREEISH,
      providerKind: "azure-devops",
      executeGit,
    });
    assert.equal(detected, "## Azure Default");
  }),
);

it.effect("lists multiple GitHub templates while detectPrTemplate leaves default unset", () =>
  Effect.gen(function* () {
    const executeGit = makeExecuteGit({
      entries: [
        {
          path: ".github/pull_request_template/bug_fix.md",
          objectId: objectId("b"),
          content: "## Bug",
        },
        {
          path: ".github/pull_request_template/feature.md",
          objectId: objectId("f"),
          content: "## Feature",
        },
      ],
    });

    const templates = yield* listPrTemplates({
      cwd: CWD,
      treeish: TREEISH,
      providerKind: "github",
      executeGit,
    });
    assert.deepStrictEqual(
      templates.map((entry) => ({ path: entry.path, isDefault: entry.isDefault })),
      [
        { path: ".github/pull_request_template/bug_fix.md", isDefault: false },
        { path: ".github/pull_request_template/feature.md", isDefault: false },
      ],
    );

    const detected = yield* detectPrTemplate({
      cwd: CWD,
      treeish: TREEISH,
      providerKind: "github",
      executeGit,
    });
    assert.equal(detected, null);
  }),
);

it.effect(
  "discovers Bitbucket Cloud official template and explicit Threadlines variants without reading .github",
  () =>
    Effect.gen(function* () {
      const executeGit = makeExecuteGit({
        entries: [
          {
            path: ".github/pull_request_template.md",
            objectId: objectId("a"),
            content: "## GitHub only",
          },
          {
            path: ".bitbucket/pull_request_template.md",
            objectId: objectId("b"),
            content: "## Bitbucket Official",
          },
          {
            path: "docs/pull_request_template.md",
            objectId: objectId("c"),
            content: "## Docs Fallback",
          },
          {
            path: ".bitbucket/pull_request_template/release.md",
            objectId: objectId("d"),
            content: "## Release Checklist",
          },
        ],
      });
      const templates = yield* listPrTemplates({
        cwd: CWD,
        treeish: TREEISH,
        providerKind: "bitbucket",
        executeGit,
      });
      assert.deepStrictEqual(
        templates.map((entry) => ({
          path: entry.path,
          name: entry.name,
          isDefault: entry.isDefault,
        })),
        [
          {
            path: ".bitbucket/pull_request_template.md",
            name: "Default",
            isDefault: true,
          },
          {
            path: "docs/pull_request_template.md",
            name: "pull_request_template",
            isDefault: false,
          },
          {
            path: ".bitbucket/pull_request_template/release.md",
            name: "release",
            isDefault: false,
          },
        ],
      );

      const detected = yield* detectPrTemplate({
        cwd: CWD,
        treeish: TREEISH,
        providerKind: "bitbucket",
        executeGit,
      });
      assert.equal(detected, "## Bitbucket Official");
    }),
);

it.effect("keeps non-official Bitbucket template paths opt-in rather than implicit defaults", () =>
  Effect.gen(function* () {
    const executeGit = makeExecuteGit({
      entries: [
        {
          path: ".bitbucket/PULL_REQUEST_TEMPLATE.md",
          objectId: objectId("a"),
          content: "## Uppercase Bitbucket",
        },
        {
          path: ".github/pull_request_template.md",
          objectId: objectId("b"),
          content: "## GitHub ignored",
        },
      ],
    });
    const templates = yield* listPrTemplates({
      cwd: CWD,
      treeish: TREEISH,
      providerKind: "bitbucket",
      executeGit,
    });
    assert.deepStrictEqual(
      templates.map((entry) => ({
        path: entry.path,
        isDefault: entry.isDefault,
      })),
      [{ path: ".bitbucket/PULL_REQUEST_TEMPLATE.md", isDefault: false }],
    );

    const detected = yield* detectPrTemplate({
      cwd: CWD,
      treeish: TREEISH,
      providerKind: "bitbucket",
      executeGit,
    });
    assert.equal(detected, null);
  }),
);

it.effect("prefers .gitea and .forgejo templates over .github for Gitea/Forgejo", () =>
  Effect.gen(function* () {
    const executeGit = makeExecuteGit({
      entries: [
        {
          path: ".github/pull_request_template.md",
          objectId: objectId("a"),
          content: "## GitHub fallback",
        },
        {
          path: ".forgejo/PULL_REQUEST_TEMPLATE.md",
          objectId: objectId("b"),
          content: "## Forgejo template",
        },
        {
          path: ".gitea/pull_request_template.md",
          objectId: objectId("c"),
          content: "## Gitea template",
        },
      ],
    });
    const detected = yield* detectPrTemplate({
      cwd: CWD,
      treeish: TREEISH,
      providerKind: "gitea",
      executeGit,
    });
    assert.equal(detected, "## Gitea template");

    const forgejoOnly = yield* detectPrTemplate({
      cwd: CWD,
      treeish: TREEISH,
      providerKind: "gitea",
      executeGit: makeExecuteGit({
        entries: [
          {
            path: ".forgejo/PULL_REQUEST_TEMPLATE/feature.md",
            objectId: objectId("f"),
            content: "## Forgejo dir template",
          },
        ],
      }),
    });
    assert.equal(forgejoOnly, "## Forgejo dir template");
  }),
);
