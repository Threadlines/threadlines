/**
 * When a drive is low on space, and what each reading of it changes
 * (docs/design/storage-page.md, "Low disk warning"). Pure.
 */
import type { StorageDrive, StorageLowLevel } from "@threadlines/contracts";
import * as Schema from "effect/Schema";

/** The worst first. A drive is at a level below the smaller of the two. */
const LEVELS = [
  { level: "full", share: 0.01, bytes: 5_000_000_000 },
  { level: "low", share: 0.05, bytes: 25_000_000_000 },
] as const satisfies ReadonlyArray<{
  readonly level: StorageLowLevel;
  readonly share: number;
  readonly bytes: number;
}>;

/** A level can warn again once there was this many times its limit free. */
const ROOM_AGAIN = 1.5;

const limitOf = (rule: (typeof LEVELS)[number], totalBytes: number) =>
  Math.min(totalBytes * rule.share, rule.bytes);

export type Reading = Pick<StorageDrive, "id" | "totalBytes" | "freeBytes">;

export const lowLevelOf = (drive: Omit<Reading, "id">): StorageLowLevel | null =>
  LEVELS.find((rule) => drive.freeBytes < limitOf(rule, drive.totalBytes))?.level ?? null;

/** One drive that went below one level, kept until there is room again. */
export const LowSpaceAlarm = Schema.Struct({
  id: Schema.String,
  driveId: Schema.String,
  level: Schema.Literals(["low", "full"]),
  /** The user closed the notice, or opened the Storage page. */
  seen: Schema.Boolean,
  /** Phones that need not be asked again. */
  told: Schema.Array(Schema.String),
});
export type LowSpaceAlarm = typeof LowSpaceAlarm.Type;

/**
 * The alarms after a reading. Drives that were not read keep theirs. Returns
 * the same list when nothing changed.
 */
export function takeReadings(
  alarms: ReadonlyArray<LowSpaceAlarm>,
  readings: ReadonlyArray<Reading>,
  newId: () => string,
): ReadonlyArray<LowSpaceAlarm> {
  const drives = new Map(readings.map((drive) => [drive.id, drive]));
  const kept = alarms.filter((alarm) => {
    const drive = drives.get(alarm.driveId);
    const rule = LEVELS.find(({ level }) => level === alarm.level)!;
    return drive === undefined || drive.freeBytes < limitOf(rule, drive.totalBytes) * ROOM_AGAIN;
  });
  const added = readings.flatMap((drive) =>
    LEVELS.filter(
      (rule) =>
        drive.freeBytes < limitOf(rule, drive.totalBytes) &&
        !kept.some((alarm) => alarm.driveId === drive.id && alarm.level === rule.level),
    ).map(({ level }): LowSpaceAlarm => ({
      id: newId(),
      driveId: drive.id,
      level,
      seen: false,
      told: [],
    })),
  );
  return added.length === 0 && kept.length === alarms.length ? alarms : [...kept, ...added];
}

/** The alarm to show for each drive: the worst it is at now, unless that was seen. */
export function openAlarms(
  alarms: ReadonlyArray<LowSpaceAlarm>,
  readings: ReadonlyArray<Reading>,
): ReadonlyArray<LowSpaceAlarm> {
  return readings.flatMap((drive) => {
    const level = lowLevelOf(drive);
    const alarm = alarms.find((entry) => entry.driveId === drive.id && entry.level === level);
    return alarm === undefined || alarm.seen ? [] : [alarm];
  });
}

/**
 * Changes one alarm. What the user knows about a drive that is almost full
 * covers "low" too, or clearing a little would bring up a second warning.
 */
export function changeAlarm(
  alarms: ReadonlyArray<LowSpaceAlarm>,
  id: string,
  change: (alarm: LowSpaceAlarm) => LowSpaceAlarm,
): ReadonlyArray<LowSpaceAlarm> {
  const target = alarms.find((alarm) => alarm.id === id);
  if (target === undefined) return alarms;
  return alarms.map((alarm) =>
    alarm.id === id || (target.level === "full" && alarm.driveId === target.driveId)
      ? change(alarm)
      : alarm,
  );
}
