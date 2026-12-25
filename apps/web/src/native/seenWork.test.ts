import { describe, expect, it } from "vitest";

import {
  type AlertSoundSnapshot,
  type AlertSoundThread,
  alertSoundChanges,
} from "../lib/alertSound";
import { withSeenWork } from "./NativeAlertsRuntime";

const thread = (
  phase: AlertSoundThread["phase"],
  turnId = "t1",
  snapshot = 1,
): AlertSoundThread => ({
  phase,
  turnId,
  filed: false,
  snapshot,
});

/** Feeds readings through the same steps as the runtime and collects the cues. */
function run(readings: ReadonlyArray<AlertSoundThread>) {
  const sawWorking = new Set<string>();
  let previous: AlertSoundSnapshot | null = null;
  const cues: string[] = [];
  for (const reading of readings) {
    const next: AlertSoundSnapshot = new Map([["a", reading]]);
    const found = withSeenWork(alertSoundChanges(previous, next), previous, next, sawWorking);
    for (const cue of found.values()) cues.push(cue.sound);
    previous = next;
  }
  return cues;
}

describe("withSeenWork", () => {
  it("alerts a finish that came after a quiet moment on the same turn", () => {
    // Seen on a phone: working, then quiet for a second, then finished.
    expect(
      run([thread("finished"), thread("working"), thread("quiet"), thread("finished")]),
    ).toEqual(["done"]);
  });

  it("alerts once for a plain finish", () => {
    expect(
      run([thread("finished"), thread("working"), thread("finished"), thread("finished")]),
    ).toEqual(["done"]);
  });

  it("alerts a finish after the computer sent a new snapshot", () => {
    expect(run([thread("working"), thread("finished", "t1", 2)])).toEqual(["done"]);
  });

  it("says nothing for threads only ever seen finished", () => {
    expect(run([thread("finished"), thread("quiet"), thread("finished")])).toEqual([]);
  });
});
