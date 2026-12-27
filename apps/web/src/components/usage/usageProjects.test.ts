import {
  EnvironmentId,
  ProjectId,
  USAGE_CONTRACT_VERSION,
  UsageDay,
  type UsageProject,
  type UsageSummary,
} from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { UsageEnvironmentReport } from "~/lib/usageReactQuery";

import { buildUsageProjectDirectory } from "./usageProjects";
import {
  buildDayWindowView,
  buildUsageBarChart,
  buildUsageProjectRows,
  type UsageMetric,
} from "./usageView.logic";
import { mergeUsage } from "@threadlines/shared/usageMerge";

const DAY = UsageDay.make("2026-12-26");
const STUDIO = EnvironmentId.make("studio");
const LAPTOP = EnvironmentId.make("laptop");
const APP = ProjectId.make("project-app");

/** A computer with one Claude folder, and what each project used of it. */
function makeReport(
  environmentId: EnvironmentId,
  projects: readonly (readonly [UsageProject | null, { fresh: number; cached: number }])[],
): UsageEnvironmentReport {
  const totals = (fresh: number, cached: number) => ({
    uncachedInputTokens: fresh,
    cachedInputTokens: cached,
    cacheCreationTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
  });
  const list = projects.flatMap(([project]) => (project ? [project] : []));
  const summary: UsageSummary = {
    contractVersion: USAGE_CONTRACT_VERSION,
    readAt: "2026-12-26T12:00:00.000Z",
    timeZone: "UTC",
    sinceDay: DAY,
    untilDay: DAY,
    buckets: projects.map(([, used]) => ({
      day: DAY,
      provider: "claude",
      model: "claude-opus-5-6",
      totals: totals(used.fresh, used.cached),
      costUsd: 0,
      cacheSavingsUsd: 0,
      costSource: "modelPriced",
      records: 1,
      unpricedRecords: 0,
      sessions: 1,
    })),
    projects: {
      list,
      buckets: projects.map(([project, used]) => ({
        day: DAY,
        ...(project ? { project: list.indexOf(project) } : {}),
        source: 0,
        totals: totals(used.fresh, used.cached),
        costUsd: 0,
        records: 1,
      })),
      hourlyBuckets: [],
    },
    sources: [
      {
        fingerprint: {
          hostId: environmentId,
          provider: "claude",
          resolvedHomePath: "/home/you/.claude",
          volumeId: environmentId,
        },
        status: "ok",
        lastScannedAt: "2026-12-26T12:00:00.000Z",
        scannedFiles: 1,
        skippedFiles: 0,
        distinctSessions: 1,
        message: null,
      },
    ],
    pricing: { status: "fresh", source: "litellm", fetchedAt: null, knownModels: 1 },
    scanDurationMs: 1,
  };
  return { environmentId, label: environmentId, summary, error: null };
}

const project = (path: string, overrides: Partial<UsageProject> = {}): UsageProject => ({
  projectId: null,
  name: path.split("/").at(-1) ?? path,
  path,
  ...overrides,
});

const APP_SNAPSHOT = {
  projectKey: "github.com/acme/app",
  displayName: "Acme App",
  environmentId: STUDIO,
  cwd: "/code/app",
  memberProjectRefs: [{ environmentId: STUDIO, projectId: APP }],
};

const viewOf = (environments: readonly UsageEnvironmentReport[]) => {
  const merged = mergeUsage(
    environments.flatMap(({ environmentId, label, summary }) =>
      summary ? [{ environmentId, label, summary }] : [],
    ),
    USAGE_CONTRACT_VERSION,
  );
  return buildDayWindowView({
    merged,
    scanDaily: merged.daily,
    scanSinceDay: DAY,
    sinceDay: DAY,
    untilDay: DAY,
    reach: { readSinceDay: DAY, comparableSinceDay: DAY },
  });
};

const environments = [
  makeReport(STUDIO, [
    [project("/code/app", { projectId: APP }), { fresh: 10, cached: 100 }],
    // The same repository, checked out again and never added as a project.
    [project("/code/app-old", { repositoryKey: "github.com/acme/app" }), { fresh: 5, cached: 50 }],
    [project("/code/notes"), { fresh: 90, cached: 0 }],
    [null, { fresh: 200, cached: 200 }],
  ]),
  makeReport(LAPTOP, [
    [project("/work/app", { repositoryKey: "github.com/acme/app" }), { fresh: 5, cached: 20 }],
  ]),
];

const rowsBy = (metric: UsageMetric) => {
  const projects = buildUsageProjectDirectory({
    environments,
    snapshots: [APP_SNAPSHOT],
    groupingMode: "repository",
  });
  return buildUsageProjectRows({ view: viewOf(environments), metric, projects }).map(
    ({ label, value }) => [label, value],
  );
};

describe("usage by project", () => {
  it("counts one repository once across computers, under the name the sidebar gives it", () => {
    // What no project claims comes last, however large it is.
    expect(rowsBy("tokens")).toEqual([
      ["Acme App", 190],
      ["notes", 90],
      ["Other folders", 400],
    ]);
    // Without cache reads the order changes with the measure.
    expect(rowsBy("new")).toEqual([
      ["notes", 90],
      ["Acme App", 20],
      ["Other folders", 200],
    ]);
  });

  it("keeps folders apart when the sidebar does, and reads icons only from open projects", () => {
    const projects = buildUsageProjectDirectory({
      environments,
      snapshots: [{ ...APP_SNAPSHOT, projectKey: "studio:/code/app" }],
      groupingMode: "separate",
    });
    expect([...projects.labels.values()]).toEqual(["Acme App", "app-old", "notes", "app"]);
    expect([...projects.iconFolders.values()]).toEqual([
      { environmentId: STUDIO, path: "/code/app" },
    ]);
  });

  it("folds the projects without a color of their own into one gray band", () => {
    const names = ["a", "b", "c", "d", "e", "f", "g", "h"];
    const many = [
      makeReport(
        STUDIO,
        names.map((name, index) => [
          project(`/code/${name}`),
          { fresh: 100 - index * 10, cached: 0 },
        ]),
      ),
    ];
    const chart = buildUsageBarChart({
      view: viewOf(many),
      group: "projects",
      metric: "tokens",
      modelSlots: new Map(),
      projects: buildUsageProjectDirectory({
        environments: many,
        snapshots: [],
        groupingMode: "repository",
      }),
    });
    expect(chart.series.map((series) => series.label)).toEqual([
      ...names.slice(0, 6),
      "2 more projects",
    ]);
    expect(chart.columns[0]?.value).toBe(520);
  });
});
