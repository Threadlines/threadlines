import { ChevronRightIcon } from "lucide-react";
import { type ReactNode, useId } from "react";
import { Link, createFileRoute } from "@tanstack/react-router";

import {
  SETTINGS_GROUP_ROW_CLASS,
  SettingsGroup,
  SettingsPageContainer,
} from "../components/settings/settingsLayout";
import {
  groupSettingsNavItems,
  SETTINGS_NAV_CLUSTER_LABEL_CLASS,
} from "../components/settings/settingsNavigation";
import { useShownSettingsNavItems } from "../components/settings/useShownSettingsNavItems";
import { SettingsSearchResultsBody } from "../components/settings/SettingsSearch";
import {
  SettingsSearchField,
  useSettingsSearchActive,
} from "../components/settings/SettingsSearchField";
import { cn } from "../lib/utils";

/**
 * Full-page settings section index. Only reachable on mobile viewports —
 * the settings layout's `beforeLoad` redirects `/settings` to a section on
 * desktop, where the persistent sidebar rail handles section navigation.
 * Its search field sits above the sections, and its results replace them.
 * Intra-settings navigation replaces history so closing settings always
 * returns to wherever the user was before entering.
 */
function SettingsIndexRoute() {
  const { authGateState } = Route.useRouteContext();
  const searching = useSettingsSearchActive();
  // One labeled group per cluster of the menu, as the desktop menu draws them.
  const clusters = groupSettingsNavItems(
    useShownSettingsNavItems(authGateState.status === "hosted-static"),
  );

  return (
    <SettingsPageContainer>
      <SettingsSearchField />
      {searching ? (
        <SettingsSearchResultsBody />
      ) : (
        clusters.map((cluster) => (
          <IndexCluster key={cluster.id} label={cluster.label}>
            {cluster.items.map((item) => {
              const Icon = item.icon;
              return (
                <Link
                  key={item.to}
                  to={item.to}
                  replace
                  className={cn(
                    SETTINGS_GROUP_ROW_CLASS,
                    "flex items-center gap-3 px-3.5 py-3 transition-colors first:rounded-t-[inherit] last:rounded-b-[inherit] hover:bg-foreground/[0.03] active:bg-foreground/[0.06]",
                  )}
                >
                  <Icon className="size-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[13.5px] leading-[19px] font-medium text-foreground">
                      {item.label}
                    </span>
                    <span className="line-clamp-2 text-[12px] leading-[17px] text-muted-foreground">
                      {item.description}
                    </span>
                  </span>
                  <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" />
                </Link>
              );
            })}
          </IndexCluster>
        ))
      )}
    </SettingsPageContainer>
  );
}

/** One cluster of the index: its label, then its pages in one group. */
function IndexCluster({
  label,
  children,
}: {
  readonly label: string;
  readonly children: ReactNode;
}) {
  const labelId = useId();
  return (
    <div role="group" aria-labelledby={labelId} className="flex flex-col gap-1.5">
      <div id={labelId} className={cn(SETTINGS_NAV_CLUSTER_LABEL_CLASS, "px-1")}>
        {label}
      </div>
      <SettingsGroup>{children}</SettingsGroup>
    </div>
  );
}

export const Route = createFileRoute("/settings/")({
  component: SettingsIndexRoute,
});
