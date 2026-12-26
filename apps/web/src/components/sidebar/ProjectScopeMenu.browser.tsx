// The project and View menus are Base UI menus, whose group and filter parts
// enforce their context at render time -- a wiring mistake there crashes the
// whole dropdown the moment a second computer exists, which no unit test can see.
import "../../index.css";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { EnvironmentId } from "@threadlines/contracts";
import { page, userEvent } from "vite-plus/test/browser";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";

import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import type { ProjectScopeOption } from "../Sidebar.logic";
import type { EnvironmentScopeOption } from "./InboxViewButton";
import { ProjectScopeBar } from "./ProjectScopeBar";
import { resetTestPage } from "../../lib/testPage.browser-harness";

const PRIMARY_ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const REMOTE_ENVIRONMENT_ID = EnvironmentId.make("environment-remote");

const TWO_MACHINES: EnvironmentScopeOption[] = [
  { environmentId: PRIMARY_ENVIRONMENT_ID, label: "This device", isPrimary: true },
  { environmentId: REMOTE_ENVIRONMENT_ID, label: "Windows Desktop", isPrimary: false },
];

// Only the fields the menu reads: its name, and where its icon comes from.
function fakeProjects(names: readonly string[]) {
  const projects = names.map(
    (name) =>
      ({
        projectKey: name.toLowerCase(),
        displayName: name,
        cwd: `/work/${name.toLowerCase()}`,
        environmentId: PRIMARY_ENVIRONMENT_ID,
        memberProjects: [],
      }) as unknown as SidebarProjectSnapshot,
  );
  return {
    options: projects.map((project): ProjectScopeOption => ({
      key: project.projectKey,
      label: project.displayName,
      needsYouCount: 0,
    })),
    projectByKey: new Map(projects.map((project) => [project.projectKey, project] as const)),
  };
}
const { options: PROJECT_OPTIONS, projectByKey: PROJECT_BY_KEY } = fakeProjects([
  "Alpha",
  "Beta",
  "Gamma",
]);

async function renderMenu(
  props: Partial<Parameters<typeof ProjectScopeBar>[0]> = {},
  onEnvironmentScopeChange = vi.fn(),
  Bar = ProjectScopeBar,
) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const mounted = await render(
    <QueryClientProvider client={queryClient}>
      <Bar
        options={[] as ProjectScopeOption[]}
        projectByKey={new Map<string, SidebarProjectSnapshot>()}
        scopedProjectKeys={[]}
        onScopeChange={vi.fn()}
        onToggleScopeProject={vi.fn()}
        environmentOptions={TWO_MACHINES}
        disconnectedComputers={[]}
        onConnectComputer={vi.fn()}
        scopedEnvironmentId={null}
        onEnvironmentScopeChange={onEnvironmentScopeChange}
        roomsOnly={null}
        onRoomsOnlyChange={vi.fn()}
        grouping="none"
        sort="recent"
        onSortChange={vi.fn()}
        onResetCustomOrder={vi.fn()}
        onGroupingChange={vi.fn()}
        onAddProject={vi.fn()}
        {...props}
      />
    </QueryClientProvider>,
  );
  return { onEnvironmentScopeChange, mounted };
}

describe("ProjectScopeBar", () => {
  afterEach(async () => {
    await resetTestPage();
  });

  it("searches a long project list for projects only, and Enter toggles the one it finds", async () => {
    const onToggleScopeProject = vi.fn();
    const onScopeChange = vi.fn();
    const many = fakeProjects([
      "Alpha",
      "Beta",
      "Gamma",
      "Delta",
      "Epsilon",
      "Zeta",
      "Eta",
      "Theta",
      "Iota",
    ]);
    const { mounted } = await renderMenu({
      options: many.options,
      projectByKey: many.projectByKey,
      onToggleScopeProject,
      onScopeChange,
    });
    try {
      await page.getByTestId("inbox-scope-trigger").click();
      // "al" also reads as All projects: a search finds projects, so Enter
      // lands on Alpha, not on clearing the scope.
      await page.getByTestId("inbox-scope-search").fill("al");
      await expect.element(page.getByTestId("inbox-scope-beta")).not.toBeInTheDocument();
      await expect.element(page.getByTestId("inbox-scope-all")).not.toBeInTheDocument();
      await expect.element(page.getByTestId("inbox-scope-alpha")).toBeVisible();
      await userEvent.keyboard("{Enter}");
      expect(onToggleScopeProject).toHaveBeenCalledWith("alpha");
      expect(onScopeChange).not.toHaveBeenCalled();

      // Nor Add project.
      await page.getByTestId("inbox-scope-search").fill("add");
      await expect.element(page.getByText("No matching projects")).toBeVisible();

      // Enter on a row's Only presses Only, not the row under it.
      await page.getByTestId("inbox-scope-search").fill("gam");
      (await page.getByTestId("inbox-scope-only-gamma").element()).focus();
      await userEvent.keyboard("{Enter}");
      expect(onScopeChange).toHaveBeenCalledWith(["gamma"]);
      expect(onToggleScopeProject).toHaveBeenCalledTimes(1);
    } finally {
      await mounted.unmount();
    }

    // A short list fits at a glance: no search line to look past.
    const { mounted: fewMounted } = await renderMenu({
      options: PROJECT_OPTIONS,
      projectByKey: PROJECT_BY_KEY,
    });
    try {
      await page.getByTestId("inbox-scope-trigger").click();
      await expect.element(page.getByTestId("inbox-scope-alpha")).toBeVisible();
      expect(document.querySelector("[data-testid='inbox-scope-search']")).toBeNull();
    } finally {
      await fewMounted.unmount();
    }
  });

  it("toggles projects with the menu left open, and Only narrows to one and closes it", async () => {
    const onScopeChange = vi.fn();
    const onToggleScopeProject = vi.fn();
    const { mounted } = await renderMenu({
      options: PROJECT_OPTIONS,
      projectByKey: PROJECT_BY_KEY,
      scopedProjectKeys: ["alpha"],
      onScopeChange,
      onToggleScopeProject,
    });
    try {
      await page.getByTestId("inbox-scope-trigger").click();
      await page.getByTestId("inbox-scope-beta").click();
      expect(onToggleScopeProject).toHaveBeenCalledWith("beta");
      // Still open for the next pick.
      await expect.element(page.getByTestId("inbox-scope-gamma")).toBeVisible();
      // The project already showing alone offers no Only: it would do nothing.
      expect(document.querySelector("[data-testid='inbox-scope-only-alpha']")).toBeNull();

      // Only takes room on the row under the pointer, not on every row.
      await expect.element(page.getByTestId("inbox-scope-only-gamma")).not.toBeVisible();
      await page.getByTestId("inbox-scope-gamma").hover();
      await page.getByTestId("inbox-scope-only-gamma").click();
      expect(onScopeChange).toHaveBeenCalledWith(["gamma"]);
      // Only replaces the scope; it does not also toggle the row it sits on.
      expect(onToggleScopeProject).toHaveBeenCalledTimes(1);
      await expect.element(page.getByTestId("inbox-scope-gamma")).not.toBeInTheDocument();
    } finally {
      await mounted.unmount();
    }
  });

  it("opens the menu pressed before its code is in, and keeps the keyboard's place when it arrives", async () => {
    const idleCallbacks: IdleRequestCallback[] = [];
    const idle = vi
      .spyOn(window, "requestIdleCallback")
      .mockImplementation((callback) => idleCallbacks.push(callback));
    // Browser mode keeps one module registry, so a query makes a bar that has
    // not fetched its menus yet.
    const freshBar = async (load: number) =>
      (
        (await import(
          /* @vite-ignore */ `./ProjectScopeBar.tsx?load=${load}`
        )) as typeof import("./ProjectScopeBar")
      ).ProjectScopeBar;
    const viewButton = page.getByTestId("inbox-view-trigger");
    try {
      const { mounted } = await renderMenu({}, undefined, await freshBar(1));
      const plainButton = await viewButton.element();
      await viewButton.click();
      await expect.element(page.getByTestId("inbox-sort-recent")).toBeVisible();
      expect(await viewButton.element()).not.toBe(plainButton);
      await userEvent.keyboard("{Escape}");
      await expect.element(page.getByTestId("inbox-sort-recent")).not.toBeInTheDocument();
      await expect.element(viewButton).toHaveFocus();
      await mounted.unmount();

      // The keyboard's way in works early too, first row ready.
      const { mounted: keyMounted } = await renderMenu({}, undefined, await freshBar(3));
      ((await page.getByTestId("inbox-scope-trigger").element()) as HTMLButtonElement).focus();
      await userEvent.keyboard("{ArrowDown}");
      await expect.element(page.getByTestId("inbox-scope-all")).toHaveFocus();
      await keyMounted.unmount();

      // Nobody pressed: the code comes on its own and nothing opens.
      const { mounted: idleMounted } = await renderMenu({}, undefined, await freshBar(2));
      const idleButton = await viewButton.element();
      (idleButton as HTMLButtonElement).focus();
      for (const callback of idleCallbacks) callback({ didTimeout: true, timeRemaining: () => 0 });
      await expect.poll(() => viewButton.element()).not.toBe(idleButton);
      await expect.element(viewButton).toHaveFocus();
      expect(document.querySelector("[role='menu']")).toBeNull();
      await idleMounted.unmount();
    } finally {
      idle.mockRestore();
    }
  });
});
