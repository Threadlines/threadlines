import { BellIcon } from "lucide-react";

import { setCiAlertsEnabled, useCiWatchedRepositories } from "../../lib/ciAlerts";
import { ciErrorText } from "../../lib/ciReactQuery";
import { Button } from "../ui/button";
import {
  Menu,
  MenuCheckboxItem,
  MenuGroup,
  MenuGroupLabel,
  MenuPopup,
  MenuTrigger,
} from "../ui/menu";
import { toastManager } from "../ui/toast";
import { failureNotice } from "../ui/toastHelpers";
import { ciRepositoryLabels } from "./ci.logic";
import { ciRepositoryKey } from "./ciRoute.logic";

const ALERT_TEXT = "Alert me when main or a release fails";

/** One switch per repository, for alerts on every device. */
export function CiAlertsMenu() {
  const watched = useCiWatchedRepositories();
  if (watched.length === 0) return null;
  const repositories = watched
    .map((entry) => ({ ...entry, key: ciRepositoryKey(entry) }))
    .toSorted((left, right) => left.key.localeCompare(right.key));
  const labels = ciRepositoryLabels(repositories);
  const setEnabled = (entry: (typeof repositories)[number], enabled: boolean) => {
    setCiAlertsEnabled({ host: entry.host, repository: entry.repository, enabled }).catch(
      (error: unknown) => {
        toastManager.add(
          failureNotice({ title: "Couldn't update failure alerts", reason: ciErrorText(error) }),
        );
      },
    );
  };
  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            variant="ghost"
            size="icon-sm"
            tooltip="Failure alerts"
            aria-label="Failure alerts"
          />
        }
      >
        <BellIcon />
      </MenuTrigger>
      <MenuPopup align="end" className="w-72 max-w-[calc(100vw-1rem)]">
        <MenuGroup>
          {repositories.length > 1 ? <MenuGroupLabel>{ALERT_TEXT}</MenuGroupLabel> : null}
          {repositories.map((entry) => (
            <MenuCheckboxItem
              key={entry.key}
              variant="switch"
              checked={entry.enabled}
              onCheckedChange={(enabled) => setEnabled(entry, enabled)}
            >
              <span className="wrap-anywhere">
                {repositories.length > 1 ? labels.get(entry.key) : ALERT_TEXT}
              </span>
            </MenuCheckboxItem>
          ))}
        </MenuGroup>
      </MenuPopup>
    </Menu>
  );
}
