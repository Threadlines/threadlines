// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFs from "node:fs/promises";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId, ThreadId } from "@threadlines/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { createAttachmentId, toSafeThreadAttachmentSegment } from "../../attachmentStore.ts";
import { ServerConfig } from "../../config.ts";
import { GitWorkflowService, type GitWorkflowServiceShape } from "../../git/GitWorkflowService.ts";
import { AgentPages, type AgentPagesShape } from "../../pages/AgentPages.ts";
import { PAGE_FILE_GRACE_MS } from "../../pages/PageFileSweep.ts";
import { picturesDirOf } from "../../pictures/pictureFiles.ts";
import { SqlitePersistenceMemory } from "../../persistence/Layers/Sqlite.ts";
import {
  ProjectionThreadPageRepository,
  type ProjectionThreadPageRepositoryShape,
} from "../../persistence/Services/ProjectionThreadPages.ts";
import { measureAntigravityConversationTree } from "../../provider/antigravity/AntigravitySessionLog.ts";
import {
  ProviderService,
  type ProviderServiceShape,
  type ProviderThreadStoredSessionsInspection,
} from "../../provider/Services/ProviderService.ts";
import {
  CATALOG_FILE_SUFFIX,
  legacySafeThreadId,
  toSafeThreadId,
} from "../../terminal/Layers/Manager.ts";
import { canMakeSymlinks } from "../../testUtils/symlinks.ts";
import { ThreadDeletionReactor } from "../Services/ThreadDeletionReactor.ts";
import { ThreadStorageEstimator } from "../Services/ThreadStorageEstimator.ts";
import { ThreadStorageEstimatorLive } from "./ThreadStorageEstimator.ts";

const NOW_ISO = "2026-09-01T12:00:00.000Z";

async function makeTempDir(prefix: string): Promise<string> {
  return NodeFs.mkdtemp(NodePath.join(NodeOs.tmpdir(), prefix));
}

function makeTestConfigLayer(baseDir: string) {
  return ServerConfig.layerTest(baseDir, baseDir).pipe(Layer.provide(NodeServices.layer));
}

async function seedBaseRows(
  sql: SqlClient.SqlClient,
  input: {
    readonly projectId: ProjectId;
    readonly workspaceRoot: string;
    readonly threads: ReadonlyArray<{
      readonly id: ThreadId;
      readonly worktreePath?: string | null;
      readonly effectiveCwd?: string | null;
      readonly worktreeOriginJson?: string | null;
      readonly archivedAt?: string | null;
      readonly deletedAt?: string | null;
      readonly sessionStatus?: string | null;
      readonly sessionCheckoutCwd?: string | null;
    }>;
  },
) {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* sql`
        INSERT INTO projection_projects (
          project_id, title, workspace_root, scripts_json, created_at, updated_at, deleted_at
        )
        VALUES (
          ${input.projectId}, 'Test Project', ${input.workspaceRoot}, '[]', ${NOW_ISO}, ${NOW_ISO}, NULL
        )
      `;
      for (const thread of input.threads) {
        yield* sql`
          INSERT INTO projection_threads (
            thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode,
            branch, worktree_path, effective_cwd, worktree_origin_json, latest_turn_id,
            archived_at, created_at, updated_at, deleted_at
          )
          VALUES (
            ${thread.id},
            ${input.projectId},
            ${`Thread ${thread.id}`},
            '{"instanceId":"codex","model":"gpt-5"}',
            'full-access',
            'default',
            NULL,
            ${thread.worktreePath ?? null},
            ${thread.effectiveCwd ?? null},
            ${thread.worktreeOriginJson ?? null},
            NULL,
            ${thread.archivedAt ?? NOW_ISO},
            ${NOW_ISO},
            ${NOW_ISO},
            ${thread.deletedAt ?? null}
          )
        `;
        if (thread.sessionStatus !== undefined && thread.sessionStatus !== null) {
          yield* sql`
            INSERT INTO projection_thread_sessions (
              thread_id, status, provider_name, provider_session_id, provider_thread_id,
              active_turn_id, last_error, checkout_cwd, updated_at
            )
            VALUES (
              ${thread.id}, ${thread.sessionStatus}, 'codex', NULL, NULL, NULL, NULL,
              ${thread.sessionCheckoutCwd ?? null}, ${NOW_ISO}
            )
          `;
        }
      }
    }),
  );
}

function makeEstimatorLayer(input: {
  readonly baseDir: string;
  readonly providerInspection?: ProviderThreadStoredSessionsInspection;
  readonly worktreesByCwd?: ReadonlyMap<
    string,
    ReadonlyArray<{
      readonly path: string;
      readonly branch: string | null;
      readonly isMain?: boolean;
      readonly prunable?: boolean;
      readonly lockReason?: string;
    }>
  >;
  readonly livePageVersions?: ReadonlyArray<{
    readonly threadId: ThreadId;
    readonly pageId: string;
    readonly versionId: string;
  }>;
  readonly pendingPageVersionIds?: ReadonlySet<string>;
  readonly onDrain?: () => void;
}) {
  const providerMock = Layer.succeed(ProviderService, {
    inspectThreadStoredSessions: () =>
      Effect.succeed(input.providerInspection ?? { targets: [], unmeasuredThreadIds: [] }),
  } as unknown as ProviderServiceShape);

  const gitWorkflowMock = Layer.succeed(GitWorkflowService, {
    listWorktrees: ({ cwd }: { readonly cwd: string }) =>
      Effect.succeed(input.worktreesByCwd?.get(cwd) ?? []),
  } as unknown as GitWorkflowServiceShape);

  const pagesRepoMock = Layer.succeed(ProjectionThreadPageRepository, {
    listLiveVersions: () => Effect.succeed(input.livePageVersions ?? []),
  } as unknown as ProjectionThreadPageRepositoryShape);

  const agentPagesMock = Layer.succeed(AgentPages, {
    pendingVersionIds: Effect.succeed(input.pendingPageVersionIds ?? new Set<string>()),
  } as unknown as AgentPagesShape);

  const deletionReactorMock = Layer.succeed(ThreadDeletionReactor, {
    start: () => Effect.void,
    drain: Effect.sync(() => {
      input.onDrain?.();
    }),
  });

  const deps = Layer.mergeAll(
    SqlitePersistenceMemory,
    makeTestConfigLayer(input.baseDir),
    providerMock,
    gitWorkflowMock,
    pagesRepoMock,
    agentPagesMock,
    deletionReactorMock,
  );

  return ThreadStorageEstimatorLive.pipe(Layer.provideMerge(deps));
}

it.effect(
  "measures attachments, terminal history, sweep-eligible pages, provider targets, SQLite tables, and confirms actual disk recovery",
  () =>
    Effect.gen(function* () {
      const baseDir = yield* Effect.promise(() => makeTempDir("threadlines-storage-est-"));
      try {
        const threadA = ThreadId.make("thread-alpha-1");
        const threadB = ThreadId.make("thread-beta-2");
        const threadOther = ThreadId.make("thread-other-3");
        const projectId = ProjectId.make("proj-1");

        const providerDir = NodePath.join(baseDir, "provider-sessions");
        const externalTarget = NodePath.join(baseDir, "external-secret.txt");
        const pendingVersionId = "33333333-3333-4333-8333-333333333333";

        // Provider stored sessions (one exclusive to A, one shared by A & B)
        const providerExclusivePath = NodePath.join(providerDir, "session-a.db");
        const providerSharedPath = NodePath.join(providerDir, "session-shared.db");
        yield* Effect.promise(async () => {
          await NodeFs.mkdir(providerDir, { recursive: true });
          await NodeFs.writeFile(externalTarget, "x".repeat(5_000));
          await NodeFs.writeFile(providerExclusivePath, "s".repeat(2_000));
          await NodeFs.writeFile(providerSharedPath, "h".repeat(3_000));
        });

        let drained = false;
        const layer = makeEstimatorLayer({
          baseDir,
          pendingPageVersionIds: new Set([pendingVersionId]),
          providerInspection: {
            targets: [
              { path: providerExclusivePath, bytes: 2_000, threadIds: [threadA] },
              { path: providerSharedPath, bytes: 3_000, threadIds: [threadA, threadB] },
            ],
            unmeasuredThreadIds: [threadB],
          },
          onDrain: () => {
            drained = true;
          },
        });

        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const serverConfig = yield* ServerConfig;
          const estimator = yield* ThreadStorageEstimator;

          // 1. Attachments (uses extension stripping + symlink rejection)
          const attA = createAttachmentId(threadA)!;
          const attOther = createAttachmentId(threadOther)!;
          const attAPath = NodePath.join(serverConfig.attachmentsDir, `${attA}.png`);
          const attSymlinkPath = NodePath.join(
            serverConfig.attachmentsDir,
            `${createAttachmentId(threadA)!}.png`,
          );
          yield* Effect.promise(async () => {
            await NodeFs.writeFile(attAPath, "a".repeat(1_200));
            await NodeFs.writeFile(
              NodePath.join(serverConfig.attachmentsDir, `${attOther}.png`),
              "o".repeat(9_999),
            );
            if (canMakeSymlinks) {
              await NodeFs.symlink(externalTarget, attSymlinkPath);
            }
          });

          // 2. Terminal history (.log, multi-tab _*.log, legacy .log, .tabs.json)
          const termMainPath = NodePath.join(
            serverConfig.terminalLogsDir,
            `${toSafeThreadId(threadA)}.log`,
          );
          const termTabPath = NodePath.join(
            serverConfig.terminalLogsDir,
            `${toSafeThreadId(threadA)}_tab2.log`,
          );
          const termCatalogPath = NodePath.join(
            serverConfig.terminalLogsDir,
            `${toSafeThreadId(threadA)}${CATALOG_FILE_SUFFIX}`,
          );
          const termLegacyPath = NodePath.join(
            serverConfig.terminalLogsDir,
            `${legacySafeThreadId(threadB)}.log`,
          );
          yield* Effect.promise(async () => {
            await NodeFs.writeFile(termMainPath, "t".repeat(400));
            await NodeFs.writeFile(termTabPath, "t".repeat(300));
            await NodeFs.writeFile(termCatalogPath, "c".repeat(150));
            await NodeFs.writeFile(termLegacyPath, "l".repeat(250));
          });

          // 3. Agent pages (old sweep-eligible file vs fresh file within grace vs pending vs nested file)
          const segA = toSafeThreadAttachmentSegment(threadA)!;
          const pageDirA = NodePath.join(serverConfig.pagesDir, segA, "page-1");
          const oldVersionId = "11111111-1111-4111-8111-111111111111";
          const freshVersionId = "22222222-2222-4222-8222-222222222222";
          const oldPagePath = NodePath.join(pageDirA, `${oldVersionId}.html`);
          const freshPagePath = NodePath.join(pageDirA, `${freshVersionId}.html`);
          const pendingPagePath = NodePath.join(pageDirA, `${pendingVersionId}.html`);
          const nestedPageDir = NodePath.join(pageDirA, "nested");
          const oldTime = new Date(Date.now() - PAGE_FILE_GRACE_MS - 60_000);
          yield* Effect.promise(async () => {
            await NodeFs.mkdir(nestedPageDir, { recursive: true });
            await NodeFs.writeFile(oldPagePath, "p".repeat(600));
            await NodeFs.utimes(oldPagePath, oldTime, oldTime);
            await NodeFs.writeFile(freshPagePath, "f".repeat(900));
            await NodeFs.writeFile(pendingPagePath, "q".repeat(700));
            await NodeFs.utimes(pendingPagePath, oldTime, oldTime);
            await NodeFs.writeFile(NodePath.join(nestedPageDir, "ignored.html"), "n".repeat(800));
            await NodeFs.utimes(NodePath.join(nestedPageDir, "ignored.html"), oldTime, oldTime);
            // A picture one of its tool steps shows goes with the pages.
            const pictureDir = NodePath.join(picturesDirOf(serverConfig.attachmentsDir), segA);
            const picturePath = NodePath.join(
              pictureDir,
              "11111111-1111-4111-8111-111111111111.png",
            );
            await NodeFs.mkdir(pictureDir, { recursive: true });
            await NodeFs.writeFile(picturePath, "i".repeat(5_000));
            await NodeFs.utimes(picturePath, oldTime, oldTime);
          });

          yield* Effect.promise(() =>
            seedBaseRows(sql, {
              projectId,
              workspaceRoot: NodePath.join(baseDir, "repo"),
              threads: [{ id: threadA }, { id: threadB }, { id: threadOther }],
            }),
          );

          // Seed SQLite rows across all 5 pruned tables for threadA + unrelated rows for threadOther
          const eventPayload = JSON.stringify({ msg: "hello-world" });
          const eventMeta = JSON.stringify({ k: "v" });
          const diffBlob = "diff --git a/x b/x\n+line\n";
          const activitySummary = "Ran build";
          const activityPayload = JSON.stringify({ exitCode: 0 });
          const mediaName = "shot.png";
          const mediaRef = JSON.stringify({ kind: "attachment", id: attA });
          const mcpCall = JSON.stringify({ tool: "chart" });
          const mcpView = JSON.stringify({ html: "<svg/>" });

          yield* sql`
            INSERT INTO orchestration_events (
              sequence, event_id, aggregate_kind, stream_id, stream_version,
              event_type, occurred_at, command_id, causation_event_id,
              correlation_id, actor_kind, payload_json, metadata_json
            )
            VALUES
              (1, 'e1', 'thread', ${threadA}, 1, 'thread.created', ${NOW_ISO}, NULL, NULL, NULL, 'user', ${eventPayload}, ${eventMeta}),
              (2, 'e2', 'thread', ${threadOther}, 1, 'thread.created', ${NOW_ISO}, NULL, NULL, NULL, 'user', 'zzzzzzzzzzzz', '{}')
          `;
          yield* sql`
            INSERT INTO checkpoint_diff_blobs (thread_id, from_turn_count, to_turn_count, diff, created_at)
            VALUES (${threadA}, 0, 1, ${diffBlob}, ${NOW_ISO})
          `;
          yield* sql`
            INSERT INTO projection_thread_activities (
              activity_id, thread_id, turn_id, tone, kind, summary, payload_json, created_at
            )
            VALUES ('act-1', ${threadA}, NULL, 'tool', 'tool.completed', ${activitySummary}, ${activityPayload}, ${NOW_ISO})
          `;
          yield* sql`
            INSERT INTO projection_thread_media (
              media_id, thread_id, source_kind, source_id, origin, media_kind, name, ref_json, shared_at, version
            )
            VALUES ('med-1', ${threadA}, 'message', 'm-1', 'user', 'image', ${mediaName}, ${mediaRef}, ${NOW_ISO}, '1')
          `;
          yield* sql`
            INSERT INTO mcp_app_calls (
              thread_id, tool_call_id, participant_id, provider_instance_id, provider_thread_id,
              call_json, view_json, created_at
            )
            VALUES (${threadA}, 'call-1', NULL, NULL, NULL, ${mcpCall}, ${mcpView}, ${NOW_ISO})
          `;

          const estimate = yield* estimator.estimateThreadStorage({
            threadIds: [threadA, threadB],
            includeWorktrees: false,
          });

          const expectedImmediateFiles = 1_200 + 400 + 300 + 150 + 250 + 2_000 + 3_000;
          const expectedSweptFiles = 600 + 5_000;
          const expectedMaintenanceDb =
            Buffer.byteLength(eventPayload) +
            Buffer.byteLength(eventMeta) +
            Buffer.byteLength(diffBlob) +
            Buffer.byteLength(activitySummary) +
            Buffer.byteLength(activityPayload) +
            Buffer.byteLength(mediaName) +
            Buffer.byteLength(mediaRef);
          const expectedMcpDb = Buffer.byteLength(mcpCall) + Buffer.byteLength(mcpView);

          assert.strictEqual(estimate.threadCount, 2);
          assert.strictEqual(estimate.fileBytes, expectedImmediateFiles + expectedSweptFiles);
          assert.strictEqual(estimate.databaseBytes, expectedMaintenanceDb + expectedMcpDb);
          assert.strictEqual(estimate.databaseBytesPartial, false);
          assert.strictEqual(estimate.unmeasuredProviderCount, 1);

          // Simulate threadA deleting cleanly (attachments, terminal files, exclusive provider
          // session, and mcp_app_calls removed), while threadB fails to delete so shared
          // provider session stays on disk and termMainPath is removed but termTabPath fails to delete.
          yield* Effect.promise(async () => {
            await NodeFs.rm(attAPath, { force: true });
            await NodeFs.rm(termMainPath, { force: true });
            await NodeFs.rm(termCatalogPath, { force: true });
            await NodeFs.rm(providerExclusivePath, { force: true });
          });
          yield* sql`DELETE FROM mcp_app_calls WHERE thread_id = ${threadA}`;

          const recovery = yield* estimator.measureDeletedThreadRecovery({
            estimateToken: estimate.estimateToken,
            deletedThreadIds: [threadA],
          });

          assert.isTrue(drained);
          assert.isTrue(recovery.verified);
          // Only actually deleted files count toward freedFileBytes; shared provider session
          // is still on disk (threadB survived) so NOT freed and NOT counted as failed remaining!
          assert.strictEqual(recovery.freedFileBytes, 1_200 + 400 + 150 + 2_000);
          // termTabPath belonged exclusively to threadA and remained on disk -> remainingFileBytes.
          assert.strictEqual(recovery.remainingFileBytes, 300);
          // threadA's old page and picture haven't been swept yet -> pendingFileBytes.
          assert.strictEqual(recovery.pendingFileBytes, expectedSweptFiles);
          // mcp_app_calls was deleted immediately; maintenance tables remain queued.
          assert.strictEqual(recovery.clearedDatabaseBytes, expectedMcpDb);
          assert.strictEqual(recovery.queuedDatabaseBytes, expectedMaintenanceDb);
          // threadB (the unmeasured Codex/OpenCode thread) did NOT delete.
          assert.strictEqual(recovery.unmeasuredProviderCount, 0);
        }).pipe(Effect.provide(layer));
      } finally {
        yield* Effect.promise(() => NodeFs.rm(baseDir, { recursive: true, force: true }));
      }
    }),
);

it.effect(
  "filters out main checkout, locked, prunable, and still-owned worktrees and measures only removable orphaned worktrees",
  () =>
    Effect.gen(function* () {
      const baseDir = yield* Effect.promise(() => makeTempDir("threadlines-storage-wt-"));
      try {
        const projectId = ProjectId.make("proj-wt");
        const repoRoot = NodePath.join(baseDir, "repo");
        const wtOrphan = NodePath.join(baseDir, "wt-orphan");
        const wtLocked = NodePath.join(baseDir, "wt-locked");
        const wtSharedWithActive = NodePath.join(baseDir, "wt-shared-active");
        const wtBorrowedBatch = NodePath.join(baseDir, "wt-borrowed-batch");

        yield* Effect.promise(async () => {
          await NodeFs.mkdir(repoRoot, { recursive: true });
          await NodeFs.mkdir(wtOrphan, { recursive: true });
          await NodeFs.mkdir(wtLocked, { recursive: true });
          await NodeFs.mkdir(wtSharedWithActive, { recursive: true });
          await NodeFs.mkdir(wtBorrowedBatch, { recursive: true });

          await NodeFs.writeFile(NodePath.join(repoRoot, "big.bin"), "r".repeat(10_000));
          await NodeFs.writeFile(NodePath.join(wtOrphan, "file1.txt"), "a".repeat(2_048));
          // Hardlink inside wtOrphan must only be counted once.
          await NodeFs.link(
            NodePath.join(wtOrphan, "file1.txt"),
            NodePath.join(wtOrphan, "file1-hardlink.txt"),
          );
          // External hardlink to a file outside wtOrphan frees 0 bytes when wtOrphan is deleted.
          await NodeFs.link(
            NodePath.join(repoRoot, "big.bin"),
            NodePath.join(wtOrphan, "hardlink-to-external.bin"),
          );
          // Symlink/junction to external targets must not be followed.
          await NodeFs.symlink(
            repoRoot,
            NodePath.join(wtOrphan, "link-to-repo-dir"),
            process.platform === "win32" ? "junction" : "dir",
          );
          if (canMakeSymlinks) {
            await NodeFs.symlink(
              NodePath.join(repoRoot, "big.bin"),
              NodePath.join(wtOrphan, "link-to-repo.bin"),
            );
          }
          await NodeFs.writeFile(NodePath.join(wtLocked, "locked.txt"), "l".repeat(4_096));
          await NodeFs.writeFile(NodePath.join(wtBorrowedBatch, "b.txt"), "b".repeat(1_024));
        });

        const tMain = ThreadId.make("t-main");
        const tOrphan = ThreadId.make("t-orphan");
        const tLocked = ThreadId.make("t-locked");
        const tSharedTarget = ThreadId.make("t-shared-target");
        const tSharedSurvivor = ThreadId.make("t-shared-survivor");
        const tOwnerBatch = ThreadId.make("t-owner-batch");
        const tBorrowerBatch = ThreadId.make("t-borrower-batch");

        const worktreesByCwd = new Map([
          [
            repoRoot,
            [
              { path: repoRoot, branch: "main", isMain: true, prunable: false },
              { path: wtOrphan, branch: "feat/orphan", isMain: false, prunable: false },
              {
                path: wtLocked,
                branch: "feat/locked",
                isMain: false,
                prunable: false,
                lockReason: "keep",
              },
              { path: wtSharedWithActive, branch: "feat/shared", isMain: false, prunable: false },
              { path: wtBorrowedBatch, branch: "feat/borrowed", isMain: false, prunable: false },
            ],
          ],
        ]);

        const layer = makeEstimatorLayer({ baseDir, worktreesByCwd });

        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const estimator = yield* ThreadStorageEstimator;

          yield* Effect.promise(() =>
            seedBaseRows(sql, {
              projectId,
              workspaceRoot: repoRoot,
              threads: [
                { id: tMain, worktreePath: repoRoot },
                { id: tOrphan, worktreePath: wtOrphan },
                { id: tLocked, worktreePath: wtLocked },
                { id: tSharedTarget, worktreePath: wtSharedWithActive },
                // Surviving archived thread outside target batch still points to wtSharedWithActive
                { id: tSharedSurvivor, worktreePath: wtSharedWithActive, archivedAt: NOW_ISO },
                { id: tOwnerBatch, worktreePath: wtBorrowedBatch, worktreeOriginJson: null },
                {
                  id: tBorrowerBatch,
                  worktreePath: wtBorrowedBatch,
                  worktreeOriginJson: JSON.stringify({ ownerThreadId: tOwnerBatch }),
                },
              ],
            }),
          );

          const batchIds = [tMain, tOrphan, tLocked, tSharedTarget, tOwnerBatch, tBorrowerBatch];

          // Without includeWorktrees, bytes must stay null (no tree walk).
          const fast = yield* estimator.estimateThreadStorage({
            threadIds: batchIds,
            includeWorktrees: false,
          });
          assert.strictEqual(fast.orphanedWorktrees.length, 2);
          for (const wt of fast.orphanedWorktrees) {
            assert.strictEqual(wt.bytes, null);
          }

          // With includeWorktrees: true, only wtOrphan and wtBorrowedBatch qualify.
          const detailed = yield* estimator.estimateThreadStorage({
            threadIds: batchIds,
            includeWorktrees: true,
          });
          const byPath = new Map(
            detailed.orphanedWorktrees.map((entry) => [entry.worktreePath, entry]),
          );
          assert.strictEqual(byPath.size, 2);
          assert.isFalse(byPath.has(repoRoot));
          assert.isFalse(byPath.has(wtLocked));
          assert.isFalse(byPath.has(wtSharedWithActive));

          const orphanInfo = byPath.get(wtOrphan)!;
          // Hardlink deduplicated & symlink skipped -> exact 2,048 bytes!
          assert.strictEqual(orphanInfo.bytes, 2_048);
          assert.deepStrictEqual(orphanInfo.threadIds, [tOrphan]);

          const borrowedInfo = byPath.get(wtBorrowedBatch)!;
          assert.strictEqual(borrowedInfo.bytes, 1_024);
          // Includes BOTH owner and borrower so removal waits for both threads to succeed.
          assert.deepStrictEqual([...borrowedInfo.threadIds].toSorted(), [
            tBorrowerBatch,
            tOwnerBatch,
          ]);

          // Remove only wtOrphan on disk; report both wtOrphan and wtBorrowedBatch as requested
          // removed -> only wtOrphan (confirmed ENOENT) is credited!
          yield* Effect.promise(() => NodeFs.rm(wtOrphan, { recursive: true, force: true }));
          const recovery = yield* estimator.measureDeletedThreadRecovery({
            estimateToken: detailed.estimateToken,
            deletedThreadIds: batchIds,
            removedWorktreePaths: [wtOrphan, wtBorrowedBatch, repoRoot],
          });
          assert.strictEqual(recovery.removedWorktreeCount, 1);
          assert.strictEqual(recovery.removedWorktreeBytes, 2_048);
          assert.strictEqual(recovery.removedWorktreeBytesUnknownCount, 0);
        }).pipe(Effect.provide(layer));
      } finally {
        yield* Effect.promise(() => NodeFs.rm(baseDir, { recursive: true, force: true }));
      }
    }),
);

it.effect(
  "measures Antigravity conversation tree including verified child and skipping protected IDs",
  () =>
    Effect.gen(function* () {
      const profileDir = yield* Effect.promise(() => makeTempDir("threadlines-agy-measure-"));
      try {
        const parentId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
        const childId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
        const protectedChildId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
        const acpRoot = NodePath.join(profileDir, "antigravity-acp");

        yield* Effect.promise(async () => {
          await NodeFs.mkdir(NodePath.join(acpRoot, "conversations"), { recursive: true });
          await NodeFs.mkdir(NodePath.join(acpRoot, "annotations"), { recursive: true });
          await NodeFs.mkdir(
            NodePath.join(acpRoot, "brain", parentId, ".system_generated", "subagents"),
            { recursive: true },
          );
          await NodeFs.mkdir(
            NodePath.join(acpRoot, "brain", childId, ".system_generated", "messages"),
            { recursive: true },
          );
          await NodeFs.mkdir(
            NodePath.join(acpRoot, "brain", protectedChildId, ".system_generated", "messages"),
            { recursive: true },
          );

          await NodeFs.writeFile(
            NodePath.join(acpRoot, "conversations", `${parentId}.db`),
            "p".repeat(1_000),
          );
          await NodeFs.writeFile(
            NodePath.join(acpRoot, "annotations", `${parentId}.pbtxt`),
            "a".repeat(200),
          );
          await NodeFs.writeFile(
            NodePath.join(acpRoot, "conversations", `${childId}.db`),
            "c".repeat(500),
          );
          await NodeFs.writeFile(
            NodePath.join(acpRoot, "conversations", `${protectedChildId}.db`),
            "x".repeat(9_000),
          );
          await NodeFs.writeFile(
            NodePath.join(
              acpRoot,
              "brain",
              parentId,
              ".system_generated",
              "subagents",
              `${childId}.json`,
            ),
            JSON.stringify({ conversationId: childId }),
          );
          await NodeFs.writeFile(
            NodePath.join(
              acpRoot,
              "brain",
              parentId,
              ".system_generated",
              "subagents",
              `${protectedChildId}.json`,
            ),
            JSON.stringify({ conversationId: protectedChildId }),
          );
          await NodeFs.writeFile(
            NodePath.join(acpRoot, "brain", childId, ".system_generated", "messages", "m1.json"),
            JSON.stringify({ sender: parentId }),
          );
          await NodeFs.writeFile(
            NodePath.join(
              acpRoot,
              "brain",
              protectedChildId,
              ".system_generated",
              "messages",
              "m1.json",
            ),
            JSON.stringify({ sender: parentId }),
          );
        });

        const targets = yield* measureAntigravityConversationTree(
          profileDir,
          parentId,
          new Set([protectedChildId]),
        );
        const paths = targets.map((t) => t.path);
        assert.isTrue(paths.some((p) => p.endsWith(`${parentId}.db`)));
        assert.isTrue(paths.some((p) => p.endsWith(`${parentId}.pbtxt`)));
        assert.isTrue(paths.some((p) => p.endsWith(`${childId}.db`)));
        assert.isFalse(paths.some((p) => p.includes(protectedChildId)));

        const totalBytes = targets.reduce((sum, t) => sum + t.bytes, 0);
        assert.isAtLeast(totalBytes, 1_700);
        assert.isBelow(totalBytes, 5_000);
      } finally {
        yield* Effect.promise(() => NodeFs.rm(profileDir, { recursive: true, force: true }));
      }
    }),
);

it.effect(
  "protects worktrees opened as another project root, ignores thread.deleted tombstones, and does not credit EACCES paths",
  () =>
    Effect.gen(function* () {
      const baseDir = yield* Effect.promise(() => makeTempDir("threadlines-storage-edge-"));
      const lockedParent = NodePath.join(baseDir, "locked-parent");
      try {
        const projectA = ProjectId.make("proj-a");
        const projectB = ProjectId.make("proj-b");
        const repoRoot = NodePath.join(baseDir, "repo-a");
        const wtAsProjectB = NodePath.join(baseDir, "wt-opened-as-project-b");
        const protectedFile = NodePath.join(lockedParent, "provider-file.db");

        yield* Effect.promise(async () => {
          await NodeFs.mkdir(repoRoot, { recursive: true });
          await NodeFs.mkdir(wtAsProjectB, { recursive: true });
          await NodeFs.mkdir(lockedParent, { recursive: true });
          await NodeFs.writeFile(protectedFile, "p".repeat(1_500));
        });

        const tTarget = ThreadId.make("t-target");
        const tProjectB = ThreadId.make("t-proj-b-survivor");

        const layer = makeEstimatorLayer({
          baseDir,
          providerInspection: {
            targets: [{ path: protectedFile, bytes: 1_500, threadIds: [tTarget] }],
            unmeasuredThreadIds: [],
          },
          worktreesByCwd: new Map([
            [
              repoRoot,
              [
                { path: repoRoot, branch: "main", isMain: true, prunable: false },
                { path: wtAsProjectB, branch: "feat/b", isMain: false, prunable: false },
              ],
            ],
          ]),
        });

        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const estimator = yield* ThreadStorageEstimator;

          yield* Effect.promise(() =>
            seedBaseRows(sql, {
              projectId: projectA,
              workspaceRoot: repoRoot,
              threads: [{ id: tTarget, worktreePath: wtAsProjectB }],
            }),
          );
          yield* Effect.promise(() =>
            seedBaseRows(sql, {
              projectId: projectB,
              workspaceRoot: wtAsProjectB,
              // Surviving thread in project B uses project root directly (worktreePath = null)
              threads: [{ id: tProjectB, worktreePath: null, archivedAt: null }],
            }),
          );

          const preEventPayload = JSON.stringify({ msg: "before-delete" });
          yield* sql`
            INSERT INTO orchestration_events (
              sequence, event_id, aggregate_kind, stream_id, stream_version,
              event_type, occurred_at, command_id, causation_event_id,
              correlation_id, actor_kind, payload_json, metadata_json
            )
            VALUES (
              10, 'e-pre', 'thread', ${tTarget}, 1, 'thread.created', ${NOW_ISO},
              NULL, NULL, NULL, 'user', ${preEventPayload}, '{}'
            )
          `;

          const estimate = yield* estimator.estimateThreadStorage({
            threadIds: [tTarget],
            includeWorktrees: true,
          });

          // wtAsProjectB must NOT be offered because project B uses it as its workspaceRoot.
          assert.strictEqual(estimate.orphanedWorktrees.length, 0);
          assert.strictEqual(estimate.fileBytes, 1_500);
          assert.strictEqual(estimate.databaseBytes, Buffer.byteLength(preEventPayload) + 2);

          // Simulate maintenance pruning pre-delete events and retaining only the
          // thread.deleted tombstone written AFTER the estimate.
          yield* sql`DELETE FROM orchestration_events WHERE stream_id = ${tTarget} AND sequence <= 10`;
          yield* sql`
            INSERT INTO orchestration_events (
              sequence, event_id, aggregate_kind, stream_id, stream_version,
              event_type, occurred_at, command_id, causation_event_id,
              correlation_id, actor_kind, payload_json, metadata_json
            )
            VALUES (
              11, 'e-tombstone', 'thread', ${tTarget}, 2, 'thread.deleted', ${NOW_ISO},
              NULL, NULL, NULL, 'user', '{"threadId":"t-target","deletedAt":"2026-09-01T12:00:00.000Z"}', '{}'
            )
          `;

          // Make parent directory unreadable (EACCES on lstat) so protectedFile cannot be verified gone.
          if (
            process.platform !== "win32" &&
            typeof process.getuid === "function" &&
            process.getuid() !== 0
          ) {
            yield* Effect.promise(() => NodeFs.chmod(lockedParent, 0o000));
          }

          const recovery = yield* estimator.measureDeletedThreadRecovery({
            estimateToken: estimate.estimateToken,
            deletedThreadIds: [tTarget],
          });

          // Tombstone must NOT appear as queued database bytes once pre-delete events were pruned!
          assert.strictEqual(recovery.queuedDatabaseBytes, 0);
          assert.strictEqual(recovery.clearedDatabaseBytes, Buffer.byteLength(preEventPayload) + 2);

          // Unreadable file (EACCES) must NOT be credited as freed!
          assert.strictEqual(recovery.freedFileBytes, 0);
          assert.strictEqual(recovery.remainingFileBytes, 1_500);
        }).pipe(Effect.provide(layer));
      } finally {
        yield* Effect.promise(() => NodeFs.chmod(lockedParent, 0o700).catch(() => undefined));
        yield* Effect.promise(() => NodeFs.rm(baseDir, { recursive: true, force: true }));
      }
    }),
);
