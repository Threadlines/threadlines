import type { SideTurnId } from "@threadlines/contracts";

export const RISE_MS = 340;
export interface SideEvent {
  id: SideTurnId;
  live: boolean;
  ended: number;
  streaming: boolean;
  held: boolean;
}
interface Seat {
  phase: "live" | "beat" | "retained" | "closing";
  until: number;
}
export interface Departure {
  id: SideTurnId;
  delay: number;
  mode: "rise" | "fade" | "retain" | "close";
}
export interface SideSchedule {
  seats: ReadonlyMap<SideTurnId, Seat>;
  available: number;
  wake: number;
}
export const emptySchedule: SideSchedule = { seats: new Map(), available: 0, wake: Infinity };

// Only a live turn earns a seat. History arriving after mount is already in chat.
export function scheduleSideAnswers(
  previous: SideSchedule,
  events: readonly SideEvent[],
  now: number,
  options: { hidden: boolean; reduced: boolean },
) {
  const seats = new Map<SideTurnId, Seat>();
  const ready: SideEvent[] = [];
  const departures: Departure[] = [];
  let available = options.hidden ? 0 : previous.available;
  let wake = Infinity;
  for (const event of events) {
    const { id, live, held, streaming } = event;
    const old = previous.seats.get(id);
    if (live) {
      seats.set(id, { phase: "live", until: Infinity });
      continue;
    }
    if (!old || options.hidden) continue;
    if (old.phase === "retained" || old.phase === "closing") {
      if (held) seats.set(id, { phase: "retained", until: Infinity });
      else if (old.phase === "retained") {
        const until = now + (options.reduced ? 140 : 180);
        seats.set(id, { phase: "closing", until });
        departures.push({ id, mode: "close", delay: 0 });
        wake = Math.min(wake, until);
      } else if (now < old.until) {
        seats.set(id, old);
        wake = Math.min(wake, old.until);
      }
      continue;
    }
    const until = old.phase === "live" ? now + 700 : old.until;
    const due = Math.max(until + (streaming ? 3000 : 0), available);
    if (now >= due) ready.push(event);
    else {
      seats.set(id, { phase: "beat", until });
      wake = Math.min(wake, due);
    }
  }
  let stagger = 0;
  for (const event of ready.sort((a, b) => a.ended - b.ended)) {
    const { id, held } = event;
    if (held) seats.set(id, { phase: "retained", until: Infinity });
    const mode = held ? "retain" : options.reduced ? "fade" : "rise";
    departures.push({ id, mode, delay: mode === "rise" ? stagger : 0 });
    if (mode === "rise") {
      available = now + stagger + RISE_MS + 80;
      stagger += 110;
    }
  }
  return { schedule: { seats, wake, available }, departures };
}
