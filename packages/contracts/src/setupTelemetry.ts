import * as Schema from "effect/Schema";

const Step = Schema.Literals(["agents", "connect", "folder"]);

export const SetupTelemetryEvent = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("step_shown"),
    step: Step,
    isFirstRun: Schema.Boolean,
    anyAgentFound: Schema.Boolean,
    anyAgentReady: Schema.Boolean,
  }),
  Schema.Struct({
    kind: Schema.Literal("finished"),
    isFirstRun: Schema.Boolean,
    destination: Schema.Literals(["folder", "general_chat"]),
    connectSkipped: Schema.Boolean,
  }),
  Schema.Struct({ kind: Schema.Literal("dismissed"), step: Step }),
]);
export type SetupTelemetryEvent = typeof SetupTelemetryEvent.Type;
