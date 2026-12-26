import {
  EnvironmentId,
  GENERAL_CHATS_PROJECT_ID,
  ProjectId,
  ProviderInstanceId,
} from "@threadlines/contracts";
import { scopedProjectKey, scopeProjectRef } from "@threadlines/client-runtime";
import { describe, expect, it } from "vite-plus/test";

import {
  selectGeneralChatsProjectAcrossEnvironments,
  type AppState,
  type EnvironmentState,
} from "./store";
import { deriveLogicalProjectKey } from "./logicalProject";
import type { Project } from "./types";

// ── Fixture Identifiers ──────────────────────────────────────────────

const primaryEnvId = EnvironmentId.make("env-primary");
const remoteEnvId = EnvironmentId.make("env-remote");

const sharedProjectPrimaryId = ProjectId.make("shared-proj-primary");
const sharedProjectRemoteId = ProjectId.make("shared-proj-remote");
const localOnlyProjectId = ProjectId.make("local-only-proj");

const SHARED_REPO_CANONICAL_KEY = "github.com/example/shared-repo";

// ── Factory Helpers ──────────────────────────────────────────────────

function makeProject(
  overrides: Partial<Project> & Pick<Project, "id" | "environmentId" | "name">,
): Project {
  return {
    kind: "workspace",
    cwd: `/tmp/${overrides.name}`,
    defaultModelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
    ...overrides,
  };
}

function makeEmptyEnvironmentState(): EnvironmentState {
  return {
    projectIds: [],
    projectById: {},
    threadIds: [],
    threadIdsByProjectId: {},
    threadShellById: {},
    threadSessionById: {},
    threadTurnStateById: {},
    messagesByThreadId: {},
    activitiesByThreadId: {},
    proposedPlanIdsByThreadId: {},
    proposedPlanByThreadId: {},
    turnDiffIdsByThreadId: {},
    turnDiffSummaryByThreadId: {},
    agentRequestsByThreadId: {},
    childRequestsByThreadId: {},
    sidebarThreadSummaryById: {},
    bootstrapComplete: true,
  };
}

// ── Tests ────────────────────────────────────────────────────────────

describe("environment grouping", () => {
  describe("deriveLogicalProjectKey", () => {
    it("keys General Chats by its stable project ref instead of the scratch workspace path", () => {
      const project = makeProject({
        id: GENERAL_CHATS_PROJECT_ID,
        environmentId: primaryEnvId,
        kind: "general-chat",
        name: "General Chats",
        cwd: "/tmp/threadlines/general-chats",
      });

      expect(deriveLogicalProjectKey(project)).toBe(
        scopedProjectKey(scopeProjectRef(primaryEnvId, GENERAL_CHATS_PROJECT_ID)),
      );
    });

    it("keeps repo root and nested projects separate by default", () => {
      const rootProject = makeProject({
        id: sharedProjectPrimaryId,
        environmentId: primaryEnvId,
        name: "shared-repo",
        cwd: "/workspace/repo",
        repositoryIdentity: {
          canonicalKey: SHARED_REPO_CANONICAL_KEY,
          rootPath: "/workspace/repo",
          locator: {
            source: "git-remote",
            remoteName: "origin",
            remoteUrl: "https://github.com/example/shared-repo.git",
          },
        },
      });
      const nestedProject = makeProject({
        id: localOnlyProjectId,
        environmentId: primaryEnvId,
        name: "web",
        cwd: "/workspace/repo/apps/web",
        repositoryIdentity: {
          canonicalKey: SHARED_REPO_CANONICAL_KEY,
          rootPath: "/workspace/repo",
          locator: {
            source: "git-remote",
            remoteName: "origin",
            remoteUrl: "https://github.com/example/shared-repo.git",
          },
        },
      });

      expect(deriveLogicalProjectKey(rootProject)).toBe(SHARED_REPO_CANONICAL_KEY);
      expect(deriveLogicalProjectKey(nestedProject)).toBe(`${SHARED_REPO_CANONICAL_KEY}::apps/web`);
    });

    it("groups matching nested project paths across environments when repo roots differ", () => {
      const primary = makeProject({
        id: sharedProjectPrimaryId,
        environmentId: primaryEnvId,
        name: "web",
        cwd: "/workspace/repo/apps/web",
        repositoryIdentity: {
          canonicalKey: SHARED_REPO_CANONICAL_KEY,
          rootPath: "/workspace/repo",
          locator: {
            source: "git-remote",
            remoteName: "origin",
            remoteUrl: "https://github.com/example/shared-repo.git",
          },
        },
      });
      const remote = makeProject({
        id: sharedProjectRemoteId,
        environmentId: remoteEnvId,
        name: "web",
        cwd: "/srv/checkout/apps/web",
        repositoryIdentity: {
          canonicalKey: SHARED_REPO_CANONICAL_KEY,
          rootPath: "/srv/checkout",
          locator: {
            source: "git-remote",
            remoteName: "origin",
            remoteUrl: "https://github.com/example/shared-repo.git",
          },
        },
      });

      expect(
        deriveLogicalProjectKey(primary, {
          groupingMode: "repository_path",
        }),
      ).toBe(`${SHARED_REPO_CANONICAL_KEY}::apps/web`);
      expect(
        deriveLogicalProjectKey(primary, {
          groupingMode: "repository_path",
        }),
      ).toBe(
        deriveLogicalProjectKey(remote, {
          groupingMode: "repository_path",
        }),
      );
    });
  });

  describe("selectGeneralChatsProjectAcrossEnvironments", () => {
    // The linked computer is listed first, as when it was linked before this
    // app's own server finished loading.
    function makeTwoComputerGeneralChatsState(
      activeEnvironmentId: EnvironmentId | null,
      options?: { readonly activeHasGeneralChats?: boolean },
    ): AppState {
      const environmentState = (environmentId: EnvironmentId): EnvironmentState => {
        const project = makeProject({
          id: GENERAL_CHATS_PROJECT_ID,
          environmentId,
          name: "General Chats",
          kind: "general-chat",
        });
        return {
          ...makeEmptyEnvironmentState(),
          projectIds: [GENERAL_CHATS_PROJECT_ID],
          projectById: { [GENERAL_CHATS_PROJECT_ID]: project },
        };
      };
      return {
        activeEnvironmentId,
        environmentStateById: {
          [remoteEnvId]: environmentState(remoteEnvId),
          [primaryEnvId]:
            options?.activeHasGeneralChats === false
              ? makeEmptyEnvironmentState()
              : environmentState(primaryEnvId),
        },
      };
    }

    it("prefers this computer's General Chats over a linked computer's", () => {
      const state = makeTwoComputerGeneralChatsState(primaryEnvId);
      expect(selectGeneralChatsProjectAcrossEnvironments(state, primaryEnvId)?.environmentId).toBe(
        primaryEnvId,
      );
    });

    it("prefers this computer before its welcome sets the active computer", () => {
      const state = makeTwoComputerGeneralChatsState(null);
      expect(selectGeneralChatsProjectAcrossEnvironments(state, primaryEnvId)?.environmentId).toBe(
        primaryEnvId,
      );
    });

    it("falls back to a linked computer when this one has no General Chats yet", () => {
      const state = makeTwoComputerGeneralChatsState(primaryEnvId, {
        activeHasGeneralChats: false,
      });
      expect(selectGeneralChatsProjectAcrossEnvironments(state, primaryEnvId)?.environmentId).toBe(
        remoteEnvId,
      );
    });

    it("waits for this computer to load instead of picking a linked computer", () => {
      const loaded = makeTwoComputerGeneralChatsState(null);
      const state: AppState = {
        ...loaded,
        environmentStateById: {
          ...loaded.environmentStateById,
          [primaryEnvId]: { ...makeEmptyEnvironmentState(), bootstrapComplete: false },
        },
      };
      expect(selectGeneralChatsProjectAcrossEnvironments(state, primaryEnvId)).toBeNull();
    });

    it("waits when this computer has no state yet", () => {
      const loaded = makeTwoComputerGeneralChatsState(null);
      const state: AppState = {
        ...loaded,
        environmentStateById: { [remoteEnvId]: loaded.environmentStateById[remoteEnvId]! },
      };
      expect(selectGeneralChatsProjectAcrossEnvironments(state, primaryEnvId)).toBeNull();
    });

    it("on a phone, prefers the active computer", () => {
      const state = makeTwoComputerGeneralChatsState(primaryEnvId);
      expect(selectGeneralChatsProjectAcrossEnvironments(state, null)?.environmentId).toBe(
        primaryEnvId,
      );
    });

    it("on a phone, uses a connected computer when the active one is asleep", () => {
      const loaded = makeTwoComputerGeneralChatsState(primaryEnvId);
      const state: AppState = {
        ...loaded,
        environmentStateById: {
          ...loaded.environmentStateById,
          [primaryEnvId]: { ...makeEmptyEnvironmentState(), bootstrapComplete: false },
        },
      };
      expect(selectGeneralChatsProjectAcrossEnvironments(state, null)?.environmentId).toBe(
        remoteEnvId,
      );
    });
  });
});
