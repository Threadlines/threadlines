import { GENERAL_CHATS_PROJECT_ID, type ProjectId } from "@threadlines/contracts";
import { parseSessionKey } from "@threadlines/shared/threadParticipants";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { isLinkFenced } from "../orchestration/linkFence.ts";
import { ProjectionProjectRepository } from "../persistence/Services/ProjectionProjects.ts";
import { ProjectionThreadRepository } from "../persistence/Services/ProjectionThreads.ts";
import {
  ProjectInstructions,
  type ProjectInstructionsShape,
} from "../provider/Services/ProjectInstructions.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { ProjectBriefRepository } from "./ProjectBriefRepository.ts";
import { projectInstructionsText } from "./projectInstructionsText.ts";
import { ProjectNoteRepository } from "./ProjectNoteRepository.ts";
import { projectNotesText, visibleNotes } from "./projectNotesAccess.ts";
import { WorktreePorts } from "../worktreePorts/WorktreePorts.ts";

/**
 * Reads the thread, its project, the project's brief and its notes from the
 * stored tables each time a session starts: no copy to keep in step. The
 * note list is built for the access the session starts with.
 */
export const makeProjectInstructions = Effect.gen(function* () {
  const threads = yield* ProjectionThreadRepository;
  const projects = yield* ProjectionProjectRepository;
  const briefs = yield* ProjectBriefRepository;
  const notes = yield* ProjectNoteRepository;
  const settings = yield* Effect.serviceOption(ServerSettingsService);
  const worktreePorts = yield* WorktreePorts;
  /** "Notes agents write"; off when it can't be read, so no agent is told to write. */
  const notesMode = Option.isSome(settings)
    ? settings.value.readStored.pipe(
        Effect.map((current) => current.projectNotes),
        Effect.orElseSucceed(() => "off" as const),
      )
    : Effect.succeed("off" as const);

  const forSession: ProjectInstructionsShape["forSession"] = ({
    sessionKey,
    runtimeMode,
    canUseNoteTools,
  }) =>
    Effect.gen(function* () {
      const target = parseSessionKey(sessionKey);
      const thread = Option.getOrUndefined(yield* threads.getById({ threadId: target.threadId }));
      if (thread === undefined || thread.deletedAt !== null) return undefined;
      if (thread.projectId === GENERAL_CHATS_PROJECT_ID) return undefined;
      // An agent outside this computer's trust answers for it: it could just
      // ask the thread to repeat the brief.
      if (isLinkFenced(thread) || (thread.outsideOrigin ?? null) !== null) return undefined;
      const project = Option.getOrUndefined(
        yield* projects.getById({ projectId: thread.projectId }),
      );
      if (project === undefined || project.deletedAt !== null) return undefined;
      if (project.kind === "general-chat") return undefined;
      if (target.kind === "side") {
        // Side answers are read-only and have no note tools, so they get only
        // the user-written project brief and never project notes.
        const brief = Option.getOrUndefined(yield* briefs.get(thread.projectId));
        return projectInstructionsText({ projectTitle: project.title, brief: brief?.text ?? "" });
      }
      const [briefOption, projectNotes, mode] = yield* Effect.all(
        [
          briefs.get(thread.projectId),
          notes.listNotesByProjectId
            ? notes.listNotesByProjectId(thread.projectId)
            : notes.listNotes(),
          notesMode,
        ],
        { concurrency: "unbounded" },
      );
      const brief = Option.getOrUndefined(briefOption);
      const parts = [
        projectInstructionsText({ projectTitle: project.title, brief: brief?.text ?? "" }),
        projectNotesText({
          notes: visibleNotes(projectNotes, thread.projectId, runtimeMode),
          mode,
          ...(canUseNoteTools !== undefined ? { canUseNoteTools } : {}),
        }),
      ].filter((part): part is string => part !== undefined);
      return parts.length === 0 ? undefined : parts.join("\n\n");
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("project instructions could not be read", {
          sessionKey,
          cause: Cause.pretty(cause),
        }).pipe(Effect.as(undefined)),
      ),
    );

  const isGeneralChatProject = (projectId: ProjectId) =>
    projectId === GENERAL_CHATS_PROJECT_ID
      ? Effect.succeed(true)
      : projects
          .getById({ projectId })
          .pipe(Effect.map((row) => Option.getOrUndefined(row)?.kind === "general-chat"));

  const isGeneralChat: NonNullable<ProjectInstructionsShape["isGeneralChat"]> = (sessionKey) =>
    Effect.gen(function* () {
      const target = parseSessionKey(sessionKey);
      const thread = Option.getOrUndefined(yield* threads.getById({ threadId: target.threadId }));
      return thread !== undefined && (yield* isGeneralChatProject(thread.projectId));
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("general-chat check failed; withholding device tools", {
          sessionKey,
          cause: Cause.pretty(cause),
        }).pipe(Effect.as(true)),
      ),
    );

  const worktreeSetup: NonNullable<ProjectInstructionsShape["worktreeSetup"]> = ({
    sessionKey,
    cwd,
  }) =>
    Effect.gen(function* () {
      const target = parseSessionKey(sessionKey);
      if (target.kind === "side") return null;
      const thread = Option.getOrUndefined(yield* threads.getById({ threadId: target.threadId }));
      if (thread !== undefined && (yield* isGeneralChatProject(thread.projectId))) return null;
      return yield* worktreePorts.agentSetupFor({
        cwd,
        ...(thread !== undefined ? { projectId: thread.projectId } : {}),
        // As with the brief: the user's own values stay with the user's agents.
        portsOnly:
          thread !== undefined && (isLinkFenced(thread) || (thread.outsideOrigin ?? null) !== null),
      });
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("a session starts without its worktree's ports", {
          sessionKey,
          cause: Cause.pretty(cause),
        }).pipe(Effect.as(null)),
      ),
    );

  return { forSession, isGeneralChat, worktreeSetup } satisfies ProjectInstructionsShape;
});

export const ProjectInstructionsLive = Layer.effect(ProjectInstructions, makeProjectInstructions);
