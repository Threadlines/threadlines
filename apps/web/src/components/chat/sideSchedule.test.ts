import { SideTurnId } from "@threadlines/contracts";
import { it, expect } from "vite-plus/test";
import { emptySchedule, scheduleSideAnswers, type SideEvent } from "./sideSchedule";

const a: SideEvent = {
  id: SideTurnId.make("a"),
  live: false,
  ended: 2,
  held: false,
  streaming: false,
};
const b = { ...a, id: SideTurnId.make("b"), ended: 1 };
const c = { ...a, id: SideTurnId.make("c") };
function clock() {
  let state = emptySchedule;
  return (now: number, events: SideEvent[], options = { hidden: false, reduced: false }) => {
    const result = scheduleSideAnswers(state, events, now, options);
    state = result.schedule;
    return result;
  };
}
const live = [a, b, c].map((event) => ({ ...event, live: true }));
it("skips history, holds the result and staggers one group in finish and box order", () => {
  const run = clock();
  expect(run(0, [a]).schedule.seats.size).toBe(0);
  run(1, live);
  expect(run(100, [a, b, c]).schedule.wake).toBe(800);
  expect(run(799, [a, b, c]).departures).toEqual([]);
  expect(run(800, [a, b, c]).departures.map((d) => [d.id, d.delay])).toEqual([
    ["b", 0],
    ["a", 110],
    ["c", 220],
  ]);
  expect(run(810, [a, b, c]).departures).toEqual([]);
});
it("groups replies released by the caller and waits another 80ms after the last landing", () => {
  const run = clock();
  run(0, live);
  const waiting = [a, b].map((e) => ({ ...e, streaming: true }));
  run(10, [...waiting, live[2]!]);
  run(300, [...waiting, c]);
  expect(run(720, [...waiting, c]).departures).toEqual([]);
  expect(run(900, [a, b, c]).departures).toHaveLength(2);
  expect(run(1000, [a, b, c]).schedule.wake).toBe(1430);
  expect(run(1430, [a, b, c]).departures[0]?.id).toBe(c.id);
});
it("caps caller wait and retains a held seat until released", () => {
  const run = clock();
  run(0, live);
  const held = { ...a, held: true, streaming: true };
  expect(run(1, [held]).schedule.wake).toBe(3701);
  expect(run(3701, [held]).departures[0]?.mode).toBe("retain");
  expect(run(3800, [held]).departures).toEqual([]);
  expect(run(3900, [a]).schedule.wake).toBe(4080);
  expect(run(4080, [a]).schedule.seats.size).toBe(0);
});
it("skips hidden completions and fades with reduced motion", () => {
  const run = clock();
  run(0, live);
  expect(run(1, [a, live[1]!], { hidden: true, reduced: false }).schedule.seats.size).toBe(1);
  run(2, [a, b]);
  expect(run(702, [a, b], { hidden: false, reduced: true }).departures).toEqual([
    { id: b.id, mode: "fade", delay: 0 },
  ]);
});
