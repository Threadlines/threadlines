import { useEffect, useState } from "react";

/** How long a slow answer holds up the ones that are there. */
const HOLD_MS = 5_000;

/** One read, as far as it can be taken over later: its answer or its error. */
export interface CiReading<Answer> {
  readonly data: Answer | undefined;
  readonly error: unknown;
}

interface QueryState {
  readonly fetchStatus: string;
  readonly isFetchedAfterMount: boolean;
}

/** Its first answer since the page asked is still to come, whether or not an older one is known. */
export const isFirstReading = ({ fetchStatus, isFetchedAfterMount }: QueryState): boolean =>
  fetchStatus === "fetching" && !isFetchedAfterMount;

const isSame = (left: Readings, right: Readings) =>
  left.length === right.length &&
  left.every(
    (reading, index) =>
      reading.data === right[index]!.data && reading.error === right[index]!.error,
  );

type Readings = readonly CiReading<unknown>[];

/**
 * Several reads as one: `current` once all of them have answered, and until then
 * what they said the last time, so that rows don't move once for every answer
 * that comes in. Null when there is nothing whole to show yet.
 *
 * `key` names what is asked for. Something else has no last time, but may be
 * known in full from the cache.
 */
export function useTakenTogether<Current extends { readonly readings: Readings }>(input: {
  readonly key: string;
  readonly current: Current;
  readonly isReading: boolean;
}): { readonly taken: Current | null; readonly isHeld: boolean } {
  const { key, current, isReading } = input;
  const [lateKey, setLateKey] = useState<string | null>(null);
  useEffect(() => {
    if (!isReading) return;
    const timer = setTimeout(() => setLateKey(key), HOLD_MS);
    return () => {
      clearTimeout(timer);
      setLateKey(null);
    };
  }, [isReading, key]);
  const isHeld = isReading && lateKey !== key;

  const [last, setLast] = useState<{ readonly key: string; readonly value: Current } | null>(null);
  const isAnother = last?.key !== key;
  const isKnown =
    current.readings.length > 0 && current.readings.every((reading) => reading.data !== undefined);
  // What was shown once stays, whatever else turns out to be asked for.
  if (isHeld ? isAnother && isKnown : isAnother || !isSame(last.value.readings, current.readings)) {
    setLast({ key, value: current });
  }
  if (!isHeld) return { taken: current, isHeld };
  if (!isAnother) return { taken: last.value, isHeld };
  return { taken: isKnown ? current : null, isHeld };
}
