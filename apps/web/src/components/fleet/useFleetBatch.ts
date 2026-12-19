import { useQuery, useQueryClient } from "@tanstack/react-query";
import { EnvironmentId } from "@threadlines/contracts";
import * as Schema from "effect/Schema";

import { readEnvironmentApi } from "../../environmentApi";
import { readPrimaryEnvironmentDescriptor } from "../../environments/primary";
import { readReadyFleetConfig } from "./fleetSoftware";
import { rememberRestart } from "./fleetRestart";
import { desktopQuery } from "./fleetDesktopUpdates";
import {
  batchKey,
  batchRow,
  runBatch,
  type BatchConnection,
  type BatchResult,
  type BatchTarget,
} from "./fleetBatch.logic";

export const batchConnection: BatchConnection = {
  primary: () => readPrimaryEnvironmentDescriptor()?.environmentId ?? null,
  config: readReadyFleetConfig,
  async request(environmentId, command, reviewId, options) {
    const rpc = readEnvironmentApi(environmentId)?.fleetUpdate;
    const config = readReadyFleetConfig(environmentId);
    if (!rpc || !config || (command.action !== "status" && !config.fleetBatchUpdates))
      throw new Error("Computer disconnected.");
    const timeout = command.action === "agent" ? 15 * 60_000 : 12_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        rpc({
          environmentId,
          command,
          ...(reviewId ? { reviewId } : {}),
          ...(options?.force ? { force: true } : {}),
          ...(options?.expectContinueAfterRestart ? { expectContinueAfterRestart: true } : {}),
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("The computer didn't respond.")), timeout);
        }),
      ]);
      if (!result) throw new Error("The computer couldn't verify this update.");
      return result;
    } finally {
      clearTimeout(timer);
    }
  },
};

const readRows = Schema.decodeUnknownSync(
  Schema.Array(
    Schema.Struct({
      id: EnvironmentId,
      label: Schema.String,
      key: Schema.String,
      name: Schema.String,
      version: Schema.String,
      current: Schema.NullOr(Schema.String),
      requestId: Schema.optionalKey(Schema.String),
      phase: Schema.Literals([
        "queued",
        "downloading",
        "staged",
        "installing",
        "restarting",
        "verified",
        "failed",
        "skipped",
        "unconfirmed",
      ]),
    }),
  ),
);

interface Progress {
  active: boolean;
  stopping: boolean;
  rows: readonly BatchResult[];
}

function restore(key: string): Progress {
  let rows: readonly BatchResult[] = [];
  try {
    rows = readRows(JSON.parse(localStorage.getItem(key) ?? "[]")).map((row): BatchResult => {
      switch (row.phase) {
        case "queued":
        case "staged":
          return { ...row, phase: "skipped", detail: "The batch ended before this step." };
        case "installing":
        case "restarting":
        case "downloading":
          return {
            ...row,
            phase: "unconfirmed",
            detail: "Check the running version before continuing.",
          };
        default:
          return row;
      }
    });
  } catch {
    /* Storage may be disabled. */
  }
  return { active: false, stopping: false, rows };
}

// The run belongs to this client, not to the mounted Fleet page. Only results
// persist across a reload. Never replay a command from storage.
export function useFleetBatch(primary: EnvironmentId | null) {
  const client = useQueryClient();
  const queryKey = ["fleet-batch", primary];
  const key = `fleet-batch:${primary}`;
  const { data } = useQuery({
    queryKey,
    queryFn: () => restore(key),
    initialData: () => restore(key),
    enabled: false,
    gcTime: Infinity,
  });
  const read = () => client.getQueryData<Progress>(queryKey) ?? data;
  function save(progress: Progress) {
    client.setQueryData(queryKey, progress);
    try {
      if (progress.rows.length) localStorage.setItem(key, JSON.stringify(readRows(progress.rows)));
      else localStorage.removeItem(key);
    } catch {
      /* Keep the run in memory. */
    }
  }
  function start(targets: BatchTarget[], retry?: BatchResult) {
    const before = read();
    if (!primary || batchConnection.primary() !== primary || before.active || !targets.length)
      return;
    const queued = targets.flatMap((host) =>
      host.items.map((item) => batchRow(host, item, "queued")),
    );
    const rows = retry
      ? before.rows.map((row) => (batchKey(row) === batchKey(retry) ? queued[0]! : row))
      : queued;
    save({ rows, active: true, stopping: false });
    void runBatch(targets, primary, {
      ...batchConnection,
      now: Date.now,
      pause: () => new Promise((resolve) => setTimeout(resolve, 1500)),
      stopped: () => read().stopping,
      remember: rememberRestart,
      report: (result) => {
        const progress = read();
        save({
          ...progress,
          rows: progress.rows.map((row) => (batchKey(row) === batchKey(result) ? result : row)),
        });
        if (result.key === "app")
          void client.invalidateQueries({ queryKey: desktopQuery(result.id).queryKey });
      },
    }).finally(() => {
      const progress = read();
      save({
        active: false,
        stopping: false,
        rows: progress.rows.map((row) =>
          row.phase === "queued"
            ? { ...row, phase: "skipped", detail: "Batch stopped before this update." }
            : row,
        ),
      });
    });
  }
  return {
    progress: data,
    start,
    stop: () => save({ ...read(), stopping: true }),
    dismiss: () => {
      if (!read().active) save({ active: false, stopping: false, rows: [] });
    },
  };
}
