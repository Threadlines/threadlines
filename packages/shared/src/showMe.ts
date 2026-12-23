/**
 * Where a "Show me" button in What's new goes. A changelog highlight names its
 * target as "kind:id" (`feature.showMe` in
 * `apps/marketing/src/content/changelog/v<version>.md`):
 *
 * - `place:<PlaceId>` opens a page or setting and highlights it;
 * - `command:<AppCommandId>` runs a command the palette has, such as one that
 *   opens a dialog;
 * - `demo:<id>` is for a feature with no screen of its own to open.
 *
 * The app, the release content script and the server's analytics all read a
 * target here, so an unknown one is refused the same way everywhere.
 *
 * @module showMe
 */
import { APP_COMMANDS, type AppCommandId } from "./appCommands.ts";
import { currentPlaceId, type PlaceId } from "./appPlaces.ts";

/** `draw-on-picture` opens a sample picture at full size, with the pencil pointed out. */
export const SHOW_ME_DEMOS = ["draw-on-picture"] as const;
export type ShowMeDemo = (typeof SHOW_ME_DEMOS)[number];

export type ShowMeTarget =
  | { readonly kind: "place"; readonly id: PlaceId }
  | { readonly kind: "command"; readonly id: AppCommandId }
  | { readonly kind: "demo"; readonly id: ShowMeDemo };

/** A written target, or null when this build has no such place, command or demo. */
export function parseShowMeTarget(value: string): ShowMeTarget | null {
  const separator = value.indexOf(":");
  if (separator === -1) return null;
  const id = value.slice(separator + 1);
  switch (value.slice(0, separator)) {
    case "place": {
      const placeId = currentPlaceId(id);
      return placeId === null ? null : { kind: "place", id: placeId };
    }
    case "command":
      return Object.hasOwn(APP_COMMANDS, id) ? { kind: "command", id: id as AppCommandId } : null;
    case "demo": {
      const demo = SHOW_ME_DEMOS.find((known) => known === id);
      return demo === undefined ? null : { kind: "demo", id: demo };
    }
    default:
      return null;
  }
}

/** The target as it is written, by its current id. */
export const formatShowMeTarget = (target: ShowMeTarget): string => `${target.kind}:${target.id}`;
