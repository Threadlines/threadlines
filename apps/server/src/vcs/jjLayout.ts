// @effect-diagnostics nodeBuiltinImport:off
import { createHash } from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { areFilesystemPathsEqual } from "@threadlines/shared/path";
import * as Effect from "effect/Effect";

export interface NearestVcsMarker {
  /** Directory containing the nearest `.jj` and/or `.git` entry. */
  readonly rootDir: string;
  readonly hasJj: boolean;
  readonly hasGit: boolean;
  /** True when `.jj/repo` is a regular file (a secondary `jj` workspace). */
  readonly isJjSecondaryWorkspace: boolean;
  /** True when `.git` is a regular file (a linked Git worktree). */
  readonly isGitLinkedWorktree: boolean;
}

export interface JjWorkspaceLayout {
  /** Workspace root directory containing `.jj/`. */
  readonly workspaceRoot: string;
  /** Canonical real path of `workspaceRoot` (or `workspaceRoot` if `realpath` fails). */
  readonly realWorkspaceRoot: string;
  /** `<workspaceRoot>/.jj` directory. */
  readonly dotJjDir: string;
  /** Canonical `<main>/.jj/repo` directory shared by all workspaces of the repository. */
  readonly jjRepoDir: string;
  /** Real path of `jjRepoDir`. */
  readonly realJjRepoDir: string;
  /** Main workspace root (`<main>`), or null if `jjRepoDir` is stored outside `.jj/repo`. */
  readonly mainWorkspaceRoot: string | null;
  /** True when `<workspaceRoot>/.jj/repo` is a pointer file (secondary workspace). */
  readonly isSecondaryWorkspace: boolean;
  /** Resolved backing Git directory (`<main>/.git` or `<jjRepoDir>/store/git`), or null for non-Git backends. */
  readonly backingGitDir: string | null;
  /** Real path of `backingGitDir`, or null. */
  readonly realBackingGitDir: string | null;
  /** True when this workspace also has a `.git` entry or points directly at `<workspaceRoot>/.git`. */
  readonly colocated: boolean;
  /**
   * True only when this is the primary workspace AND its backing `.git` folder
   * sits directly inside `workspaceRoot`. Only in that case does this workspace
   * share the same working tree as Git's primary checkout (`checkoutId = "."`).
   */
  readonly sharesPrimaryGitWorkingTree: boolean;
}

export interface RecordedJjWorkspaceEntry {
  readonly path: string;
  readonly createdAt: string;
  /**
   * Filesystem identity (`dev:ino:birthtimeMs`) of the workspace folder when
   * Threadlines created it, used to verify the folder was not forgotten and
   * recreated externally at the same name or path.
   */
  readonly folderIdentity?: string;
}

export function readJjFolderIdentitySync(folderPath: string): string | null {
  try {
    const info = NodeFS.statSync(folderPath, { bigint: true });
    const birthMs =
      info.birthtime instanceof Date && Number.isFinite(info.birthtime.getTime())
        ? String(info.birthtime.getTime())
        : "";
    return `${info.dev}:${info.ino}:${birthMs}`;
  } catch {
    return null;
  }
}

export interface RecordedJjWorkspacesFile {
  readonly workspaces: Record<string, RecordedJjWorkspaceEntry>;
}

export interface RecordedJjWorkspaceStateFile {
  readonly activeBookmarks: Record<string, string>;
}

const THREADLINES_JJ_WORKSPACES_FILE = "threadlines-workspaces.json";
const THREADLINES_JJ_WORKSPACE_STATE_FILE = "threadlines-workspace-state.json";

function safeRealPathSync(value: string): string {
  try {
    return NodeFS.realpathSync.native(value);
  } catch {
    return NodePath.resolve(value);
  }
}

function safeStatSync(value: string): NodeFS.Stats | null {
  try {
    return NodeFS.statSync(value);
  } catch {
    return null;
  }
}

function safeReadTextSync(value: string): string | null {
  try {
    return NodeFS.readFileSync(value, "utf8");
  } catch {
    return null;
  }
}

function isValidJjRepoDirSync(candidate: string): boolean {
  const stat = safeStatSync(candidate);
  if (!stat?.isDirectory()) {
    return false;
  }
  const hasStore = safeStatSync(NodePath.join(candidate, "store"))?.isDirectory() === true;
  const hasOpHeads = safeStatSync(NodePath.join(candidate, "op_heads"))?.isDirectory() === true;
  return hasStore || hasOpHeads;
}

function isValidGitDirSync(candidate: string): boolean {
  const stat = safeStatSync(candidate);
  if (!stat?.isDirectory()) {
    return false;
  }
  const hasObjects = safeStatSync(NodePath.join(candidate, "objects"))?.isDirectory() === true;
  const hasHead = safeStatSync(NodePath.join(candidate, "HEAD"))?.isFile() === true;
  return hasObjects && hasHead;
}

/**
 * Walks upward from `cwd` to locate the nearest directory containing a `.jj`
 * directory and/or a `.git` file or directory. Never spawns a subprocess.
 */
export function findNearestVcsMarkerSync(cwd: string): NearestVcsMarker | null {
  if (cwd.trim().length === 0) {
    return null;
  }
  let current = NodePath.resolve(cwd);
  const startStat = safeStatSync(current);
  if (startStat === null) {
    return null;
  }
  if (!startStat.isDirectory()) {
    current = NodePath.dirname(current);
  }

  while (true) {
    const dotJjPath = NodePath.join(current, ".jj");
    const dotJjStat = safeStatSync(dotJjPath);
    const hasJj = dotJjStat?.isDirectory() === true;
    const jjRepoStat = hasJj ? safeStatSync(NodePath.join(dotJjPath, "repo")) : null;
    const isJjSecondaryWorkspace = hasJj && jjRepoStat?.isFile() === true;
    const validJj =
      hasJj && jjRepoStat !== null && (jjRepoStat.isDirectory() || jjRepoStat.isFile());

    const dotGitPath = NodePath.join(current, ".git");
    const dotGitStat = safeStatSync(dotGitPath);
    const hasGit = dotGitStat !== null && (dotGitStat.isDirectory() || dotGitStat.isFile());
    const isGitLinkedWorktree = hasGit && dotGitStat.isFile();

    if (validJj || hasGit) {
      return {
        rootDir: current,
        hasJj: validJj,
        hasGit,
        isJjSecondaryWorkspace: validJj && isJjSecondaryWorkspace,
        isGitLinkedWorktree,
      };
    }

    const parent = NodePath.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

/**
 * Resolves the Jujutsu workspace layout for `cwd` (walking upward if `cwd` is
 * inside a subdirectory of a workspace). Handles primary workspaces
 * (`.jj/repo/` directory), secondary workspaces (`.jj/repo` pointer file),
 * colocated repositories (`store/git_target -> ../../../.git`), separate
 * working copies (`--git-repo=...`), and internal bare Git stores
 * (`store/git_target -> git`).
 */
export function resolveJjWorkspaceLayoutSync(cwd: string): JjWorkspaceLayout | null {
  if (cwd.trim().length === 0) {
    return null;
  }
  let current = NodePath.resolve(cwd);
  const startStat = safeStatSync(current);
  if (startStat === null) {
    return null;
  }
  if (!startStat.isDirectory()) {
    current = NodePath.dirname(current);
  }

  let workspaceRoot: string | null = null;
  let dotJjDir: string | null = null;
  let jjRepoStat: NodeFS.Stats | null = null;

  while (true) {
    const candidateDotJj = NodePath.join(current, ".jj");
    const dotJjStat = safeStatSync(candidateDotJj);
    if (dotJjStat?.isDirectory()) {
      const candidateRepoStat = safeStatSync(NodePath.join(candidateDotJj, "repo"));
      if (
        candidateRepoStat !== null &&
        (candidateRepoStat.isDirectory() || candidateRepoStat.isFile())
      ) {
        workspaceRoot = current;
        dotJjDir = candidateDotJj;
        jjRepoStat = candidateRepoStat;
        break;
      }
    }
    const parent = NodePath.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }

  if (workspaceRoot === null || dotJjDir === null || jjRepoStat === null) {
    return null;
  }

  const isSecondaryWorkspace = jjRepoStat.isFile();
  let jjRepoDir: string;
  if (isSecondaryWorkspace) {
    const rawPointer = safeReadTextSync(NodePath.join(dotJjDir, "repo"))?.trim();
    if (!rawPointer) {
      return null;
    }
    jjRepoDir = NodePath.resolve(dotJjDir, rawPointer);
  } else {
    jjRepoDir = NodePath.join(dotJjDir, "repo");
  }

  if (!isValidJjRepoDirSync(jjRepoDir)) {
    return null;
  }

  const realWorkspaceRoot = safeRealPathSync(workspaceRoot);
  const realJjRepoDir = safeRealPathSync(jjRepoDir);

  const mainWorkspaceRoot =
    NodePath.basename(realJjRepoDir) === "repo" &&
    NodePath.basename(NodePath.dirname(realJjRepoDir)) === ".jj"
      ? NodePath.dirname(NodePath.dirname(realJjRepoDir))
      : null;

  const storeDir = NodePath.join(realJjRepoDir, "store");
  const gitTargetRaw = safeReadTextSync(NodePath.join(storeDir, "git_target"))?.trim();
  let backingGitDir: string | null = null;
  let realBackingGitDir: string | null = null;
  if (gitTargetRaw && gitTargetRaw.length > 0) {
    const candidateGitDir = NodePath.resolve(storeDir, gitTargetRaw);
    if (isValidGitDirSync(candidateGitDir)) {
      backingGitDir = candidateGitDir;
      realBackingGitDir = safeRealPathSync(candidateGitDir);
    }
  } else {
    // Older or internal non-colocated repos may store the bare git directory directly at store/git.
    const defaultInternalGit = NodePath.join(storeDir, "git");
    if (isValidGitDirSync(defaultInternalGit)) {
      backingGitDir = defaultInternalGit;
      realBackingGitDir = safeRealPathSync(defaultInternalGit);
    }
  }

  const workspaceDotGit = safeStatSync(NodePath.join(realWorkspaceRoot, ".git"));
  const hasWorkspaceDotGit =
    workspaceDotGit !== null && (workspaceDotGit.isDirectory() || workspaceDotGit.isFile());
  const backingGitInsideWorkspace =
    realBackingGitDir !== null &&
    NodePath.basename(realBackingGitDir) === ".git" &&
    areFilesystemPathsEqual(NodePath.dirname(realBackingGitDir), realWorkspaceRoot);
  const colocated = hasWorkspaceDotGit || backingGitInsideWorkspace;
  const sharesPrimaryGitWorkingTree =
    !isSecondaryWorkspace && backingGitInsideWorkspace && workspaceDotGit?.isDirectory() === true;

  return {
    workspaceRoot,
    realWorkspaceRoot,
    dotJjDir,
    jjRepoDir,
    realJjRepoDir,
    mainWorkspaceRoot,
    isSecondaryWorkspace,
    backingGitDir,
    realBackingGitDir,
    colocated,
    sharesPrimaryGitWorkingTree,
  };
}

export const findNearestVcsMarker = (cwd: string): Effect.Effect<NearestVcsMarker | null> =>
  Effect.sync(() => findNearestVcsMarkerSync(cwd));

export const resolveJjWorkspaceLayout = (cwd: string): Effect.Effect<JjWorkspaceLayout | null> =>
  Effect.sync(() => resolveJjWorkspaceLayoutSync(cwd));

export interface JjAncestryInspection {
  /** Nearest `.jj` entry whose workspace layout could not be validated (e.g. broken `.jj/repo` pointer). */
  readonly brokenDotJjPath: string | null;
  /** All valid enclosing Jujutsu workspaces from nearest to outermost. */
  readonly layouts: ReadonlyArray<JjWorkspaceLayout>;
}

/**
 * Walks every ancestor from `cwd` to the filesystem root, inspecting every
 * `.jj` entry (via `lstatSync` so broken symlinks, regular files, and stale
 * `.jj/repo` pointers are surfaced instead of skipped).
 */
export function inspectJjAncestrySync(cwd: string): JjAncestryInspection {
  if (cwd.trim().length === 0) {
    return { brokenDotJjPath: null, layouts: [] };
  }
  let current = NodePath.resolve(cwd);
  const startStat = safeStatSync(current);
  if (startStat === null) {
    return { brokenDotJjPath: null, layouts: [] };
  }
  if (!startStat.isDirectory()) {
    current = NodePath.dirname(current);
  }

  const layouts: JjWorkspaceLayout[] = [];
  const seenRoots = new Set<string>();

  while (true) {
    const candidateDotJj = NodePath.join(current, ".jj");
    let dotJjLstat: NodeFS.Stats | null = null;
    try {
      dotJjLstat = NodeFS.lstatSync(candidateDotJj);
    } catch {
      dotJjLstat = null;
    }
    if (dotJjLstat !== null) {
      if (dotJjLstat.isSymbolicLink() || !dotJjLstat.isDirectory()) {
        return { brokenDotJjPath: candidateDotJj, layouts };
      }
      const resolved = resolveJjWorkspaceLayoutSync(current);
      if (
        resolved === null ||
        !areFilesystemPathsEqual(resolved.realWorkspaceRoot, safeRealPathSync(current))
      ) {
        return { brokenDotJjPath: candidateDotJj, layouts };
      }
      if (!seenRoots.has(resolved.realWorkspaceRoot)) {
        seenRoots.add(resolved.realWorkspaceRoot);
        layouts.push(resolved);
      }
    }
    const parent = NodePath.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  return { brokenDotJjPath: null, layouts };
}

/**
 * Returns the backing Git directory when `cwd` is directly a Jujutsu workspace
 * root (or inside one) with a valid Git backend store, else null.
 */
export function resolveJjBackingGitDirSync(cwd: string): string | null {
  return resolveJjWorkspaceLayoutSync(cwd)?.realBackingGitDir ?? null;
}

/**
 * Returns `{ GIT_DIR: layout.realBackingGitDir }` for pure `.jj` and secondary
 * `jj` workspaces where no `.git` entry exists in the nearest repository root,
 * so external CLIs (`gh`, `glab`, `az`, `git`) can resolve remotes without
 * failing with "not a git repository". Returns `{}` for Git, nested Git, and
 * colocated repositories.
 */
export function jjBackingGitEnvSync(cwd: string): NodeJS.ProcessEnv {
  const marker = findNearestVcsMarkerSync(cwd);
  if (marker === null || !marker.hasJj || marker.hasGit) {
    return {};
  }
  const layout = resolveJjWorkspaceLayoutSync(marker.rootDir);
  if (layout === null || layout.colocated || layout.realBackingGitDir === null) {
    return {};
  }
  return { GIT_DIR: layout.realBackingGitDir };
}

/**
 * Computes a collision-free checkpoint `checkoutId` for a Jujutsu workspace.
 * Only a primary colocated workspace whose `.git/` lives directly inside the
 * workspace root reuses Git's `"."` checkout ID; secondary workspaces,
 * non-colocated workspaces, and `--git-repo=...` separate working copies always
 * get a distinct workspace-scoped ID so reverts cannot cross workspaces.
 */
export function resolveJjCheckpointCheckoutId(
  layout: JjWorkspaceLayout,
  workspaceName: string,
): string {
  if (layout.sharesPrimaryGitWorkingTree) {
    return ".";
  }
  const pathDigest = createHash("sha256")
    .update(layout.realWorkspaceRoot)
    .digest("hex")
    .slice(0, 12);
  const safeName = workspaceName.trim().replaceAll(/\s+/gu, "_") || "workspace";
  return `jj-workspace:${safeName}:${pathDigest}`;
}

/**
 * True when `childPath` is strictly inside `parentDir` (correctly rejecting
 * sibling names like `..main` whose `path.relative` starts with `..` without
 * being a parent traversal).
 */
export function isPathStrictlyWithin(parentDir: string, childPath: string): boolean {
  const relative = NodePath.relative(parentDir, childPath);
  if (relative.length === 0 || NodePath.isAbsolute(relative)) {
    return false;
  }
  return (
    relative !== ".." && !relative.startsWith(`..${NodePath.sep}`) && !relative.startsWith("../")
  );
}

/**
 * True when `targetPath` is the same directory as, or an ancestor of, `childPath`.
 */
function isSameOrAncestorPath(ancestorCandidate: string, childPath: string): boolean {
  const realAncestor = safeRealPathSync(ancestorCandidate);
  const realChild = safeRealPathSync(childPath);
  if (areFilesystemPathsEqual(realAncestor, realChild)) {
    return true;
  }
  return isPathStrictlyWithin(realAncestor, realChild);
}

/**
 * Guards workspace deletion: returns a non-null refusal reason when removing
 * `targetPath` would delete the primary workspace, the shared `.jj/repo` store,
 * or the shared backing Git directory.
 */
export function refusalReasonForRemovingJjWorkspaceSync(
  currentLayout: JjWorkspaceLayout,
  targetPath: string,
): string | null {
  const targetLayout = resolveJjWorkspaceLayoutSync(targetPath);
  if (targetLayout === null) {
    return `Path "${targetPath}" is not a valid Jujutsu workspace.`;
  }
  if (!areFilesystemPathsEqual(targetLayout.realWorkspaceRoot, safeRealPathSync(targetPath))) {
    return `Path "${targetPath}" is inside another Jujutsu workspace rather than a workspace root.`;
  }
  if (!areFilesystemPathsEqual(targetLayout.realJjRepoDir, currentLayout.realJjRepoDir)) {
    return `Workspace "${targetPath}" does not belong to the same Jujutsu repository.`;
  }
  if (!targetLayout.isSecondaryWorkspace) {
    return "Cannot remove the main Jujutsu workspace.";
  }
  if (isSameOrAncestorPath(targetLayout.realWorkspaceRoot, currentLayout.realJjRepoDir)) {
    return "Cannot remove a workspace directory that contains the shared .jj/repo store.";
  }
  if (
    currentLayout.realBackingGitDir !== null &&
    isSameOrAncestorPath(targetLayout.realWorkspaceRoot, currentLayout.realBackingGitDir)
  ) {
    return "Cannot remove a workspace directory that contains the shared backing Git directory.";
  }
  if (
    currentLayout.mainWorkspaceRoot !== null &&
    areFilesystemPathsEqual(targetLayout.realWorkspaceRoot, currentLayout.mainWorkspaceRoot)
  ) {
    return "Cannot remove the main Jujutsu workspace.";
  }
  return null;
}

function writeJsonAtomicSync(filePath: string, payload: unknown): void {
  const dir = NodePath.dirname(filePath);
  const tempPath = NodePath.join(
    dir,
    `.${NodePath.basename(filePath)}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}`,
  );
  try {
    NodeFS.writeFileSync(tempPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    NodeFS.renameSync(tempPath, filePath);
  } catch {
    try {
      NodeFS.rmSync(tempPath, { force: true });
    } catch {
      // ignore temp cleanup failure
    }
  }
}

export function readRecordedJjWorkspacesSync(jjRepoDir: string): RecordedJjWorkspacesFile {
  const raw = safeReadTextSync(NodePath.join(jjRepoDir, THREADLINES_JJ_WORKSPACES_FILE));
  if (!raw) {
    return { workspaces: {} };
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "workspaces" in parsed &&
      typeof (parsed as { workspaces?: unknown }).workspaces === "object" &&
      (parsed as { workspaces?: unknown }).workspaces !== null
    ) {
      const out: Record<string, RecordedJjWorkspaceEntry> = {};
      for (const [name, entry] of Object.entries(
        (parsed as { workspaces: Record<string, unknown> }).workspaces,
      )) {
        if (
          typeof entry === "object" &&
          entry !== null &&
          typeof (entry as { path?: unknown }).path === "string" &&
          (entry as { path: string }).path.trim().length > 0
        ) {
          out[name] = {
            path: (entry as { path: string }).path,
            createdAt:
              typeof (entry as { createdAt?: unknown }).createdAt === "string"
                ? (entry as { createdAt: string }).createdAt
                : "",
            ...(typeof (entry as { folderIdentity?: unknown }).folderIdentity === "string" &&
            (entry as { folderIdentity: string }).folderIdentity.length > 0
              ? { folderIdentity: (entry as { folderIdentity: string }).folderIdentity }
              : {}),
          };
        }
      }
      return { workspaces: out };
    }
  } catch {
    // ignore corrupt metadata file
  }
  return { workspaces: {} };
}

export function recordJjWorkspacePathSync(
  jjRepoDir: string,
  workspaceName: string,
  workspacePath: string,
): void {
  const current = readRecordedJjWorkspacesSync(jjRepoDir);
  const realPath = safeRealPathSync(workspacePath);
  const folderIdentity = readJjFolderIdentitySync(realPath);
  const next: RecordedJjWorkspacesFile = {
    workspaces: {
      ...current.workspaces,
      [workspaceName]: {
        path: realPath,
        createdAt: new Date().toISOString(),
        ...(folderIdentity !== null ? { folderIdentity } : {}),
      },
    },
  };
  writeJsonAtomicSync(NodePath.join(jjRepoDir, THREADLINES_JJ_WORKSPACES_FILE), next);
}

export function forgetRecordedJjWorkspaceSync(jjRepoDir: string, workspaceName: string): void {
  const current = readRecordedJjWorkspacesSync(jjRepoDir);
  if (!(workspaceName in current.workspaces)) {
    return;
  }
  const rest = { ...current.workspaces };
  delete rest[workspaceName];
  writeJsonAtomicSync(NodePath.join(jjRepoDir, THREADLINES_JJ_WORKSPACES_FILE), {
    workspaces: rest,
  });
}

/** The recorded active bookmark of every workspace that has one, by workspace name. */
export function readJjActiveBookmarksSync(jjRepoDir: string): ReadonlyMap<string, string> {
  const raw = safeReadTextSync(NodePath.join(jjRepoDir, THREADLINES_JJ_WORKSPACE_STATE_FILE));
  if (!raw) {
    return new Map();
  }
  try {
    const parsed = JSON.parse(raw) as { activeBookmarks?: unknown } | null;
    return new Map(
      Object.entries(parsed?.activeBookmarks ?? {}).flatMap(([workspaceName, value]) =>
        typeof value === "string" && value.trim().length > 0
          ? [[workspaceName, value.trim()] as const]
          : [],
      ),
    );
  } catch {
    // ignore corrupt state file
    return new Map();
  }
}

export function readJjWorkspaceActiveBookmarkSync(
  jjRepoDir: string,
  workspaceName: string,
): string | null {
  return readJjActiveBookmarksSync(jjRepoDir).get(workspaceName) ?? null;
}

export function writeJjWorkspaceActiveBookmarkSync(
  jjRepoDir: string,
  workspaceName: string,
  bookmark: string | null,
): void {
  const filePath = NodePath.join(jjRepoDir, THREADLINES_JJ_WORKSPACE_STATE_FILE);
  const raw = safeReadTextSync(filePath);
  const activeBookmarks: Record<string, string> = {};
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        "activeBookmarks" in parsed &&
        typeof (parsed as { activeBookmarks?: unknown }).activeBookmarks === "object" &&
        (parsed as { activeBookmarks?: unknown }).activeBookmarks !== null
      ) {
        for (const [key, val] of Object.entries(
          (parsed as { activeBookmarks: Record<string, unknown> }).activeBookmarks,
        )) {
          if (typeof val === "string" && val.trim().length > 0) {
            activeBookmarks[key] = val.trim();
          }
        }
      }
    } catch {
      // reset corrupt state file
    }
  }
  if (bookmark === null || bookmark.trim().length === 0) {
    delete activeBookmarks[workspaceName];
  } else {
    activeBookmarks[workspaceName] = bookmark.trim();
  }
  writeJsonAtomicSync(filePath, { activeBookmarks } satisfies RecordedJjWorkspaceStateFile);
}

/**
 * Updates or removes every stored workspace active-bookmark hint matching
 * `oldBookmark` across all workspaces of the repository (used when a bookmark
 * is deleted or renamed).
 */
export function updateJjWorkspaceActiveBookmarkHintsSync(
  jjRepoDir: string,
  oldBookmark: string,
  newBookmark: string | null,
): void {
  const filePath = NodePath.join(jjRepoDir, THREADLINES_JJ_WORKSPACE_STATE_FILE);
  const raw = safeReadTextSync(filePath);
  if (!raw) {
    return;
  }
  const activeBookmarks: Record<string, string> = {};
  let changed = false;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      !("activeBookmarks" in parsed) ||
      typeof (parsed as { activeBookmarks?: unknown }).activeBookmarks !== "object" ||
      (parsed as { activeBookmarks?: unknown }).activeBookmarks === null
    ) {
      return;
    }
    const replacement = newBookmark?.trim() ?? "";
    for (const [key, val] of Object.entries(
      (parsed as { activeBookmarks: Record<string, unknown> }).activeBookmarks,
    )) {
      if (typeof val !== "string" || val.trim().length === 0) {
        continue;
      }
      const trimmed = val.trim();
      if (trimmed === oldBookmark) {
        changed = true;
        if (replacement.length > 0) {
          activeBookmarks[key] = replacement;
        }
      } else {
        activeBookmarks[key] = trimmed;
      }
    }
  } catch {
    return;
  }
  if (!changed) {
    return;
  }
  writeJsonAtomicSync(filePath, { activeBookmarks } satisfies RecordedJjWorkspaceStateFile);
}

/**
 * Resolves the `jj` metadata directories that should be watched by
 * `VcsStatusBroadcaster` for working-copy edits, operation-log changes, and
 * remote fetches.
 */
export function resolveJjWatchRootsSync(cwd: string): ReadonlyArray<{
  readonly path: string;
  readonly kind: "jjWorkingCopy" | "jjOpHeads" | "jjGitRefs";
}> {
  const layout = resolveJjWorkspaceLayoutSync(cwd);
  if (layout === null) {
    return [];
  }
  const candidates: Array<{
    readonly path: string;
    readonly kind: "jjWorkingCopy" | "jjOpHeads" | "jjGitRefs";
  }> = [
    { path: NodePath.join(layout.dotJjDir, "working_copy"), kind: "jjWorkingCopy" },
    { path: NodePath.join(layout.realJjRepoDir, "op_heads", "heads"), kind: "jjOpHeads" },
  ];
  if (layout.realBackingGitDir !== null) {
    candidates.push(
      { path: NodePath.join(layout.realBackingGitDir, "refs", "heads"), kind: "jjGitRefs" },
      {
        path: NodePath.join(layout.realBackingGitDir, "refs", "remotes", "origin"),
        kind: "jjGitRefs",
      },
    );
  }
  const seen = new Set<string>();
  const roots: Array<{
    readonly path: string;
    readonly kind: "jjWorkingCopy" | "jjOpHeads" | "jjGitRefs";
  }> = [];
  for (const candidate of candidates) {
    if (seen.has(candidate.path)) continue;
    seen.add(candidate.path);
    if (safeStatSync(candidate.path)?.isDirectory()) {
      roots.push(candidate);
    }
  }
  return roots;
}
