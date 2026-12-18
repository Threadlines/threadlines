import {
  AgentPageId,
  AgentPageVersionId,
  type ThreadId,
  type TurnId,
} from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ServerConfig } from "../config.ts";
import { pageVersionPath, writePageVersion } from "../pages/PageStore.ts";
import {
  type ProjectionThreadPage,
  ProjectionThreadPageRepository,
} from "../persistence/Services/ProjectionThreadPages.ts";

export const suggestionPageFixture = Effect.gen(function* () {
  const { pagesDir } = yield* ServerConfig;
  const rows: ProjectionThreadPage[] = [];
  const layer = Layer.mock(ProjectionThreadPageRepository)({
    listByThreadId: () => Effect.sync(() => rows),
  });
  const publish = (
    threadId: ThreadId,
    turnId: TurnId,
    content: string,
    overrides: Partial<ProjectionThreadPage> = {},
  ) =>
    Effect.gen(function* () {
      const page: ProjectionThreadPage = {
        pageId: AgentPageId.make(crypto.randomUUID()),
        versionId: AgentPageVersionId.make(crypto.randomUUID()),
        threadId,
        turnId,
        participantId: null,
        kind: "html",
        title: "Usage popover hierarchy",
        height: 300,
        version: 1,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        ...overrides,
      };
      yield* writePageVersion({ path: pageVersionPath({ pagesDir, ...page })!, content });
      rows.push(page);
    });
  return { layer, publish };
});
