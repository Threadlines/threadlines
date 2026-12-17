import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { writeFileStringAtomically } from "../../atomicWrite.ts";
import type { TranscriptFile } from "../../usage/usageTranscriptReader.ts";
import { totalTokens, type UsageRecord } from "../../usage/usageTranscripts.ts";
import { formatProviderTokenUsageDateKey } from "../providerTokenUsageHistory.ts";

// A resumed transcript can repeat messages from another file. Keep the token
// count per key so deleting or changing the earlier file promotes the next copy.
// No models, sessions, prices, timestamps or transcript bytes go on disk.
const Day = Schema.Struct({
  day: Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/u)),
  messages: Schema.Array(
    Schema.Tuple([Schema.String, Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))]),
  ),
  anonymous: Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
});
type Day = typeof Day.Type;

const Checkpoint = Schema.Struct({
  path: Schema.String,
  size: Schema.Int,
  ino: Schema.Finite,
  mtimeMs: Schema.Finite,
  ctimeMs: Schema.Finite,
  days: Schema.Array(Day),
});
const isCheckpoint = Schema.is(Checkpoint);

export interface ClaudeCachedFile extends TranscriptFile {
  readonly days: readonly Day[];
}

export function summarizeClaudeFile(records: readonly UsageRecord[]): readonly Day[] {
  const seen = new Set<string>();
  const days = new Map<
    string,
    { day: string; messages: (readonly [string, number])[]; anonymous: number | null }
  >();
  for (const record of records) {
    const key = record.dedupeKey;
    if (key !== null) {
      if (seen.has(key)) continue;
      seen.add(key);
    }
    const day = formatProviderTokenUsageDateKey(record.timestampMs);
    let bucket = days.get(day);
    if (!bucket) {
      bucket = { day, messages: [], anonymous: null };
      days.set(day, bucket);
    }
    const tokens = totalTokens(record.totals);
    if (key === null) bucket.anonymous = (bucket.anonymous ?? 0) + tokens;
    else bucket.messages.push([key, tokens]);
  }
  return [...days.values()];
}

export function aggregateClaudeDays(
  files: Iterable<ClaudeCachedFile>,
  sinceDay: string,
  untilDay: string,
) {
  const seen = new Set<string>();
  const totals = new Map<string, number>();
  for (const file of files) {
    for (const { day, messages, anonymous } of file.days) {
      let sum = anonymous;
      for (const [key, tokens] of messages) {
        if (seen.has(key)) continue;
        seen.add(key);
        sum = (sum ?? 0) + tokens;
      }
      // Match UsageAggregator: an out-of-window message still owns its key.
      if (sum !== null && day >= sinceDay && day <= untilDay) {
        totals.set(day, (totals.get(day) ?? 0) + sum);
      }
    }
  }
  return [...totals]
    .map(([startDate, tokens]) => ({ startDate, tokens }))
    .toSorted((left, right) => left.startDate.localeCompare(right.startDate));
}

export const makeClaudeTranscriptCache = Effect.fn("makeClaudeTranscriptCache")(function* (
  filePath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const load = fs.readFileString(filePath).pipe(
    Effect.map((raw) => {
      const entries: unknown = JSON.parse(raw);
      const cache = new Map<string, ClaudeCachedFile>();
      if (Array.isArray(entries)) {
        for (const entry of entries) {
          if (isCheckpoint(entry)) {
            const { path, size, ino, mtimeMs, ctimeMs, days } = entry;
            cache.set(path, { path, size, ino, mtimeMs, ctimeMs, days });
          }
        }
      }
      return cache;
    }),
    Effect.catchCause(() => Effect.succeed(new Map<string, ClaudeCachedFile>())),
  );
  const save = (entries: Iterable<ClaudeCachedFile>) =>
    Effect.suspend(() =>
      writeFileStringAtomically({
        filePath,
        mode: 0o600,
        contents: JSON.stringify([...entries]),
      }),
    ).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.catchCause(() => Effect.void),
    );
  return { load, save };
});
