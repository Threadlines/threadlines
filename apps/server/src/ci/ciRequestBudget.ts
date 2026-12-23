import * as Context from "effect/Context";
import * as Layer from "effect/Layer";

/**
 * GitHub allows an account 5,000 requests an hour, and `gh`, the agents and the
 * pull request pages draw on the same ones. This counts what CI has used in the
 * last hour, per host, and says how long answers should be kept so the page can
 * stay open all day without using up the rest.
 */
const HOUR_MS = 3_600_000;
const COOL_DOWN_MS = 5 * 60_000;
const STRETCH = [
  { above: 2_000, floorMs: 90_000 },
  { above: 1_000, floorMs: 30_000 },
];
/** Past this many only what the user opens is read: no alerts, and no steps in the lists. */
const HOLD_BACK_ABOVE = 2_500;

interface HostUse {
  /** When each request was made, oldest first. */
  requests: number[];
  coolingUntil: number;
}

export interface CiRequestBudget {
  readonly note: (host: string, now: number) => void;
  /** The host said no more for now: ask nothing for a few minutes. */
  readonly limited: (host: string, now: number) => void;
  readonly isCooling: (host: string, now: number) => boolean;
  /** `wantedMs`, or longer when a lot has been asked already. */
  readonly keepMs: (host: string, wantedMs: number, now: number) => number;
  /** The host is over budget or cooling down. */
  readonly isHoldingBack: (host: string, now: number) => boolean;
  readonly reset: () => void;
}

export function makeCiRequestBudget(): CiRequestBudget {
  const hosts = new Map<string, HostUse>();
  const useOf = (host: string): HostUse => {
    const existing = hosts.get(host);
    if (existing !== undefined) return existing;
    const created: HostUse = { requests: [], coolingUntil: 0 };
    hosts.set(host, created);
    return created;
  };
  const recent = (use: HostUse, now: number): number => {
    const from = use.requests.findIndex((at) => at > now - HOUR_MS);
    if (from !== 0) use.requests = from === -1 ? [] : use.requests.slice(from);
    return use.requests.length;
  };
  return {
    note: (host, now) => {
      useOf(host).requests.push(now);
    },
    limited: (host, now) => {
      useOf(host).coolingUntil = now + COOL_DOWN_MS;
    },
    isCooling: (host, now) => (hosts.get(host)?.coolingUntil ?? 0) > now,
    keepMs: (host, wantedMs, now) => {
      const used = recent(useOf(host), now);
      const floor = STRETCH.find((step) => used > step.above)?.floorMs ?? 0;
      return Math.max(wantedMs, floor);
    },
    isHoldingBack: (host, now) => {
      const use = hosts.get(host);
      return use !== undefined && (use.coolingUntil > now || recent(use, now) > HOLD_BACK_ABOVE);
    },
    reset: () => hosts.clear(),
  };
}

/** One count for the provider, which makes the requests, and the service, which spaces them. */
export class CiRequests extends Context.Service<CiRequests, CiRequestBudget>()(
  "threadlines/ci/CiRequests",
) {}

export const layer = Layer.sync(CiRequests, makeCiRequestBudget);
