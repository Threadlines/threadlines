import { useSharedTimeTick } from "../../hooks/useSharedTimeTick";
import type { FleetConnectionProblem } from "./fleet.logic";

/** Only this label ticks. The rest of Fleet keeps its slower clock. */
export function ComputerRetry({ atMs, kind }: NonNullable<FleetConnectionProblem["retry"]>) {
  const nowMs = useSharedTimeTick(1_000);
  const seconds = Math.ceil((atMs - nowMs) / 1_000);
  const minutes = Math.floor(seconds / 60);
  const duration = minutes > 0 ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
  const action = kind === "relay" ? "Relay retry" : kind === "check" ? "Next check" : "Retry";
  return (
    <span className="whitespace-nowrap font-mono text-[11px] tabular-nums">
      {seconds > 0 ? `${action} in ${duration}` : kind === "check" ? "Checking..." : "Retrying..."}
    </span>
  );
}
