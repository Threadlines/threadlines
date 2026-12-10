// @effect-diagnostics globalTimers:off - The search box waits a moment on a plain timer before reading.
import type {
  DeviceLogEntry,
  DeviceLogLevel,
  DeviceLogsResult,
  DeviceSummary,
  EnvironmentId,
} from "@threadlines/contracts";
import { CheckIcon, PaperclipIcon, RefreshCwIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SegmentedControl, SegmentedControlItem } from "../ui/segmented-control";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import {
  type DeviceComposerAttachResult,
  formatDeviceLogsForAttachment,
} from "./deviceComposerHandoff";
import { DEVICE_ATTACH_CONFIRM_MS } from "./useDeviceEvidence";
import { deviceErrorText, readDeviceLogs } from "./deviceState";

type LevelFilter = "all" | "warn" | "error";
const SEARCH_DELAY_MS = 300;

const LEVEL_CLASS: Record<DeviceLogLevel, string> = {
  debug: "text-muted-foreground",
  info: "text-muted-foreground",
  warn: "text-warning-foreground",
  error: "text-destructive-foreground",
};

/** "10:00:00.123" out of logcat's or the unified log's timestamp; the raw text otherwise. */
function clockOf(timestamp: string): string {
  return /\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?/.exec(timestamp)?.[0] ?? timestamp;
}

/**
 * The device's recent logs (Android logcat, the iOS unified log), filtered
 * on the computer, with one-click attach of the whole list or one line.
 */
export function DeviceLogsPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly device: DeviceSummary;
  readonly supported: boolean;
  readonly attachText: (
    file: { readonly name: string; readonly text: string },
    label: string,
  ) => Promise<DeviceComposerAttachResult>;
  readonly onClose: () => void;
  readonly className?: string;
}) {
  const { environmentId, device, supported } = props;
  const [level, setLevel] = useState<LevelFilter>("all");
  const [currentApp, setCurrentApp] = useState(true);
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [confirmed, setConfirmed] = useState<string | null>(null);
  const listRef = useRef<HTMLOListElement>(null);
  // Refresh asks again with the same filters; the read key changes and the effect reads.
  const [refreshes, setRefreshes] = useState(0);
  const readKey = JSON.stringify([level, currentApp, query, refreshes]);
  // Which read finished last, and its outcome; stale reads from an older filter never stay attachable.
  const [settled, setSettled] = useState<{
    readonly key: string;
    readonly result: DeviceLogsResult | null;
    readonly error: string | null;
  }>({
    key: "",
    result: null,
    error: null,
  });
  const loading = supported && settled.key !== readKey;
  const result = settled.key === readKey ? settled.result : null;
  const error = settled.key === readKey ? settled.error : null;

  useEffect(() => {
    const timer = setTimeout(() => setQuery(search.trim()), SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    if (!supported) return;
    let cancelled = false;
    const [readLevel, readCurrentApp, readQuery] = JSON.parse(readKey) as [
      LevelFilter,
      boolean,
      string,
      number,
    ];
    readDeviceLogs(environmentId, {
      deviceId: device.id,
      ...(readLevel === "all" ? {} : { level: readLevel }),
      ...(readCurrentApp ? { foregroundOnly: true } : {}),
      ...(readQuery ? { search: readQuery } : {}),
    })
      .then((next) => {
        if (cancelled) return;
        setSettled({ key: readKey, result: next, error: null });
      })
      .catch((cause: unknown) => {
        if (!cancelled) setSettled({ key: readKey, result: null, error: deviceErrorText(cause) });
      });
    return () => {
      cancelled = true;
    };
  }, [supported, environmentId, device.id, readKey]);

  // Newest at the bottom, like a terminal: each read lands scrolled to the end.
  useEffect(() => {
    const list = listRef.current;
    if (list && result) list.scrollTop = list.scrollHeight;
  }, [result]);

  useEffect(() => {
    if (confirmed === null) return;
    const timer = setTimeout(() => setConfirmed(null), DEVICE_ATTACH_CONFIRM_MS);
    return () => clearTimeout(timer);
  }, [confirmed]);

  const attach = async (key: string, entries: ReadonlyArray<DeviceLogEntry>, label: string) => {
    if (!result) return;
    const attached = await props.attachText(
      formatDeviceLogsForAttachment({ ...result, entries }, device),
      label,
    );
    if (attached.status === "attached") setConfirmed(key);
  };

  const entries = result?.entries ?? [];

  return (
    <div
      data-testid="device-logs"
      className={cn("flex min-h-0 flex-col bg-background text-sm", props.className)}
    >
      <div className="flex h-9 shrink-0 items-center gap-1 pr-1.5 pl-3">
        <h2 className="text-[13px] font-medium select-none">Logs</h2>
        {loading ? <Spinner className="ml-1 size-3.5 text-muted-foreground" /> : null}
        <div className="ml-auto flex items-center gap-0.5">
          {supported ? (
            <>
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label="Refresh logs"
                tooltip="Refresh"
                disabled={loading}
                onClick={() => setRefreshes((count) => count + 1)}
              >
                <RefreshCwIcon />
              </Button>
              <Button
                size="xs"
                variant="ghost"
                disabled={loading || error !== null || entries.length === 0}
                onClick={() => void attach("all", entries, "the device logs")}
              >
                {confirmed === "all" ? (
                  <CheckIcon className="text-primary-readable" />
                ) : (
                  <PaperclipIcon />
                )}
                {confirmed === "all" ? "Attached" : "Attach all"}
              </Button>
            </>
          ) : null}
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label="Close logs"
            tooltip="Close logs"
            onClick={props.onClose}
          >
            <XIcon />
          </Button>
        </div>
      </div>
      {!supported ? (
        <p className="px-3 text-xs text-muted-foreground">
          Reading device logs needs a newer Threadlines on this computer.
        </p>
      ) : (
        <>
          <div className="flex shrink-0 flex-col gap-2 px-3 pb-2">
            <div className="flex items-center justify-between gap-2">
              <SegmentedControl
                size="sm"
                aria-label="Log level"
                value={level}
                onValueChange={setLevel}
              >
                <SegmentedControlItem value="all">All</SegmentedControlItem>
                <SegmentedControlItem value="warn">Warn+</SegmentedControlItem>
                <SegmentedControlItem value="error">Errors</SegmentedControlItem>
              </SegmentedControl>
              <label className="flex items-center gap-1.5 text-xs select-none">
                <Switch
                  size="sm"
                  aria-label="Current app only"
                  checked={currentApp}
                  onCheckedChange={(checked) => setCurrentApp(checked)}
                />
                Current app
              </label>
            </div>
            <Input
              size="sm"
              type="search"
              aria-label="Search logs"
              placeholder="Search tag or message"
              value={search}
              onChange={(event) => setSearch(event.currentTarget.value)}
            />
            {result?.filterNote ? (
              <p className="text-xs text-muted-foreground">{result.filterNote}</p>
            ) : null}
            {error ? (
              <p role="alert" className="text-xs whitespace-pre-line text-destructive-foreground">
                {error}
              </p>
            ) : null}
          </div>
          {result !== null && entries.length === 0 && !error ? (
            <p className="px-3 text-xs text-muted-foreground">
              {query || level !== "all"
                ? "No lines match."
                : "No log lines in the last two minutes."}
            </p>
          ) : null}
          <ol
            ref={listRef}
            aria-label="Device log lines"
            className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-2 font-mono text-[11px] leading-4"
          >
            {entries.map((entry, index) => {
              const key = `${index}:${entry.timestamp}`;
              const scope = [entry.process, entry.tag].filter(Boolean).join("/");
              return (
                <li
                  key={key}
                  className="group/log relative flex min-w-0 gap-1.5 rounded-sm px-1.5 py-0.5 hover:bg-accent/60"
                >
                  <time className="shrink-0 text-muted-foreground">{clockOf(entry.timestamp)}</time>
                  <span className={cn("shrink-0 uppercase", LEVEL_CLASS[entry.level])}>
                    {entry.level[0]}
                  </span>
                  <span className="min-w-0 flex-1 break-words">
                    {scope ? <span className="text-muted-foreground">{scope}: </span> : null}
                    {entry.message}
                  </span>
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label="Attach this line"
                    tooltip="Attach this line"
                    className={cn(
                      "absolute top-0 right-0.5 bg-background",
                      confirmed === key
                        ? "opacity-100"
                        : "opacity-0 group-hover/log:opacity-100 focus-visible:opacity-100",
                    )}
                    onClick={() => void attach(key, [entry], "the log line")}
                  >
                    {confirmed === key ? (
                      <CheckIcon className="text-primary-readable" />
                    ) : (
                      <PaperclipIcon />
                    )}
                  </Button>
                </li>
              );
            })}
          </ol>
        </>
      )}
    </div>
  );
}
