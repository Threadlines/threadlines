import type { EnvironmentId } from "@threadlines/contracts";
import { useEffect, useRef, useState } from "react";
import { loadBrowserClip } from "../../lib/mediaPlayback";
import { Button } from "../ui/button";

export function BrowserClipPlayer({
  environmentId,
  attachmentId,
  name,
}: {
  environmentId: EnvironmentId;
  attachmentId: string;
  name: string;
}) {
  const container = useRef<HTMLSpanElement>(null);
  const [state, setState] = useState<"waiting" | "loading" | "large" | "failed" | "unsupported">(
    "waiting",
  );
  const [url, setUrl] = useState<string>();
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const node = container.current;
    if (!node) return;
    const controller = new AbortController();
    let objectUrl: string | undefined;
    async function load() {
      setState("loading");
      const blob = await loadBrowserClip(
        environmentId,
        attachmentId,
        attempt > 0,
        controller.signal,
      );
      if (controller.signal.aborted) return;
      if (!blob) {
        setState("large");
        return;
      }
      objectUrl = URL.createObjectURL(blob);
      setUrl(objectUrl);
    }
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      void load().catch(() => {
        if (!controller.signal.aborted) setState("failed");
      });
    });
    observer.observe(node);
    return () => {
      controller.abort();
      observer.disconnect();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [attachmentId, environmentId, attempt]);

  return (
    <span ref={container} className="my-2 block max-w-full">
      {url ? (
        state === "unsupported" ? (
          <a href={url} download={name}>
            Download {name}
          </a>
        ) : (
          <video
            aria-label={name}
            src={url}
            controls
            playsInline
            muted
            preload="auto"
            onError={() => setState("unsupported")}
            className="block max-h-[60vh] max-w-full rounded-md"
          />
        )
      ) : state === "large" || state === "failed" ? (
        <Button variant="outline" size="sm" onClick={() => setAttempt((n) => n + 1)}>
          {state === "large" ? "Load video" : "Retry loading video"}
        </Button>
      ) : (
        <span className="text-sm text-muted-foreground">Loading video…</span>
      )}
    </span>
  );
}
