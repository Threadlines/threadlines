/**
 * Pull request template detection.
 *
 * Templates are read out of the committed tree (`git ls-tree` + `git cat-file`)
 * rather than off disk. That is deliberate: a worktree can contain a symlink,
 * a junction, or an unrelated working-tree file at any of these paths, and
 * reading it directly would let a checked-out branch decide which host file
 * gets pasted into a model prompt. Blobs reachable from a treeish are always
 * repository content.
 *
 * @module PrTemplateDetection
 */
import * as Effect from "effect/Effect";

import type { ExecuteGitInput, ExecuteGitResult } from "../vcs/GitVcsDriver.ts";
import type {
  GitCommandError,
  GitPrTemplateOption,
  SourceControlProviderKind,
} from "@threadlines/contracts";

export type ExecuteGitCommand = (
  input: ExecuteGitInput,
) => Effect.Effect<ExecuteGitResult, GitCommandError>;

/** Exact GitHub template locations, most specific first. */
export const PR_TEMPLATE_PATHS: ReadonlyArray<string> = [
  ".github/pull_request_template.md",
  ".github/PULL_REQUEST_TEMPLATE.md",
  "pull_request_template.md",
  "PULL_REQUEST_TEMPLATE.md",
  "docs/pull_request_template.md",
  "docs/PULL_REQUEST_TEMPLATE.md",
];

/** GitHub directories that may hold one or more template variants. */
export const PR_TEMPLATE_DIRECTORIES: ReadonlyArray<string> = [
  ".github/PULL_REQUEST_TEMPLATE",
  ".github/pull_request_template",
  "PULL_REQUEST_TEMPLATE",
  "pull_request_template",
  "docs/PULL_REQUEST_TEMPLATE",
  "docs/pull_request_template",
];

/** GitLab merge request template directory (direct markdown files; `Default.md` is default). */
export const GITLAB_MR_TEMPLATE_DIRECTORIES: ReadonlyArray<string> = [
  ".gitlab/merge_request_templates",
];

/** Exact Azure DevOps default pull request template paths, most specific first. */
export const AZURE_DEVOPS_PR_TEMPLATE_PATHS: ReadonlyArray<string> = [
  ".azuredevops/pull_request_template.md",
  ".azuredevops/PULL_REQUEST_TEMPLATE.md",
  ".vsts/pull_request_template.md",
  ".vsts/PULL_REQUEST_TEMPLATE.md",
  "docs/pull_request_template.md",
  "docs/PULL_REQUEST_TEMPLATE.md",
  "pull_request_template.md",
  "PULL_REQUEST_TEMPLATE.md",
];

/** Azure DevOps directories that may hold additional template variants. */
export const AZURE_DEVOPS_PR_TEMPLATE_DIRECTORIES: ReadonlyArray<string> = [
  ".azuredevops/pull_request_template",
  ".azuredevops/PULL_REQUEST_TEMPLATE",
  ".vsts/pull_request_template",
  ".vsts/PULL_REQUEST_TEMPLATE",
  "docs/pull_request_template",
  "docs/PULL_REQUEST_TEMPLATE",
  "pull_request_template",
  "PULL_REQUEST_TEMPLATE",
];

/** Exact Gitea and Forgejo pull request template paths, most specific first. */
export const GITEA_PR_TEMPLATE_PATHS: ReadonlyArray<string> = [
  ".gitea/pull_request_template.md",
  ".gitea/PULL_REQUEST_TEMPLATE.md",
  ".forgejo/pull_request_template.md",
  ".forgejo/PULL_REQUEST_TEMPLATE.md",
  ".github/pull_request_template.md",
  ".github/PULL_REQUEST_TEMPLATE.md",
  "pull_request_template.md",
  "PULL_REQUEST_TEMPLATE.md",
  "docs/pull_request_template.md",
  "docs/PULL_REQUEST_TEMPLATE.md",
];

/** Gitea and Forgejo directories that may hold multiple template variants. */
export const GITEA_PR_TEMPLATE_DIRECTORIES: ReadonlyArray<string> = [
  ".gitea/PULL_REQUEST_TEMPLATE",
  ".gitea/pull_request_template",
  ".forgejo/PULL_REQUEST_TEMPLATE",
  ".forgejo/pull_request_template",
  ".github/PULL_REQUEST_TEMPLATE",
  ".github/pull_request_template",
  "PULL_REQUEST_TEMPLATE",
  "pull_request_template",
  "docs/PULL_REQUEST_TEMPLATE",
  "docs/pull_request_template",
];

/** Official Bitbucket Cloud pull request template path. */
export const BITBUCKET_PR_TEMPLATE_PATHS: ReadonlyArray<string> = [
  ".bitbucket/pull_request_template.md",
];

/** Additional Bitbucket template file locations offered as explicit Threadlines choices. */
export const BITBUCKET_PR_TEMPLATE_EXTRA_PATHS: ReadonlyArray<string> = [
  ".bitbucket/PULL_REQUEST_TEMPLATE.md",
  "pull_request_template.md",
  "PULL_REQUEST_TEMPLATE.md",
  "docs/pull_request_template.md",
  "docs/PULL_REQUEST_TEMPLATE.md",
];

/** Bitbucket directories offered as explicit Threadlines template choices. */
export const BITBUCKET_PR_TEMPLATE_DIRECTORIES: ReadonlyArray<string> = [
  ".bitbucket/pull_request_template",
  ".bitbucket/PULL_REQUEST_TEMPLATE",
  "pull_request_template",
  "PULL_REQUEST_TEMPLATE",
  "docs/pull_request_template",
  "docs/PULL_REQUEST_TEMPLATE",
];

/** Cap on the tree listing. A repository that needs more than this to list a
 *  handful of known paths is not one we want to keep parsing. */
const TREE_LISTING_MAX_OUTPUT_BYTES = 100_000;
/** Cap on a single template blob. */
const TEMPLATE_MAX_OUTPUT_BYTES = 8_000;
/** Hard cap on how many templates are read for a repository preview picker. */
const MAX_PR_TEMPLATES = 20;
const TRUNCATION_MARKER = "\n\n[truncated]";
const GIT_TIMEOUT_MS = 10_000;

/** Regular files only. Symlinks (120000), gitlinks (160000), and trees are
 *  never templates. */
const BLOB_FILE_MODES: ReadonlySet<string> = new Set(["100644", "100755"]);
const OBJECT_ID_PATTERN = /^[0-9a-f]{40,64}$/;

interface TemplateBlob {
  readonly path: string;
  readonly objectId: string;
}

interface ProviderTemplateRules {
  readonly defaultPaths: ReadonlyArray<string>;
  readonly extraPaths?: ReadonlyArray<string>;
  readonly directories: ReadonlyArray<string>;
  readonly directoryDefaultFilename?: string;
  readonly allowImplicitSingleDefault?: boolean;
}

function templateRulesForProvider(
  providerKind: SourceControlProviderKind | "unknown" | undefined,
): ProviderTemplateRules | null {
  switch (providerKind ?? "github") {
    case "github":
      return {
        defaultPaths: PR_TEMPLATE_PATHS,
        directories: PR_TEMPLATE_DIRECTORIES,
      };
    case "gitlab":
      return {
        defaultPaths: [],
        directories: GITLAB_MR_TEMPLATE_DIRECTORIES,
        directoryDefaultFilename: "default.md",
      };
    case "azure-devops":
      return {
        defaultPaths: AZURE_DEVOPS_PR_TEMPLATE_PATHS,
        directories: AZURE_DEVOPS_PR_TEMPLATE_DIRECTORIES,
      };
    case "gitea":
      return {
        defaultPaths: GITEA_PR_TEMPLATE_PATHS,
        directories: GITEA_PR_TEMPLATE_DIRECTORIES,
      };
    case "bitbucket":
      return {
        defaultPaths: BITBUCKET_PR_TEMPLATE_PATHS,
        extraPaths: BITBUCKET_PR_TEMPLATE_EXTRA_PATHS,
        directories: BITBUCKET_PR_TEMPLATE_DIRECTORIES,
        allowImplicitSingleDefault: false,
      };
    case "unknown":
      return null;
  }
}

/**
 * Parse `git ls-tree -r -z --full-tree` output. Records are
 * `<mode> SP <type> SP <object> TAB <path>` separated by NUL.
 */
export function parseTreeBlobs(stdout: string): ReadonlyArray<TemplateBlob> {
  const blobs: TemplateBlob[] = [];
  for (const record of stdout.split("\0")) {
    if (record.length === 0) continue;
    const tabIndex = record.indexOf("\t");
    if (tabIndex < 0) continue;

    const [mode, type, objectId] = record.slice(0, tabIndex).split(/\s+/);
    const path = record.slice(tabIndex + 1);
    if (type !== "blob" || path.length === 0) continue;
    if (mode === undefined || !BLOB_FILE_MODES.has(mode)) continue;
    if (objectId === undefined || !OBJECT_ID_PATTERN.test(objectId)) continue;

    blobs.push({ path, objectId });
  }
  return blobs;
}

function isDirectChildMarkdown(path: string, directory: string): boolean {
  const prefix = `${directory}/`;
  if (!path.startsWith(prefix)) return false;
  const remainder = path.slice(prefix.length);
  return (
    remainder.length > 0 && !remainder.includes("/") && remainder.toLowerCase().endsWith(".md")
  );
}

function templateDisplayName(path: string, isDefaultFile: boolean): string {
  if (isDefaultFile) {
    return "Default";
  }
  const fileName = path.split("/").at(-1) ?? path;
  const stem = fileName.replace(/\.md$/iu, "").trim();
  return stem.length > 0 ? stem : fileName;
}

export interface DetectPrTemplateInput {
  readonly cwd: string;
  /** Commit-ish the template should be read from, usually the PR base branch. */
  readonly treeish: string;
  /** Hosting provider whose repository template paths should be scanned. Defaults to GitHub. */
  readonly providerKind?: SourceControlProviderKind | "unknown";
  readonly executeGit: ExecuteGitCommand;
}

const readPrTemplates = Effect.fn("readPrTemplates")(function* (input: DetectPrTemplateInput) {
  const rules = templateRulesForProvider(input.providerKind);
  if (rules === null) {
    return [] as ReadonlyArray<GitPrTemplateOption>;
  }

  const searchPaths = [...rules.defaultPaths, ...(rules.extraPaths ?? []), ...rules.directories];
  if (searchPaths.length === 0) {
    return [] as ReadonlyArray<GitPrTemplateOption>;
  }

  const listing = yield* input.executeGit({
    operation: "PrTemplateDetection.listTemplates",
    cwd: input.cwd,
    args: ["ls-tree", "-r", "-z", "--full-tree", input.treeish, "--", ...searchPaths],
    timeoutMs: GIT_TIMEOUT_MS,
    maxOutputBytes: TREE_LISTING_MAX_OUTPUT_BYTES,
    appendTruncationMarker: false,
  });

  // A truncated listing may have cut a record mid-path, so no entry can be
  // trusted to point at the object it claims.
  if (listing.stdoutTruncated) {
    return [] as ReadonlyArray<GitPrTemplateOption>;
  }

  const blobs = parseTreeBlobs(listing.stdout);
  if (blobs.length === 0) {
    return [] as ReadonlyArray<GitPrTemplateOption>;
  }
  const blobsByPath = new Map(blobs.map((blob) => [blob.path, blob] as const));

  const readTemplate = Effect.fn("detectPrTemplate.readTemplate")(function* (objectId: string) {
    const result = yield* input.executeGit({
      operation: "PrTemplateDetection.readTemplate",
      cwd: input.cwd,
      args: ["cat-file", "blob", objectId],
      timeoutMs: GIT_TIMEOUT_MS,
      maxOutputBytes: TEMPLATE_MAX_OUTPUT_BYTES,
      appendTruncationMarker: false,
    });
    const content = result.stdoutTruncated ? `${result.stdout}${TRUNCATION_MARKER}` : result.stdout;
    return content.trim().length > 0 ? content : null;
  });

  const collected: GitPrTemplateOption[] = [];
  const seenPaths = new Set<string>();
  let hasDefault = false;

  for (const templatePath of rules.defaultPaths) {
    if (collected.length >= MAX_PR_TEMPLATES) break;
    const blob = blobsByPath.get(templatePath);
    if (!blob || seenPaths.has(blob.path)) continue;
    const content = yield* readTemplate(blob.objectId);
    if (content === null) continue;
    seenPaths.add(blob.path);
    const isDefault = !hasDefault;
    hasDefault = true;
    collected.push({
      path: blob.path,
      name: templateDisplayName(blob.path, isDefault),
      content,
      isDefault,
    });
  }

  for (const templatePath of rules.extraPaths ?? []) {
    if (collected.length >= MAX_PR_TEMPLATES) break;
    const blob = blobsByPath.get(templatePath);
    if (!blob || seenPaths.has(blob.path)) continue;
    const content = yield* readTemplate(blob.objectId);
    if (content === null) continue;
    seenPaths.add(blob.path);
    collected.push({
      path: blob.path,
      name: templateDisplayName(blob.path, false),
      content,
      isDefault: false,
    });
  }

  for (const directory of rules.directories) {
    if (collected.length >= MAX_PR_TEMPLATES) break;
    const candidates = blobs
      .filter((blob) => isDirectChildMarkdown(blob.path, directory))
      .toSorted((left, right) => left.path.localeCompare(right.path));
    for (const candidate of candidates) {
      if (collected.length >= MAX_PR_TEMPLATES) break;
      if (seenPaths.has(candidate.path)) continue;
      const content = yield* readTemplate(candidate.objectId);
      if (content === null) continue;
      seenPaths.add(candidate.path);
      const fileNameLower = (candidate.path.split("/").at(-1) ?? "").toLowerCase();
      const matchesDirectoryDefault =
        rules.directoryDefaultFilename !== undefined &&
        fileNameLower === rules.directoryDefaultFilename &&
        !hasDefault;
      if (matchesDirectoryDefault) {
        hasDefault = true;
      }
      collected.push({
        path: candidate.path,
        name: templateDisplayName(candidate.path, matchesDirectoryDefault),
        content,
        isDefault: matchesDirectoryDefault,
      });
    }
  }

  // Keep the default template first in picker order when one exists.
  collected.sort((left, right) => {
    if (left.isDefault !== right.isDefault) {
      return left.isDefault ? -1 : 1;
    }
    return 0;
  });

  return collected as ReadonlyArray<GitPrTemplateOption>;
});

/**
 * List pull/merge request templates in `treeish` for the given hosting provider.
 * Returns an empty list on hosts without file-based templates or on git errors.
 */
export const listPrTemplates = (
  input: DetectPrTemplateInput,
): Effect.Effect<ReadonlyArray<GitPrTemplateOption>, never> =>
  readPrTemplates(input).pipe(Effect.orElseSucceed(() => []));

/**
 * Pick the single implicit default template from a template list, or `null`
 * when no explicit default exists and multiple variants force a choice (or the
 * provider only auto-applies explicit default paths, such as Bitbucket Cloud).
 */
export function selectDefaultPrTemplate(
  templates: ReadonlyArray<GitPrTemplateOption>,
  providerKind?: SourceControlProviderKind | "unknown",
): GitPrTemplateOption | null {
  const explicitDefault = templates.find((template) => template.isDefault);
  if (explicitDefault) {
    return explicitDefault;
  }
  const rules = templateRulesForProvider(providerKind);
  if (rules?.allowImplicitSingleDefault === false) {
    return null;
  }
  return templates.length === 1 ? (templates[0] ?? null) : null;
}

/**
 * Read the repository's default pull request template out of `treeish`, or
 * `null` when there is no template, more than one non-default variant exists,
 * or git fails for any reason. Detection is best effort: it never fails the PR.
 */
export const detectPrTemplate = (
  input: DetectPrTemplateInput,
): Effect.Effect<string | null, never> =>
  listPrTemplates(input).pipe(
    Effect.map(
      (templates) => selectDefaultPrTemplate(templates, input.providerKind)?.content ?? null,
    ),
  );
