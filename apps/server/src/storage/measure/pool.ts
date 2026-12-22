// @effect-diagnostics nodeBuiltinImport:off - sizes itself to the machine
/**
 * Spreads folders over a few reader processes. A folder is never split, so its
 * links are all counted in one place.
 *
 * @module storage/measure/pool
 */
import * as NodeOs from "node:os";

import type { Measured, MeasureRequest } from "../StorageMeasure.ts";
import type { FolderMeasured, FolderRequest } from "./protocol.ts";
import { FolderReader, type ReaderLimits } from "./reader.ts";

const MAX_READERS = 4;
/** Each worker loads the whole server bundle. */
const MEMORY_PER_READER = 2 * 1024 ** 3;
/** A helper that failed this often is not worth another start in this scan. */
const MAX_HELPER_FAILURES = 3;
const START_ATTEMPTS = 2;

export interface ScanPoolOptions {
  readonly workerEntry: string;
  readonly helperPath?: string | undefined;
  /** Whether files on this path's volume can share blocks, when the caller knows. */
  readonly mayShareSpace?: ((path: string) => boolean) | undefined;
  readonly limits?: ReaderLimits | undefined;
  readonly readers?: number | undefined;
  readonly onReader?: ((reader: FolderReader) => void) | undefined;
}

export function readerCount(
  cores = NodeOs.availableParallelism(),
  memory = NodeOs.totalmem(),
): number {
  const fit = Math.min(MAX_READERS, Math.floor(cores / 2), Math.floor(memory / MEMORY_PER_READER));
  return Math.max(1, fit);
}

interface Slot {
  helper: FolderReader | null;
  worker: FolderReader | null;
}

export class ScanPool {
  private readonly options: ScanPoolOptions;
  private readonly readers = new Set<FolderReader>();
  private readonly seen: number[] = [];
  private helperFailures = 0;
  private stopped = false;

  constructor(options: ScanPoolOptions) {
    this.options = options;
  }

  get filesSeen(): number {
    return this.seen.reduce((total, files) => total + files, 0);
  }

  /** Fails only when no worker can be started at all. */
  async run(requests: ReadonlyArray<MeasureRequest>): Promise<ReadonlyMap<string, Measured>> {
    const results = new Map<string, Measured>();
    const queue = requests.map((request, index) => ({ request, index }));
    const work = async () => {
      const slot: Slot = { helper: null, worker: null };
      for (let job = queue.shift(); job !== undefined; job = queue.shift()) {
        if (this.stopped) return;
        const { request, index } = job;
        const measured = await this.measureOne(slot, request, index);
        if (measured === "no reader") {
          queue.unshift(job);
          return;
        }
        this.seen[index] = Math.max(this.seen[index] ?? 0, measured.files);
        results.set(request.key, { ...measured, key: request.key });
      }
      // Its work is done, so it need not wait for the others.
      await Promise.all([slot.helper?.stop(), slot.worker?.stop()]);
    };
    const count = Math.min(this.options.readers ?? readerCount(), requests.length);
    await Promise.all(Array.from({ length: count }, work));
    // A slot that could not start its reader left its folder for the others.
    if (queue.length > 0 && !this.stopped) await work();
    if (queue.length > 0) throw new Error("No folder reader could be started.");
    return results;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await Promise.all([...this.readers].map((reader) => reader.stop()));
  }

  private async measureOne(
    slot: Slot,
    request: MeasureRequest,
    index: number,
  ): Promise<FolderMeasured | "no reader"> {
    const { key: _, ...rest } = request;
    const folder: FolderRequest = {
      ...rest,
      id: index,
      ...(this.options.mayShareSpace?.(request.path) ? { mayShareSpace: true } : {}),
    };
    const onFiles = (files: number) => {
      this.seen[index] = Math.max(this.seen[index] ?? 0, files);
    };

    const { helperPath } = this.options;
    if (helperPath !== undefined && this.helperFailures < MAX_HELPER_FAILURES) {
      try {
        if (slot.helper === null || slot.helper.stopped) {
          slot.helper = this.track(() => FolderReader.startHelper(helperPath, this.options.limits));
          await slot.helper.ready.catch((cause: unknown) => {
            // One that can't start now won't start for the next folder either.
            this.helperFailures = MAX_HELPER_FAILURES;
            throw cause;
          });
        }
        const measured = await slot.helper.measure(folder, onFiles);
        if (measured !== null) return measured;
      } catch {
        // The Node walk below reads this folder instead.
        this.helperFailures += 1;
      }
    }

    if (slot.worker === null || slot.worker.stopped) {
      slot.worker = await this.startWorker();
      if (slot.worker === null) return "no reader";
    }
    const unread: FolderMeasured = {
      path: request.path,
      bytes: null,
      files: 0,
      unreadable: 0,
      exact: true,
      missing: false,
      children: [],
      folders: [],
    };
    // A crash loses this folder only: the next one gets a new worker.
    return slot.worker.measure(folder, onFiles).then(
      (measured) => measured ?? unread,
      () => unread,
    );
  }

  private async startWorker(): Promise<FolderReader | null> {
    for (let attempt = 0; attempt < START_ATTEMPTS && !this.stopped; attempt += 1) {
      try {
        const worker = this.track(() =>
          FolderReader.forkWorker(this.options.workerEntry, this.options.limits),
        );
        await worker.ready;
        return worker;
      } catch {
        // Tried again, then left to the other slots.
      }
    }
    return null;
  }

  private track(start: () => FolderReader): FolderReader {
    if (this.stopped) throw new Error("The scan was stopped.");
    const reader = start();
    this.readers.add(reader);
    this.options.onReader?.(reader);
    return reader;
  }
}
