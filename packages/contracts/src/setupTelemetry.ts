import * as Schema from "effect/Schema";

/**
 * What the start screen is showing: `agents` until one is ready, then `folder`
 * (projects and the first message). Versions with a three-step setup also sent
 * `connect`.
 */
const Step = Schema.Literals(["agents", "connect", "folder"]);

/** The suggested first messages, by name. */
const FirstChatSuggestion = Schema.Literals([
  "what_can_you_help_with",
  "suggest_coding_project",
  "explain_project",
  "review_recent_changes",
  "find_small_bug",
  "plan_new_project",
  "make_web_page",
]);
export type FirstChatSuggestion = typeof FirstChatSuggestion.Type;

/** The short list in a new install's sidebar, by name. */
const GettingStartedStep = Schema.Literals(["answer", "second_agent", "another_thread", "phone"]);
export type GettingStartedStep = typeof GettingStartedStep.Type;

export const SetupTelemetryEvent = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("step_shown"),
    step: Step,
    isFirstRun: Schema.Boolean,
    anyAgentFound: Schema.Boolean,
    anyAgentReady: Schema.Boolean,
    /** A turned-on agent had not been checked yet, so "found" and "ready" may still change. */
    agentsStillChecking: Schema.optionalKey(Schema.Boolean),
    /** There was a project to pick. Sent with `folder`. */
    anyProjectFound: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    kind: Schema.Literal("finished"),
    isFirstRun: Schema.Boolean,
    destination: Schema.Literals(["folder", "general_chat"]),
    /** An agent was ready from the start. */
    connectSkipped: Schema.Boolean,
    /** How the first message was written, or `none` for a chat opened without one. */
    firstMessage: Schema.optionalKey(Schema.Literals(["suggestion", "typed", "none"])),
    suggestion: Schema.optionalKey(FirstChatSuggestion),
    /** Where the project came from. Absent for General chat. */
    projectFrom: Schema.optionalKey(
      Schema.Literals(["launch_folder", "threadlines", "agent_history", "picked"]),
    ),
  }),
  Schema.Struct({ kind: Schema.Literal("dismissed"), step: Step }),
  // From setup to the first message: what happens in the first chat. Which
  // step, never the words.
  Schema.Struct({
    kind: Schema.Literal("first_chat_shown"),
    destination: Schema.Literals(["folder", "general_chat"]),
    agents: Schema.Literals(["ready", "checking", "none"]),
  }),
  Schema.Struct({ kind: Schema.Literal("first_chat_typing_started") }),
  Schema.Struct({
    kind: Schema.Literal("first_chat_suggestion_clicked"),
    suggestion: FirstChatSuggestion,
  }),
  Schema.Struct({
    kind: Schema.Literal("first_chat_message_held"),
    reason: Schema.Literals(["notInstalled", "notAuthenticated"]),
    otherAgentReady: Schema.Boolean,
  }),
  Schema.Struct({ kind: Schema.Literal("first_chat_message_failed") }),
  // After the first answer, on an install that is new. Which button, never the words.
  Schema.Struct({
    kind: Schema.Literal("next_steps_shown"),
    /** A suggested reply was there to click. */
    followUp: Schema.Boolean,
    /** What it offered about another agent: one was ready, one could be added, or nothing. */
    secondAgent: Schema.Literals(["ask", "add", "none"]),
  }),
  Schema.Struct({
    kind: Schema.Literal("next_steps_clicked"),
    action: Schema.Literals(["follow_up", "ask_agent", "add_agent", "close"]),
  }),
  Schema.Struct({
    kind: Schema.Literal("next_steps_list_step_done"),
    step: GettingStartedStep,
  }),
  Schema.Struct({ kind: Schema.Literal("next_steps_list_closed") }),
  // Home on a later day.
  Schema.Struct({ kind: Schema.Literal("pick_up_shown"), threads: Schema.Int }),
  Schema.Struct({
    kind: Schema.Literal("pick_up_clicked"),
    action: Schema.Literals([
      "reply",
      "review",
      "continue",
      "open",
      "what_changed",
      "set_up_schedule",
      "close_schedule",
    ]),
  }),
]);
export type SetupTelemetryEvent = typeof SetupTelemetryEvent.Type;
