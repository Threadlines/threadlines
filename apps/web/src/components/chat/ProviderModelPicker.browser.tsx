import {
  DEFAULT_MODEL,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@threadlines/contracts";
import { EnvironmentId } from "@threadlines/contracts";
import { createModelCapabilities } from "@threadlines/shared/model";
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { useState, type ReactNode } from "react";
import { page, userEvent } from "vite-plus/test/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";
import "../../index.css";

import { ProviderModelPicker } from "./ProviderModelPicker";
import { ModelPickerSettings } from "./ModelPickerSettings";
import { modelPickerTriggerSummary, type ProviderOptions } from "./traitControls";
import {
  getCustomModelOptionsByInstance,
  resolveAppModelSelectionForInstance,
} from "../../modelSelection";
import {
  deriveProviderInstanceEntries,
  filterMaintainedProviderInstanceEntries,
  sortProviderInstanceEntries,
} from "../../providerInstances";
import type { ModelEsque } from "./providerIconUtils";
import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_UNIFIED_SETTINGS,
  type UnifiedSettings,
} from "@threadlines/contracts/settings";
import { showOnScreenKeyboard } from "../../hooks/useOnScreenKeyboardInset.browser-harness";
import { installOnScreenKeyboardFlag } from "../../lib/onScreenKeyboard";
import { __resetLocalApiForTests } from "../../localApi";
import { CLIENT_SETTINGS_STORAGE_KEY } from "../../clientPersistenceStorage";
import { resetTestPage } from "../../lib/testPage.browser-harness";

// Mock the environments/runtime module to provide a mock primary environment connection
vi.mock("../../environments/runtime", () => {
  const primaryConnection = {
    kind: "primary" as const,
    knownEnvironment: {
      id: "environment-local",
      label: "Local environment",
      source: "manual" as const,
      environmentId: EnvironmentId.make("environment-local"),
      target: {
        httpBaseUrl: "http://localhost:3000",
        wsBaseUrl: "ws://localhost:3000",
      },
    },
    environmentId: EnvironmentId.make("environment-local"),
    client: {
      server: {
        getConfig: vi.fn(),
        updateSettings: vi.fn(),
      },
    },
    ensureBootstrapped: async () => undefined,
    reconnect: async () => undefined,
    dispose: async () => undefined,
  };

  return {
    environmentRequiresRpcAssetTransport: () => false,
    getEnvironmentHttpBaseUrl: () => "http://localhost:3000",
    getSavedEnvironmentRecord: () => null,
    getSavedEnvironmentRuntimeState: () => null,
    hasSavedEnvironmentRegistryHydrated: () => true,
    listSavedEnvironmentRecords: () => [],
    resetSavedEnvironmentRegistryStoreForTests: vi.fn(),
    resetSavedEnvironmentRuntimeStoreForTests: vi.fn(),
    resolveEnvironmentHttpUrl: (_environmentId: unknown, path: string) =>
      new URL(path, "http://localhost:3000").toString(),
    waitForSavedEnvironmentRegistryHydration: async () => undefined,
    addSavedEnvironment: vi.fn(),
    disconnectSavedEnvironment: vi.fn(),
    ensureEnvironmentConnectionBootstrapped: async () => undefined,
    getPrimaryEnvironmentConnection: () => primaryConnection,
    readBackendEnvironmentConnection: () => primaryConnection,
    readEnvironmentConnection: () => primaryConnection,
    reconnectSavedEnvironment: vi.fn(),
    removeSavedEnvironment: vi.fn(),
    requireEnvironmentConnection: () => primaryConnection,
    resetEnvironmentServiceForTests: vi.fn(),
    startEnvironmentConnectionService: vi.fn(),
    subscribeEnvironmentConnections: () => () => {},
    useSavedEnvironmentRegistryStore: (
      selector: (state: { byId: Record<string, never> }) => unknown,
    ) => selector({ byId: {} }),
    useSavedEnvironmentRuntimeStore: (
      selector: (state: { byId: Record<string, never> }) => unknown,
    ) => selector({ byId: {} }),
  };
});

function selectDescriptor(
  id: string,
  label: string,
  options: ReadonlyArray<{ id: string; label: string; isDefault?: boolean }>,
) {
  return {
    id,
    label,
    type: "select" as const,
    options: [...options],
    ...(options.find((option) => option.isDefault)?.id
      ? { currentValue: options.find((option) => option.isDefault)?.id }
      : {}),
  };
}

function booleanDescriptor(id: string, label: string) {
  return {
    id,
    label,
    type: "boolean" as const,
  };
}

const TEST_PROVIDERS: ReadonlyArray<ServerProvider> = [
  {
    driver: ProviderDriverKind.make("codex"),
    instanceId: ProviderInstanceId.make("codex"),
    displayName: "Codex",
    enabled: true,
    installed: true,
    version: "0.116.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: new Date().toISOString(),
    slashCommands: [],
    skills: [],
    models: [
      {
        slug: "gpt-5-codex",
        name: "GPT-5 Codex",
        isCustom: false,
        capabilities: createModelCapabilities({
          optionDescriptors: [
            selectDescriptor("reasoningEffort", "Reasoning", [
              { id: "low", label: "low" },
              { id: "medium", label: "medium", isDefault: true },
              { id: "high", label: "high" },
            ]),
            booleanDescriptor("fastMode", "Fast Mode"),
          ],
        }),
      },
      {
        slug: "gpt-5.3-codex",
        name: "GPT-5.3 Codex",
        isCustom: false,
        capabilities: createModelCapabilities({
          optionDescriptors: [
            selectDescriptor("reasoningEffort", "Reasoning", [
              { id: "low", label: "low" },
              { id: "medium", label: "medium", isDefault: true },
              { id: "high", label: "high" },
            ]),
            booleanDescriptor("fastMode", "Fast Mode"),
          ],
        }),
      },
    ],
  },
  {
    driver: ProviderDriverKind.make("claudeAgent"),
    instanceId: ProviderInstanceId.make("claudeAgent"),
    displayName: "Claude",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: new Date().toISOString(),
    slashCommands: [],
    skills: [],
    models: [
      {
        slug: "claude-opus-4-6",
        name: "Claude Opus 4.6",
        isCustom: false,
        capabilities: createModelCapabilities({
          optionDescriptors: [
            selectDescriptor("effort", "Reasoning", [
              { id: "low", label: "low" },
              { id: "medium", label: "medium", isDefault: true },
              { id: "high", label: "high" },
              { id: "max", label: "max" },
            ]),
            booleanDescriptor("thinking", "Thinking"),
          ],
        }),
      },
      {
        slug: "claude-sonnet-4-6",
        name: "Claude Sonnet 4.6",
        isCustom: false,
        capabilities: createModelCapabilities({
          optionDescriptors: [
            selectDescriptor("effort", "Reasoning", [
              { id: "low", label: "low" },
              { id: "medium", label: "medium", isDefault: true },
              { id: "high", label: "high" },
              { id: "max", label: "max" },
            ]),
            booleanDescriptor("thinking", "Thinking"),
          ],
        }),
      },
      {
        slug: "claude-haiku-4-5",
        name: "Claude Haiku 4.5",
        isCustom: false,
        capabilities: createModelCapabilities({
          optionDescriptors: [
            selectDescriptor("effort", "Reasoning", [
              { id: "low", label: "low" },
              { id: "medium", label: "medium", isDefault: true },
              { id: "high", label: "high" },
            ]),
            booleanDescriptor("thinking", "Thinking"),
          ],
        }),
      },
    ],
  },
];

const CODEX_INSTANCE_ID = ProviderInstanceId.make("codex");
const CLAUDE_INSTANCE_ID = ProviderInstanceId.make("claudeAgent");

function buildCodexProvider(models: ServerProvider["models"]): ServerProvider {
  return {
    driver: ProviderDriverKind.make("codex"),
    instanceId: ProviderInstanceId.make("codex"),
    displayName: "Codex",
    enabled: true,
    installed: true,
    version: "0.116.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: new Date().toISOString(),
    models,
    slashCommands: [],
    skills: [],
  };
}

/**
 * The picker's empty state links to provider settings, so the component
 * needs a router in context. Mount every case through the same throwaway
 * memory router rather than special-casing one test.
 */
function renderWithTestRouter(children: ReactNode, container: HTMLElement) {
  const rootRoute = createRootRoute({ component: () => children });
  const indexRoute = createRoute({ getParentRoute: () => rootRoute, path: "/" });
  const providersRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings/providers",
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([indexRoute, providersRoute]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });

  return render(<RouterProvider router={router} />, { container });
}

async function mountPicker(props: {
  activeInstanceId?: ProviderInstanceId;
  model: string;
  lockedProvider: ProviderDriverKind | null;
  lockedContinuationGroupKey?: string | null;
  providers?: ReadonlyArray<ServerProvider>;
  settings?: UnifiedSettings;
  triggerVariant?: "ghost" | "outline";
  notice?: ReactNode;
  settingsRows?: ReactNode;
  side?: "top" | "bottom";
}) {
  const host = document.createElement("div");
  document.body.append(host);
  const onInstanceModelChange = vi.fn();
  const providers = props.providers ?? TEST_PROVIDERS;
  const instanceEntries = filterMaintainedProviderInstanceEntries(
    sortProviderInstanceEntries(deriveProviderInstanceEntries(providers)),
  );
  const activeInstanceId = props.activeInstanceId ?? CODEX_INSTANCE_ID;
  const modelOptionsByInstance = getCustomModelOptionsByInstance(
    props.settings ?? DEFAULT_UNIFIED_SETTINGS,
    providers,
    activeInstanceId,
    props.model,
  );
  const screen = await renderWithTestRouter(
    <ProviderModelPicker
      activeInstanceId={activeInstanceId}
      model={props.model}
      lockedProvider={props.lockedProvider}
      lockedContinuationGroupKey={props.lockedContinuationGroupKey ?? null}
      instanceEntries={instanceEntries}
      modelOptionsByInstance={modelOptionsByInstance}
      triggerVariant={props.triggerVariant}
      notice={props.notice}
      settings={props.settingsRows}
      {...(props.side ? { side: props.side } : {})}
      onInstanceModelChange={onInstanceModelChange}
    />,
    host,
  );

  return {
    onInstanceModelChange,
    // Back-compat alias used by callers that still assert on the old callback
    // name. Delegates to the instance-aware mock so existing expectations work.
    get onProviderModelChange() {
      return onInstanceModelChange;
    },
    cleanup: async () => {
      await screen.unmount();
      host.remove();
    },
  };
}

function getModelPickerListElement() {
  const modelPickerList = document.querySelector<HTMLElement>(".model-picker-list");
  expect(modelPickerList).not.toBeNull();
  return modelPickerList!;
}

function getModelPickerListText() {
  return getModelPickerListElement().textContent ?? "";
}

function getVisibleModelNames() {
  return Array.from(
    getModelPickerListElement().querySelectorAll<HTMLDivElement>("[data-model-picker-model-name]"),
  )
    .map((element) => element.textContent?.trim() ?? "")
    .filter((text) => text.length > 0);
}

function getModelPickerTabOrder() {
  return Array.from(document.querySelectorAll<HTMLElement>("[data-model-picker-tab]")).map(
    (element) => element.dataset.modelPickerTab ?? "",
  );
}

function getModelPickerTabText(tabId: string) {
  const tab = document.querySelector<HTMLElement>(`[data-model-picker-tab="${tabId}"]`);
  expect(tab).not.toBeNull();
  return tab!.textContent?.replace(/\s+/g, "") ?? "";
}

/** Safari's page and keyboard on iOS 27, with one tab open. */
const SIDEWAYS_DEVICES = {
  iPad: { width: 1180, height: 735, keyboardHeight: 422 },
  iPhone: { width: 874, height: 338, keyboardHeight: 244 },
} as const;

/** The picker slides to its new place when the keyboard opens. */
async function waitForPickerToStop() {
  const picker = document.querySelector("[data-model-picker-variant]")!;
  let previousTop: number | null = null;
  await vi.waitFor(
    () => {
      const before = previousTop;
      previousTop = picker.getBoundingClientRect().top;
      expect(previousTop).toBe(before);
    },
    { interval: 200, timeout: 5_000 },
  );
}

/** In the visible part of the page, and not cut off by the picker's own edge. */
function expectInView(element: Element, visible: { top: number; bottom: number }) {
  const { left, top, bottom } = element.getBoundingClientRect();
  expect(top).toBeGreaterThanOrEqual(visible.top);
  expect(bottom).toBeLessThanOrEqual(visible.bottom);
  expect(element.contains(document.elementFromPoint(left + 4, bottom - 2))).toBe(true);
}

async function openModelPicker() {
  const trigger = document.querySelector<HTMLButtonElement>(
    '[data-chat-provider-model-picker="true"]',
  );
  expect(trigger).not.toBeNull();
  trigger!.click();

  // The first one opened loads the picker's code, which can take a slow computer a while.
  await vi.waitFor(
    () => {
      expect(document.querySelector(".model-picker-list")).not.toBeNull();
    },
    { timeout: 8_000, interval: 16 },
  );
}

// The search field is collapsed to an icon until the user types or clicks
// the toggle; expand it explicitly so the input is visible and fillable.
async function fillModelPickerSearch(query: string) {
  const toggle = document.querySelector<HTMLButtonElement>("[data-model-picker-search-toggle]");
  expect(toggle).not.toBeNull();
  toggle!.click();

  await vi.waitFor(() => {
    expect(document.querySelector('button[aria-label="Clear search"]')).not.toBeNull();
  });

  await page.getByPlaceholder("Search models...").fill(query);
}

async function clickModelPickerTab(tabId: string) {
  const tab = document.querySelector<HTMLButtonElement>(`[data-model-picker-tab="${tabId}"]`);
  expect(tab).not.toBeNull();
  tab!.click();

  await vi.waitFor(() => {
    expect(tab!.getAttribute("aria-selected")).toBe("true");
  });
}

describe("ProviderModelPicker", () => {
  it("offers a replacement for a retired ChatGPT model saved on a thread", async () => {
    const provider = buildCodexProvider([
      {
        slug: DEFAULT_MODEL,
        name: "GPT-6.3 Astra",
        isCustom: false,
        capabilities: createModelCapabilities({ optionDescriptors: [] }),
      },
    ]);
    const mounted = await mountPicker({
      model: "gpt-5.3-codex-spark",
      lockedProvider: null,
      providers: [{ ...provider, auth: { status: "authenticated", type: "chatgpt" } }],
    });
    try {
      await openModelPicker();
      await expect
        .element(
          page.getByText(
            "Spark is no longer available with ChatGPT sign-in. Choose another model.",
            { exact: true },
          ),
        )
        .toBeVisible();
      await page.getByRole("button", { name: "Use GPT-6.3 Astra" }).click();
      expect(mounted.onInstanceModelChange).toHaveBeenCalledWith(CODEX_INSTANCE_ID, DEFAULT_MODEL);
    } finally {
      await mounted.cleanup();
    }
  });
  beforeEach(async () => {
    // Reset test environment before each test
    await __resetLocalApiForTests();
  });

  afterEach(async () => {
    await resetTestPage();
    await __resetLocalApiForTests();
  });

  it("selects the active provider tab and switches panes when clicked", async () => {
    const mounted = await mountPicker({
      activeInstanceId: CLAUDE_INSTANCE_ID,
      model: "claude-opus-4-6",
      lockedProvider: null,
    });

    try {
      await openModelPicker();

      await vi.waitFor(() => {
        expect(getVisibleModelNames()).toContain("Opus 4.6");
        expect(getModelPickerListText()).not.toContain("Claude Opus 4.6");
        expect(getModelPickerListText()).not.toContain("GPT-5 Codex");
        expect(getModelPickerTabOrder()).toEqual(["favorites", "codex", "claudeAgent"]);
      });

      await clickModelPickerTab("codex");

      await vi.waitFor(() => {
        expect(getModelPickerListText()).toContain("GPT-5 Codex");
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("gives a long model name the width its short provider name leaves", async () => {
    const codex = TEST_PROVIDERS.find((candidate) => candidate.driver === "codex")!;
    const mounted = await mountPicker({
      model: "long-model",
      lockedProvider: null,
      providers: [
        {
          ...codex,
          models: [
            {
              ...codex.models[0]!,
              slug: "long-model",
              name: "DeepSeek V4.1 Flash 1214 Free",
              subProvider: "Zen",
            },
          ],
        },
      ],
    });

    try {
      const provider = page.getByText("Zen", { exact: true }).element() as HTMLElement;
      const model = page.getByText("DeepSeek V4.1 Flash 1214 Free").element() as HTMLElement;
      // The provider's name is whole, with nothing left over beside it.
      expect(provider.scrollWidth).toBeLessThanOrEqual(provider.clientWidth);
      const text = document.createRange();
      text.selectNodeContents(provider);
      expect(provider.clientWidth - text.getBoundingClientRect().width).toBeLessThan(1.5);
      // Only the model's is cut, and it takes the rest.
      expect(model.scrollWidth).toBeGreaterThan(model.clientWidth);
      expect(model.clientWidth).toBeGreaterThan(provider.clientWidth);
    } finally {
      await mounted.cleanup();
    }
  });

  it("starts another agent's models from the top", async () => {
    const manyModels = (driver: "codex" | "claudeAgent") => {
      const provider = TEST_PROVIDERS.find((candidate) => candidate.driver === driver)!;
      return {
        ...provider,
        models: Array.from({ length: 20 }, (_, index) => ({
          ...provider.models[0]!,
          slug: `${driver}-${index}`,
          name: `${driver} ${index}`,
        })),
      };
    };
    const mounted = await mountPicker({
      model: "codex-15",
      lockedProvider: null,
      providers: [manyModels("codex"), manyModels("claudeAgent")],
    });

    try {
      await openModelPicker();
      // It opens at the model in use.
      await vi.waitFor(() => expect(getModelPickerListElement().scrollTop).toBeGreaterThan(0));
      await clickModelPickerTab("claudeAgent");
      await vi.waitFor(() => expect(getModelPickerListText()).toContain("claudeAgent 0"));
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(getModelPickerListElement().scrollTop).toBe(0);
    } finally {
      await mounted.cleanup();
    }
  });

  it("shows locked provider header and only its models in locked mode", async () => {
    localStorage.setItem(
      CLIENT_SETTINGS_STORAGE_KEY,
      JSON.stringify({
        ...DEFAULT_CLIENT_SETTINGS,
        favorites: [
          { provider: "codex", model: "gpt-5-codex" },
          { provider: "claudeAgent", model: "claude-sonnet-4-6" },
        ],
      }),
    );

    const mounted = await mountPicker({
      activeInstanceId: CLAUDE_INSTANCE_ID,
      model: "claude-opus-4-6",
      lockedProvider: ProviderDriverKind.make("claudeAgent"),
    });

    try {
      await openModelPicker();

      await vi.waitFor(() => {
        const text = document.body.textContent ?? "";
        // Should show locked provider label
        expect(text).toContain("Claude");
        expect(getVisibleModelNames()).toEqual(["Sonnet 4.6", "Opus 4.6", "Haiku 4.5"]);
      });
    } finally {
      localStorage.removeItem(CLIENT_SETTINGS_STORAGE_KEY);
      await mounted.cleanup();
    }
  });

  it("shows instance tabs in locked mode when that provider has multiple instances", async () => {
    const defaultCodexModels: ServerProvider["models"] = [
      {
        slug: "gpt-work",
        name: "GPT Work",
        isCustom: false,
        capabilities: createModelCapabilities({ optionDescriptors: [] }),
      },
    ];
    const personalCodexModels: ServerProvider["models"] = [
      {
        slug: "gpt-personal",
        name: "GPT Personal",
        isCustom: false,
        capabilities: createModelCapabilities({ optionDescriptors: [] }),
      },
    ];
    const isolatedCodexModels: ServerProvider["models"] = [
      {
        slug: "gpt-isolated",
        name: "GPT Isolated",
        isCustom: false,
        capabilities: createModelCapabilities({ optionDescriptors: [] }),
      },
    ];
    const providers: ReadonlyArray<ServerProvider> = [
      {
        ...buildCodexProvider(defaultCodexModels),
        instanceId: "codex" as ProviderInstanceId,
        displayName: "Codex Work",
        accentColor: "#00347D",
        continuation: { groupKey: "codex:home:/Users/julius/.codex" },
      },
      {
        ...buildCodexProvider(personalCodexModels),
        instanceId: "codex_personal" as ProviderInstanceId,
        displayName: "Codex Personal",
        accentColor: "#dc2626",
        continuation: { groupKey: "codex:home:/Users/julius/.codex" },
      },
      {
        ...buildCodexProvider(isolatedCodexModels),
        instanceId: "codex_isolated" as ProviderInstanceId,
        displayName: "Codex Isolated",
        accentColor: "#16a34a",
        continuation: { groupKey: "codex:home:/Users/julius/.codex_isolated" },
      },
      TEST_PROVIDERS[1]!,
    ];
    const mounted = await mountPicker({
      activeInstanceId: "codex" as ProviderInstanceId,
      model: "gpt-work",
      lockedProvider: ProviderDriverKind.make("codex"),
      lockedContinuationGroupKey: "codex:home:/Users/julius/.codex",
      providers,
    });

    try {
      await openModelPicker();

      await vi.waitFor(() => {
        expect(getModelPickerTabOrder()).toEqual(["codex", "codex_personal"]);
        expect(getModelPickerTabText("codex")).toContain("CodexWork");
        expect(getModelPickerTabText("codex_personal")).toContain("CodexPersonal");
        expect(getVisibleModelNames()).toEqual(["GPT Work"]);
      });

      await clickModelPickerTab("codex_personal");

      await vi.waitFor(() => {
        expect(getVisibleModelNames()).toEqual(["GPT Personal"]);
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("falls back to the active provider's first model when props.model belongs to another provider (#1982)", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const onInstanceModelChange = vi.fn();
    const modelOptionsByInstance = new Map<ProviderInstanceId, ReadonlyArray<ModelEsque>>([
      [
        "claudeAgent" as ProviderInstanceId,
        [
          { slug: "claude-opus-4-6", name: "Claude Opus 4.6" },
          { slug: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
        ],
      ],
      ["codex" as ProviderInstanceId, [{ slug: "gpt-5-codex", name: "GPT-5 Codex" }]],
    ]);
    const instanceEntries = sortProviderInstanceEntries(
      deriveProviderInstanceEntries(TEST_PROVIDERS),
    );
    const screen = await render(
      <ProviderModelPicker
        activeInstanceId={"claudeAgent" as ProviderInstanceId}
        model="gpt-5-codex"
        lockedProvider={null}
        instanceEntries={instanceEntries}
        modelOptionsByInstance={modelOptionsByInstance}
        onInstanceModelChange={onInstanceModelChange}
      />,
      { container: host },
    );

    try {
      const trigger = document.querySelector<HTMLElement>(
        '[data-chat-provider-model-picker="true"]',
      );
      expect(trigger).not.toBeNull();
      const label = trigger?.textContent ?? "";
      expect(label).not.toContain("gpt-5-codex");
      expect(label).toContain("Opus 4.6");
      expect(label).not.toContain("Claude Opus 4.6");
    } finally {
      await screen.unmount();
      host.remove();
    }
  });

  it("supports arrow-key navigation in the model picker", async () => {
    const mounted = await mountPicker({
      activeInstanceId: CLAUDE_INSTANCE_ID,
      model: "claude-opus-4-6",
      lockedProvider: ProviderDriverKind.make("claudeAgent"),
    });

    try {
      await openModelPicker();

      // The collapsed search input is focused on open, so keyboard nav
      // works without clicking into it. The list opens with the current
      // model already highlighted (Base UI 1.7 initial-highlight behaviour),
      // so the first arrow moves off it.
      await vi.waitFor(() => {
        const highlightedItem = document.querySelector<HTMLElement>(
          '[data-slot="combobox-item"][data-highlighted]',
        );
        expect(highlightedItem).not.toBeNull();
        expect(highlightedItem?.textContent).toContain("Opus 4.6");
      });
      await userEvent.keyboard("{ArrowDown}");
      await vi.waitFor(() => {
        const highlightedItem = document.querySelector<HTMLElement>(
          '[data-slot="combobox-item"][data-highlighted]',
        );
        expect(highlightedItem).not.toBeNull();
        expect(highlightedItem?.textContent).toContain("Sonnet 4.6");
      });
      await userEvent.keyboard("{Enter}");

      expect(mounted.onProviderModelChange).toHaveBeenCalledWith(
        "claudeAgent",
        "claude-sonnet-4-6",
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("replaces the tab strip with global grouped results while searching", async () => {
    const mounted = await mountPicker({
      activeInstanceId: CLAUDE_INSTANCE_ID,
      model: "claude-opus-4-6",
      lockedProvider: null,
    });

    try {
      await openModelPicker();

      await vi.waitFor(() => {
        expect(getModelPickerTabOrder()).toEqual(["favorites", "codex", "claudeAgent"]);
      });

      await fillModelPickerSearch("cla");

      await vi.waitFor(() => {
        expect(getModelPickerTabOrder()).toEqual([]);
        expect(getVisibleModelNames()).toEqual(
          expect.arrayContaining(["Opus 4.6", "Sonnet 4.6", "Haiku 4.5"]),
        );
        // Matches render under a provider section header.
        expect(getModelPickerListText()).toContain("Claude");
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("expands the collapsed search when the user starts typing", async () => {
    const mounted = await mountPicker({
      activeInstanceId: CLAUDE_INSTANCE_ID,
      model: "claude-opus-4-6",
      lockedProvider: null,
    });

    try {
      await openModelPicker();

      await vi.waitFor(() => {
        expect(getModelPickerTabOrder()).toEqual(["favorites", "codex", "claudeAgent"]);
      });

      // The hidden search input holds focus, so typing anywhere in the
      // picker feeds the query and expands the field.
      await userEvent.keyboard("gpt");

      await vi.waitFor(() => {
        expect(getModelPickerTabOrder()).toEqual([]);
        expect(document.querySelector('button[aria-label="Clear search"]')).not.toBeNull();
        expect(getVisibleModelNames()).toEqual(["GPT-5 Codex", "GPT-5.3 Codex"]);
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it.each([
    { device: "iPad", scrolledUpBy: 0, side: "top", button: "bottom: 60px; left: 40px" },
    { device: "iPad", scrolledUpBy: 0, side: "bottom", button: "top: 180px; left: 40px" },
    { device: "iPhone", scrolledUpBy: 0, side: "top", button: "bottom: 60px; left: 40px" },
    { device: "iPhone", scrolledUpBy: 244, side: "top", button: "bottom: 60px; left: 357px" },
  ] as const)(
    "keeps the search and its first result above the keyboard on an $device held sideways, scrolled $scrolledUpBy px, with its button at $button",
    async ({ device, scrolledUpBy, side, button }) => {
      const { width, height, keyboardHeight } = SIDEWAYS_DEVICES[device];
      await page.viewport(width, height);
      const uninstallKeyboardFlag = installOnScreenKeyboardFlag();
      const mounted = await mountPicker({
        activeInstanceId: CLAUDE_INSTANCE_ID,
        model: "claude-opus-4-6",
        lockedProvider: null,
        side,
        notice: <div className="h-32 shrink-0">Add agent</div>,
        settingsRows: <div className="h-32 shrink-0">Effort</div>,
      });
      const trigger = document.querySelector<HTMLElement>("[data-chat-provider-model-picker]")!;
      trigger.style.cssText = `position: fixed; ${button}`;

      try {
        await openModelPicker();
        await fillModelPickerSearch("gpt");
        showOnScreenKeyboard({ height: keyboardHeight, pageScrolledUpBy: scrolledUpBy });
        await waitForPickerToStop();

        for (const selector of [
          'input[placeholder="Search models..."]',
          "[data-model-picker-model-name]",
        ]) {
          expectInView(document.querySelector(selector)!, {
            top: scrolledUpBy,
            bottom: scrolledUpBy + height - keyboardHeight,
          });
        }

        // The rows around the list make room for it only while the keyboard is up.
        expect(page.getByText("Add agent").query()).not.toBeVisible();
        expect(page.getByText("Effort").query()).not.toBeVisible();
        vi.restoreAllMocks();
        window.visualViewport!.dispatchEvent(new Event("resize"));
        await expect.element(page.getByText("Add agent")).toBeVisible();
        await expect.element(page.getByText("Effort")).toBeVisible();
      } finally {
        vi.restoreAllMocks();
        uninstallKeyboardFlag();
        await mounted.cleanup();
      }
    },
  );

  it("keeps an agent's name field above the keyboard while you rename it on an iPhone held sideways", async () => {
    const { width, height, keyboardHeight } = SIDEWAYS_DEVICES.iPhone;
    await page.viewport(width, height);
    const uninstallKeyboardFlag = installOnScreenKeyboardFlag();
    const mounted = await mountPicker({
      activeInstanceId: CLAUDE_INSTANCE_ID,
      model: "claude-opus-4-6",
      lockedProvider: null,
      side: "top",
      notice: <input aria-label="Agent name" className="h-9 shrink-0" />,
    });
    const trigger = document.querySelector<HTMLElement>("[data-chat-provider-model-picker]")!;
    trigger.style.cssText = "position: fixed; bottom: 60px; left: 40px";

    try {
      await openModelPicker();
      const nameField = page.getByLabelText("Agent name").element() as HTMLElement;
      nameField.focus();
      showOnScreenKeyboard({ height: keyboardHeight, pageScrolledUpBy: 0 });
      await waitForPickerToStop();

      expectInView(nameField, { top: 0, bottom: height - keyboardHeight });
      expect(document.activeElement).toBe(nameField);
    } finally {
      vi.restoreAllMocks();
      uninstallKeyboardFlag();
      await mounted.cleanup();
    }
  });

  it("shows a favorited match once in global search results", async () => {
    localStorage.setItem(
      CLIENT_SETTINGS_STORAGE_KEY,
      JSON.stringify({
        ...DEFAULT_CLIENT_SETTINGS,
        favorites: [{ provider: "claudeAgent", model: "claude-opus-4-6" }],
      }),
    );

    const mounted = await mountPicker({
      activeInstanceId: CLAUDE_INSTANCE_ID,
      model: "claude-opus-4-6",
      lockedProvider: null,
    });

    try {
      await openModelPicker();
      await fillModelPickerSearch("opus");

      await vi.waitFor(() => {
        expect(getVisibleModelNames()).toEqual(["Opus 4.6"]);
      });
    } finally {
      await mounted.cleanup();
      localStorage.removeItem(CLIENT_SETTINGS_STORAGE_KEY);
    }
  });

  it("clears an active search on escape before closing the picker", async () => {
    const mounted = await mountPicker({
      activeInstanceId: CLAUDE_INSTANCE_ID,
      model: "claude-opus-4-6",
      lockedProvider: null,
    });

    try {
      await openModelPicker();
      await fillModelPickerSearch("gpt");

      await vi.waitFor(() => {
        expect(getModelPickerTabOrder()).toEqual([]);
      });

      const getSearchInputElement = () => {
        const element = document.querySelector<HTMLInputElement>(
          'input[placeholder="Search models..."]',
        );
        expect(element).not.toBeNull();
        return element!;
      };
      getSearchInputElement().dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );

      // First escape collapses the search back to browsing.
      await vi.waitFor(() => {
        expect(document.querySelector(".model-picker-list")).not.toBeNull();
        expect(getModelPickerTabOrder()).toEqual(["favorites", "codex", "claudeAgent"]);
      });

      getSearchInputElement().dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );

      await vi.waitFor(() => {
        expect(document.querySelector(".model-picker-list")).toBeNull();
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("toggles favorite stars when clicked", async () => {
    localStorage.removeItem(CLIENT_SETTINGS_STORAGE_KEY);

    const mounted = await mountPicker({
      activeInstanceId: CLAUDE_INSTANCE_ID,
      model: "claude-opus-4-6",
      lockedProvider: null,
    });

    try {
      await openModelPicker();

      await vi.waitFor(() => {
        expect(getVisibleModelNames()).toContain("Opus 4.6");
        expect(getModelPickerListText()).not.toContain("Claude Opus 4.6");
      });

      const getFirstStarButton = () => {
        const starButton = document.querySelector<HTMLButtonElement>(
          'button[aria-label*="favorites"]',
        );
        expect(starButton).not.toBeNull();
        return starButton!;
      };

      const firstStar = getFirstStarButton();
      const initialAriaLabel = firstStar.getAttribute("aria-label");
      expect(
        initialAriaLabel === "Add to favorites" || initialAriaLabel === "Remove from favorites",
      ).toBe(true);

      await page.getByRole("button", { name: initialAriaLabel! }).first().click();

      const expectedAriaLabel =
        initialAriaLabel === "Add to favorites" ? "Remove from favorites" : "Add to favorites";

      await vi.waitFor(() => {
        expect(getFirstStarButton().getAttribute("aria-label")).toBe(expectedAriaLabel);
      });
    } finally {
      await mounted.cleanup();
      localStorage.removeItem(CLIENT_SETTINGS_STORAGE_KEY);
    }
  });

  it("does not duplicate favorited models within the active tab", async () => {
    localStorage.removeItem(CLIENT_SETTINGS_STORAGE_KEY);

    const mounted = await mountPicker({
      activeInstanceId: CLAUDE_INSTANCE_ID,
      model: "claude-opus-4-6",
      lockedProvider: null,
    });

    try {
      await openModelPicker();

      await vi.waitFor(() => {
        expect(getVisibleModelNames()).toContain("Opus 4.6");
        expect(getModelPickerListText()).not.toContain("Claude Opus 4.6");
      });

      const favoriteButton = page.getByRole("button", {
        name: "Add to favorites",
      });
      await favoriteButton.first().click();

      await vi.waitFor(async () => {
        const favoritedModelRows = Array.from(
          getModelPickerListElement().querySelectorAll<HTMLDivElement>(
            "[data-model-picker-model-name]",
          ),
        ).filter((element) => element.textContent?.trim() === "Opus 4.6");
        expect(favoritedModelRows.length).toBe(1);
      });
    } finally {
      await mounted.cleanup();
      localStorage.removeItem(CLIENT_SETTINGS_STORAGE_KEY);
    }
  });

  it("opens the favorites tab for a favorited active model", async () => {
    localStorage.setItem(
      CLIENT_SETTINGS_STORAGE_KEY,
      JSON.stringify({
        ...DEFAULT_CLIENT_SETTINGS,
        favorites: [{ provider: "codex", model: "gpt-5.3-codex" }],
      }),
    );

    const mounted = await mountPicker({
      model: "gpt-5.3-codex",
      lockedProvider: null,
    });

    try {
      await openModelPicker();

      await vi.waitFor(() => {
        expect(getModelPickerTabOrder()[0]).toBe("favorites");
        expect(getVisibleModelNames()).toEqual(["GPT-5.3 Codex"]);
      });

      await clickModelPickerTab("codex");

      await vi.waitFor(() => {
        expect(getVisibleModelNames()).toEqual(["GPT-5 Codex", "GPT-5.3 Codex"]);
      });
    } finally {
      await mounted.cleanup();
      localStorage.removeItem(CLIENT_SETTINGS_STORAGE_KEY);
    }
  });

  it("dispatches callback with correct provider and model when selected", async () => {
    const mounted = await mountPicker({
      activeInstanceId: CLAUDE_INSTANCE_ID,
      model: "claude-opus-4-6",
      lockedProvider: ProviderDriverKind.make("claudeAgent"),
    });

    try {
      await openModelPicker();

      await vi.waitFor(() => {
        expect(getVisibleModelNames()).toContain("Sonnet 4.6");
      });

      // Click on a model
      const modelRow = page.getByText("Sonnet 4.6").first();
      await modelRow.click();

      // Verify callback was called with correct values
      expect(mounted.onProviderModelChange).toHaveBeenCalledWith(
        "claudeAgent",
        "claude-sonnet-4-6",
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("opens a provider tab when a favorited model is no longer selectable", async () => {
    localStorage.setItem(
      CLIENT_SETTINGS_STORAGE_KEY,
      JSON.stringify({
        ...DEFAULT_CLIENT_SETTINGS,
        favorites: [{ provider: "claudeAgent", model: "claude-opus-4-6" }],
      }),
    );
    const providers: ReadonlyArray<ServerProvider> = [
      TEST_PROVIDERS[0]!,
      {
        ...TEST_PROVIDERS[1]!,
        installed: false,
        status: "warning",
        auth: { status: "unknown" },
      },
    ];

    const mounted = await mountPicker({
      activeInstanceId: CLAUDE_INSTANCE_ID,
      model: "claude-opus-4-6",
      lockedProvider: null,
      providers,
    });

    try {
      await openModelPicker();

      await vi.waitFor(() => {
        expect(getModelPickerTabOrder()).toEqual(["favorites", "codex"]);
        expect(getVisibleModelNames()).toEqual(["GPT-5 Codex", "GPT-5.3 Codex"]);
        expect(getModelPickerListText()).not.toContain("No favorite models");
      });
    } finally {
      await mounted.cleanup();
      localStorage.removeItem(CLIENT_SETTINGS_STORAGE_KEY);
    }
  });
});

describe("plan limits", () => {
  /** Claude with its weekly plan limit and Fable's own week this full, both resetting in 3d 16h. */
  const claudeAt = (weekly: number, fable: number): ServerProvider => {
    const now = Date.now();
    const effort = selectDescriptor("effort", "Reasoning", [
      { id: "high", label: "high", isDefault: true },
    ]);
    const claudeModel = (slug: string, name: string) => ({
      slug,
      name,
      isCustom: false,
      capabilities: createModelCapabilities({ optionDescriptors: [effort] }),
    });
    const week = (usedPercent: number) => ({
      usedPercent,
      remainingPercent: 100 - usedPercent,
      resetsAt: now + 3 * 86_400_000 + 16 * 3_600_000 + 30 * 60_000,
      windowDurationMins: 10_080,
    });
    return {
      ...TEST_PROVIDERS[1]!,
      models: [
        claudeModel("claude-opus-5-5", "Claude Opus 5.5"),
        claudeModel("claude-fable-5-2", "Claude Fable 5.2"),
      ],
      accountUsage: {
        source: "claude-oauth-usage",
        checkedAt: new Date(now).toISOString(),
        primaryLimitId: "claude",
        limits: [
          {
            limitId: "claude",
            secondary: week(weekly),
            scoped: [{ scopeLabel: "Fable", ...week(fable) }],
          },
        ],
      },
    };
  };
  const mountClaude = (claude: ServerProvider) =>
    mountPicker({
      activeInstanceId: CLAUDE_INSTANCE_ID,
      model: "claude-opus-5-5",
      lockedProvider: null,
      providers: [claude, TEST_PROVIDERS[0]!],
    });
  const rowLimits = () =>
    Array.from(
      getModelPickerListElement().querySelectorAll<HTMLElement>("[data-model-usage-limit]"),
    ).map((element) => [element.dataset.modelUsageLimit, element.textContent]);

  it("dots a provider near its plan's limit, and says a model's own limit on its row", async () => {
    const mounted = await mountClaude(claudeAt(84, 100));
    try {
      await openModelPicker();
      const tab = (id: string) =>
        document.querySelector<HTMLElement>(`[data-model-picker-tab="${id}"]`)!;
      expect(tab("claudeAgent").querySelector("[data-model-picker-near-limit]")).not.toBeNull();
      expect(tab("codex").querySelector("[data-model-picker-near-limit]")).toBeNull();
      // Only Fable has a limit of its own; Opus's row stays as it was.
      expect(rowLimits()).toEqual([["reached", "Limit · resets in 3d 16h"]]);
    } finally {
      await mounted.cleanup();
    }
  });

  it("says on every model's row that the account is out", async () => {
    const mounted = await mountClaude(claudeAt(100, 24));
    try {
      await openModelPicker();
      const out = ["reached", "Limit · resets in 3d 16h"];
      expect(rowLimits()).toEqual([out, out]);
    } finally {
      await mounted.cleanup();
    }
  });

  it("shows shared Gemini quota on Antigravity Orchestrator and updates trigger when switching Planner", async () => {
    const antigravityId = ProviderInstanceId.make("antigravity");
    const antigravityDriver = ProviderDriverKind.make("antigravity");
    const now = Date.now();
    const resetsAt = now + 4 * 86_400_000;
    const antigravity: ServerProvider = {
      driver: antigravityDriver,
      instanceId: antigravityId,
      displayName: "Antigravity",
      enabled: true,
      installed: true,
      version: "1.5.20",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: new Date(now).toISOString(),
      slashCommands: [],
      skills: [],
      models: [
        {
          slug: "gemini-4-neon",
          name: "Gemini 4 Neon",
          isCustom: false,
          capabilities: createModelCapabilities({
            optionDescriptors: [
              selectDescriptor("thought_level", "Thinking Level", [
                { id: "low", label: "Low" },
                { id: "high", label: "High", isDefault: true },
              ]),
            ],
          }),
        },
        {
          slug: "orchestrator",
          name: "Orchestrator",
          isCustom: false,
          capabilities: createModelCapabilities({
            optionDescriptors: [
              selectDescriptor("planner", "Planner", [
                { id: "neon", label: "Neon", isDefault: true },
                { id: "carbon", label: "Carbon" },
              ]),
            ],
          }),
        },
        {
          slug: "gemini-pro-orchestrator-neon",
          name: "Orchestrator (Neon)",
          isCustom: false,
          isHidden: true,
          keptForExistingPicks: true,
          capabilities: createModelCapabilities({ optionDescriptors: [] }),
        },
        {
          slug: "gemini-pro-orchestrator",
          name: "Orchestrator (Carbon)",
          isCustom: false,
          isHidden: true,
          keptForExistingPicks: true,
          capabilities: createModelCapabilities({ optionDescriptors: [] }),
        },
      ],
      accountUsage: {
        source: "grok-billing",
        checkedAt: new Date(now).toISOString(),
        primaryLimitId: "antigravity",
        limits: [
          {
            limitId: "antigravity",
            limitName: "Antigravity usage",
            scoped: [
              {
                scopeLabel: "Gemini",
                scopeModels: ["Gemini", "Orchestrator"],
                usedPercent: 20,
                remainingPercent: 80,
                resetsAt,
                windowDurationMins: 10_080,
              },
            ],
          },
        ],
      },
    };
    const instanceEntries = filterMaintainedProviderInstanceEntries(
      sortProviderInstanceEntries(deriveProviderInstanceEntries([antigravity])),
    );
    const modelOptionsByInstance = getCustomModelOptionsByInstance(
      DEFAULT_UNIFIED_SETTINGS,
      [antigravity],
      antigravityId,
      "orchestrator",
    );
    function Harness() {
      const [model, setModel] = useState("orchestrator");
      const [modelOptions, setModelOptions] = useState<ProviderOptions | undefined>(undefined);
      const target = {
        provider: antigravityDriver,
        instanceId: antigravityId,
        models: antigravity.models,
        model,
        modelOptions,
        onModelOptionsChange: setModelOptions,
      };
      return (
        <ProviderModelPicker
          activeInstanceId={antigravityId}
          model={model}
          lockedProvider={null}
          instanceEntries={instanceEntries}
          modelOptionsByInstance={modelOptionsByInstance}
          summary={modelPickerTriggerSummary(target, false)}
          settings={<ModelPickerSettings traits={target} mode={null} access={null} />}
          onInstanceModelChange={(_id, nextModel) => setModel(nextModel)}
        />
      );
    }
    const host = document.createElement("div");
    document.body.append(host);
    const screen = await renderWithTestRouter(<Harness />, host);
    try {
      const trigger = document.querySelector<HTMLElement>("[data-chat-provider-model-picker]")!;
      expect(trigger.textContent).toContain("Orchestrator");
      expect(trigger.textContent).toContain("Neon");

      await openModelPicker();
      const limits = Array.from(
        getModelPickerListElement().querySelectorAll<HTMLElement>("[data-model-usage-limit]"),
      ).map((element) => element.textContent);
      expect(limits).toEqual(["20% of week", "20% of week"]);

      const plannerTrigger = document.querySelector<HTMLElement>(
        '[data-model-picker-settings] [aria-label="Planner"]',
      )!;
      expect(plannerTrigger.textContent).toContain("Neon");
      await userEvent.click(plannerTrigger);
      await userEvent.click(page.getByRole("option", { name: "Carbon" }));

      await vi.waitFor(() => {
        expect(trigger.textContent).toContain("Carbon");
      });

      // An existing thread saved on raw Carbon keeps its exact Carbon preset
      // instead of silently collapsing into Orchestrator's default Neon planner.
      expect(
        resolveAppModelSelectionForInstance(
          antigravityId,
          DEFAULT_UNIFIED_SETTINGS,
          [antigravity],
          "gemini-pro-orchestrator",
        ),
      ).toBe("gemini-pro-orchestrator");
    } finally {
      await screen.unmount();
      host.remove();
    }
  });
});
