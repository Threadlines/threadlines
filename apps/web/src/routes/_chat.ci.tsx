import { createFileRoute, useNavigate, useParams } from "@tanstack/react-router";

import { CiView } from "../components/ci/CiView";
import {
  formatCiRunTail,
  parseCiRunTail,
  parseCiSearch,
  type CiSearch,
} from "../components/ci/ciRoute.logic";

/** The list and, through `_chat.ci.$.tsx`, an open run: one page that stays mounted between them. */
function CiRoute() {
  const { tab, project, start } = Route.useSearch();
  const tail = useParams({ strict: false, select: (params) => params._splat });
  const navigate = useNavigate();
  const selection = parseCiRunTail(tail);
  const isStarting = start === true && selection === null;
  const narrowing: CiSearch = { ...(tab ? { tab } : {}), ...(project ? { project } : {}) };

  return (
    <CiView
      filter={tab ?? "all"}
      project={project ?? null}
      selection={selection}
      isStarting={isStarting}
      onFilterChange={(filter) => {
        void navigate({
          to: ".",
          search: {
            ...(project ? { project } : {}),
            ...(start ? { start } : {}),
            ...(filter === "all" ? {} : { tab: filter }),
          },
          replace: true,
        });
      }}
      onProjectChange={(nextProject) => {
        void navigate({
          to: ".",
          search: {
            ...(tab ? { tab } : {}),
            ...(start ? { start } : {}),
            ...(nextProject === null ? {} : { project: nextProject }),
          },
          replace: true,
        });
      }}
      onSelectionChange={(next) => {
        // Opening from the bare list is a step the back button undoes. Going
        // from one run to another, or closing one, is not.
        const replace = selection !== null || isStarting || next === null;
        if (next === null) {
          void navigate({ to: "/ci", search: narrowing, replace });
          return;
        }
        void navigate({
          to: "/ci/$",
          params: { _splat: formatCiRunTail(next) },
          search: narrowing,
          replace,
        });
      }}
      onStartingChange={(nextStarting) => {
        void navigate({
          to: "/ci",
          search: { ...narrowing, ...(nextStarting ? { start: true as const } : {}) },
          replace: selection !== null || !nextStarting,
        });
      }}
    />
  );
}

export const Route = createFileRoute("/_chat/ci")({
  validateSearch: (search: Record<string, unknown>) => parseCiSearch(search),
  component: CiRoute,
});
