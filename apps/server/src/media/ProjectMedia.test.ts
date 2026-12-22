import * as NodeFs from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import { EventId, MessageId, ProjectId, ThreadId, TurnId } from "@threadlines/contracts";
import { storeToolPictures } from "@threadlines/shared/chatMedia";
import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { CheckpointStore } from "../checkpointing/Services/CheckpointStore.ts";
import { makeCheckpointStoreStub } from "../checkpointing/testing/CheckpointStoreStub.ts";
import { ServerConfig } from "../config.ts";
import { ProjectionThreadActivityRepositoryLive } from "../persistence/Layers/ProjectionThreadActivities.ts";
import { ProjectionThreadMessageRepositoryLive } from "../persistence/Layers/ProjectionThreadMessages.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { ProjectionThreadActivityRepository } from "../persistence/Services/ProjectionThreadActivities.ts";
import { ProjectionThreadMessageRepository } from "../persistence/Services/ProjectionThreadMessages.ts";
import { pictureToStore, writePictureFile } from "../pictures/pictureFiles.ts";
import { screenshotPayload, testPng, toolStep } from "../testUtils/pictures.ts";
import { canMakeSymlinks } from "../testUtils/symlinks.ts";
import { VcsDriverRegistry, type VcsDriverHandle } from "../vcs/VcsDriverRegistry.ts";
import { WorkspaceEntries } from "../workspace/Services/WorkspaceEntries.ts";
import { WorkspaceFileSystem } from "../workspace/Services/WorkspaceFileSystem.ts";
import { ProjectMedia, ProjectMediaLive } from "./ProjectMedia.ts";
import { runThreadMediaBackfill } from "./ThreadMediaBackfill.ts";

// The repository's root holds the project in its `app/` folder, so summary
// paths (repository-root-relative) have to be read from inside that folder.
const repositoryRoot = NodeFs.realpathSync(
  NodeFs.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "project-media-")),
);
const projectFolder = NodePath.join(repositoryRoot, "app");
for (const file of ["hero.png", "logo.svg", "brief.pdf", "b.png"]) {
  NodeFs.mkdirSync(projectFolder, { recursive: true });
  NodeFs.writeFileSync(NodePath.join(projectFolder, file), "x");
}
// A picture outside the repository, and a link to it from inside the project.
const outsideFolder = NodeFs.realpathSync(
  NodeFs.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "project-media-outside-")),
);
NodeFs.writeFileSync(NodePath.join(outsideFolder, "private.png"), "secret");
// Windows makes symlinks only with Developer Mode. Without the link, the
// `app/link.png` cases below check a missing file instead, and the rest of
// the file still runs.
if (canMakeSymlinks) {
  NodeFs.symlinkSync(
    NodePath.join(outsideFolder, "private.png"),
    NodePath.join(projectFolder, "link.png"),
  );
}

// Files the stub workspace index holds, project-relative.
const workspaceIndex = ["docs/cited.png", "docs/other.txt"];
NodeFs.mkdirSync(NodePath.join(projectFolder, "docs"), { recursive: true });
NodeFs.writeFileSync(NodePath.join(projectFolder, "docs", "cited.png"), "x");
NodeFs.writeFileSync(NodePath.join(outsideFolder, "shot.png"), "x");
NodeFs.writeFileSync(NodePath.join(outsideFolder, "PHOTO.JPEG"), "x");

const layer = it.layer(
  ProjectMediaLive.pipe(
    Layer.provideMerge(ProjectionThreadMessageRepositoryLive),
    Layer.provideMerge(ProjectionThreadActivityRepositoryLive),
    Layer.provideMerge(SqlitePersistenceMemory),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "project-media-" })),
    Layer.provideMerge(NodeServices.layer),
    Layer.provideMerge(Layer.succeed(CheckpointStore, makeCheckpointStoreStub())),
    Layer.provideMerge(Layer.mock(WorkspaceFileSystem)({})),
    Layer.provideMerge(
      Layer.mock(WorkspaceEntries)({
        search: (input) =>
          Effect.succeed({
            entries: workspaceIndex
              .filter((entry) => entry.toLowerCase().endsWith(input.query.toLowerCase()))
              .map((entry) => ({ path: entry, kind: "file" as const })),
            truncated: false,
            match: "path-ending" as const,
          }),
      }),
    ),
    Layer.provideMerge(
      Layer.mock(VcsDriverRegistry)({
        detect: () =>
          Effect.succeed({
            repository: { rootPath: repositoryRoot },
          } as unknown as VcsDriverHandle),
      }),
    ),
  ),
);

const insertThread = (input: {
  readonly threadId: string;
  readonly projectId: string;
  readonly title: string;
  readonly deleted?: boolean;
  readonly turns: ReadonlyArray<ReadonlyArray<Record<string, unknown>>>;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO projection_threads (
        thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode,
        branch, worktree_path, latest_turn_id, latest_user_message_at, pending_approval_count,
        pending_user_input_count, has_actionable_proposed_plan, created_at, updated_at, deleted_at
      )
      VALUES (
        ${input.threadId}, ${input.projectId}, ${input.title},
        '{"provider":"codex","model":"gpt-5-codex"}', 'full-access', 'default', NULL, NULL, NULL,
        NULL, 0, 0, 0, '2026-03-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z',
        ${input.deleted ? "2026-03-02T00:00:00.000Z" : null}
      )
    `;
    for (const [index, files] of input.turns.entries()) {
      const turnCount = index + 1;
      const at = `2026-03-01T00:0${turnCount}:00.000Z`;
      yield* sql`
        INSERT INTO projection_turns (
          thread_id, turn_id, pending_message_id, source_proposed_plan_thread_id,
          source_proposed_plan_id, assistant_message_id, state, requested_at, started_at,
          completed_at, checkpoint_turn_count, checkpoint_ref, checkpoint_status,
          checkpoint_files_json, checkpoint_completed_at
        )
        VALUES (
          ${input.threadId}, ${`${input.threadId}-turn-${turnCount}`}, NULL, NULL, NULL,
          ${`${input.threadId}-reply-${turnCount}`}, 'completed', ${at}, ${at}, ${at},
          ${turnCount}, ${`checkpoint-${turnCount}`}, 'ready', ${JSON.stringify(files)}, ${at}
        )
      `;
    }
  });

layer("ProjectMedia", (it) => {
  it.effect("lists what each thread made inside the project folder, as it stands now", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO projection_projects (
          project_id, title, workspace_root, default_model_selection_json, scripts_json,
          created_at, updated_at, deleted_at
        )
        VALUES
          ('project-media', 'Media', ${projectFolder}, NULL, '[]',
           '2026-03-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z', NULL),
          ('project-other', 'Other', ${projectFolder}, NULL, '[]',
           '2026-03-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z', NULL)
      `;
      yield* insertThread({
        threadId: "thread-a",
        projectId: "project-media",
        title: "Make the art",
        turns: [
          [
            { path: "app/hero.png", kind: "add", additions: 0, deletions: 0 },
            { path: "app/gone.png", kind: "add", additions: 0, deletions: 0 },
            { path: "app/old-logo.svg", kind: "add", additions: 3, deletions: 0 },
            { path: "app/brief.pdf", kind: "modified", additions: 0, deletions: 0 },
            { path: "README.md", kind: "modified", additions: 1, deletions: 0 },
            // Outside the project's folder, above the repository, or a link
            // out of it: never listed.
            { path: "site/outside.png", kind: "add", additions: 0, deletions: 0 },
            { path: "app/../../escape.png", kind: "add", additions: 0, deletions: 0 },
            { path: "app/link.png", kind: "add", additions: 0, deletions: 0 },
          ],
          [
            { path: "app/hero.png", kind: "modified", additions: 0, deletions: 0 },
            { path: "app/gone.png", kind: "delete", additions: 0, deletions: 0 },
            {
              path: "app/logo.svg",
              kind: "modified",
              additions: 0,
              deletions: 0,
              previousPath: "app/old-logo.svg",
            },
            // Recorded, but no longer on disk.
            { path: "app/deleted-by-hand.png", kind: "add", additions: 0, deletions: 0 },
          ],
        ],
      });
      yield* insertThread({
        threadId: "thread-b",
        projectId: "project-media",
        title: "Second thread",
        turns: [[{ path: "app/b.png", kind: "add", additions: 0, deletions: 0 }]],
      });
      yield* insertThread({
        threadId: "thread-deleted",
        projectId: "project-media",
        title: "Deleted",
        deleted: true,
        turns: [[{ path: "app/b.png", kind: "add", additions: 0, deletions: 0 }]],
      });
      yield* insertThread({
        threadId: "thread-other",
        projectId: "project-other",
        title: "Elsewhere",
        turns: [[{ path: "app/hero.png", kind: "add", additions: 0, deletions: 0 }]],
      });

      const media = yield* ProjectMedia;
      const project = yield* media.listProjectMedia({
        projectId: ProjectId.make("project-media"),
      });
      assert.strictEqual(project.truncated, false);
      assert.deepEqual(
        project.entries
          .map((entry) => ({
            thread: entry.threadId as string,
            relativePath: entry.relativePath,
            repositoryPath: entry.repositoryPath,
            mediaKind: entry.mediaKind,
            change: entry.change,
            turn: entry.checkpointTurnCount,
            reply: entry.assistantMessageId as string | null,
          }))
          .toSorted((left, right) => left.relativePath.localeCompare(right.relativePath)),
        [
          {
            thread: "thread-b",
            relativePath: "b.png",
            repositoryPath: "app/b.png",
            mediaKind: "picture",
            change: "added",
            turn: 1,
            reply: "thread-b-reply-1",
          },
          {
            thread: "thread-a",
            relativePath: "brief.pdf",
            repositoryPath: "app/brief.pdf",
            mediaKind: "document",
            change: "modified",
            turn: 1,
            reply: "thread-a-reply-1",
          },
          {
            thread: "thread-a",
            relativePath: "hero.png",
            repositoryPath: "app/hero.png",
            mediaKind: "picture",
            change: "added",
            turn: 2,
            reply: "thread-a-reply-2",
          },
          {
            // A rename keeps "added" from the file it came from.
            thread: "thread-a",
            relativePath: "logo.svg",
            repositoryPath: "app/logo.svg",
            mediaKind: "picture",
            change: "added",
            turn: 2,
            reply: "thread-a-reply-2",
          },
        ],
      );
      assert.deepEqual(
        project.entries.map((entry) => entry.changedAt),
        project.entries
          .map((entry) => entry.changedAt)
          .toSorted((left, right) => right.localeCompare(left)),
      );

      const oneThread = yield* media.listProjectMedia({
        projectId: ProjectId.make("project-media"),
        threadId: ThreadId.make("thread-b"),
      });
      assert.deepEqual(
        oneThread.entries.map((entry) => entry.relativePath),
        ["b.png"],
      );
    }),
  );

  it.effect("keeps uncommitted reads inside the repository", () =>
    Effect.gen(function* () {
      const media = yield* ProjectMedia;
      for (const path of ["../secret.png", "/etc/hosts", "app/../../secret.png", "app/link.png"]) {
        const result = yield* media.readRepositoryFile({
          cwd: projectFolder,
          path,
          source: "worktree",
        });
        assert.deepEqual(result, { kind: "missing", relativePath: path });
      }
    }),
  );
  it.effect("lists what the chat showed and what you attached, once each, newest first", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO projection_projects (
          project_id, title, workspace_root, default_model_selection_json, scripts_json,
          created_at, updated_at, deleted_at
        )
        VALUES ('project-chat', 'Chat', ${projectFolder}, NULL, '[]',
          '2026-03-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z', NULL)
      `;
      // The thread made `hero.png`, so the project listing shows it already.
      yield* insertThread({
        threadId: "thread-chat",
        projectId: "project-chat",
        title: "Screenshots",
        turns: [[{ path: "app/hero.png", kind: "add", additions: 0, deletions: 0 }]],
      });
      const messages = yield* ProjectionThreadMessageRepository;
      const activities = yield* ProjectionThreadActivityRepository;
      const threadId = ThreadId.make("thread-chat");
      const turnId = TurnId.make("thread-chat-turn-1");
      const message = (
        id: string,
        role: "user" | "assistant",
        text: string,
        at: string,
        extra: { readonly isStreaming?: boolean } = {},
      ) => ({
        messageId: MessageId.make(id),
        threadId,
        turnId,
        role,
        text,
        isStreaming: extra.isStreaming ?? false,
        createdAt: at,
        updatedAt: at,
      });
      const askAttachments = [
        {
          type: "image",
          id: "att-mock",
          name: "mock.png",
          mimeType: "image/png",
          sizeBytes: 68,
        },
        {
          type: "file",
          kind: "pdf",
          id: "att-brief",
          name: "brief.pdf",
          mimeType: "application/pdf",
          sizeBytes: 900,
        },
        {
          type: "file",
          kind: "text",
          id: "att-notes",
          name: "notes.txt",
          mimeType: "text/plain",
          sizeBytes: 12,
        },
      ] as const;
      yield* messages.upsert({
        ...message(
          "ask",
          "user",
          "Look at /tmp/typed-in-my-message.png",
          "2026-03-01T00:01:00.000Z",
        ),
        attachments: askAttachments,
      });
      const screenshot = (activityId: string, kind: string, at: string) => ({
        activityId: EventId.make(activityId),
        threadId,
        turnId,
        tone: "tool" as const,
        kind,
        summary: "MCP tool call",
        payload: {
          toolCallId: "call-screenshot",
          itemType: "mcp_tool_call",
          data: {
            toolName: "mcp__browser__browser_screenshot",
            result: {
              content: [
                {
                  type: "image",
                  source: { type: "base64", media_type: "image/png", data: "PIXEL" },
                },
              ],
            },
          },
        },
        createdAt: at,
      });
      // One call, two rows carrying the same screenshot.
      yield* activities.upsert(screenshot("tool-1", "tool.updated", "2026-03-01T00:02:00.000Z"));
      yield* activities.upsert(screenshot("tool-2", "tool.completed", "2026-03-01T00:02:01.000Z"));
      yield* activities.upsert({
        activityId: EventId.make("tool-3"),
        threadId,
        turnId,
        tone: "tool",
        kind: "tool.completed",
        summary: "Image view",
        payload: {
          itemType: "image_view",
          data: { item: { id: "view-1", path: `${outsideFolder}/shot.png` } },
        },
        createdAt: "2026-03-01T00:03:00.000Z",
      });
      // A Read of the same screenshot shows its bytes; it is the same picture.
      yield* activities.upsert({
        activityId: EventId.make("tool-4"),
        threadId,
        turnId,
        tone: "tool",
        kind: "tool.completed",
        summary: "Read file",
        payload: {
          toolCallId: "call-read",
          itemType: "dynamic_tool_call",
          title: "Read file",
          data: {
            toolName: "Read",
            input: { file_path: `${outsideFolder}/shot.png` },
            result: {
              content: [
                {
                  type: "image",
                  source: { type: "base64", media_type: "image/png", data: "PIXEL" },
                },
              ],
            },
          },
        },
        createdAt: "2026-03-01T00:03:30.000Z",
      });
      yield* messages.upsert(
        message(
          "reply",
          "assistant",
          [
            `Saved \`${outsideFolder}/shot.png\` and the old \`cited.png\`.`,
            "Remote: ![chart](https://example.com/chart.png). Gone: /tmp/never-there-4b1d.png.",
            "The hero is at ./hero.png and the notes at `docs/other.txt`.",
          ].join("\n\n"),
          "2026-03-01T00:04:00.000Z",
        ),
      );
      yield* messages.upsert(
        message("streaming", "assistant", "Writing /tmp/half.png", "2026-03-01T00:05:00.000Z", {
          isStreaming: true,
        }),
      );

      const media = yield* ProjectMedia;
      const filesOnly = yield* media.listProjectMedia({
        projectId: ProjectId.make("project-chat"),
      });
      assert.strictEqual("chat" in filesOnly, false);

      const listing = yield* media.listProjectMedia({
        projectId: ProjectId.make("project-chat"),
        threadId,
        includeChat: true,
      });
      assert.deepEqual(
        listing.entries.map((entry) => entry.relativePath),
        ["hero.png"],
      );
      assert.strictEqual(listing.chatIndexing, false);
      assert.deepEqual(
        listing.chat?.map((entry) => ({
          name: entry.name,
          origin: entry.origin,
          kind: entry.mediaKind,
          source:
            entry.source.kind === "file"
              ? `file:${NodePath.relative(repositoryRoot, entry.source.path)}`
              : entry.source.kind === "attachment"
                ? `attachment:${entry.source.attachment.id}`
                : entry.source.kind === "remote"
                  ? `remote:${entry.source.url}`
                  : `inline:${entry.source.mimeType}`,
          message: entry.messageId as string | null,
        })),
        [
          // The reply mentions the screenshot the tool viewed, later: listed there.
          {
            name: "shot.png",
            origin: "reply",
            kind: "picture",
            source: `file:${NodePath.relative(repositoryRoot, `${outsideFolder}/shot.png`)}`,
            message: "reply",
          },
          {
            name: "cited.png",
            origin: "reply",
            kind: "picture",
            source: `file:${NodePath.join("app", "docs", "cited.png")}`,
            message: "reply",
          },
          {
            name: "chart.png",
            origin: "reply",
            kind: "picture",
            source: "remote:https://example.com/chart.png",
            message: "reply",
          },
          {
            name: "browser_screenshot.png",
            origin: "tool",
            kind: "picture",
            source: "inline:image/png",
            message: "thread-chat-reply-1",
          },
          {
            name: "mock.png",
            origin: "attached",
            kind: "picture",
            source: "attachment:att-mock",
            message: "ask",
          },
          {
            name: "brief.pdf",
            origin: "attached",
            kind: "document",
            source: "attachment:att-brief",
            message: "ask",
          },
        ],
      );

      const inline = listing.chat?.find((entry) => entry.source.kind === "inline");
      assert.deepEqual(yield* media.readChatMedia({ threadId, mediaId: inline!.id }), {
        kind: "image",
        mimeType: "image/png",
        base64: "PIXEL",
        size: 3,
      });

      // Undoing the reply takes what it showed with it.
      yield* messages.deleteByThreadId({ threadId });
      yield* messages.upsert({
        ...message("ask", "user", "Look", "2026-03-01T00:01:00.000Z"),
        attachments: askAttachments,
      });
      const afterRevert = yield* media.listProjectMedia({
        projectId: ProjectId.make("project-chat"),
        threadId,
        includeChat: true,
      });
      assert.deepEqual(
        afterRevert.chat?.map((entry) => entry.name),
        ["shot.png", "browser_screenshot.png", "mock.png", "brief.pdf"],
      );
    }),
  );

  it.effect("shows a picture kept as a file the way it showed the bytes", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { attachmentsDir } = yield* ServerConfig;
      yield* sql`
        INSERT INTO projection_projects (
          project_id, title, workspace_root, default_model_selection_json, scripts_json,
          created_at, updated_at, deleted_at
        )
        VALUES ('project-stored', 'Stored', ${projectFolder}, NULL, '[]',
          '2026-03-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z', NULL)
      `;
      yield* insertThread({
        threadId: "thread-stored",
        projectId: "project-stored",
        title: "Stored",
        turns: [],
      });
      const threadId = ThreadId.make("thread-stored");
      const bytes = testPng(1);
      const picture = pictureToStore("thread-stored", bytes.toString("base64"))!;
      yield* Effect.promise(() => writePictureFile(attachmentsDir, picture));
      const payload = screenshotPayload(bytes);
      const { id: activityId, ...step } = toolStep("stored-step", payload);
      const activities = yield* ProjectionThreadActivityRepository;
      const media = yield* ProjectMedia;
      const listed = Effect.gen(function* () {
        const { chat } = yield* media.listProjectMedia({
          projectId: ProjectId.make("project-stored"),
          threadId,
          includeChat: true,
        });
        const read = yield* media.readChatMedia({ threadId, mediaId: chat![0]!.id });
        return { chat, read };
      });

      yield* activities.upsert({ ...step, activityId, threadId });
      const withBytes = yield* listed;
      yield* activities.upsert({
        ...step,
        payload: storeToolPictures(payload, () => picture.ref),
        activityId,
        threadId,
      });
      assert.strictEqual(withBytes.read.kind, "image");
      assert.deepEqual(yield* listed, withBytes);
    }),
  );

  it.effect("finds the pictures in chats written before the media table", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO projection_projects (
          project_id, title, workspace_root, default_model_selection_json, scripts_json,
          created_at, updated_at, deleted_at
        )
        VALUES ('project-old', 'Old', ${projectFolder}, NULL, '[]',
          '2026-03-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z', NULL)
      `;
      yield* insertThread({
        threadId: "thread-old",
        projectId: "project-old",
        title: "Old",
        turns: [],
      });
      // Written straight to the tables, as an older build left them.
      yield* sql`
        INSERT INTO projection_thread_messages (
          message_id, thread_id, turn_id, role, text, is_streaming, created_at, updated_at
        )
        VALUES ('old-reply', 'thread-old', NULL, 'assistant', ${`See ${outsideFolder}/shot.png`}, 0,
          '2026-02-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z')
      `;
      yield* sql`
        INSERT INTO projection_thread_activities (
          activity_id, thread_id, turn_id, tone, kind, summary, payload_json, created_at
        )
        VALUES ('old-read', 'thread-old', NULL, 'tool', 'tool.completed', 'Read file',
          ${JSON.stringify({ title: "Read file", data: { input: { file_path: `${outsideFolder}/PHOTO.JPEG` } } })},
          '2026-02-01T00:00:02.000Z')
      `;
      for (const [index, kind] of [
        "tool.started",
        "tool.output.updated",
        "tool.completed",
      ].entries()) {
        yield* sql`
          INSERT INTO projection_thread_activities (
            activity_id, thread_id, turn_id, tone, kind, summary, payload_json, created_at
          )
          VALUES (${`old-tool-${index}`}, 'thread-old', NULL, 'tool', ${kind}, 'Tool',
            ${JSON.stringify(
              kind === "tool.completed"
                ? { itemType: "image_view", data: { item: { id: "v", path: "docs/cited.png" } } }
                : { data: { output: "nothing to see" } },
            )},
            '2026-02-01T00:00:01.000Z')
        `;
      }
      yield* sql`
        UPDATE projection_thread_media_backfill
        SET next_rowid = 1,
          end_rowid = CASE source_kind
            WHEN 'message' THEN (SELECT MAX(rowid) FROM projection_thread_messages)
            ELSE (SELECT MAX(rowid) FROM projection_thread_activities)
          END
      `;

      const media = yield* ProjectMedia;
      const before = yield* media.listProjectMedia({
        projectId: ProjectId.make("project-old"),
        includeChat: true,
      });
      assert.deepEqual(before.chat, []);
      assert.strictEqual(before.chatIndexing, true);

      yield* runThreadMediaBackfill(sql, { startDelay: 0, pause: 0, windowSize: 2 });
      const after = yield* media.listProjectMedia({
        projectId: ProjectId.make("project-old"),
        includeChat: true,
      });
      assert.strictEqual(after.chatIndexing, false);
      assert.deepEqual(
        after.chat?.map((entry) => [entry.name, entry.origin]),
        [
          ["PHOTO.JPEG", "tool"],
          ["cited.png", "tool"],
          ["shot.png", "reply"],
        ],
      );
    }),
  );

  it.effect(
    "resolves general chat media inside each chat's own scratch folder when effective_cwd is null",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const messages = yield* ProjectionThreadMessageRepository;
        const media = yield* ProjectMedia;

        const generalRoot = NodePath.join(repositoryRoot, "general-chats");
        const chatAThreadId = ThreadId.make("thread-general-a");
        const chatBThreadId = ThreadId.make("thread-general-b");
        const chatAFolder = NodePath.join(generalRoot, "threads", chatAThreadId);
        const chatBFolder = NodePath.join(generalRoot, "threads", chatBThreadId);
        NodeFs.mkdirSync(chatAFolder, { recursive: true });
        NodeFs.mkdirSync(chatBFolder, { recursive: true });
        NodeFs.writeFileSync(NodePath.join(chatAFolder, "chart.png"), "png-a");
        NodeFs.writeFileSync(NodePath.join(chatBFolder, "secret.png"), "png-b");
        NodeFs.writeFileSync(NodePath.join(generalRoot, "parent.png"), "png-parent");

        yield* sql`
          INSERT INTO projection_projects (
            project_id, kind, title, workspace_root, default_model_selection_json, scripts_json,
            created_at, updated_at, deleted_at
          )
          VALUES ('project-general-chats', 'general-chat', 'General Chats', ${generalRoot}, NULL, '[]',
            '2026-03-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z', NULL)
        `;
        yield* insertThread({
          threadId: chatAThreadId,
          projectId: "project-general-chats",
          title: "Chat A",
          turns: [],
        });

        yield* messages.upsert({
          messageId: MessageId.make("msg-general-a"),
          threadId: chatAThreadId,
          turnId: null,
          role: "assistant",
          text: "![chart](chart.png) ![secret](secret.png) ![parent](parent.png) ![escape](../thread-general-b/secret.png) ![up](../../parent.png)",
          isStreaming: false,
          createdAt: "2026-03-01T00:01:00.000Z",
          updatedAt: "2026-03-01T00:01:00.000Z",
        });

        const listing = yield* media.listProjectMedia({
          projectId: ProjectId.make("project-general-chats"),
          threadId: chatAThreadId,
          includeChat: true,
        });
        assert.deepEqual(
          listing.chat?.map((entry) => ({
            name: entry.name,
            source: entry.source.kind === "file" ? entry.source.path : entry.source.kind,
          })),
          [
            {
              name: "chart.png",
              source: NodePath.join(chatAFolder, "chart.png"),
            },
          ],
        );
      }),
  );
});
