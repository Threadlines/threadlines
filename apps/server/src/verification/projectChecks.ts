/**
 * projectChecks - setting up a project's check. Finds the commands the project
 * already has by reading a few of its files, and runs the one the user picks
 * once, the way it will run after a turn.
 *
 * @module projectChecks
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import {
  MAX_VERIFY_TIMEOUT_SECONDS,
  type OrchestrationVerificationStanding,
  PROJECT_CHECK_SUGGESTIONS_MAX,
  ProjectChecksError,
  type ProjectCheckSuggestion,
  type ProjectChecksInspectInput,
  type ProjectChecksInspectResult,
  type ProjectChecksTryInput,
  type ProjectChecksTryResult,
  type ProjectId,
} from "@threadlines/contracts";
import { projectScriptRuntimeEnv } from "@threadlines/shared/projectScripts";
import { verificationFailureCause } from "@threadlines/shared/threadVerification";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { VcsStatusBroadcaster } from "../vcs/VcsStatusBroadcaster.ts";
import { WorktreePorts } from "../worktreePorts/WorktreePorts.ts";
import { VerificationRunner } from "./VerificationRunner.ts";

type CheckKind = "types" | "test" | "all" | "lint";

const KINDS: Record<CheckKind, Pick<ProjectCheckSuggestion, "name" | "icon">> = {
  types: { name: "Typecheck", icon: "build" },
  test: { name: "Test", icon: "test" },
  all: { name: "Check", icon: "test" },
  lint: { name: "Lint", icon: "lint" },
};
/** Quickest feedback first, and what proves the most before style. */
const KIND_ORDER: ReadonlyArray<CheckKind> = ["types", "test", "all", "lint"];

/** The names people give these tasks, the usual one first. */
const TASK_NAMES: ReadonlyArray<readonly [CheckKind, ReadonlyArray<string>]> = [
  ["types", ["typecheck", "type-check", "check-types", "check:types", "types", "tsc"]],
  ["test", ["test", "test:unit", "test:run", "test:ci", "unit"]],
  ["all", ["check", "verify", "validate"]],
  ["lint", ["lint", "lint:check", "lint-check"]],
];

/** Tasks that never end, that rewrite files, or that npm made up as a placeholder. */
const UNUSABLE_TASK =
  /(?:--|:)watch(?:All)?(?!=false)\b|\b(?:nodemon|chokidar)\b|\breact-scripts test\b(?!.*--watchAll=false)|(?:--|:)(?:fix|write)\b|--apply\b|\b(?:tsc|prettier|gofmt)\b[^&|;\n]* -w\b|no test specified/;

const NODE_LOCKFILES = [
  ["pnpm-lock.yaml", "pnpm"],
  ["yarn.lock", "yarn"],
  ["bun.lock", "bun"],
  ["bun.lockb", "bun"],
  ["package-lock.json", "npm"],
  ["npm-shrinkwrap.json", "npm"],
] as const;
type PackageManager = (typeof NODE_LOCKFILES)[number][1];

function readText(folder: string, name: string): string | null {
  try {
    return readFileSync(path.join(folder, name), "utf8");
  } catch {
    return null;
  }
}

/** The lockfile's package manager, from here or a parent folder of the same repository. */
function lockedPackageManager(folder: string): PackageManager | null {
  for (let current = path.resolve(folder); ; current = path.dirname(current)) {
    const found = NODE_LOCKFILES.find(([name]) => existsSync(path.join(current, name)));
    if (found) return found[1];
    if (existsSync(path.join(current, ".git")) || path.dirname(current) === current) return null;
  }
}

/** The first usable task of each kind among the ones a file declares. */
function pickTasks(
  isUsable: (name: string) => boolean,
  toCommand: (name: string) => string,
): Array<readonly [CheckKind, string]> {
  return TASK_NAMES.flatMap(([kind, names]) => {
    const name = names.find(isUsable);
    return name === undefined ? [] : [[kind, toCommand(name)] as const];
  });
}

function nodeChecks(folder: string, manager: PackageManager): Array<readonly [CheckKind, string]> {
  let scripts: Record<string, unknown>;
  try {
    const manifest = JSON.parse(readText(folder, "package.json") ?? "null") as {
      readonly scripts?: Record<string, unknown>;
    } | null;
    scripts = manifest?.scripts ?? {};
  } catch {
    return [];
  }
  return pickTasks(
    (name) => {
      const script = scripts[name];
      // npm runs these two along with it.
      const around = [scripts[`pre${name}`], scripts[`post${name}`]];
      return (
        typeof script === "string" &&
        script.trim() !== "" &&
        !UNUSABLE_TASK.test([script, ...around].join("\n"))
      );
    },
    // `bun test` is Bun's own test runner, not the script.
    (name) => (name === "test" && manager !== "bun" ? `${manager} test` : `${manager} run ${name}`),
  );
}

function pythonChecks(folder: string): Array<readonly [CheckKind, string]> {
  const project = readText(folder, "pyproject.toml") ?? "";
  const settings = ["tox.ini", "setup.cfg", "requirements-dev.txt", "requirements.txt"]
    .map((name) => readText(folder, name) ?? "")
    .join("\n");
  const runner = existsSync(path.join(folder, "uv.lock"))
    ? "uv run "
    : existsSync(path.join(folder, "poetry.lock"))
      ? "poetry run "
      : "";
  const checks: Array<readonly [CheckKind, string]> = [];
  if (project.includes("[tool.mypy")) checks.push(["types", `${runner}mypy .`]);
  if (
    existsSync(path.join(folder, "pytest.ini")) ||
    /\bpytest\b/.test(project) ||
    /\bpytest\b/.test(settings)
  ) {
    checks.push(["test", `${runner}pytest`]);
  }
  if (project.includes("[tool.ruff")) checks.push(["lint", `${runner}ruff check .`]);
  return checks;
}

/** Usable targets in a Makefile or justfile. One that takes arguments can't run on its own. */
function targetsOf(text: string): ReadonlySet<string> {
  // A target's recipe is the indented lines under it.
  const targets = text.matchAll(/^@?([A-Za-z][\w-]*)[ \t]*:(?![=:]).*(?:\r?\n(?:[ \t].*)?)*/gm);
  return new Set(
    [...targets].filter(([recipe]) => !UNUSABLE_TASK.test(recipe)).map((match) => match[1]!),
  );
}

export function findProjectChecks(folder: string): ProjectChecksInspectResult {
  let entries: ReadonlyArray<string>;
  try {
    entries = readdirSync(folder);
  } catch {
    entries = [];
  }
  const has = (name: string) => entries.includes(name);
  const manager = has("package.json") ? lockedPackageManager(folder) : null;

  const found: Array<readonly [CheckKind, string]> = [];
  if (has("package.json")) found.push(...nodeChecks(folder, manager ?? "npm"));
  if (has("Cargo.toml")) found.push(["types", "cargo check"], ["test", "cargo test"]);
  if (has("go.mod")) found.push(["types", "go vet ./..."], ["test", "go test ./..."]);
  found.push(...pythonChecks(folder));
  for (const [tool, name] of [
    ["make", entries.find((entry) => /^(?:GNU)?makefile$/i.test(entry))],
    ["just", entries.find((entry) => /^\.?justfile$/i.test(entry))],
  ] as const) {
    if (name === undefined) continue;
    const targets = targetsOf(readText(folder, name) ?? "");
    found.push(
      ...pickTasks(
        (task) => targets.has(task),
        (task) => `${tool} ${task}`,
      ),
    );
  }

  return {
    suggestions: KIND_ORDER.flatMap((kind) =>
      found
        .filter((entry) => entry[0] === kind)
        .map(([, command]) => ({ ...KINDS[kind], command })),
    ).slice(0, PROJECT_CHECK_SUGGESTIONS_MAX),
    installCommand: manager === null ? null : `${manager} install`,
  };
}

/** Commands whose last trial in a folder passed. Forgotten when the server restarts. */
const passedTrials = new Map<string, OrchestrationVerificationStanding>();
const trialKey = (check: { readonly command: string; readonly cwd: string }) =>
  JSON.stringify([check.cwd, check.command]);

/** A pass the user saw in Set up checks, as a thread would have recorded it. */
export function passedTrialOf(check: {
  readonly command: string;
  readonly cwd: string;
}): OrchestrationVerificationStanding | undefined {
  return passedTrials.get(trialKey(check));
}

export const makeProjectChecks = Effect.gen(function* () {
  const snapshots = yield* ProjectionSnapshotQuery;
  const runner = yield* VerificationRunner;
  const vcsStatus = yield* VcsStatusBroadcaster;
  const worktreePorts = yield* WorktreePorts;

  const projectFolder = (projectId: ProjectId) =>
    snapshots.getProjectShellById(projectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
      Effect.flatMap((project) =>
        project?.kind === "workspace" &&
        statSync(project.workspaceRoot, { throwIfNoEntry: false })?.isDirectory()
          ? Effect.succeed(project.workspaceRoot)
          : Effect.fail(new ProjectChecksError({ detail: "Couldn't find this project's folder." })),
      ),
    );

  const inspect = (input: ProjectChecksInspectInput) =>
    projectFolder(input.projectId).pipe(Effect.map(findProjectChecks));

  /** Runs in the project's own folder, not a thread's: an agent may be mid-change there. */
  const tryCommand = (
    input: ProjectChecksTryInput,
  ): Effect.Effect<ProjectChecksTryResult, ProjectChecksError> =>
    Effect.gen(function* () {
      const cwd = yield* projectFolder(input.projectId);
      const { command } = input;
      const result = yield* runner.run({
        command,
        cwd,
        env: projectScriptRuntimeEnv({
          project: { cwd },
          extraEnv: yield* worktreePorts.environmentFor({ cwd, projectId: input.projectId }),
        }),
        timeoutMs: MAX_VERIFY_TIMEOUT_SECONDS * 1000,
      });
      const passed = result.exitCode === 0 && !result.timedOut;
      if (passed) {
        const at = DateTime.formatIso(yield* DateTime.now);
        passedTrials.set(trialKey({ command, cwd }), {
          outcome: "passed",
          command,
          cwd,
          turnId: null,
          at,
        });
      } else {
        passedTrials.delete(trialKey({ command, cwd }));
      }
      const cause = passed
        ? null
        : verificationFailureCause({
            failedToStart: result.failedToStart === true,
            exitCode: result.exitCode,
            outputTail: result.outputTail,
            packagesMissing: yield* runner.packagesMissing({ command, cwd }),
            setupIncompleteSince: null,
            standing: undefined,
            retryMadeNoEdits: false,
          });
      return {
        outcome: passed
          ? "passed"
          : result.timedOut
            ? "timed_out"
            : cause === "could_not_start" || cause === "packages_missing"
              ? cause
              : "failed",
        durationMs: result.durationMs,
        outputTail: result.outputTail,
        uncommittedChanges:
          !passed &&
          (yield* vcsStatus.refreshLocalStatus(cwd).pipe(
            Effect.map((status) => status.hasWorkingTreeChanges),
            Effect.orElseSucceed(() => false),
          )),
      };
    });

  return { inspect, tryCommand };
});
