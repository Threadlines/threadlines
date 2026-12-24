/** What the desktop app and its script watcher tell each other, one JSON value per line. */
import * as Schema from "effect/Schema";

/** App to watcher: every script that should run now. Ids it no longer names are stopped. */
export type WantedScripts = ReadonlyArray<{ readonly id: string; readonly command: string }>;

/** Watcher to app: what became of one script. */
export const ScriptReportSchema = Schema.Union([
  Schema.Struct({ id: Schema.String, state: Schema.Literal("running"), pid: Schema.Number }),
  Schema.Struct({
    id: Schema.String,
    state: Schema.Literals(["finished", "failed"]),
    exitCode: Schema.NullOr(Schema.Number),
    output: Schema.String,
  }),
  // Nothing it started is left, so another program can get its process number.
  Schema.Struct({ id: Schema.String, state: Schema.Literal("gone") }),
]);
export type ScriptReport = typeof ScriptReportSchema.Type;
