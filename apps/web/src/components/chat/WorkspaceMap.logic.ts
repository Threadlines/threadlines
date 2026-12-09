/**
 * Home's split between projects that moved this week and quiet ones.
 *
 * A project with anything on its week line (a thread with a status, a merged
 * pull request, or a thread touched in the past 7 days) keeps its full row.
 * The rest fold into one "N quiet projects" toggle. The project the composer
 * is aimed at always keeps a row: the live line to the composer leaves from
 * its end. When nothing moved at all the fold starts open, so Home never hides
 * every project.
 */
export function splitQuietProjects<Row>(
  rows: readonly Row[],
  options: {
    readonly isActive: (row: Row) => boolean;
    readonly isTarget: (row: Row) => boolean;
  },
): {
  readonly lines: readonly Row[];
  readonly quiet: readonly Row[];
  readonly quietOpenByDefault: boolean;
} {
  const lines: Row[] = [];
  const quiet: Row[] = [];
  let activeCount = 0;
  for (const row of rows) {
    const active = options.isActive(row);
    if (active) activeCount += 1;
    if (active || options.isTarget(row)) {
      lines.push(row);
    } else {
      quiet.push(row);
    }
  }
  return { lines, quiet, quietOpenByDefault: activeCount === 0 };
}

/** The fold's label: "1 quiet project", "6 quiet projects". */
export function quietProjectsLabel(count: number): string {
  return `${count} quiet ${count === 1 ? "project" : "projects"}`;
}
