import { placeHref, placePage } from "@threadlines/shared/appPlaces";
import { parseShowMeTarget } from "@threadlines/shared/showMe";
import { useRouter } from "@tanstack/react-router";

import { resolvePlaceLink } from "../appPlaceLinks";
import { resolveCommandHandler, useOfferedCommands } from "../commands/commandHandlers";
import { paletteSettingsSurface } from "../commands/paletteSettingsSurface";
import { openExpandedImagePreview } from "../components/chat/ExpandedImagePreview";
import { usePictureDrawingTarget } from "../components/markup/pictureDrawingTarget";
import {
  type SettingsPlaceSearchId,
  useSettingsAvailability,
} from "../components/settings/settingsPlaceAvailability";
import { isElectron } from "../env";
import { usePrimaryEnvironmentId } from "../environments/primary";
import { DRAWING_SAMPLE_PICTURE } from "../lib/drawingSamplePicture";
import { nextPlaceArrivalHash } from "../placeArrival";

const NO_SEARCH = { searchActive: false, searchSession: 0 };

/**
 * What a "Show me" button does for a target (`@threadlines/shared/showMe`), or
 * null when it can't be shown from here: a setting this computer doesn't have,
 * a project's checks with no project chat open.
 */
export function useShowMe(): (showMe: string) => (() => void) | null {
  const router: ReturnType<typeof useRouter> | undefined = useRouter({ warn: false });
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const offeredCommands = useOfferedCommands();
  const drawingTarget = usePictureDrawingTarget();
  // What exists here, exactly as Settings and the command palette ask it.
  const { shown } = useSettingsAvailability(paletteSettingsSurface(), NO_SEARCH);

  return (showMe) => {
    const target = parseShowMeTarget(showMe);
    switch (target?.kind) {
      case "place": {
        const inSettings = placePage(target.id).route?.to.startsWith("/settings/") === true;
        if (inSettings && !shown(target.id as SettingsPlaceSearchId)) return null;
        const link = resolvePlaceLink({
          href: placeHref(target.id),
          threadEnvironmentId: null,
          primaryEnvironmentId,
          isDesktopApp: isElectron,
        });
        if (link?.kind !== "open" || !router) return null;
        return () =>
          void router.navigate({
            href: `${link.href}#${nextPlaceArrivalHash(link.placeId)}`,
            hashScrollIntoView: false,
          });
      }
      case "command": {
        const offered = offeredCommands.get(target.id);
        // A list command needs the palette to pick from.
        if (!offered || offered.items !== null || offered.disabledReason !== undefined) return null;
        return () => void resolveCommandHandler(target.id)?.run?.();
      }
      case "demo":
        if (drawingTarget === null) return null;
        return () =>
          void openExpandedImagePreview({
            images: [{ ...DRAWING_SAMPLE_PICTURE, pointOutDrawing: true }],
            index: 0,
          });
      case undefined:
        return null;
    }
  };
}
