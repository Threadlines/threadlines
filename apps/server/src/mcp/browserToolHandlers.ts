/**
 * Every browser tool is the same two lines: find out which thread asked, and
 * hand the operation to the broker.
 *
 * That is the whole point of the split. The tools decide what the agent may ask
 * for and how it is described; the broker decides how a request reaches a page
 * and what happens when it cannot. Neither needs to know the other's problems,
 * and the handlers in between are thin enough to read in one go.
 */
// @effect-diagnostics nodeBuiltinImport:off - validates realpath/stat of uploaded files inside allowed thread roots
import * as NodeFs from "node:fs/promises";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { ServerConfig } from "../config.ts";
import { saveBrowserClip } from "./browserClip.ts";
import * as Option from "effect/Option";

import { BrowserScreenshotToolkit, BrowserStandardToolkit } from "./browserTools.ts";
import { McpInvocationContext } from "./McpInvocationContext.ts";
import { outsideBrowserDetail } from "./outsideToolLimit.ts";
import { requestService } from "./requestService.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { pageAssetsDir } from "../pages/PageStore.ts";
import { LocalServers, resolveLocalServerScanContext } from "../preview/LocalServers.ts";
import { PreviewAutomationBroker } from "../preview/PreviewAutomationBroker.ts";
import { TerminalManager } from "../terminal/Services/Manager.ts";
import {
  type PreviewAutomationBrowserHost,
  type PreviewAutomationError,
  PreviewAutomationExecutionError,
  type PreviewAutomationOperation,
  type ThreadId,
} from "@threadlines/contracts";
import { resolveThreadWorkingCwd } from "@threadlines/shared/threadCwd";

const TARGET_KEYS = ["ref", "locator", "selector", "text", "point"] as const;
const MAX_UPLOAD_FILES = 10;

function formatBrowserHostContext(host: PreviewAutomationBrowserHost): string {
  const details = [host.name?.trim() ?? "", host.os?.trim() ?? ""].filter(
    (part) => part.length > 0,
  );
  const suffix = details.length > 0 ? `: ${details.join(", ")}` : "";
  return host.local
    ? ` (browser panel on this computer${suffix})`
    : ` (browser panel on another computer${suffix}, not this workspace's computer)`;
}

const TARGET_FIELDS_BY_OPERATION: Partial<
  Record<PreviewAutomationOperation, ReadonlyArray<"target" | "from" | "to">>
> = {
  click: ["target"],
  move: ["target"],
  drag: ["from", "to"],
  type: ["target"],
  select: ["target"],
  upload: ["target"],
  scroll: ["target"],
  waitFor: ["target"],
  screenshot: ["target"],
};

function validateBrowserTargets(
  operation: PreviewAutomationOperation,
  input: unknown,
): string | null {
  const fields = TARGET_FIELDS_BY_OPERATION[operation];
  if (!fields || typeof input !== "object" || input === null) return null;
  const record = input as Record<string, unknown>;
  for (const field of fields) {
    const value = record[field];
    if (value === undefined) continue;
    if (typeof value !== "object" || value === null) {
      return `${field} must specify exactly one of ref, locator, selector, text, or point.`;
    }
    const targetRecord = value as Record<string, unknown>;
    const present = TARGET_KEYS.filter((key) => targetRecord[key] !== undefined);
    if (present.length !== 1) {
      return `${field} must specify exactly one of ref, locator, selector, text, or point (got ${present.length === 0 ? "none" : present.join(", ")}).`;
    }
  }
  return null;
}

function isInsideRoot(root: string, candidate: string): boolean {
  const rel = NodePath.relative(root, candidate);
  return (
    rel === "" ||
    (!NodePath.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${NodePath.sep}`))
  );
}

/**
 * Validates and canonicalizes file paths for `browser_upload`: every file must
 * be an existing regular file whose realpath sits inside the thread's checkout,
 * its project workspace root, or this thread's own page-assets folder.
 */
export async function validateUploadFiles(input: {
  readonly files: ReadonlyArray<string>;
  readonly primaryCwd: string | null;
  readonly allowedRoots: ReadonlyArray<string>;
}): Promise<
  { readonly ok: true; readonly files: string[] } | { readonly ok: false; readonly detail: string }
> {
  if (input.files.length === 0) {
    return { ok: false, detail: "Provide at least one file path to upload." };
  }
  if (input.files.length > MAX_UPLOAD_FILES) {
    return { ok: false, detail: `At most ${MAX_UPLOAD_FILES} files may be uploaded at once.` };
  }
  const canonicalRoots: string[] = [];
  for (const root of input.allowedRoots) {
    try {
      canonicalRoots.push(await NodeFs.realpath(root));
    } catch {
      // Directory does not exist yet (e.g. unused page-assets folder).
    }
  }
  if (canonicalRoots.length === 0) {
    return { ok: false, detail: "No readable workspace directory is available for file upload." };
  }
  const validated: string[] = [];
  for (const raw of input.files) {
    const trimmed = raw.trim();
    if (trimmed === "") {
      return { ok: false, detail: "Upload file paths cannot be empty." };
    }
    let candidate: string;
    if (NodePath.isAbsolute(trimmed)) {
      candidate = trimmed;
    } else if (input.primaryCwd !== null) {
      candidate = NodePath.resolve(input.primaryCwd, trimmed);
    } else {
      return {
        ok: false,
        detail: `Relative upload path ${JSON.stringify(trimmed)} requires an active workspace directory.`,
      };
    }
    let realFile: string;
    try {
      realFile = await NodeFs.realpath(candidate);
    } catch {
      return { ok: false, detail: `File not found: ${trimmed}` };
    }
    try {
      const stats = await NodeFs.stat(realFile);
      if (!stats.isFile()) {
        return { ok: false, detail: `Upload path must be a regular file: ${trimmed}` };
      }
    } catch {
      return { ok: false, detail: `Could not read file: ${trimmed}` };
    }
    if (!canonicalRoots.some((root) => isInsideRoot(root, realFile))) {
      return {
        ok: false,
        detail: `Upload path is outside this thread's workspace and page assets folder: ${trimmed}`,
      };
    }
    validated.push(realFile);
  }
  return { ok: true, files: validated };
}

/**
 * The broker is the server's, taken once when the handlers are built; only the
 * caller comes with each request (`requestService`). The broker answers with
 * whatever the page sent; each tool's success schema checks it on the way out,
 * so only the success type is cast here.
 */
const forwarder = Effect.gen(function* () {
  const config = yield* Effect.serviceOption(ServerConfig);
  const files = yield* Effect.serviceOption(FileSystem.FileSystem);
  const broker = yield* PreviewAutomationBroker;
  const snapshots = yield* Effect.serviceOption(ProjectionSnapshotQuery);
  const localServers = yield* Effect.serviceOption(LocalServers);
  const terminalManager = yield* Effect.serviceOption(TerminalManager);

  const resolveUploadRoots = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const roots: string[] = [];
      let primaryCwd: string | null = null;
      if (Option.isSome(snapshots)) {
        const thread = yield* snapshots.value.getThreadShellById(threadId).pipe(
          Effect.map(Option.getOrUndefined),
          Effect.orElseSucceed(() => undefined),
        );
        if (thread !== undefined) {
          const project = yield* snapshots.value.getProjectShellById(thread.projectId).pipe(
            Effect.map(Option.getOrUndefined),
            Effect.orElseSucceed(() => undefined),
          );
          const working = resolveThreadWorkingCwd({
            projectCwd: project?.workspaceRoot,
            projectKind: project?.kind,
            threadId: thread.id,
            worktreePath: thread.worktreePath,
            effectiveCwd: thread.effectiveCwd,
          });
          if (working !== null) {
            primaryCwd = working;
            roots.push(working);
          }
          // General Chats share one parent folder across every chat's scratch
          // directories, so never expose that parent as an upload root.
          if (
            project?.workspaceRoot !== undefined &&
            project.kind !== "general-chat" &&
            !roots.includes(project.workspaceRoot)
          ) {
            roots.push(project.workspaceRoot);
          }
        }
      }
      const assets = pageAssetsDir(threadId);
      if (assets !== null) {
        roots.push(assets);
      }
      return { primaryCwd, allowedRoots: roots };
    });

  const listLocalServers = () =>
    Effect.gen(function* () {
      const { threadId, outsideLimit } = yield* requestService(McpInvocationContext);
      if (outsideLimit !== undefined) {
        return yield* new PreviewAutomationExecutionError({
          operation: "status",
          detail: outsideBrowserDetail(outsideLimit),
        });
      }
      if (Option.isNone(localServers)) {
        return { servers: [] };
      }
      const context = yield* resolveLocalServerScanContext({
        threadId,
        snapshots,
        terminalManager,
      });
      const found = yield* localServers.value.scan(context);
      return {
        servers: found.map((server) => ({
          url: `http://localhost:${server.port}`,
          port: server.port,
          title: server.title,
          processName: server.processName,
          ...(server.branch === undefined ? {} : { branch: server.branch }),
          ...(server.match === undefined ? {} : { match: server.match }),
        })),
      };
    });

  const resolveAgentLabel = (
    threadId: ThreadId,
    participantId: string | null | undefined,
  ): Effect.Effect<string | undefined> =>
    Effect.gen(function* () {
      if (Option.isNone(snapshots)) return undefined;
      const thread = yield* snapshots.value.getThreadShellById(threadId).pipe(
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined),
      );
      if (thread === undefined) return undefined;
      if (participantId !== null && participantId !== undefined) {
        const participant = thread.participants.find((entry) => entry.id === participantId);
        if (participant?.handle) return participant.handle.slice(0, 48);
      }
      if (thread.participants.length > 0) {
        return (thread.agentRole ?? thread.modelSelection.model).slice(0, 48);
      }
      return undefined;
    });

  return {
    forward:
      (operation: PreviewAutomationOperation) =>
      (input: unknown): Effect.Effect<never, PreviewAutomationError> =>
        Effect.gen(function* () {
          const { threadId, agentId, participantId, outsideLimit } =
            yield* requestService(McpInvocationContext);
          // Its sign-ins and private addresses aren't an outside connection's to use.
          if (outsideLimit !== undefined) {
            return yield* new PreviewAutomationExecutionError({
              operation,
              detail: outsideBrowserDetail(outsideLimit),
            });
          }
          const targetProblem = validateBrowserTargets(operation, input);
          if (targetProblem !== null) {
            return yield* new PreviewAutomationExecutionError({
              operation,
              detail: targetProblem,
            });
          }
          let forwardedInput = input;
          if (operation === "upload" && typeof input === "object" && input !== null) {
            const record = input as { files?: ReadonlyArray<string> };
            const { primaryCwd, allowedRoots } = yield* resolveUploadRoots(threadId);
            const check = yield* Effect.promise(() =>
              validateUploadFiles({
                files: Array.isArray(record.files) ? record.files : [],
                primaryCwd,
                allowedRoots,
              }),
            );
            if (!check.ok) {
              return yield* new PreviewAutomationExecutionError({
                operation: "upload",
                detail: check.detail,
              });
            }
            forwardedInput = { ...record, files: check.files };
          }
          const agentLabel = yield* resolveAgentLabel(threadId, participantId);
          let browserHost: PreviewAutomationBrowserHost | undefined;
          const result = yield* broker
            .invoke({
              threadId,
              agentId,
              ...(agentLabel === undefined ? {} : { agentLabel }),
              operation,
              input: forwardedInput,
              onHost: (host) => {
                browserHost = host;
              },
            })
            .pipe(
              Effect.mapError((error) =>
                error._tag === "PreviewAutomationExecutionError" && browserHost !== undefined
                  ? new PreviewAutomationExecutionError({
                      operation: error.operation,
                      detail: `${error.detail}${formatBrowserHostContext(browserHost)}`,
                    })
                  : error,
              ),
            );
          if (operation === "recordingStop") {
            if (Option.isNone(config) || Option.isNone(files)) {
              return yield* new PreviewAutomationExecutionError({
                operation,
                detail: "Recording storage is unavailable.",
              });
            }
            return yield* saveBrowserClip(
              config.value.attachmentsDir,
              threadId,
              result,
              (id, offset) =>
                broker.invoke({
                  threadId,
                  agentId,
                  operation: "recordingRead",
                  input: { id, offset },
                }),
            ).pipe(Effect.provideService(FileSystem.FileSystem, files.value));
          }
          if (
            browserHost !== undefined &&
            typeof result === "object" &&
            result !== null &&
            !Array.isArray(result)
          ) {
            return { ...(result as Record<string, unknown>), browserHost };
          }
          return result;
        }) as Effect.Effect<never, PreviewAutomationError>,
    listLocalServers,
  };
});

export const BrowserToolkitHandlersLive = BrowserStandardToolkit.toLayer(
  Effect.map(forwarder, ({ forward, listLocalServers }) => ({
    browser_recording_start: forward("recordingStart"),
    browser_recording_stop: forward("recordingStop"),
    browser_snapshot: forward("snapshot"),
    browser_status: forward("status"),
    browser_tabs: forward("tabs"),
    browser_open_tab: forward("openTab"),
    browser_close_tab: forward("closeTab"),
    browser_select_tab: forward("selectTab"),
    browser_navigate: forward("navigate"),
    browser_history: forward("history"),
    browser_click: forward("click"),
    browser_move: forward("move"),
    browser_drag: forward("drag"),
    browser_type: forward("type"),
    browser_select: forward("select"),
    browser_upload: forward("upload"),
    browser_press: forward("press"),
    browser_scroll: forward("scroll"),
    browser_wait_for: forward("waitFor"),
    browser_evaluate: forward("evaluate"),
    browser_resize: forward("resize"),
    browser_set_appearance: forward("setAppearance"),
    browser_dialog: forward("dialog"),
    browser_console: forward("console"),
    browser_network: forward("network"),
    browser_servers: listLocalServers,
  })),
);

/** The screenshot's handler, built separately so the manual registration in
 *  McpHttpServer can wrap its result in an image block. */
export const BrowserScreenshotHandlersLive = BrowserScreenshotToolkit.toLayer(
  Effect.map(forwarder, ({ forward }) => ({ browser_screenshot: forward("screenshot") })),
);
