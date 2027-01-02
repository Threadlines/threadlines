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

/**
 * How the step after a computer connects ended. `closed_while_connecting`: before
 * the question could show. `closed`: the question was there and got no answer.
 * `closed_while_linking`: Link was pressed, and its result came after.
 * `too_old`: the other computer's version can't link. `not_asked`: there was
 * nothing to ask (already linked, or no second computer).
 */
const FleetLinkStepOutcome = Schema.Literals([
  "linked",
  "failed",
  "not_now",
  "closed",
  "closed_while_connecting",
  "closed_while_linking",
  "too_old",
  "not_asked",
]);
export type FleetLinkStepOutcome = typeof FleetLinkStepOutcome.Type;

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
  // Fleet with no other computer in it yet, and what it offers.
  Schema.Struct({
    kind: Schema.Literal("fleet_empty_shown"),
    /** A phone or tablet is already connected. */
    hasPhone: Schema.Boolean,
    /** This window may let a phone in, so connecting one was offered. */
    phoneOffered: Schema.Boolean,
  }),
  Schema.Struct({
    kind: Schema.Literal("fleet_empty_clicked"),
    action: Schema.Literals(["connect_phone", "connect_computer", "copy_download"]),
  }),
  // Once per computer connected: how the question to link it ended.
  Schema.Struct({ kind: Schema.Literal("fleet_link_step_ended"), outcome: FleetLinkStepOutcome }),
  Schema.Struct({
    kind: Schema.Literal("fleet_linked_clicked"),
    action: Schema.Literals(["move_threads", "new_thread", "add_project"]),
  }),
]);
export type SetupTelemetryEvent = typeof SetupTelemetryEvent.Type;
