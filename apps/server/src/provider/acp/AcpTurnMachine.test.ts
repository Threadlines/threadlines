/**
 * Named race and invariant tests for AcpTurnMachine.
 */
import { describe, expect, it } from "vite-plus/test";

import {
  type AcpPromptOutcomeRead,
  type AcpTurnCommand,
  type AcpTurnEvent,
  type AcpTurnMachineState,
  type AcpTurnTimer,
  initialTurnMachineState,
  stepTurnMachine,
} from "./AcpTurnMachine.ts";

type Answer = "answer";
type State = AcpTurnMachineState<Answer>;
type Event = AcpTurnEvent<Answer>;
type Command = AcpTurnCommand<Answer>;

const outcome = (
  state: AcpPromptOutcomeRead<Answer>["state"],
  sessionLost = false,
): AcpPromptOutcomeRead<Answer> => ({ state, answer: "answer", sessionLost });

/** Runs events from a fresh machine, returning every command in order and the last state. */
function run(events: ReadonlyArray<Event>): { state: State; commands: Array<Command> } {
  let state = initialTurnMachineState<Answer>();
  const commands: Array<Command> = [];
  for (const event of events) {
    const step = stepTurnMachine(state, event);
    state = step.state;
    commands.push(...step.commands);
  }
  return { state, commands };
}

const fire = (state: State, timer: AcpTurnTimer): Event => {
  const armed = state.timers.find(([name]) => name === timer);
  if (armed === undefined) throw new Error(`${timer} is not armed`);
  return { type: "timerFired", timer, generation: armed[1] };
};

const ends = (commands: ReadonlyArray<Command>) =>
  commands.flatMap((command) => (command.type === "endTurn" ? [command] : []));

describe("AcpTurnMachine, the reviewed races", () => {
  it("Stop as the prompt turns into a hold ends the turn, never holds it (finding 1)", () => {
    const { state, commands } = run([
      { type: "send", sendId: "s1", turnId: "u1" },
      { type: "promptDispatched", prompt: 1 },
      { type: "workStarted", id: "w1", kind: "timer" },
      { type: "stopRequested" },
      { type: "promptAnswered", prompt: 1 },
      { type: "outcomeRead", prompt: 1, outcome: outcome("completed") },
    ]);
    expect(ends(commands)).toHaveLength(1);
    expect(state.turn).toBeUndefined();
    // The deadline was armed once, at Stop, and stayed armed until the turn ended.
    const deadline = commands.filter(
      (command) =>
        (command.type === "armTimer" || command.type === "disarmTimer") &&
        command.timer === "cancelDeadline",
    );
    expect(deadline.map((command) => command.type)).toEqual(["armTimer", "disarmTimer"]);
    expect(commands.findIndex((command) => command.type === "disarmTimer")).toBeGreaterThan(
      commands.findIndex((command) => command.type === "endTurn"),
    );
  });

  it("Stop before the prompt went out cancels again when it does, and the deadline backs it (finding 2)", () => {
    const stopped = run([{ type: "send", sendId: "s1", turnId: "u1" }, { type: "stopRequested" }]);
    expect(stopped.commands.filter((command) => command.type === "sendCancel")).toHaveLength(1);
    const dispatched = stepTurnMachine(stopped.state, { type: "promptDispatched", prompt: 1 });
    expect(dispatched.commands).toContainEqual({ type: "sendCancel" });
    // The prompt hangs: the deadline recycles the agent and ends the turn.
    const deadline = stepTurnMachine(dispatched.state, fire(dispatched.state, "cancelDeadline"));
    expect(deadline.commands).toContainEqual({ type: "recycleAgent" });
    expect(ends(deadline.commands)).toEqual([
      { type: "endTurn", turnId: "u1", end: { kind: "stopped" } },
    ]);
  });

  it("a report that lands while the answer is read counts, and nothing holds the turn (finding 3)", () => {
    const { state, commands } = run([
      { type: "send", sendId: "s1", turnId: "u1" },
      { type: "promptDispatched", prompt: 1 },
      { type: "subagentsLaunched", id: "l1", count: 1 },
      { type: "promptAnswered", prompt: 1 },
      { type: "agentOutput", newTurnId: "a1" },
      { type: "replyEnded" },
      { type: "outcomeRead", prompt: 1, outcome: outcome("completed") },
    ]);
    expect(state.subagents).toBe(0);
    expect(ends(commands).map((end) => end.turnId)).toEqual(["u1"]);
  });

  it("a batched launch counts each subagent, and each finished command owes its own wake (finding 5)", () => {
    const launched = run([
      { type: "send", sendId: "s1", turnId: "u1" },
      { type: "subagentsLaunched", id: "l1", count: 2 },
      { type: "workStarted", id: "c1", kind: "command" },
      { type: "workStarted", id: "c2", kind: "command" },
      { type: "promptAnswered", prompt: 1 },
      { type: "outcomeRead", prompt: 1, outcome: outcome("completed") },
      { type: "workEnded", id: "c1" },
      { type: "workEnded", id: "c2" },
    ]);
    expect(launched.state.wakesOwed).toBe(2);
    let state = launched.state;
    // Two wakes, then two reports: the turn holds through all four replies.
    for (let reply = 0; reply < 4; reply += 1) {
      expect(state.turn?.phase.tag).toBe("waiting");
      state = stepTurnMachine(state, { type: "agentOutput", newTurnId: "a1" }).state;
      state = stepTurnMachine(state, { type: "replyEnded" }).state;
    }
    expect(state.subagents).toBe(0);
    expect(state.wakesOwed).toBe(0);
    const settled = stepTurnMachine(state, fire(state, "settle"));
    expect(settled.commands).toContainEqual({ type: "readOutcome", prompt: 1 });
    const rechecked = stepTurnMachine(settled.state, {
      type: "outcomeRead",
      prompt: 1,
      outcome: outcome("completed"),
    });
    expect(ends(rechecked.commands).map((end) => end.turnId)).toEqual(["u1"]);
  });

  /** A turn holding two subagents, its answer read. */
  const holdingTwo: ReadonlyArray<Event> = [
    { type: "send", sendId: "s1", turnId: "u1" },
    { type: "subagentsLaunched", id: "l1", count: 2 },
    { type: "promptAnswered", prompt: 1 },
    { type: "outcomeRead", prompt: 1, outcome: outcome("completed") },
  ];

  /** The records' answer to the newest reading. */
  const records = (state: State, launches: ReadonlyArray<readonly [string, number]>): Event => ({
    type: "childrenAtWork",
    generation: state.childRead.generation,
    launches,
  });

  it("several reports in one reply end the hold once the records say so (child records)", () => {
    const { state, commands } = run([
      ...holdingTwo,
      { type: "agentOutput", newTurnId: "a1" },
      { type: "replyEnded" },
    ]);
    // One reply: the protocol count alone would still hold one subagent.
    expect(state.subagents).toBe(1);
    expect(commands).toContainEqual({
      type: "readChildren",
      generation: state.childRead.generation,
      launches: [["l1", 2]],
    });
    const read = stepTurnMachine(state, records(state, [["l1", 0]]));
    expect(read.state.timers.map(([timer]) => timer)).toEqual(["settle"]);
  });

  it("a killed child stops holding the turn (child records)", () => {
    // The records list one child reported, one killed: none running.
    const held = run(holdingTwo).state;
    const { state } = run([...holdingTwo, records(held, [["l1", 0]])]);
    expect(state.timers.map(([timer]) => timer)).toEqual(["settle"]);
  });

  it("with no records, or a reading that misses a launch, the protocol count stands (child records)", () => {
    const held = run(holdingTwo).state;
    const missed = run([...holdingTwo, records(held, [])]);
    expect(missed.state.children).toBeUndefined();
    expect(missed.state.timers.map(([timer]) => timer)).toEqual(["silent"]);
    // Each report frees one subagent.
    let state = missed.state;
    for (let report = 0; report < 2; report += 1) {
      state = stepTurnMachine(state, { type: "agentOutput", newTurnId: "a1" }).state;
      state = stepTurnMachine(state, { type: "replyEnded" }).state;
    }
    expect(state.timers.map(([timer]) => timer)).toEqual(["settle"]);
  });

  it("records of an earlier launch don't cover a new one (finding 4)", () => {
    // After a resume the records cover the whole conversation; the machine
    // knows only this session's launch, whose record isn't written yet.
    const held = run([
      { type: "send", sendId: "s1", turnId: "u1" },
      { type: "subagentsLaunched", id: "l-new", count: 1 },
      { type: "promptAnswered", prompt: 1 },
      { type: "outcomeRead", prompt: 1, outcome: outcome("completed") },
    ]).state;
    // An old child, reported long ago, is no launch of this machine's.
    const read = stepTurnMachine(held, records(held, [["l-old", 0]]));
    expect(read.state.children).toBeUndefined();
    expect(read.state.turn?.phase.tag).toBe("waiting");
    expect(read.state.timers.map(([timer]) => timer)).toEqual(["silent"]);
  });

  it("an older reading of the records that lands last is dropped (finding 4)", () => {
    const { state } = run([
      ...holdingTwo,
      { type: "agentOutput", newTurnId: "a1" },
      { type: "replyEnded" },
    ]);
    const newest = state.childRead.generation;
    expect(newest).toBeGreaterThan(1);
    // The newer reading says one is still at work; the older, slower one says none.
    const current = stepTurnMachine(state, records(state, [["l1", 1]])).state;
    const stale = stepTurnMachine(current, {
      type: "childrenAtWork",
      generation: newest - 1,
      launches: [["l1", 0]],
    });
    expect(stale.state).toEqual(current);
    expect(stale.state.turn?.phase.tag).toBe("waiting");
  });

  it("Stop on held work ends the turn at once and keeps the work until it ends (finding 3)", () => {
    const held = run([
      { type: "send", sendId: "s1", turnId: "u1" },
      { type: "workStarted", id: "c1", kind: "command" },
      { type: "promptAnswered", prompt: 1 },
      { type: "outcomeRead", prompt: 1, outcome: outcome("completed") },
    ]).state;
    const stopped = stepTurnMachine(held, { type: "stopRequested" });
    expect(ends(stopped.commands)).toEqual([
      { type: "endTurn", turnId: "u1", end: { kind: "stopped" } },
    ]);
    expect(stopped.state.stopping).toEqual({ commands: ["c1"], launches: [] });
    expect(stopped.state.timers.map(([timer]) => timer)).toContain("cancelDeadline");
    // A message sent meanwhile waits for the stop.
    const sent = stepTurnMachine(stopped.state, { type: "send", sendId: "s2", turnId: "u2" });
    expect(sent.commands.map((command) => command.type)).not.toContain("startTurn");
    // The agent shows the command ended: the stop is over and the message goes.
    const ended = stepTurnMachine(sent.state, { type: "workEnded", id: "c1" });
    expect(ended.state.stopping).toBeUndefined();
    expect(ended.state.wakesOwed).toBe(0);
    expect(ended.commands).toContainEqual({ type: "startTurn", turnId: "u2", sendId: "s2" });
    expect(ended.commands).toContainEqual({ type: "disarmTimer", timer: "cancelDeadline" });
  });

  it("a cancel the agent ignores recycles it at the deadline, the turn's end first (findings 1 and 3)", () => {
    const stopping = run([
      { type: "send", sendId: "s1", turnId: "u1" },
      { type: "workStarted", id: "c1", kind: "command" },
      { type: "promptAnswered", prompt: 1 },
      { type: "outcomeRead", prompt: 1, outcome: outcome("completed") },
      { type: "stopRequested" },
      { type: "send", sendId: "s2", turnId: "u2" },
    ]).state;
    const deadline = stepTurnMachine(stopping, fire(stopping, "cancelDeadline"));
    expect(deadline.commands.map((command) => command.type)).toEqual(
      expect.arrayContaining(["rejectSend", "recycleAgent"]),
    );
    expect(deadline.commands.findLast((command) => command.type !== "disarmTimer")).toEqual({
      type: "recycleAgent",
    });
    expect(deadline.state.ended).toBe(true);
    // Stop during a prompt: the turn's end goes out before the recycle.
    const prompting = run([
      { type: "send", sendId: "s1", turnId: "u1" },
      { type: "stopRequested" },
    ]);
    const types = stepTurnMachine(
      prompting.state,
      fire(prompting.state, "cancelDeadline"),
    ).commands.map((command) => command.type);
    expect(types.indexOf("endTurn")).toBeLessThan(types.indexOf("recycleAgent"));
  });

  it("a stop waiting on a subagent ends once the records show it stopped", () => {
    const held = run([
      { type: "send", sendId: "s1", turnId: "u1" },
      { type: "subagentsLaunched", id: "l1", count: 1 },
      { type: "promptAnswered", prompt: 1 },
      { type: "outcomeRead", prompt: 1, outcome: outcome("completed") },
    ]).state;
    const stopped = stepTurnMachine(held, { type: "stopRequested" });
    expect(stopped.state.stopping).toEqual({ commands: [], launches: [["l1", 1]] });
    expect(stopped.commands.map((command) => command.type)).toContain("readChildren");
    // Still at work at first; the next check finds it killed.
    const working = stepTurnMachine(stopped.state, records(stopped.state, [["l1", 1]])).state;
    expect(working.stopping).toBeDefined();
    const check = stepTurnMachine(working, fire(working, "stopCheck"));
    const killed = stepTurnMachine(check.state, records(check.state, [["l1", 0]]));
    expect(killed.state.stopping).toBeUndefined();
    expect(killed.state.timers.map(([timer]) => timer)).toEqual(["noticeExpiry"]);
  });

  it("a call taken for a command and then shown to be an MCP call holds nothing", () => {
    const { state } = run([
      { type: "send", sendId: "s1", turnId: "u1" },
      { type: "workStarted", id: "c1", kind: "command" },
      { type: "workDropped", id: "c1" },
      { type: "promptAnswered", prompt: 1 },
      { type: "outcomeRead", prompt: 1, outcome: outcome("completed") },
    ]);
    expect(state.turn).toBeUndefined();
  });

  it("a cancel's notice that never comes is no longer expected after a while", () => {
    const { state } = run([
      { type: "send", sendId: "s1", turnId: "u1" },
      { type: "stopRequested" },
      { type: "promptAnswered", prompt: 1 },
      { type: "outcomeRead", prompt: 1, outcome: outcome("cancelled") },
    ]);
    expect(state.noticesExpected).toBe(1);
    const expired = stepTurnMachine(state, fire(state, "noticeExpiry")).state;
    expect(expired.noticesExpected).toBe(0);
    // A later reply in those words is output, opening a turn.
    const late = stepTurnMachine(expired, { type: "cancellationNotice", newTurnId: "a1" });
    expect(late.commands.map((command) => command.type)).toContain("startTurn");
  });

  it("a revert's Stop with no turn cancels the work still running", () => {
    // A command still running after its turn ended (a message ended the hold).
    const { state } = run([{ type: "workStarted", id: "c1", kind: "command" }]);
    expect(state.turn).toBeUndefined();
    const stopped = stepTurnMachine(state, { type: "stopRequested" });
    expect(stopped.commands).toContainEqual({ type: "sendCancel" });
    expect(stopped.state.running).toEqual([]);
    expect(stopped.state.stopping).toEqual({ commands: ["c1"], launches: [] });
  });

  it("stopping the session during a hold ends the held turn (finding 6)", () => {
    const held = run([
      { type: "send", sendId: "s1", turnId: "u1" },
      { type: "workStarted", id: "c1", kind: "command" },
      { type: "promptAnswered", prompt: 1 },
      { type: "outcomeRead", prompt: 1, outcome: outcome("completed") },
    ]);
    expect(held.state.turn?.phase.tag).toBe("waiting");
    const stopping = stepTurnMachine(held.state, { type: "sessionStopping" });
    expect(ends(stopping.commands)).toEqual([
      { type: "endTurn", turnId: "u1", end: { kind: "aborted" } },
    ]);
  });

  it("a cancellation notice after a quick follow-up is dropped, not shown (finding 8)", () => {
    const { state, commands } = run([
      { type: "send", sendId: "s1", turnId: "u1" },
      { type: "promptDispatched", prompt: 1 },
      { type: "stopRequested" },
      { type: "promptAnswered", prompt: 1 },
      { type: "outcomeRead", prompt: 1, outcome: outcome("cancelled") },
      { type: "send", sendId: "s2", turnId: "u2" },
      { type: "promptDispatched", prompt: 2 },
      { type: "promptAnswered", prompt: 2 },
      { type: "outcomeRead", prompt: 2, outcome: outcome("completed") },
      { type: "cancellationNotice", newTurnId: "a1" },
    ]);
    expect(commands.slice(-3)).toContainEqual({ type: "dropNotice" });
    expect(commands.filter((command) => command.type === "startTurn")).toHaveLength(2);
    expect(state.turn).toBeUndefined();
  });

  it("a steer while the answer is read takes the turn on; the stale outcome is ignored", () => {
    const { state, commands } = run([
      { type: "send", sendId: "s1", turnId: "u1" },
      { type: "promptAnswered", prompt: 1 },
      { type: "steer", steerId: "t1", expectedTurnId: "u1" },
      { type: "outcomeRead", prompt: 1, outcome: outcome("completed") },
    ]);
    expect(ends(commands)).toEqual([]);
    expect(state.turn?.newest).toBe(2);
    expect(state.turn?.phase.tag).toBe("prompting");
  });

  it("re-checks the outcome before settling when the agent spoke after its prompt answered", () => {
    const held = run([
      { type: "send", sendId: "s1", turnId: "u1" },
      { type: "workStarted", id: "c1", kind: "command" },
      { type: "promptAnswered", prompt: 1 },
      { type: "outcomeRead", prompt: 1, outcome: outcome("completed") },
      { type: "workEnded", id: "c1" },
      { type: "agentOutput", newTurnId: "a1" },
      { type: "replyEnded" },
    ]).state;
    const settling = stepTurnMachine(held, fire(held, "settle"));
    expect(settling.commands).toContainEqual({ type: "readOutcome", prompt: 1 });
    expect(ends(settling.commands)).toEqual([]);
    const failed = stepTurnMachine(settling.state, {
      type: "outcomeRead",
      prompt: 1,
      outcome: outcome("failed", true),
    });
    expect(ends(failed.commands)).toEqual([
      {
        type: "endTurn",
        turnId: "u1",
        end: { kind: "answered", outcome: outcome("failed", true) },
      },
    ]);
    expect(failed.commands).toContainEqual({ type: "markSessionLost" });
    expect(failed.commands).toContainEqual({ type: "stopSession", reason: "sessionLost" });
  });
});
