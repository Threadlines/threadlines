import type { EnvironmentId, PreviewLocalServer, ThreadId } from "@threadlines/contracts";
import { RadioTowerIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { readEnvironmentApi } from "../../environmentApi";
import { readEnvironmentDescriptor } from "../../environments/runtime/catalog";
import { cn } from "../../lib/utils";

/**
 * What is listening right now, offered as destinations.
 *
 * Asked of the thread's environment, since its `localhost` is that computer's
 * even when this browser runs on another one.
 */
export function LocalServerPicker({
  environmentId,
  threadId,
  onSelect,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  onSelect: (port: number) => void;
}) {
  const [servers, setServers] = useState<ReadonlyArray<PreviewLocalServer>>([]);
  const [scanned, setScanned] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const scan = () => {
      // An older server cannot say; its blank tab just shows nothing listening.
      const descriptor = readEnvironmentDescriptor(environmentId);
      const capable = descriptor?.capabilities.browserLoopbackTunnel === true;
      const supportsThreadRanking = descriptor?.capabilities.browserExtendedAutomation === true;
      const found = capable
        ? readEnvironmentApi(environmentId)?.previewLoopback.localServers(
            supportsThreadRanking ? { threadId } : undefined,
          )
        : Promise.resolve([]);
      void found
        ?.then((list) => {
          if (!cancelled) {
            setServers(list);
            setScanned(true);
          }
        })
        .catch(() => undefined);
    };
    scan();
    // Servers start and stop while the panel is open; a stale list would send
    // the user to a port that has since died.
    const interval = window.setInterval(scan, 4000);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, [environmentId, threadId]);

  return (
    <div className="mx-auto w-full max-w-md py-8">
      <div className="mb-2 flex items-center gap-2 px-2 text-muted-foreground">
        <RadioTowerIcon className="size-4" />
        <span className="text-sm">Local servers</span>
      </div>
      {servers.length === 0 ? (
        <p className="px-2 py-6 text-xs text-muted-foreground">
          {scanned ? "Nothing is listening right now." : "Looking for local servers…"}
        </p>
      ) : (
        <div className="flex flex-col border-t border-border/60">
          {servers.map((server) => {
            const matchBadge =
              server.match === "thread"
                ? server.branch
                  ? `This thread · ${server.branch}`
                  : "This thread"
                : server.match === "worktree" && server.branch
                  ? server.branch
                  : null;
            return (
              <button
                key={server.port}
                type="button"
                data-testid={`local-server-${server.port}`}
                className="flex items-center gap-3 rounded-md border-b border-border/60 px-2 py-2.5 text-left hover:bg-accent"
                onClick={() => onSelect(server.port)}
              >
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-2">
                    <span className="truncate text-sm text-foreground">
                      {server.title ??
                        (server.processName === "" ? "Unknown server" : server.processName)}
                    </span>
                    {matchBadge !== null ? (
                      <span
                        className={cn(
                          "shrink-0 truncate rounded-sm border px-1.5 py-0.5 text-[10px] leading-none",
                          server.match === "thread"
                            ? "border-primary/30 bg-primary/10 text-primary"
                            : "border-border/70 bg-muted/50 text-muted-foreground",
                        )}
                      >
                        {matchBadge}
                      </span>
                    ) : null}
                  </span>
                  <span className="block truncate font-mono text-[11px] text-muted-foreground">
                    localhost:{server.port}
                  </span>
                </span>
                <span className="size-1.5 shrink-0 rounded-full bg-success" />
              </button>
            );
          })}
        </div>
      )}
      <p className="px-2 pt-3 text-xs text-muted-foreground">
        Select a listening port to open it here.
      </p>
    </div>
  );
}
