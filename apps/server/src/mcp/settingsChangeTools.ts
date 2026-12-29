/**
 * `settings_change`: an agent asks to change Threadlines settings for the user.
 * The call only puts a card in front
 * of the user; nothing changes until they accept it. Served on the room
 * endpoint wherever `app_guide` is, never to a side runtime.
 *
 * Agents without instructions (ACP) learn when to use it from the
 * description alone, so the description carries the rules.
 */
import { MAX_SETTINGS_CHANGES } from "@threadlines/shared/settingsEdits";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import { GUIDE_TOOL_NAME, SETTINGS_CHANGE_TOOL_NAME } from "./roomToolAccess.ts";
import { loadedOnDemand } from "./toolLoading.ts";

/** One setting on the card, as the user will see it. */
export const SettingsChangeShown = Schema.Struct({
  place: Schema.String,
  /** Where the setting is, as the screen shows it. */
  path: Schema.String,
  /** A markdown link to it, for your reply. */
  link: Schema.String,
  /** Its value now. Absent for settings each app keeps: the server can't see them. */
  from: Schema.optional(Schema.String),
  to: Schema.String,
  /** The thread's computer, the answering device or the library shared across computers. */
  lands: Schema.Literals(["computer", "device", "library"]),
});

export const SettingsChangeResult = Schema.Struct({
  outcome: Schema.Literals(["asked_user", "unchanged", "refused", "not_allowed"]),
  detail: Schema.String,
  changes: Schema.optional(Schema.Array(SettingsChangeShown)),
});
export type SettingsChangeResult = typeof SettingsChangeResult.Type;

/** Keep extra fields until the count check so a mixed action can't decode as a narrower one. */
function themeFields<const Fields extends Schema.Struct.Fields>(fields: Fields) {
  return Schema.StructWithRest(Schema.Struct(fields), [
    Schema.Record(Schema.String, Schema.String),
  ]).check(Schema.isMaxProperties(Object.keys(fields).length));
}

/** Agents supply names only. The server binds them to entries on this computer. */
export const SettingsChangeParameters = Schema.Struct({
  changes: Schema.Array(
    Schema.Struct({
      place: Schema.String.annotate({
        description: `Place id from ${GUIDE_TOOL_NAME} (e.g. "appearance.theme").`,
      }),
      value: Schema.Union([
        Schema.Boolean,
        Schema.String,
        Schema.Finite,
        themeFields({ light: Schema.String, dark: Schema.String }),
        themeFields({ deleteSavedTheme: Schema.String }),
      ]).annotate({
        description:
          "Boolean, choice, integer, or theme names. Use {light, dark} for appearance.systemThemes or {deleteSavedTheme} for appearance.themes. Send either object alone and wait for the answer before another card.",
      }),
    }),
  ).annotate({
    description: `1-${MAX_SETTINGS_CHANGES} unique settings on one card.`,
  }),
});
export type SettingsChangeParameters = typeof SettingsChangeParameters.Type;

export const SettingsChangeTool = loadedOnDemand(
  Tool.make(SETTINGS_CHANGE_TOOL_NAME, {
    description: `Propose Threadlines settings changes the user explicitly asked for (theme, streaming, default model, alerts, etc.). Shows an approval card; nothing changes until accepted (answer arrives next turn). Look up the place id and allowed values in ${GUIDE_TOOL_NAME} first; settings giving agents more reach are user-only (link them instead).`,
    parameters: SettingsChangeParameters,
    success: SettingsChangeResult,
  })
    // It only shows a card: the user makes the change, so providers that ask
    // before every non-read-only tool don't ask twice.
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, false)
    .annotate(Tool.Title, "Change Threadlines settings"),
);

export const SettingsChangeToolkit = Toolkit.make(SettingsChangeTool);
