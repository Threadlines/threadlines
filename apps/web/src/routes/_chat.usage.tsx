import { createFileRoute, useNavigate } from "@tanstack/react-router";

import { UsageView } from "../components/usage/UsageView";
import { parseUsageSearch } from "../components/usage/usageRoute.logic";

function UsageRoute() {
  const { tab } = Route.useSearch();
  const navigate = useNavigate();
  return (
    <UsageView
      tab={tab ?? "overview"}
      onTabChange={(next, { replace }) => {
        void navigate({
          to: "/usage",
          search: next === "overview" ? {} : { tab: next },
          replace,
        });
      }}
    />
  );
}

export const Route = createFileRoute("/_chat/usage")({
  validateSearch: (search: Record<string, unknown>) => parseUsageSearch(search),
  component: UsageRoute,
});
