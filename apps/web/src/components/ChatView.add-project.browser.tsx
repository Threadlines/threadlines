import { ORCHESTRATION_WS_METHODS, MessageId, WS_METHODS } from "@threadlines/contracts";
import * as Option from "effect/Option";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import { __setEnvironmentApiOverrideForTests } from "../environmentApi";
import {
  useSavedEnvironmentRegistryStore,
  useSavedEnvironmentRuntimeStore,
} from "../environments/runtime";
import { isMacPlatform } from "../lib/utils";

import {
  REMOTE_ENVIRONMENT_ID,
  UUID_ROUTE_RE,
  NOW_ISO,
  ADD_PROJECT_SUBMENU_PLACEHOLDER,
  fixture,
  wsRequests,
  DEFAULT_VIEWPORT,
  createMockEnvironmentApi,
  createSnapshotForTargetUser,
  createSnapshotWithSecondaryProject,
  waitForURL,
  waitForServerConfigToApply,
  openCommandPaletteFromTrigger,
  waitForCommandPaletteShortcutLabel,
  waitForCommandPaletteInput,
  clickCommandPaletteAction,
  selectLocalFolderAction,
  getCommandPaletteLegendEntries,
  dispatchInputKey,
  mountChatView,
  registerChatViewSuiteHooks,
  dispatchChatNewShortcut,
  waitForLayout,
  withPrimaryCapabilities,
} from "./ChatView.browser-harness";

vi.mock("../lib/gitStatusState", () => ({
  // Read synchronously by the draft seeder to skip a checkout already known
  // to be missing; these suites never exercise a deleted checkout.
  getGitStatusSnapshot: () => ({ data: null, error: null, cause: null, isPending: false }),
  GIT_STATUS_STALE_MESSAGE: "Source control status isn't updating.",
  useGitStatus: () => ({ data: null, error: null, cause: null, isPending: false }),
  useGitStatuses: () => new Map(),
  rebuildGitStatusSubscription: () => undefined,
  refreshGitStatus: () => Promise.resolve(null),
  refreshLocalGitStatus: () => Promise.resolve(null),
  resetGitStatusStateForTests: () => undefined,
}));

const MOD_SHORTCUT = {
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  modKey: true,
} as const;
const NOT_IN_TERMINAL = {
  type: "not",
  node: { type: "identifier", name: "terminalFocus" },
} as const;
const CHAT_NEW_BINDING = {
  command: "chat.new",
  shortcut: { ...MOD_SHORTCUT, key: "o", shiftKey: true },
  whenAst: NOT_IN_TERMINAL,
} as const;
const PALETTE_TOGGLE_BINDING = {
  command: "commandPalette.toggle",
  shortcut: { ...MOD_SHORTCUT, key: "k", shiftKey: false },
  whenAst: NOT_IN_TERMINAL,
} as const;

function dispatchModShortcut(key: string): void {
  const useMetaForMod = isMacPlatform(navigator.platform);
  window.dispatchEvent(
    new KeyboardEvent("keydown", {
      key,
      metaKey: useMetaForMod,
      ctrlKey: !useMetaForMod,
      bubbles: true,
      cancelable: true,
    }),
  );
}

describe("ChatView (full app): add project", () => {
  registerChatViewSuiteHooks();

  it("shows clone destination controls after resolving an add project repository", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-command-palette-add-project-remote" as MessageId,
        targetText: "command palette add project remote",
      }),
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          keybindings: [
            {
              command: "commandPalette.toggle",
              shortcut: {
                key: "k",
                metaKey: false,
                ctrlKey: false,
                shiftKey: false,
                altKey: false,
                modKey: true,
              },
              whenAst: {
                type: "not",
                node: { type: "identifier", name: "terminalFocus" },
              },
            },
          ],
        };
      },
      resolveRpc: (body) => {
        if (body._tag === WS_METHODS.filesystemBrowse) {
          if (body.partialPath === "/repo/") {
            return {
              parentPath: "/repo",
              entries: [{ name: "project", fullPath: "/repo/project" }],
            };
          }
          return {
            parentPath: "~/",
            entries: [{ name: "Development", fullPath: "~/Development" }],
          };
        }

        if (body._tag === WS_METHODS.sourceControlLookupRepository) {
          return {
            provider: "github",
            nameWithOwner: "t3-oss/t3-env",
            url: "https://github.com/t3-oss/t3-env",
            sshUrl: "git@github.com:t3-oss/t3-env.git",
          };
        }

        if (body._tag === WS_METHODS.sourceControlCloneRepository) {
          return {
            cwd: body.destinationPath,
            remoteUrl: body.remoteUrl,
            repository: null,
          };
        }

        if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
          return {
            sequence: fixture.snapshot.snapshotSequence + 1,
          };
        }

        return undefined;
      },
    });

    try {
      await Promise.all([waitForServerConfigToApply(), waitForCommandPaletteShortcutLabel()]);
      const dialog = page.getByTestId("add-project-dialog");
      await openCommandPaletteFromTrigger();
      await page.getByTestId("command-palette").getByText("Add project", { exact: true }).click();
      await expect.element(dialog).toBeInTheDocument();
      await dialog.getByText("GitHub repository", { exact: true }).click();

      await waitForCommandPaletteInput("Enter GitHub repository (owner/repo)");
      await expect.element(dialog.getByText("t3-oss/t3-env", { exact: true })).toBeVisible();
      await dialog.getByText("t3-oss/t3-env", { exact: true }).click();

      await vi.waitFor(
        () => {
          const clonePathInput = document.querySelector<HTMLInputElement>(
            'input[placeholder="Enter path (e.g. ~/projects/my-app)"]',
          );
          expect(clonePathInput?.value).toBe("~/");
          expect(document.body.textContent).toContain("Repository");
          expect(document.body.textContent).toContain("t3-oss/t3-env");
          expect(document.body.textContent).toContain("https://github.com/t3-oss/t3-env");
          expect(document.body.textContent).toContain("Select where to clone");
          expect(document.body.textContent).toContain("Development");
          expect(document.body.textContent).toContain("Clone");
        },
        { timeout: 8_000, interval: 16 },
      );

      const clonePathInput = await waitForCommandPaletteInput(
        "Enter path (e.g. ~/projects/my-app)",
      );
      await dispatchInputKey(clonePathInput, { key: "Enter" });

      await vi.waitFor(
        () => {
          const cloneRequest = wsRequests.find(
            (request) => request._tag === WS_METHODS.sourceControlCloneRepository,
          ) as { destinationPath?: string; provider?: string; remoteUrl?: string } | undefined;
          expect(cloneRequest).toMatchObject({
            provider: "github",
            remoteUrl: "https://github.com/t3-oss/t3-env",
            destinationPath: "~/t3-env",
          });
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("opens add project browse mode from the sidebar add button", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-sidebar-add-project-trigger" as MessageId,
        targetText: "sidebar add project trigger",
      }),
      resolveRpc: (body) => {
        if (body._tag === WS_METHODS.filesystemBrowse) {
          if (body.partialPath === "/repo/") {
            return {
              parentPath: "/repo",
              entries: [{ name: "project", fullPath: "/repo/project" }],
            };
          }
          return {
            parentPath: "~/",
            entries: [{ name: "Development", fullPath: "~/Development" }],
          };
        }

        return undefined;
      },
    });

    try {
      await waitForServerConfigToApply();

      await page.getByTestId("sidebar-add-project-trigger").click();

      const dialog = page.getByTestId("add-project-dialog");
      await expect.element(dialog).toBeInTheDocument();
      await selectLocalFolderAction();

      const browseInput = await waitForCommandPaletteInput(ADD_PROJECT_SUBMENU_PLACEHOLDER);
      await expect.element(browseInput).toHaveValue("~/");

      await vi.waitFor(
        () => {
          expect(
            wsRequests.some(
              (request) =>
                request._tag === WS_METHODS.filesystemBrowse && request.partialPath === "~/",
            ),
          ).toBe(true);
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("starts add project browse mode from the configured base directory", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-sidebar-add-project-custom-base-dir" as MessageId,
        targetText: "sidebar add project custom base directory",
      }),
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          settings: {
            ...nextFixture.serverConfig.settings,
            addProjectBaseDirectory: "~/Development",
          },
        };
      },
      resolveRpc: (body) => {
        if (body._tag === WS_METHODS.filesystemBrowse) {
          if (body.partialPath === "~/Development/") {
            return {
              parentPath: "~/Development/",
              entries: [{ name: "codething", fullPath: "~/Development/codething" }],
            };
          }

          return {
            parentPath: "~/",
            entries: [{ name: "Development", fullPath: "~/Development" }],
          };
        }

        return undefined;
      },
    });

    try {
      await waitForServerConfigToApply();

      await page.getByTestId("sidebar-add-project-trigger").click();

      const dialog = page.getByTestId("add-project-dialog");
      await expect.element(dialog).toBeInTheDocument();
      await selectLocalFolderAction();

      const browseInput = await waitForCommandPaletteInput(ADD_PROJECT_SUBMENU_PLACEHOLDER);
      await expect.element(browseInput).toHaveValue("~/Development/");

      await vi.waitFor(
        () => {
          expect(
            wsRequests.some(
              (request) =>
                request._tag === WS_METHODS.filesystemBrowse &&
                request.partialPath === "~/Development/",
            ),
          ).toBe(true);
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("shows create-folder affordances for missing project paths", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-command-palette-create-missing-project" as MessageId,
        targetText: "command palette create missing project",
      }),
      resolveRpc: (body) => {
        if (body._tag === WS_METHODS.filesystemBrowse) {
          if (body.partialPath === "~/Desktop/") {
            return {
              parentPath: "~/Desktop/",
              entries: [{ name: "existing", fullPath: "~/Desktop/existing" }],
            };
          }

          return {
            parentPath: "~/",
            entries: [{ name: "Desktop", fullPath: "~/Desktop" }],
          };
        }

        if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
          return {
            sequence: fixture.snapshot.snapshotSequence + 1,
          };
        }

        return undefined;
      },
    });

    try {
      await waitForServerConfigToApply();
      const dialog = page.getByTestId("add-project-dialog");
      await page.getByTestId("sidebar-add-project-trigger").click();

      await expect.element(dialog).toBeInTheDocument();
      await selectLocalFolderAction();
      const browseInput = await waitForCommandPaletteInput(ADD_PROJECT_SUBMENU_PLACEHOLDER);
      await page.getByPlaceholder(ADD_PROJECT_SUBMENU_PLACEHOLDER).fill("~/Desktop/fresh-project");

      await expect
        .element(dialog.getByRole("button", { name: "Create & Add (Enter)" }))
        .toBeInTheDocument();
      await expect.element(dialog.getByText("Will create this folder")).not.toBeInTheDocument();

      await dispatchInputKey(browseInput, { key: "Enter" });

      await vi.waitFor(
        () => {
          const dispatchRequest = wsRequests.find(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "project.create",
          ) as
            | {
                _tag: string;
                type?: string;
                workspaceRoot?: string;
                title?: string;
                createWorkspaceRootIfMissing?: boolean;
              }
            | undefined;

          expect(dispatchRequest).toMatchObject({
            _tag: ORCHESTRATION_WS_METHODS.dispatchCommand,
            type: "project.create",
            workspaceRoot: "~/Desktop/fresh-project",
            title: "fresh-project",
            createWorkspaceRootIfMissing: true,
          });
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("does not show create affordances for an existing directory with a trailing slash", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-command-palette-existing-trailing-directory" as MessageId,
        targetText: "command palette existing trailing directory",
      }),
      resolveRpc: (body) => {
        if (body._tag === WS_METHODS.filesystemBrowse) {
          if (body.partialPath === "~/Development/codex/") {
            return {
              parentPath: "~/Development/codex/",
              entries: [{ name: "Codex.app", fullPath: "~/Development/codex/Codex.app" }],
            };
          }

          return {
            parentPath: "~/",
            entries: [{ name: "Development", fullPath: "~/Development" }],
          };
        }

        if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
          return {
            sequence: fixture.snapshot.snapshotSequence + 1,
          };
        }

        return undefined;
      },
    });

    try {
      await waitForServerConfigToApply();
      const dialog = page.getByTestId("add-project-dialog");
      await page.getByTestId("sidebar-add-project-trigger").click();

      await expect.element(dialog).toBeInTheDocument();
      await selectLocalFolderAction();
      const browseInput = await waitForCommandPaletteInput(ADD_PROJECT_SUBMENU_PLACEHOLDER);
      await page.getByPlaceholder(ADD_PROJECT_SUBMENU_PLACEHOLDER).fill("~/Development/codex/");

      await vi.waitFor(
        () => {
          expect(
            wsRequests.some(
              (request) =>
                request._tag === WS_METHODS.filesystemBrowse &&
                request.partialPath === "~/Development/codex/",
            ),
          ).toBe(true);
        },
        { timeout: 8_000, interval: 16 },
      );

      await expect.element(dialog.getByRole("button", { name: "Add (Enter)" })).toBeInTheDocument();
      await expect
        .element(dialog.getByRole("button", { name: "Create & Add (Enter)" }))
        .not.toBeInTheDocument();

      await dispatchInputKey(browseInput, { key: "Enter" });

      await vi.waitFor(
        () => {
          const dispatchRequest = wsRequests.find(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "project.create",
          ) as
            | {
                _tag: string;
                type?: string;
                workspaceRoot?: string;
                title?: string;
              }
            | undefined;

          expect(dispatchRequest).toMatchObject({
            _tag: ORCHESTRATION_WS_METHODS.dispatchCommand,
            type: "project.create",
            workspaceRoot: "~/Development/codex",
            title: "codex",
          });
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("selects an environment before browsing when multiple environments are available", async () => {
    const remoteBrowseMock = vi.fn(async ({ partialPath }: { partialPath: string }) => {
      if (partialPath === "~/workspaces/") {
        return {
          parentPath: "~/workspaces/",
          entries: [{ name: "codething", fullPath: "~/workspaces/codething" }],
        };
      }

      return {
        parentPath: "~/",
        entries: [{ name: "workspaces", fullPath: "~/workspaces" }],
      };
    });
    const remoteDispatchMock = vi.fn(async () => ({
      sequence: fixture.snapshot.snapshotSequence + 1,
    }));

    __setEnvironmentApiOverrideForTests(
      REMOTE_ENVIRONMENT_ID,
      createMockEnvironmentApi({
        browse: remoteBrowseMock,
        dispatchCommand: remoteDispatchMock,
      }),
    );

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-command-palette-add-project-multi-env" as MessageId,
        targetText: "command palette add project multi env",
      }),
    });

    try {
      await waitForServerConfigToApply();
      useSavedEnvironmentRegistryStore.getState().upsert({
        environmentId: REMOTE_ENVIRONMENT_ID,
        label: "Staging",
        httpBaseUrl: "https://staging.example.test",
        wsBaseUrl: "wss://staging.example.test/ws",
        createdAt: NOW_ISO,
        lastConnectedAt: NOW_ISO,
      });
      // Adding a saved environment wakes the real connection service. Let its
      // missing-credential attempt settle before installing the connected
      // runtime fixture; otherwise that background patch can replace the
      // source-picker rows while the test is clicking one of them.
      await vi.waitFor(
        () => {
          expect(
            useSavedEnvironmentRuntimeStore.getState().byId[REMOTE_ENVIRONMENT_ID]?.authState,
          ).toBe("requires-auth");
        },
        { timeout: 8_000, interval: 16 },
      );
      useSavedEnvironmentRuntimeStore.getState().patch(REMOTE_ENVIRONMENT_ID, {
        connectionState: "connected",
        authState: "authenticated",
        descriptor: {
          ...fixture.serverConfig.environment,
          environmentId: REMOTE_ENVIRONMENT_ID,
          label: "Staging",
        },
        serverConfig: {
          ...fixture.serverConfig,
          environment: {
            ...fixture.serverConfig.environment,
            environmentId: REMOTE_ENVIRONMENT_ID,
            label: "Staging",
          },
          settings: {
            ...fixture.serverConfig.settings,
            addProjectBaseDirectory: "~/workspaces",
          },
        },
        connectedAt: NOW_ISO,
      });

      const dialog = page.getByTestId("add-project-dialog");
      await openCommandPaletteFromTrigger();
      await page.getByTestId("command-palette").getByText("Add project", { exact: true }).click();
      await expect.element(dialog).toBeInTheDocument();
      await expect.element(dialog.getByText("Environments", { exact: true })).toBeInTheDocument();
      await expect
        .element(dialog.getByText("This device", { exact: true }).first())
        .toBeInTheDocument();
      await clickCommandPaletteAction("Staging");
      await selectLocalFolderAction();

      const browseInput = await waitForCommandPaletteInput(ADD_PROJECT_SUBMENU_PLACEHOLDER);
      await expect.element(browseInput).toHaveValue("~/workspaces/");

      await vi.waitFor(
        () => {
          expect(remoteBrowseMock).toHaveBeenCalledWith({ partialPath: "~/workspaces/" });
        },
        { timeout: 8_000, interval: 16 },
      );

      await page.getByPlaceholder(ADD_PROJECT_SUBMENU_PLACEHOLDER).fill("~/workspaces/");
      await vi.waitFor(
        () => {
          expect(remoteBrowseMock).toHaveBeenCalledWith({ partialPath: "~/workspaces/" });
        },
        { timeout: 8_000, interval: 16 },
      );
      await expect.element(dialog.getByText("codething", { exact: true })).toBeInTheDocument();
      await expect.element(dialog.getByRole("button", { name: "Add (Enter)" })).toBeInTheDocument();

      await dispatchInputKey(browseInput, { key: "Enter" });

      await vi.waitFor(
        () => {
          expect(remoteDispatchMock).toHaveBeenCalledWith(
            expect.objectContaining({
              type: "project.create",
              workspaceRoot: "~/workspaces",
              title: "workspaces",
            }),
          );
        },
        { timeout: 8_000, interval: 16 },
      );

      await waitForURL(
        mounted.router,
        (path) => UUID_ROUTE_RE.test(path),
        "Route should have changed to a new draft thread after adding a remote project.",
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("picks a local project from the native file manager", async () => {
    const pickFolder = vi.fn().mockResolvedValue("/Users/julius/Projects/finder-picked");

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-command-palette-add-project-file-manager" as MessageId,
        targetText: "command palette add project file manager",
      }),
      resolveRpc: (body) => {
        if (body._tag === WS_METHODS.filesystemBrowse) {
          if (body.partialPath === "~/Applications/") {
            return {
              parentPath: "~/Applications/",
              entries: [{ name: "Utilities", fullPath: "~/Applications/Utilities" }],
            };
          }

          return {
            parentPath: "~/",
            entries: [{ name: "Applications", fullPath: "~/Applications" }],
          };
        }

        if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
          return {
            sequence: fixture.snapshot.snapshotSequence + 1,
          };
        }

        return undefined;
      },
    });

    try {
      await waitForServerConfigToApply();
      window.desktopBridge = {
        pickFolder,
        setTheme: vi.fn().mockResolvedValue(undefined),
      } as unknown as NonNullable<typeof window.desktopBridge>;

      await page.getByTestId("sidebar-add-project-trigger").click();

      const dialog = page.getByTestId("add-project-dialog");
      await expect.element(dialog).toBeInTheDocument();
      await selectLocalFolderAction();
      const browseInput = dialog.getByPlaceholder(ADD_PROJECT_SUBMENU_PLACEHOLDER);
      await browseInput.fill("~/Applications/access");

      // Named after the primary computer, which the harness makes a Mac
      // whatever runs the test.
      const fileManagerLabel = "Open in Finder";
      await dialog.getByRole("button", { name: fileManagerLabel }).click();

      await vi.waitFor(
        () => {
          expect(pickFolder).toHaveBeenCalledWith({ initialPath: "~/Applications" });
        },
        { timeout: 8_000, interval: 16 },
      );

      await vi.waitFor(
        () => {
          const dispatchRequest = wsRequests.find(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "project.create",
          ) as
            | {
                _tag: string;
                type?: string;
                workspaceRoot?: string;
                title?: string;
              }
            | undefined;

          expect(dispatchRequest).toMatchObject({
            _tag: ORCHESTRATION_WS_METHODS.dispatchCommand,
            type: "project.create",
            workspaceRoot: "/Users/julius/Projects/finder-picked",
            title: "finder-picked",
          });
        },
        { timeout: 8_000, interval: 16 },
      );

      await waitForURL(
        mounted.router,
        (path) => UUID_ROUTE_RE.test(path),
        "Route should have changed to a new draft thread after adding a project from the native file manager.",
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("adds a project from browse mode with Mod+Enter when a directory is highlighted", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-command-palette-add-project-mod-enter" as MessageId,
        targetText: "command palette add project mod enter",
      }),
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          keybindings: [
            {
              command: "commandPalette.toggle",
              shortcut: {
                key: "k",
                metaKey: false,
                ctrlKey: false,
                shiftKey: false,
                altKey: false,
                modKey: true,
              },
              whenAst: {
                type: "not",
                node: { type: "identifier", name: "terminalFocus" },
              },
            },
          ],
        };
      },
      resolveRpc: (body) => {
        if (body._tag === WS_METHODS.filesystemBrowse) {
          if (body.partialPath === "~/Development/") {
            return {
              parentPath: "~/Development/",
              entries: [
                { name: "alpha", fullPath: "~/Development/alpha" },
                { name: "beta", fullPath: "~/Development/beta" },
              ],
            };
          }

          return {
            parentPath: "~/",
            entries: [{ name: "Development", fullPath: "~/Development" }],
          };
        }

        if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
          return {
            sequence: fixture.snapshot.snapshotSequence + 1,
          };
        }

        return undefined;
      },
    });

    try {
      await waitForServerConfigToApply();
      await waitForCommandPaletteShortcutLabel();
      const dialog = page.getByTestId("add-project-dialog");
      await openCommandPaletteFromTrigger();
      await page.getByTestId("command-palette").getByText("Add project", { exact: true }).click();
      await expect.element(dialog).toBeInTheDocument();
      await selectLocalFolderAction();

      const browseInput = await waitForCommandPaletteInput(ADD_PROJECT_SUBMENU_PLACEHOLDER);
      await page.getByPlaceholder(ADD_PROJECT_SUBMENU_PLACEHOLDER).fill("~/Development/");
      await expect.element(dialog.getByText("alpha", { exact: true })).toBeInTheDocument();

      await dispatchInputKey(browseInput, { key: "ArrowDown" });

      const addButtonLabel = isMacPlatform(navigator.platform)
        ? "Add (\u2318 Enter)"
        : "Add (Ctrl Enter)";
      await vi.waitFor(
        () => {
          const legendEntries = getCommandPaletteLegendEntries();
          expect(legendEntries).toContain("Select");
        },
        { timeout: 8_000, interval: 16 },
      );
      await expect
        .element(dialog.getByRole("button", { name: addButtonLabel }))
        .toBeInTheDocument();

      await dispatchInputKey(browseInput, {
        key: "Enter",
        metaKey: isMacPlatform(navigator.platform),
        ctrlKey: !isMacPlatform(navigator.platform),
      });

      await vi.waitFor(
        () => {
          const dispatchRequest = wsRequests.find(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "project.create",
          ) as
            | {
                _tag: string;
                type?: string;
                workspaceRoot?: string;
                title?: string;
              }
            | undefined;

          expect(dispatchRequest).toMatchObject({
            _tag: ORCHESTRATION_WS_METHODS.dispatchCommand,
            type: "project.create",
            workspaceRoot: "~/Development",
            title: "Development",
          });
        },
        { timeout: 8_000, interval: 16 },
      );

      await waitForURL(
        mounted.router,
        (path) => UUID_ROUTE_RE.test(path),
        "Route should have changed to a new draft thread after adding a project with Mod+Enter.",
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("adds a project from browse mode with Enter when no directory is highlighted", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-command-palette-add-project-enter" as MessageId,
        targetText: "command palette add project enter",
      }),
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          keybindings: [
            {
              command: "commandPalette.toggle",
              shortcut: {
                key: "k",
                metaKey: false,
                ctrlKey: false,
                shiftKey: false,
                altKey: false,
                modKey: true,
              },
              whenAst: {
                type: "not",
                node: { type: "identifier", name: "terminalFocus" },
              },
            },
          ],
        };
      },
      resolveRpc: (body) => {
        if (body._tag === WS_METHODS.filesystemBrowse) {
          if (body.partialPath === "~/Development/") {
            return {
              parentPath: "~/Development/",
              entries: [
                { name: "alpha", fullPath: "~/Development/alpha" },
                { name: "beta", fullPath: "~/Development/beta" },
              ],
            };
          }

          return {
            parentPath: "~/",
            entries: [{ name: "Development", fullPath: "~/Development" }],
          };
        }

        if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
          return {
            sequence: fixture.snapshot.snapshotSequence + 1,
          };
        }

        return undefined;
      },
    });

    try {
      await Promise.all([waitForServerConfigToApply(), waitForCommandPaletteShortcutLabel()]);
      const dialog = page.getByTestId("add-project-dialog");
      await openCommandPaletteFromTrigger();
      await page.getByTestId("command-palette").getByText("Add project", { exact: true }).click();
      await expect.element(dialog).toBeInTheDocument();
      await selectLocalFolderAction();

      const browseInput = await waitForCommandPaletteInput(ADD_PROJECT_SUBMENU_PLACEHOLDER);
      await page.getByPlaceholder(ADD_PROJECT_SUBMENU_PLACEHOLDER).fill("~/Development/");
      await expect.element(dialog.getByText("alpha", { exact: true })).toBeInTheDocument();

      await expect.element(dialog.getByRole("button", { name: "Add (Enter)" })).toBeInTheDocument();

      await dispatchInputKey(browseInput, { key: "Enter" });

      await vi.waitFor(
        () => {
          const dispatchRequest = wsRequests.find(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "project.create",
          ) as
            | {
                _tag: string;
                type?: string;
                workspaceRoot?: string;
                title?: string;
              }
            | undefined;

          expect(dispatchRequest).toMatchObject({
            _tag: ORCHESTRATION_WS_METHODS.dispatchCommand,
            type: "project.create",
            workspaceRoot: "~/Development",
            title: "Development",
          });
        },
        { timeout: 8_000, interval: 16 },
      );

      await waitForURL(
        mounted.router,
        (path) => UUID_ROUTE_RE.test(path),
        "Route should have changed to a new draft thread after adding a project with Enter.",
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps shortcuts from acting behind Add project and returns focus to the sidebar button", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-add-project-shortcut-block" as MessageId,
        targetText: "add project shortcut block",
      }),
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          keybindings: [CHAT_NEW_BINDING, PALETTE_TOGGLE_BINDING],
        };
      },
      resolveRpc: (body) => {
        if (body._tag === WS_METHODS.filesystemBrowse) {
          return { parentPath: "~/", entries: [] };
        }
        return undefined;
      },
    });

    try {
      await waitForServerConfigToApply();
      const trigger = page.getByTestId("sidebar-add-project-trigger");
      await trigger.click();
      const dialog = page.getByTestId("add-project-dialog");
      await expect.element(dialog).toBeInTheDocument();
      await selectLocalFolderAction();
      const pathBefore = mounted.router.state.location.pathname;

      // New thread and the palette's own shortcut, pressed mid-browse.
      dispatchChatNewShortcut();
      dispatchModShortcut("k");
      await waitForLayout();
      await waitForLayout();

      expect(mounted.router.state.location.pathname).toBe(pathBefore);
      expect(document.querySelector('[data-testid="command-palette"]')).toBeNull();
      await expect.element(dialog).toBeInTheDocument();

      await userEvent.keyboard("{Escape}");
      await expect.element(dialog).not.toBeInTheDocument();
      await vi.waitFor(() => {
        expect(document.activeElement).toBe(trigger.element());
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("offers Add project for a typed path above the search results, and returns focus to the composer", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-add-project-path-row" as MessageId,
        targetText: "add project path row",
      }),
      resolveRpc: (body) => {
        if (body._tag === WS_METHODS.filesystemBrowse) {
          return {
            parentPath: "/repo/",
            entries: [{ name: "project", fullPath: "/repo/project" }],
          };
        }
        return undefined;
      },
    });

    try {
      await waitForServerConfigToApply();
      await openCommandPaletteFromTrigger();
      const palette = page.getByTestId("command-palette");
      await page.getByPlaceholder("Search threads, commands and settings").fill("/repo/project");

      const pathRow = palette.getByText("Add project at /repo/project", { exact: true });
      await expect.element(pathRow).toBeInTheDocument();
      // The search carries on underneath: the project in that folder is listed.
      await expect.element(palette.getByRole("group", { name: "Projects" })).toBeInTheDocument();
      expect(wsRequests.some((request) => request._tag === WS_METHODS.filesystemBrowse)).toBe(
        false,
      );

      await pathRow.click();
      const dialog = page.getByTestId("add-project-dialog");
      await expect.element(dialog).toBeInTheDocument();
      const browseInput = await waitForCommandPaletteInput(ADD_PROJECT_SUBMENU_PLACEHOLDER);
      await expect.element(browseInput).toHaveValue("/repo/project");
      expect(document.querySelector('[data-testid="command-palette"]')).toBeNull();

      await userEvent.keyboard("{Escape}");
      await expect.element(dialog).not.toBeInTheDocument();
      await vi.waitFor(() => {
        const composer = document.querySelector('[contenteditable="true"]');
        expect(composer?.contains(document.activeElement)).toBe(true);
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("resolves a relative path against the open project's folder", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-add-project-relative-path" as MessageId,
        targetText: "add project relative path",
      }),
      resolveRpc: (body) => {
        if (body._tag === WS_METHODS.filesystemBrowse) {
          return { parentPath: "/repo/project/", entries: [] };
        }
        if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
          return { sequence: fixture.snapshot.snapshotSequence + 1 };
        }
        return undefined;
      },
    });

    try {
      await waitForServerConfigToApply();
      await openCommandPaletteFromTrigger();
      const palette = page.getByTestId("command-palette");
      await page.getByPlaceholder("Search threads, commands and settings").fill("./fresh");
      await palette.getByText("Add project at ./fresh", { exact: true }).click();

      const browseInput = await waitForCommandPaletteInput(ADD_PROJECT_SUBMENU_PLACEHOLDER);
      await vi.waitFor(
        () => {
          expect(
            wsRequests.find((request) => request._tag === WS_METHODS.filesystemBrowse),
          ).toMatchObject({ partialPath: "./", cwd: "/repo/project" });
        },
        { timeout: 8_000, interval: 16 },
      );
      await dispatchInputKey(browseInput, { key: "Enter" });

      await vi.waitFor(
        () => {
          expect(
            wsRequests.find(
              (request) =>
                request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                request.type === "project.create",
            ),
          ).toMatchObject({ workspaceRoot: "/repo/project/fresh", title: "fresh" });
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps project-context thread matches available when searching by project name", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotWithSecondaryProject(),
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          keybindings: [
            {
              command: "commandPalette.toggle",
              shortcut: {
                key: "k",
                metaKey: false,
                ctrlKey: false,
                shiftKey: false,
                altKey: false,
                modKey: true,
              },
              whenAst: {
                type: "not",
                node: { type: "identifier", name: "terminalFocus" },
              },
            },
          ],
        };
      },
    });

    try {
      await waitForServerConfigToApply();
      await waitForCommandPaletteShortcutLabel();
      const palette = page.getByTestId("command-palette");
      await openCommandPaletteFromTrigger();

      await expect.element(palette).toBeInTheDocument();
      await page.getByPlaceholder("Search threads, commands and settings").fill("docs");
      // The project, and its thread (whose row names the project too).
      await expect
        .element(palette.getByRole("group", { name: "Projects" }).getByText("Docs Portal"))
        .toBeInTheDocument();
      await expect
        .element(palette.getByText("Release checklist", { exact: true }))
        .toBeInTheDocument();
    } finally {
      await mounted.cleanup();
    }
  });

  it("creates a new project with Git initialization from the New project flow and warns on existing folders", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-new-project-flow" as MessageId,
        targetText: "new project flow",
      }),
      resolveRpc: (body) => {
        if (body._tag === WS_METHODS.filesystemBrowse) {
          return {
            parentPath: "/repo",
            entries: [{ name: "existing-app", fullPath: "/repo/existing-app" }],
          };
        }
        if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
          return {
            sequence: fixture.snapshot.snapshotSequence + 1,
          };
        }
        return undefined;
      },
    });

    try {
      await waitForServerConfigToApply();
      await page.getByTestId("sidebar-add-project-trigger").click();

      const dialog = page.getByTestId("add-project-dialog");
      await expect.element(dialog).toBeInTheDocument();
      await clickCommandPaletteAction("New project");

      const form = page.getByTestId("add-project-new-form");
      await expect.element(form).toBeInTheDocument();
      // Defaults Location to the inferred parent of existing project `/repo/project`.
      await expect.element(form.getByLabelText("Location")).toHaveValue("/repo");

      // Typing an existing folder name warns and hides Git initialization.
      await form.getByLabelText("Project name").fill("existing-app");
      await expect
        .element(
          form.getByText(
            "A folder named existing-app already exists here. Continuing will open it.",
          ),
        )
        .toBeInTheDocument();
      await expect.element(form.getByRole("button", { name: "Open folder" })).toBeInTheDocument();
      await expect.element(form.getByRole("switch")).not.toBeInTheDocument();

      // Typing a fresh folder name shows the preview and Git switch, then creates with initializeGit: true.
      await form.getByLabelText("Project name").fill("fresh-app");
      await expect
        .element(page.getByTestId("new-project-path-preview"))
        .toHaveTextContent("/repo/fresh-app");
      await expect.element(form.getByRole("switch")).toHaveAttribute("aria-checked", "true");
      await form.getByRole("button", { name: "Create project" }).click();

      await vi.waitFor(
        () => {
          expect(
            wsRequests.find(
              (request) =>
                request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                request.type === "project.create",
            ),
          ).toMatchObject({
            type: "project.create",
            title: "fresh-app",
            workspaceRoot: "/repo/fresh-app",
            createWorkspaceRootIfMissing: true,
            initializeGit: true,
          });
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("offers Git and Jujutsu in New project when vcsJujutsu is supported and jj is installed", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-new-project-jj" as MessageId,
        targetText: "new project jj",
      }),
      configureFixture: (nextFixture) => withPrimaryCapabilities(nextFixture, { vcsJujutsu: true }),
      resolveRpc: (body) => {
        if (body._tag === WS_METHODS.serverDiscoverSourceControl) {
          return {
            versionControlSystems: [
              {
                kind: "git",
                label: "Git",
                executable: "git",
                implemented: true,
                status: "available",
                version: Option.some("git version 2.50.0"),
                installHint: "Install Git.",
                detail: Option.none(),
              },
              {
                kind: "jj",
                label: "Jujutsu",
                executable: "jj",
                implemented: true,
                status: "available",
                version: Option.some("jj 0.28.0"),
                installHint: "Install Jujutsu.",
                detail: Option.none(),
              },
            ],
            sourceControlProviders: [],
          };
        }
        if (body._tag === WS_METHODS.filesystemBrowse) {
          return {
            parentPath: "/repo",
            entries: [],
          };
        }
        if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
          return {
            sequence: fixture.snapshot.snapshotSequence + 1,
          };
        }
        return undefined;
      },
    });

    try {
      await waitForServerConfigToApply();
      await page.getByTestId("sidebar-add-project-trigger").click();
      await clickCommandPaletteAction("New project");

      const form = page.getByTestId("add-project-new-form");
      await expect.element(form).toBeInTheDocument();
      await form.getByLabelText("Project name").fill("jj-fresh-app");

      await expect.element(form.getByText("Initialize repository")).toBeVisible();
      await form.getByRole("button", { name: "Jujutsu" }).click();
      await form.getByRole("button", { name: "Create project" }).click();

      await vi.waitFor(
        () => {
          expect(
            wsRequests.find(
              (request) =>
                request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                request.type === "project.create",
            ),
          ).toMatchObject({
            type: "project.create",
            title: "jj-fresh-app",
            workspaceRoot: "/repo/jj-fresh-app",
            createWorkspaceRootIfMissing: true,
            initializeGit: true,
            vcsKind: "jj",
          });
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("offers creating a bare folder name in Local folder browse instead of dead-ending", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-bare-folder-name" as MessageId,
        targetText: "bare folder name",
      }),
      resolveRpc: (body) => {
        if (body._tag === WS_METHODS.filesystemBrowse) {
          if (body.partialPath === "/repo/") {
            return {
              parentPath: "/repo",
              entries: [{ name: "project", fullPath: "/repo/project" }],
            };
          }
          return {
            parentPath: "~/",
            entries: [{ name: "Development", fullPath: "~/Development" }],
          };
        }
        if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
          return {
            sequence: fixture.snapshot.snapshotSequence + 1,
          };
        }
        return undefined;
      },
    });

    try {
      await waitForServerConfigToApply();
      await page.getByTestId("sidebar-add-project-trigger").click();
      await selectLocalFolderAction();

      await waitForCommandPaletteInput(ADD_PROJECT_SUBMENU_PLACEHOLDER);
      await page.getByPlaceholder(ADD_PROJECT_SUBMENU_PLACEHOLDER).fill("brand-new");
      await clickCommandPaletteAction('Create and add "brand-new"');

      await vi.waitFor(
        () => {
          expect(
            wsRequests.find(
              (request) =>
                request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                request.type === "project.create",
            ),
          ).toMatchObject({
            type: "project.create",
            title: "brand-new",
            workspaceRoot: "/repo/brand-new",
            createWorkspaceRootIfMissing: true,
            initializeGit: true,
          });
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("browses GitLab repositories and switches between multiple authenticated hosts", async () => {
    const listCalls: Array<{ provider: string; host?: string }> = [];
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-gitlab-multi-host-browse" as MessageId,
        targetText: "gitlab multi host browse",
      }),
      configureFixture: (nextFixture) =>
        withPrimaryCapabilities(nextFixture, { sourceControlMultiHostBrowse: true }),
      resolveRpc: (body) => {
        if (body._tag === WS_METHODS.serverDiscoverSourceControl) {
          return {
            versionControlSystems: [],
            sourceControlProviders: [
              {
                kind: "gitlab",
                label: "GitLab",
                executable: "glab",
                status: "available",
                version: Option.some("1.60.0"),
                installHint: "Install GitLab CLI.",
                detail: Option.none(),
                auth: {
                  status: "authenticated",
                  account: Option.some("alice"),
                  host: Option.some("gitlab.com"),
                  detail: Option.none(),
                  preferredProtocol: "https",
                  accounts: [
                    {
                      host: "gitlab.com",
                      account: Option.some("alice"),
                      status: "authenticated",
                      active: true,
                      preferredProtocol: "https",
                      source: "cli",
                      detail: Option.none(),
                    },
                    {
                      host: "gitlab.acme.internal",
                      account: Option.some("corp-alice"),
                      status: "authenticated",
                      active: false,
                      preferredProtocol: "ssh",
                      source: "cli",
                      detail: Option.none(),
                    },
                  ],
                },
              },
            ],
          };
        }
        if (body._tag === WS_METHODS.sourceControlListRepositories) {
          listCalls.push({
            provider: String(body.provider),
            ...(typeof body.host === "string" ? { host: body.host } : {}),
          });
          if (body.host === "gitlab.acme.internal") {
            return {
              repositories: [
                {
                  provider: "gitlab",
                  nameWithOwner: "corp/platform/api",
                  url: "https://gitlab.acme.internal/corp/platform/api",
                  sshUrl: "git@gitlab.acme.internal:corp/platform/api.git",
                },
              ],
            };
          }
          return {
            repositories: [
              {
                provider: "gitlab",
                nameWithOwner: "oss/demo",
                url: "https://gitlab.com/oss/demo",
                sshUrl: "git@gitlab.com:oss/demo.git",
              },
            ],
          };
        }
        if (body._tag === WS_METHODS.filesystemBrowse) {
          return {
            parentPath: "/repo",
            entries: [],
          };
        }
        return undefined;
      },
    });

    try {
      await waitForServerConfigToApply();
      await page.getByTestId("sidebar-add-project-trigger").click();
      const dialog = page.getByTestId("add-project-dialog");
      await expect.element(dialog).toBeInTheDocument();
      await dialog.getByText("GitLab repository", { exact: true }).click();

      await expect.element(dialog.getByText("oss/demo", { exact: true })).toBeVisible();
      await dialog.getByRole("button", { name: "gitlab.acme.internal", exact: true }).click();
      await expect.element(dialog.getByText("corp/platform/api", { exact: true })).toBeVisible();
      await expect
        .element(dialog.getByText("GitLab repositories (gitlab.acme.internal)"))
        .toBeVisible();
      expect(listCalls).toContainEqual({ provider: "gitlab", host: "gitlab.com" });
      expect(listCalls).toContainEqual({ provider: "gitlab", host: "gitlab.acme.internal" });

      await dialog.getByText("corp/platform/api", { exact: true }).click();
      // Uses the self-hosted account's preferred SSH protocol when entering confirm step.
      await expect
        .element(dialog.getByText("git@gitlab.acme.internal:corp/platform/api.git"))
        .toBeVisible();
    } finally {
      await mounted.cleanup();
    }
  });

  it.each([
    { kind: "github", label: "GitHub", executable: "gh", host: "github.acme.internal" },
    // gh lists no account for an environment token while it's offline.
    {
      kind: "github",
      label: "GitHub",
      executable: "gh",
      host: "ghe.token.internal",
      listed: false,
    },
    { kind: "gitlab", label: "GitLab", executable: "glab", host: "gitlab.acme.internal" },
  ])(
    "doesn't browse $kind.com when the only sign-in is $host and it's offline",
    async (testCase) => {
      const { host, listed = true, ...tool } = testCase;
      const listCalls: Array<unknown> = [];
      const detail = `Couldn't reach ${host} (no such host).`;
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotForTargetUser({
          targetMessageId: "msg-user-enterprise-offline" as MessageId,
          targetText: "enterprise offline",
        }),
        configureFixture: (nextFixture) =>
          withPrimaryCapabilities(nextFixture, { sourceControlMultiHostBrowse: true }),
        resolveRpc: (body) => {
          if (body._tag === WS_METHODS.serverDiscoverSourceControl) {
            return {
              versionControlSystems: [],
              sourceControlProviders: [
                {
                  ...tool,
                  status: "available",
                  version: Option.some("2.108.0"),
                  installHint: `Install ${tool.label} CLI.`,
                  detail: Option.none(),
                  auth: {
                    status: "unknown",
                    account: Option.none(),
                    host: Option.some(host),
                    detail: Option.some(detail),
                    accounts: !listed
                      ? []
                      : [
                          {
                            host,
                            account: Option.some("corp"),
                            status: "unknown",
                            active: true,
                            source: "cli",
                            detail: Option.some(detail),
                          },
                        ],
                  },
                },
              ],
            };
          }
          if (body._tag === WS_METHODS.sourceControlListRepositories) {
            listCalls.push(body);
            return { repositories: [] };
          }
          if (body._tag === WS_METHODS.filesystemBrowse) {
            return { parentPath: "/repo", entries: [] };
          }
          return undefined;
        },
      });

      try {
        await waitForServerConfigToApply();
        await page.getByTestId("sidebar-add-project-trigger").click();
        const dialog = page.getByTestId("add-project-dialog");
        const title = dialog.getByText(`${tool.label} repository`, { exact: true });
        await expect.element(title).toBeVisible();
        const row = title.element().closest<HTMLElement>("[data-disabled]");
        expect(row).not.toBeNull();
        await page.elementLocator(row!).getByRole("button", { name: "Setup Required" }).hover();
        await expect.element(page.getByText(detail)).toBeVisible();
        expect(listCalls).toEqual([]);
      } finally {
        await mounted.cleanup();
      }
    },
  );

  it("hides multi-host switcher and non-GitHub repository browsing on older servers without sourceControlMultiHostBrowse", async () => {
    const listCalls: Array<{ provider: string; host?: string }> = [];
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-legacy-browse-gating" as MessageId,
        targetText: "legacy browse gating",
      }),
      resolveRpc: (body) => {
        if (body._tag === WS_METHODS.serverDiscoverSourceControl) {
          return {
            versionControlSystems: [],
            sourceControlProviders: [
              {
                kind: "github",
                label: "GitHub",
                executable: "gh",
                status: "available",
                version: Option.some("2.65.0"),
                installHint: "Install GitHub CLI.",
                detail: Option.none(),
                auth: {
                  status: "authenticated",
                  account: Option.some("octocat"),
                  host: Option.some("github.com"),
                  detail: Option.none(),
                  preferredProtocol: "https",
                  accounts: [
                    {
                      host: "github.com",
                      account: Option.some("octocat"),
                      status: "authenticated",
                      active: true,
                      preferredProtocol: "https",
                      source: "cli",
                      detail: Option.none(),
                    },
                    {
                      host: "github.acme.internal",
                      account: Option.some("corp"),
                      status: "authenticated",
                      active: false,
                      preferredProtocol: "ssh",
                      source: "cli",
                      detail: Option.none(),
                    },
                  ],
                },
              },
              {
                kind: "gitlab",
                label: "GitLab",
                executable: "glab",
                status: "available",
                version: Option.some("1.60.0"),
                installHint: "Install GitLab CLI.",
                detail: Option.none(),
                auth: {
                  status: "authenticated",
                  account: Option.some("alice"),
                  host: Option.some("gitlab.com"),
                  detail: Option.none(),
                  preferredProtocol: "https",
                },
              },
            ],
          };
        }
        if (body._tag === WS_METHODS.sourceControlListRepositories) {
          listCalls.push({
            provider: String(body.provider),
            ...(typeof body.host === "string" ? { host: body.host } : {}),
          });
          return {
            repositories: [
              {
                provider: "github",
                nameWithOwner: "octocat/demo",
                url: "https://github.com/octocat/demo",
                sshUrl: "git@github.com:octocat/demo.git",
              },
            ],
          };
        }
        if (body._tag === WS_METHODS.filesystemBrowse) {
          return { parentPath: "/repo", entries: [] };
        }
        return undefined;
      },
    });

    try {
      await waitForServerConfigToApply();
      await page.getByTestId("sidebar-add-project-trigger").click();
      const dialog = page.getByTestId("add-project-dialog");
      await expect.element(dialog).toBeInTheDocument();

      // Clicking GitLab on an older server keeps manual clone-by-slug without calling listRepositories.
      await dialog.getByText("GitLab repository", { exact: true }).click();
      await expect
        .element(dialog.getByPlaceholder("Enter GitLab repository (group/project)"))
        .toBeVisible();
      await waitForLayout();
      expect(listCalls).toEqual([]);

      await userEvent.keyboard("{Backspace}");
      await dialog.getByText("GitHub repository", { exact: true }).click();
      await expect.element(dialog.getByText("octocat/demo", { exact: true })).toBeVisible();
      // Multi-host switcher is hidden and listRepositories omits `host`.
      await expect
        .element(dialog.getByRole("button", { name: "github.acme.internal", exact: true }))
        .not.toBeInTheDocument();
      expect(listCalls).toEqual([{ provider: "github" }]);
    } finally {
      await mounted.cleanup();
    }
  });
});
