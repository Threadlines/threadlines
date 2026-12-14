import { placeById } from "@threadlines/shared/appPlaces";

import {
  HOSTED_STATIC_SETTINGS_NAV_ITEMS,
  SETTINGS_NAV_ITEMS,
  type SettingsNavItem,
} from "./settingsNavigation";
import { useSettingsPlaceShown } from "./settingsPlaceAvailability";

/**
 * The menu's pages here: the phone app's own, and outside the desktop app no
 * page that is only part of it (Browser). Other pages stay listed where they
 * have nothing to show (Devices, Computer & Chrome), and draw a note instead.
 */
export function useShownSettingsNavItems(hostedStatic: boolean): ReadonlyArray<SettingsNavItem> {
  const shown = useSettingsPlaceShown();
  const items = hostedStatic ? HOSTED_STATIC_SETTINGS_NAV_ITEMS : SETTINGS_NAV_ITEMS;
  return items.filter((item) => {
    if (hostedStatic && item.place === "settings.computer") return shown(item.place);
    const page = placeById(item.place);
    return !("appliesWhen" in page && page.appliesWhen === "desktop") || shown(item.place);
  });
}
