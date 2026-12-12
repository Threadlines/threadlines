const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
export const NORMAL_RETRY_WINDOW_MS = 15 * MINUTE_MS;
export const SAVED_RETRY_WINDOW_MS = 24 * HOUR_MS;

/** Keep short outages responsive without polling sleeping computers all day. */
export function savedRetryDelayMs(elapsedMs: number, normalMs: number): number {
  if (elapsedMs >= HOUR_MS) return Math.max(normalMs, 30 * MINUTE_MS);
  if (elapsedMs >= NORMAL_RETRY_WINDOW_MS) return Math.max(normalMs, 5 * MINUTE_MS);
  return normalMs;
}
