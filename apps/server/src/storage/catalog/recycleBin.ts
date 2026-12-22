/** The Windows Recycle Bin of the report's drive, for this user only. */
import * as NodePath from "node:path";

import { resolveWindowsSystemExecutable } from "@threadlines/shared/shell";
import * as Effect from "effect/Effect";

import type { RunTool } from "./tools.ts";
import { failedOutcome, NOTHING, type StorageHost, type StorageSource } from "./source.ts";

const ITEM = "recycle-bin";

/** A one-line PowerShell answer, or null. */
export type AskPowerShell = (script: string, timeoutMs: number) => Effect.Effect<string | null>;

export function recycleBinSource(deps: {
  readonly host: StorageHost;
  readonly ask: AskPowerShell;
  readonly run: RunTool;
}): StorageSource {
  const { host, ask, run } = deps;
  const drive = NodePath.win32.parse(host.home).root.slice(0, 1).toUpperCase();
  return {
    id: ITEM,
    collect: Effect.gen(function* () {
      if (host.platform !== "win32" || !/^[A-Z]$/u.test(drive)) return NOTHING;
      const user = yield* ask(
        "[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
        10_000,
      );
      const sid = user?.trim() ?? "";
      if (!/^S-1-[\d-]+$/u.test(sid)) return NOTHING;
      const folder = `${drive}:\\$Recycle.Bin\\${sid}`;
      return {
        requests: [{ key: ITEM, path: folder, count: "allocated" as const }],
        describe: (sizes) => {
          const size = sizes.get(ITEM);
          if (!size || size.missing) return { lines: [], items: [] };
          const line = {
            id: ITEM,
            category: "trash" as const,
            title: "Deleted files",
            bytes: size.bytes,
            ...(size.bytes === null ? { note: "Could not read" } : {}),
          };
          // An empty bin still holds a small settings file.
          if (size.bytes !== null && size.bytes < 1_000_000) return { lines: [line], items: [] };
          return {
            lines: [line],
            items: [
              {
                item: {
                  id: ITEM,
                  group: "check" as const,
                  title: "Recycle Bin",
                  detail: "Files you already deleted. Emptying it is permanent.",
                  bytes: size.bytes,
                  parts: [],
                  action: {
                    label: "Empty",
                    destructive: true,
                    confirm: {
                      title: `Empty the Recycle Bin on ${drive}:?`,
                      text: "The files in it can't be brought back. Bins on other drives stay as they are.",
                    },
                  },
                },
                lineIds: [ITEM],
              },
            ],
          };
        },
        clear: ({ itemId, sizes }) => {
          if (itemId !== ITEM) return null;
          // Not through `ask`: the whole server shares that session, and this can take minutes.
          return run(
            resolveWindowsSystemExecutable("WindowsPowerShell\\v1.0\\powershell.exe"),
            [
              "-NoLogo",
              "-NoProfile",
              "-NonInteractive",
              "-Command",
              `try { Clear-RecycleBin -DriveLetter ${drive} -Force -ErrorAction Stop; 'OK' } catch { 'FAILED' }`,
            ],
            { timeout: "30 minutes" },
          ).pipe(
            Effect.map((answer) =>
              answer?.stdout.includes("OK")
                ? { status: "done" as const, freedBytes: sizes.get(ITEM)?.bytes ?? null }
                : failedOutcome(
                    "Windows could not empty the Recycle Bin. Try emptying it in Windows.",
                  ),
            ),
          );
        },
      };
    }),
  };
}
