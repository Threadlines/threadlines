import { type PlaceId, placeRoute } from "@threadlines/shared/appPlaces";
import { useNavigate } from "@tanstack/react-router";
import type { ReactNode } from "react";

import { nextPlaceArrivalHash, placeArrivalHash } from "../../placeArrival";

/**
 * Words in a settings description that open another settings place, lit on
 * arrival (usePlaceArrival), the way a place link in a reply does.
 */
export function SettingsPlaceLink({
  place,
  children,
}: {
  readonly place: PlaceId;
  readonly children: ReactNode;
}) {
  const navigate = useNavigate();
  const route = placeRoute(place);
  return (
    <a
      href={`${route.to}#${placeArrivalHash(place, 0)}`}
      className="text-foreground underline decoration-dotted underline-offset-[3px] transition-colors hover:text-primary-readable"
      onClick={(event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        void navigate({
          to: route.to,
          ...(route.search !== undefined ? { search: route.search } : {}),
          hash: nextPlaceArrivalHash(place),
          replace: true,
        });
      }}
    >
      {children}
    </a>
  );
}
