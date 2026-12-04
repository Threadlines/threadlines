import {
  DEFAULT_SERVER_SETTINGS,
  MessageId,
  ORCHESTRATION_WS_METHODS,
  OrchestrationProposedPlanId,
  ProviderDriverKind,
  ProviderInstanceId,
  TurnId,
  type ServerProvider,
} from "@threadlines/contracts";
import { createModelCapabilities } from "@threadlines/shared/model";
import { page } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import { useComposerDraftStore } from "../composerDraftStore";
import {
  DEFAULT_VIEWPORT,
  NOW_ISO,
  THREAD_ID,
  THREAD_REF,
  createSnapshotForTargetUser,
  mountChatView,
  registerChatViewSuiteHooks,
  waitForComposerText,
  waitForSendButton,
  wsRequests,
} from "./ChatView.browser-harness";

vi.mock("../lib/gitStatusState", () => ({
  getGitStatusSnapshot: () => ({ data: null, error: null, cause: null, isPending: false }),
  GIT_STATUS_STALE_MESSAGE: "Source control status isn't updating.",
  useGitStatus: () => ({ data: null, error: null, cause: null, isPending: false }),
  useGitStatuses: () => new Map(),
  rebuildGitStatusSubscription: () => undefined,
  refreshGitStatus: () => Promise.resolve(null),
  refreshLocalGitStatus: () => Promise.resolve(null),
  resetGitStatusStateForTests: () => undefined,
}));

function buildGrokBuildProvider(): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("cursor"),
    driver: ProviderDriverKind.make("cursor"),
    displayName: "Grok Build",
    enabled: true,
    installed: true,
    version: "1.5.4",
    status: "ready",
    auth: { status: "authenticated", type: "oauth", label: "Grok Build account" },
    checkedAt: NOW_ISO,
    models: [
      {
        slug: "auto",
        name: "Auto",
        isCustom: false,
        isDefault: true,
        capabilities: createModelCapabilities({ optionDescriptors: [] }),
      },
    ],
    slashCommands: [],
    skills: [],
  };
}

describe("ChatView (full app): retired Grok CLI thread read-only handoff", () => {
  registerChatViewSuiteHooks();

  it("keeps a historical Grok thread read-only, blocks Implement plan, and hands off explicitly to Grok Build", async () => {
    const baseSnapshot = createSnapshotForTargetUser({
      targetMessageId: MessageId.make("msg-grok-user"),
      targetText: "Audit our cache layer",
    });
    const planTurnId = TurnId.make("turn-grok-plan");
    const retiredGrokSnapshot = {
      ...baseSnapshot,
      threads: baseSnapshot.threads.map((thread) =>
        thread.id === THREAD_ID
          ? {
              ...thread,
              modelSelection: {
                instanceId: ProviderInstanceId.make("grok"),
                model: "grok-4",
              },
              session: null,
              proposedPlans: [
                {
                  id: OrchestrationProposedPlanId.make("plan-grok-1"),
                  turnId: planTurnId,
                  planMarkdown: "# Plan\n\n1. Update cache invalidation",
                  implementedAt: null,
                  implementationThreadId: null,
                  dismissedAt: null,
                  createdAt: NOW_ISO,
                  updatedAt: NOW_ISO,
                },
              ],
            }
          : thread,
      ),
    };

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: retiredGrokSnapshot,
      configureFixture: (f) => {
        f.serverConfig = {
          ...f.serverConfig,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            providers: {
              ...DEFAULT_SERVER_SETTINGS.providers,
              cursor: {
                ...DEFAULT_SERVER_SETTINGS.providers.cursor,
                enabled: true,
              },
            },
          },
          providers: [...f.serverConfig.providers, buildGrokBuildProvider()],
        };
      },
    });

    try {
      // Read-only notice appears with explicit handoff actions.
      await expect.element(page.getByText("Grok CLI has been retired.")).toBeVisible();
      const continueGrokBuildButton = page.getByRole("button", {
        name: "Continue in Grok Build",
        exact: true,
      });
      await expect.element(continueGrokBuildButton).toBeVisible();
      await expect
        .element(page.getByRole("button", { name: "Continue in new thread", exact: true }))
        .toBeVisible();

      // Composer is locked (no active "Send message" button, read-only placeholder visible)
      // and Implement plan cannot fire while read-only.
      await expect
        .element(page.getByText("This thread is read-only. Pick an option above to continue."))
        .toBeVisible();
      expect(document.querySelector('button[aria-label="Send message"]')).toBeNull();
      expect(page.getByRole("button", { name: /Implement plan/i }).elements()).toHaveLength(0);

      // Explicitly clicking "Continue in Grok Build" unlocks the composer on Grok Build.
      await continueGrokBuildButton.click();
      await expect.element(page.getByText("Continuing in Grok Build.")).toBeVisible();

      // Keeping read-only re-locks the composer.
      await page.getByRole("button", { name: "Keep read-only", exact: true }).click();
      await expect.element(page.getByText("Grok CLI has been retired.")).toBeVisible();
      expect(document.querySelector('button[aria-label="Send message"]')).toBeNull();

      // Unlock again and send a message -> dispatches turn start targeting Grok Build ("cursor").
      await continueGrokBuildButton.click();
      await expect.element(page.getByText("Continuing in Grok Build.")).toBeVisible();

      useComposerDraftStore.getState().setPrompt(THREAD_REF, "Continue with Grok Build");
      await waitForComposerText("Continue with Grok Build");

      const enabledSend = await waitForSendButton();
      await vi.waitFor(() => {
        expect(enabledSend.disabled).toBe(false);
      });
      enabledSend.click();

      await vi.waitFor(() => {
        const turnStart = wsRequests.find(
          (req) =>
            req._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
            (req as { readonly type?: string }).type === "thread.turn.start",
        ) as
          | {
              readonly modelSelection?: { readonly instanceId?: string };
            }
          | undefined;
        expect(turnStart).toBeDefined();
        expect(turnStart?.modelSelection?.instanceId).toBe("cursor");
      });
    } finally {
      await mounted.cleanup();
    }
  });
});
