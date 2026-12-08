import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SqlClient from "effect/sql/SqlClient";

export class IssuesSeenStoreError extends Schema.TaggedError<IssuesSeenStoreError>()(
  "IssuesSeenStoreError",
  {
    operation: Schema.String,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `Issues seen store failed in ${this.operation}: ${this.detail}`;
  }
}
import type {
  IssueProviderKind,
  IssueSeenSnapshot,
  IssueSeenWatermarkEntry,
} from "@threadlines/contracts";
import { canonicalSourceControlHost } from "@threadlines/shared/sourceControl";

const MAX_STORED_CONTAINERS = 500;
const MAX_NUMBERS_PER_WATERMARK = 500;

export interface IssuesSeenUpdateRequest {
  readonly authEpoch: number;
  readonly upserts: ReadonlyArray<IssueSeenWatermarkEntry>;
  /**
   * Authoritative set of active local workspace container keys (`provider|host|container`)
   * computed on the server from `ProjectionSnapshotQuery`. When provided, stored rows
   * absent from this set are deleted atomically within the same update.
   */
  readonly authoritativeContainerKeys?: ReadonlySet<string> | null;
}

export interface IssuesSeenStoreShape {
  readonly snapshot: Effect.Effect<IssueSeenSnapshot>;
  readonly changes: Stream.Stream<IssueSeenSnapshot>;
  readonly update: (
    input: IssuesSeenUpdateRequest,
  ) => Effect.Effect<IssueSeenSnapshot, IssuesSeenStoreError>;
  /**
   * Atomically clears all stored watermarks, increments `authEpoch` and `version`,
   * and broadcasts the new empty snapshot so every connected device immediately
   * evicts stale account state and rejects queued pre-reset writes.
   */
  readonly clearAllAndBumpAuthEpoch: Effect.Effect<IssueSeenSnapshot, IssuesSeenStoreError>;
}

export class IssuesSeenStore extends Context.Service<IssuesSeenStore, IssuesSeenStoreShape>()(
  "threadlines/issue/IssuesSeenStore",
) {}

export function normalizeSeenHost(host: string): string {
  return canonicalSourceControlHost(host) ?? host.trim().toLowerCase();
}

export function issuesSeenContainerKey(input: {
  readonly provider: IssueProviderKind;
  readonly host: string;
  readonly container: string;
}): string {
  return `${input.provider}|${normalizeSeenHost(input.host)}|${input.container.trim().toLowerCase()}`;
}

export function compareSeenTimestamps(a: string, b: string): number {
  const left = a.trim();
  const right = b.trim();
  if (left === right) return 0;
  if (left.length === 0) return -1;
  if (right.length === 0) return 1;
  const leftMs = Date.parse(left);
  const rightMs = Date.parse(right);
  if (Number.isFinite(leftMs) && Number.isFinite(rightMs)) {
    return leftMs === rightMs ? 0 : leftMs > rightMs ? 1 : -1;
  }
  return left > right ? 1 : -1;
}

function normalizeNumbers(numbers: ReadonlyArray<number>): readonly number[] {
  const unique = new Set<number>();
  for (const n of numbers) {
    if (typeof n === "number" && Number.isSafeInteger(n) && n > 0) {
      unique.add(n);
    }
  }
  const sorted = [...unique].toSorted((a, b) => a - b);
  return sorted.length > MAX_NUMBERS_PER_WATERMARK
    ? sorted.slice(sorted.length - MAX_NUMBERS_PER_WATERMARK)
    : sorted;
}

function normalizeEntry(entry: IssueSeenWatermarkEntry): IssueSeenWatermarkEntry {
  return {
    provider: entry.provider,
    host: normalizeSeenHost(entry.host),
    container: entry.container.trim().toLowerCase(),
    at: entry.at.trim(),
    numbers: normalizeNumbers(entry.numbers),
  };
}

function entriesEqual(a: IssueSeenWatermarkEntry, b: IssueSeenWatermarkEntry): boolean {
  if (a.at !== b.at || a.numbers.length !== b.numbers.length) return false;
  for (let i = 0; i < a.numbers.length; i += 1) {
    if (a.numbers[i] !== b.numbers[i]) return false;
  }
  return true;
}

/**
 * Monotonic merge so concurrent updates from desktop and phone never regress
 * a watermark or drop equal-timestamp issue numbers.
 */
export function mergeSeenWatermarkEntry(
  existing: IssueSeenWatermarkEntry | undefined,
  incomingRaw: IssueSeenWatermarkEntry,
): IssueSeenWatermarkEntry {
  const incoming = normalizeEntry(incomingRaw);
  if (!existing) {
    return incoming;
  }
  const cmp = compareSeenTimestamps(incoming.at, existing.at);
  if (cmp > 0) {
    return incoming;
  }
  if (cmp < 0) {
    return existing;
  }
  return {
    provider: existing.provider,
    host: existing.host,
    container: existing.container,
    at: existing.at,
    numbers: normalizeNumbers([...existing.numbers, ...incoming.numbers]),
  };
}

function parseNumbersJson(raw: string): readonly number[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return normalizeNumbers(parsed.filter((item): item is number => typeof item === "number"));
  } catch {
    return [];
  }
}

function sortWatermarks(
  map: ReadonlyMap<string, IssueSeenWatermarkEntry>,
): ReadonlyArray<IssueSeenWatermarkEntry> {
  return [...map.entries()]
    .toSorted(([left], [right]) => left.localeCompare(right))
    .map(([, entry]) => entry);
}

function enforceWatermarkCap(map: Map<string, IssueSeenWatermarkEntry>): void {
  if (map.size <= MAX_STORED_CONTAINERS) return;
  const byOldest = [...map.entries()].toSorted(([, a], [, b]) => compareSeenTimestamps(a.at, b.at));
  const removeCount = map.size - MAX_STORED_CONTAINERS;
  for (let i = 0; i < removeCount; i += 1) {
    const entry = byOldest[i];
    if (entry) map.delete(entry[0]);
  }
}

/** In-memory store for isolated unit tests that do not mount SQLite. */
export const makeMemoryIssuesSeenStore = (): Effect.Effect<IssuesSeenStoreShape> =>
  Effect.gen(function* () {
    const lock = yield* Semaphore.make(1);
    const byKey = new Map<string, IssueSeenWatermarkEntry>();
    let authEpoch = 0;
    let version = 0;

    const currentSnapshot = (): IssueSeenSnapshot => ({
      version,
      authEpoch,
      watermarks: sortWatermarks(byKey),
    });

    const snapshotRef = yield* SubscriptionRef.make<IssueSeenSnapshot>(currentSnapshot());

    const update: IssuesSeenStoreShape["update"] = (input) =>
      lock.withPermits(1)(
        Effect.gen(function* () {
          if (input.authEpoch !== authEpoch) {
            return yield* SubscriptionRef.get(snapshotRef);
          }

          let changed = false;
          if (input.authoritativeContainerKeys != null) {
            for (const key of [...byKey.keys()]) {
              if (!input.authoritativeContainerKeys.has(key)) {
                byKey.delete(key);
                changed = true;
              }
            }
          }

          for (const raw of input.upserts) {
            const normalized = normalizeEntry(raw);
            const key = issuesSeenContainerKey(normalized);
            if (
              input.authoritativeContainerKeys != null &&
              !input.authoritativeContainerKeys.has(key)
            ) {
              continue;
            }
            const existing = byKey.get(key);
            const merged = mergeSeenWatermarkEntry(existing, normalized);
            if (!existing || !entriesEqual(existing, merged)) {
              byKey.set(key, merged);
              changed = true;
            }
          }

          if (changed) {
            enforceWatermarkCap(byKey);
            version += 1;
            const next = currentSnapshot();
            yield* SubscriptionRef.set(snapshotRef, next);
            return next;
          }
          return yield* SubscriptionRef.get(snapshotRef);
        }),
      );

    const clearAllAndBumpAuthEpoch: IssuesSeenStoreShape["clearAllAndBumpAuthEpoch"] =
      lock.withPermits(1)(
        Effect.gen(function* () {
          byKey.clear();
          authEpoch += 1;
          version += 1;
          const next = currentSnapshot();
          yield* SubscriptionRef.set(snapshotRef, next);
          return next;
        }),
      );

    return IssuesSeenStore.of({
      snapshot: SubscriptionRef.get(snapshotRef),
      changes: SubscriptionRef.changes(snapshotRef),
      update,
      clearAllAndBumpAuthEpoch,
    });
  });

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const lock = yield* Semaphore.make(1);

  const loadFromDb = Effect.gen(function* () {
    const metaRows = yield* sql<{
      readonly auth_epoch: number;
      readonly version: number;
    }>`
      SELECT auth_epoch, version
      FROM issues_seen_meta
      WHERE id = 1
    `.pipe(Effect.catch(() => Effect.succeed([])));

    const rows = yield* sql<{
      readonly provider: string;
      readonly host: string;
      readonly container: string;
      readonly seen_at: string;
      readonly seen_numbers_json: string;
    }>`
      SELECT provider, host, container, seen_at, seen_numbers_json
      FROM issues_seen_watermarks
    `.pipe(Effect.catch(() => Effect.succeed([])));

    const map = new Map<string, IssueSeenWatermarkEntry>();
    for (const row of rows) {
      const entry = normalizeEntry({
        provider: row.provider as IssueProviderKind,
        host: row.host,
        container: row.container,
        at: row.seen_at,
        numbers: parseNumbersJson(row.seen_numbers_json),
      });
      map.set(issuesSeenContainerKey(entry), entry);
    }

    const meta = metaRows[0];
    return {
      authEpoch: Math.max(0, meta?.auth_epoch ?? 0),
      version: Math.max(0, meta?.version ?? 0),
      byKey: map,
    };
  });

  const initial = yield* loadFromDb;
  let byKey = initial.byKey;
  let authEpoch = initial.authEpoch;
  let version = initial.version;

  const currentSnapshot = (): IssueSeenSnapshot => ({
    version,
    authEpoch,
    watermarks: sortWatermarks(byKey),
  });

  const snapshotRef = yield* SubscriptionRef.make<IssueSeenSnapshot>(currentSnapshot());

  const persistSnapshot = (
    operation: string,
    deletedEntries: ReadonlyArray<IssueSeenWatermarkEntry>,
    upsertedEntries: ReadonlyArray<IssueSeenWatermarkEntry>,
    nextAuthEpoch: number,
    nextVersion: number,
  ) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const nowIso = new Date().toISOString();
          for (const entry of deletedEntries) {
            yield* sql`
              DELETE FROM issues_seen_watermarks
              WHERE provider = ${entry.provider}
                AND host = ${entry.host}
                AND container = ${entry.container}
            `;
          }
          for (const entry of upsertedEntries) {
            yield* sql`
              INSERT INTO issues_seen_watermarks (
                provider,
                host,
                container,
                seen_at,
                seen_numbers_json,
                updated_at
              )
              VALUES (
                ${entry.provider},
                ${entry.host},
                ${entry.container},
                ${entry.at},
                ${JSON.stringify(entry.numbers)},
                ${nowIso}
              )
              ON CONFLICT (provider, host, container)
              DO UPDATE SET
                seen_at = excluded.seen_at,
                seen_numbers_json = excluded.seen_numbers_json,
                updated_at = excluded.updated_at
            `;
          }
          yield* sql`
            INSERT INTO issues_seen_meta (id, auth_epoch, version)
            VALUES (1, ${nextAuthEpoch}, ${nextVersion})
            ON CONFLICT (id)
            DO UPDATE SET
              auth_epoch = excluded.auth_epoch,
              version = excluded.version
          `;
        }),
      )
      .pipe(
        Effect.mapError(
          (cause) =>
            new IssuesSeenStoreError({
              operation,
              detail: cause instanceof Error ? cause.message : String(cause),
            }),
        ),
      );

  const update: IssuesSeenStoreShape["update"] = (input) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        if (input.authEpoch !== authEpoch) {
          return yield* SubscriptionRef.get(snapshotRef);
        }

        const nextByKey = new Map(byKey);
        const deleted: IssueSeenWatermarkEntry[] = [];
        const upserted: IssueSeenWatermarkEntry[] = [];

        if (input.authoritativeContainerKeys != null) {
          for (const [key, existing] of [...nextByKey.entries()]) {
            if (!input.authoritativeContainerKeys.has(key)) {
              nextByKey.delete(key);
              deleted.push(existing);
            }
          }
        }

        for (const raw of input.upserts) {
          const normalized = normalizeEntry(raw);
          const key = issuesSeenContainerKey(normalized);
          if (
            input.authoritativeContainerKeys != null &&
            !input.authoritativeContainerKeys.has(key)
          ) {
            continue;
          }
          const existing = nextByKey.get(key);
          const merged = mergeSeenWatermarkEntry(existing, normalized);
          if (!existing || !entriesEqual(existing, merged)) {
            nextByKey.set(key, merged);
            upserted.push(merged);
          }
        }

        if (deleted.length === 0 && upserted.length === 0) {
          return yield* SubscriptionRef.get(snapshotRef);
        }

        if (nextByKey.size > MAX_STORED_CONTAINERS) {
          const beforeKeys = new Set(nextByKey.keys());
          const snapshotBeforeCap = new Map(nextByKey);
          enforceWatermarkCap(nextByKey);
          for (const key of beforeKeys) {
            if (!nextByKey.has(key)) {
              const evicted = snapshotBeforeCap.get(key);
              if (evicted) deleted.push(evicted);
            }
          }
        }

        const nextVersion = version + 1;
        const survivingUpserts = upserted.filter((entry) =>
          nextByKey.has(issuesSeenContainerKey(entry)),
        );
        // Persist first; only advance memory and broadcast after SQLite commits.
        yield* persistSnapshot("update", deleted, survivingUpserts, authEpoch, nextVersion);
        byKey = nextByKey;
        version = nextVersion;
        const next = currentSnapshot();
        yield* SubscriptionRef.set(snapshotRef, next);
        return next;
      }),
    );

  const clearAllAndBumpAuthEpoch: IssuesSeenStoreShape["clearAllAndBumpAuthEpoch"] =
    lock.withPermits(1)(
      Effect.gen(function* () {
        const nextAuthEpoch = authEpoch + 1;
        const nextVersion = version + 1;
        // Persist reset before mutating memory or publishing the new authEpoch.
        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* sql`DELETE FROM issues_seen_watermarks`;
              yield* sql`
                INSERT INTO issues_seen_meta (id, auth_epoch, version)
                VALUES (1, ${nextAuthEpoch}, ${nextVersion})
                ON CONFLICT (id)
                DO UPDATE SET
                  auth_epoch = excluded.auth_epoch,
                  version = excluded.version
              `;
            }),
          )
          .pipe(
            Effect.mapError(
              (cause) =>
                new IssuesSeenStoreError({
                  operation: "clearAllAndBumpAuthEpoch",
                  detail: cause instanceof Error ? cause.message : String(cause),
                }),
            ),
          );
        byKey = new Map();
        authEpoch = nextAuthEpoch;
        version = nextVersion;
        const next = currentSnapshot();
        yield* SubscriptionRef.set(snapshotRef, next);
        return next;
      }),
    );

  return IssuesSeenStore.of({
    snapshot: SubscriptionRef.get(snapshotRef),
    changes: SubscriptionRef.changes(snapshotRef),
    update,
    clearAllAndBumpAuthEpoch,
  });
});

export const layer = Layer.effect(IssuesSeenStore, make);
