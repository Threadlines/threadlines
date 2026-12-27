/**
 * The features "What's new" leads with (WhatsNewDialogContent.tsx): a picture
 * of the picked one on top, then a row per feature that opens to a sentence
 * and "Show me". Everything else in those releases is a line under "More
 * changes".
 */
import { RELEASE_NOTES_SITE_URL, type ReleaseNotesEntry } from "@threadlines/shared/releaseNotes";
import { ChevronRightIcon, PlayIcon } from "lucide-react";
import { useMemo, useState } from "react";

import { useShowMe } from "../hooks/useShowMe";
import { cn } from "../lib/utils";
import {
  listOtherReleaseChanges,
  pickReleaseFeatures,
  type ReleasedFeature,
} from "../lib/whatsNew.logic";
import { recordWhatsNewEvent } from "../lib/whatsNewTelemetry";
import { Button } from "./ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "./ui/collapsible";
import { closeWhatsNewDialog } from "./WhatsNewDialog";

const prefersReducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

export function WhatsNewFeatures({
  releases,
}: {
  /** Newest first; at least one has a feature. */
  readonly releases: ReadonlyArray<ReleaseNotesEntry>;
}) {
  const features = useMemo(() => pickReleaseFeatures(releases), [releases]);
  const otherChanges = useMemo(
    () => listOtherReleaseChanges(releases, features),
    [features, releases],
  );
  const [pickedIndex, setPickedIndex] = useState(0);
  const [playing, setPlaying] = useState(false);
  // Offline, or a clip the site doesn't have: its picture steps aside.
  const [missingClips, setMissingClips] = useState<ReadonlySet<string>>(new Set());
  const showMe = useShowMe();
  // One release needs no version on every row: the menu above names it.
  const showVersions = releases.length > 1;

  const clip = features[pickedIndex]?.feature.clip;

  const pick = (index: number) => {
    setPickedIndex(index);
    setPlaying(!prefersReducedMotion());
  };

  const open = (version: string, target: string, show: () => void) => {
    recordWhatsNewEvent({ kind: "show_me_clicked", version, target });
    closeWhatsNewDialog();
    // A frame later, so this dialog's closing doesn't take focus from what opens.
    requestAnimationFrame(show);
  };

  return (
    <div className="grid gap-2.5" data-testid="whats-new-features">
      {clip && !missingClips.has(clip.src) ? (
        <FeatureClip
          key={clip.src}
          clip={clip}
          playing={playing}
          onPlayingChange={setPlaying}
          onMissing={() => setMissingClips((missing) => new Set(missing).add(clip.src))}
        />
      ) : null}
      <div className="-mx-2.5 grid gap-0.5">
        {features.map(({ version, feature }, index) => {
          const picked = index === pickedIndex;
          const target = feature.showMe;
          const show = picked && target !== undefined ? showMe(target) : null;
          return (
            <Collapsible
              key={`${version}:${feature.title}`}
              open={picked}
              // One is always open: picking the open one plays its clip again.
              onOpenChange={() => pick(index)}
              // The fill marks the picked one, so a feature on its own has none.
              className={cn("rounded-lg", picked && features.length > 1 && "bg-accent")}
              data-testid="whats-new-feature"
            >
              <CollapsibleTrigger
                className={cn(
                  "flex w-full select-none items-baseline gap-3 rounded-lg px-2.5 py-2.5 text-left text-sm focus-ring",
                  picked ? "pb-1 font-semibold" : "font-medium hover:bg-accent/50",
                )}
              >
                <span className="min-w-0 flex-1">{feature.title}</span>
                {showVersions ? <VersionLabel version={version} /> : null}
              </CollapsibleTrigger>
              <CollapsiblePanel>
                <div className="grid justify-items-start gap-2.5 px-2.5 pb-3">
                  <p className="text-[13px] text-muted-foreground">{feature.description}</p>
                  {show && target !== undefined ? (
                    <Button variant="outline" size="sm" onClick={() => open(version, target, show)}>
                      Show me
                    </Button>
                  ) : null}
                </div>
              </CollapsiblePanel>
            </Collapsible>
          );
        })}
      </div>
      {otherChanges.length > 0 ? (
        <Collapsible data-testid="whats-new-more">
          <CollapsibleTrigger className="group -mx-2.5 flex w-[calc(100%+1.25rem)] select-none items-center gap-1.5 rounded-md px-2.5 py-1.5 text-left text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-ring">
            <ChevronRightIcon
              aria-hidden="true"
              className="size-3.5 shrink-0 transition-transform duration-150 group-data-[panel-open]:rotate-90"
            />
            More changes
            <span className="font-mono text-[11px] font-normal tabular-nums">
              {otherChanges.length}
            </span>
          </CollapsibleTrigger>
          <CollapsiblePanel>
            <ul className="grid gap-1.5 pt-1.5 text-[13px]">
              {otherChanges.map(({ version, text }) => (
                <li key={`${version}:${text}`} className="flex items-baseline gap-3">
                  <span className="min-w-0 flex-1">{text}</span>
                  {showVersions ? <VersionLabel version={version} /> : null}
                </li>
              ))}
            </ul>
          </CollapsiblePanel>
        </Collapsible>
      ) : null}
    </div>
  );
}

function VersionLabel({ version }: { readonly version: string }) {
  return (
    <span className="shrink-0 font-mono text-[11px] font-normal text-muted-foreground tabular-nums">
      v{version}
    </span>
  );
}

/** A feature's silent clip: its poster until played, then once through and back to the poster. */
function FeatureClip({
  clip,
  playing,
  onPlayingChange,
  onMissing,
}: {
  readonly clip: NonNullable<ReleasedFeature["feature"]["clip"]>;
  readonly playing: boolean;
  readonly onPlayingChange: (playing: boolean) => void;
  readonly onMissing: () => void;
}) {
  const poster = new URL(clip.poster, RELEASE_NOTES_SITE_URL).href;
  return (
    <button
      type="button"
      className="group/clip relative aspect-video w-full cursor-pointer overflow-hidden rounded-lg bg-muted focus-ring"
      aria-label={playing ? "Stop feature clip" : "Play feature clip"}
      onClick={() => onPlayingChange(!playing)}
    >
      <img alt="" className="size-full object-cover" src={poster} onError={onMissing} />
      {playing ? (
        <video
          className="absolute inset-0 size-full object-cover"
          autoPlay
          muted
          playsInline
          src={new URL(clip.src, RELEASE_NOTES_SITE_URL).href}
          onEnded={() => onPlayingChange(false)}
          // The poster still shows the feature.
          onError={() => onPlayingChange(false)}
        />
      ) : (
        <span className="absolute right-2 bottom-2 grid size-8 place-items-center rounded-full bg-black/55 text-white transition-colors group-hover/clip:bg-black/70">
          <PlayIcon aria-hidden="true" className="ms-0.5 size-3.5 fill-current" />
        </span>
      )}
    </button>
  );
}
