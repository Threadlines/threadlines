import * as Schema from "effect/Schema";

/** Where "What's new" was opened from. */
export const WhatsNewOpenedFrom = Schema.Literals([
  "notice",
  "settings",
  "command_palette",
  "menu",
  "update_card",
]);
export type WhatsNewOpenedFrom = typeof WhatsNewOpenedFrom.Type;

/**
 * Anonymous "What's new" events a client sends to its server for analytics.
 * `target` is only shaped here; the server records it when it names a place,
 * command or demo the app has (`@threadlines/shared/showMe`).
 */
export const WhatsNewTelemetryEvent = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("notice_shown") }),
  Schema.Struct({ kind: Schema.Literal("opened"), from: WhatsNewOpenedFrom }),
  Schema.Struct({
    kind: Schema.Literal("show_me_clicked"),
    /** The stable release whose notes the feature is in. */
    version: Schema.String.check(Schema.isPattern(/^\d{1,2}\.\d{1,3}\.\d{1,3}$/)),
    target: Schema.String.check(Schema.isPattern(/^[a-z]{1,16}:[A-Za-z0-9.-]{1,80}$/)),
  }),
]);
export type WhatsNewTelemetryEvent = typeof WhatsNewTelemetryEvent.Type;
