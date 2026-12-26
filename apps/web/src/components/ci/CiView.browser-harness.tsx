import {
  EnvironmentId,
  ProjectId,
  type CiAccess,
  type CiJob,
  type CiRun,
  type CiRunsInput,
  type CiStatus,
  type CiStep,
  type EnvironmentApi,
  type ExecutionEnvironmentDescriptor,
} from "@threadlines/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { useState } from "react";
import { vi } from "vite-plus/test";
import { render } from "vitest-browser-react";

import {
  __resetEnvironmentApiOverridesForTests,
  __setEnvironmentApiOverrideForTests,
} from "../../environmentApi";
import {
  resetSavedEnvironmentRuntimeStoreForTests,
  useSavedEnvironmentRuntimeStore,
} from "../../environments/runtime";
import { useCiAlertsStore } from "../../lib/ciAlertsStore";
import { AppAtomRegistryProvider, resetAppAtomRegistryForTests } from "../../rpc/atomRegistry";
import { SidebarProvider } from "../ui/sidebar";
import { CiView } from "./CiView";
import type { CiRunSelection } from "./ciRoute.logic";
import { CI_INSIGHTS_CHOICE_KEY } from "./useCiInsightsChoice";
import { CI_PAGE_SHAPE_KEY } from "./useCiPageShape";

export const ENVIRONMENT_ID = EnvironmentId.make("ci-browser-test");
export const PROJECT_ID = ProjectId.make("project-app");
export const ACCESS: CiAccess = { canWrite: true, canAdminister: true, defaultBranch: "main" };

const DESCRIPTOR: ExecutionEnvironmentDescriptor = {
  environmentId: ENVIRONMENT_ID,
  label: "This device",
  platform: { os: "darwin", arch: "arm64" },
  serverVersion: "0.0.0-test",
  capabilities: { repositoryIdentity: true, ci: true, ciInsights: true },
};

export const ago = (seconds: number) => new Date(Date.now() - seconds * 1_000).toISOString();

export function makeRun(overrides: Partial<CiRun> = {}): CiRun {
  const id = overrides.id ?? "1";
  return {
    id,
    attempt: 1,
    number: 1,
    title: "fix(onboarding): start first chats on an agent that is ready",
    workflowId: "10",
    workflowName: "CI",
    workflowPath: ".github/workflows/ci.yml",
    event: "push",
    kind: "main",
    status: "success",
    branch: "main",
    commitSha: "0123456789abcdef0123456789abcdef01234567",
    actor: { login: "ada", avatarUrl: null },
    pullRequestNumber: null,
    createdAt: ago(900),
    startedAt: ago(900),
    updatedAt: ago(500),
    url: `https://github.com/acme/app/actions/runs/${id}`,
    ...overrides,
  };
}

/** Steps that ran one after another, `[name, seconds, status]`, the last of them ending now. */
export function makeSteps(
  steps: readonly (readonly [name: string, seconds: number, status?: CiStatus])[],
): CiStep[] {
  let left = steps.reduce((total, [, seconds]) => total + seconds, 0);
  return steps.map(([name, seconds, status = "success"], index) => {
    const startedAt = status === "queued" ? null : ago(left);
    left -= seconds;
    return {
      number: index + 1,
      name,
      status,
      startedAt,
      completedAt: status === "queued" || status === "running" ? null : ago(left),
    };
  });
}

export function makeJob(overrides: Partial<CiJob> = {}): CiJob {
  const steps = overrides.steps ?? [];
  return {
    id: "100",
    name: "Checks and Build",
    status: "success",
    startedAt: steps[0]?.startedAt ?? null,
    completedAt: steps.at(-1)?.completedAt ?? null,
    url: "https://github.com/acme/app/actions/runs/1/job/100",
    steps,
    ...overrides,
  };
}

type CiApi = EnvironmentApi["ci"];

/** An API with one repository, `acme/app`, holding one finished run. */
export function makeCiApi(overrides: Partial<CiApi> = {}): CiApi {
  return {
    repositories: vi.fn(async () => ({
      repositories: [
        {
          projectId: PROJECT_ID,
          projectTitle: "App",
          provider: "github" as const,
          host: "github.com",
          repository: "acme/app",
        },
      ],
    })),
    runs: vi.fn(async (_input: CiRunsInput) => ({
      access: ACCESS,
      runs: [makeRun()],
      hasMore: false,
      readAt: ago(0),
    })),
    run: vi.fn(async () => ({
      access: ACCESS,
      run: makeRun(),
      jobs: [makeJob()],
      readAt: ago(0),
    })),
    jobLog: vi.fn(async () => ({ lines: [], omitted: 0 })),
    workflows: vi.fn(async () => ({ access: ACCESS, workflows: [] })),
    refs: vi.fn(async () => ({ branches: ["release/2.0", "main"], tags: [], hasMore: false })),
    dispatch: vi.fn(async () => ({ runId: null })),
    runAction: vi.fn(async () => undefined),
    insights: vi.fn(async () => ({
      lines: [],
      since: ago(60 * 86_400),
      reading: "done" as const,
      countsReruns: true,
      hasJobs: true,
      readAt: ago(0),
    })),
    insightJobs: vi.fn(async () => ({
      passedRuns: 0,
      waitMs: null,
      jobs: [],
      failedRuns: 0,
      countsReruns: true,
      neverStarted: 0,
      failing: [],
    })),
    updateAlerts: vi.fn(async () => ({ repositories: [], failures: [] })),
    ...overrides,
  };
}

/** Stands in for the route, which keeps all of this in the address. */
function RoutedCiView({ start }: { readonly start: CiRunSelection | null }) {
  const [selection, setSelection] = useState(start);
  const [isStarting, setIsStarting] = useState(false);
  const [tab, setTab] = useState<Parameters<typeof CiView>[0]["tab"]>("all");
  const [project, setProject] = useState<string | null>(null);
  return (
    <CiView
      tab={tab}
      project={project}
      selection={selection}
      isStarting={isStarting}
      onTabChange={setTab}
      onProjectChange={setProject}
      onSelectionChange={(next) => {
        setIsStarting(false);
        setSelection(next);
      }}
      onStartingChange={(next) => {
        setSelection(null);
        setIsStarting(next);
      }}
    />
  );
}

export async function renderCiView(
  ci: CiApi,
  options: { readonly selection?: CiRunSelection } = {},
) {
  __setEnvironmentApiOverrideForTests(ENVIRONMENT_ID, { ci } as unknown as EnvironmentApi);
  useSavedEnvironmentRuntimeStore.getState().patch(ENVIRONMENT_ID, {
    connectionState: "connected",
    authState: "authenticated",
    descriptor: DESCRIPTOR,
  });
  const queryClient = new QueryClient();
  const host = document.createElement("div");
  host.style.height = "100dvh";
  document.body.append(host);
  const rootRoute = createRootRoute({
    component: () => (
      <AppAtomRegistryProvider>
        <QueryClientProvider client={queryClient}>
          <SidebarProvider className="h-full min-h-0">
            <RoutedCiView start={options.selection ?? null} />
          </SidebarProvider>
        </QueryClientProvider>
      </AppAtomRegistryProvider>
    ),
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([
      createRoute({ getParentRoute: () => rootRoute, path: "/" }),
      createRoute({ getParentRoute: () => rootRoute, path: "/draft/$draftId" }),
    ]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const screen = await render(<RouterProvider router={router} />, { container: host });
  return {
    async cleanup() {
      await screen.unmount();
      queryClient.clear();
      host.remove();
    },
  };
}

export function resetCiPage(): void {
  resetAppAtomRegistryForTests();
  resetSavedEnvironmentRuntimeStoreForTests();
  __resetEnvironmentApiOverridesForTests();
  useCiAlertsStore.setState({ failures: [], repositories: [] });
  localStorage.removeItem(CI_PAGE_SHAPE_KEY);
  localStorage.removeItem(CI_INSIGHTS_CHOICE_KEY);
}
