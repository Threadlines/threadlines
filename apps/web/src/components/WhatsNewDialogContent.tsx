/**
 * The body of "What's new" (WhatsNewDialog.tsx): the notes for one release,
 * picked from a menu that starts on the version you have, or on every release
 * since the one you had when the update skipped some. A stable release leads
 * with its features to try (WhatsNewFeatures.tsx), or shows its reviewed notes
 * (title, summary, video, highlights) when none are marked; a nightly build shows the changes merged since the build you had before, build by
 * build, then the earlier nightlies back to the last stable release, read
 * from GitHub.
 */
import {
  parseNightlyVersion,
  RELEASE_NOTES_REPOSITORY,
  RELEASE_NOTES_SITE_URL,
  type ReleaseNotesEntry,
} from "@threadlines/shared/releaseNotes";
import { ChevronRightIcon, PlayIcon } from "lucide-react";
import { useState } from "react";
import releaseNotes from "virtual:release-notes";

import { APP_VERSION } from "../branding";
import { openExternalUrl } from "../lib/externalLinks";
import { readPreviousAppVersion, useNightlyBuilds } from "../lib/whatsNew";
import {
  describeBuild,
  describeEarlierBuildsSummary,
  describeNightlyLead,
  groupNightlyChanges,
  type NightlyBuildChanges,
  type NightlyChangeGroup,
  pickReleaseFeatures,
  planNightlyList,
  planReleaseUpdate,
  releaseChangeTag,
  releaseNotesUpTo,
  splitNightlyBuilds,
} from "../lib/whatsNew.logic";
import { Button } from "./ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "./ui/collapsible";
import { DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "./ui/dialog";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "./ui/select";
import { closeWhatsNewDialog } from "./WhatsNewDialog";
import { WhatsNewFeatures } from "./WhatsNewFeatures";

const NIGHTLY_CHOICE = "nightly";
/** Every release since the version this device had before. */
const UPDATE_CHOICE = "update";

/** "Oct 28" for a day this year, "Oct 28, 2025" for an older one. */
function formatReleaseDay(day: string, withYear = false): string {
  const date = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return day;
  const sameYear = date.getUTCFullYear() === new Date().getUTCFullYear();
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    ...(withYear || !sameYear ? { year: "numeric" } : {}),
    timeZone: "UTC",
  }).format(date);
}

function releasePageUrl(version: string): string {
  return `https://github.com/${RELEASE_NOTES_REPOSITORY}/releases/tag/v${version}`;
}

export function WhatsNewDialogContent() {
  const nightly = parseNightlyVersion(APP_VERSION);
  const entries = releaseNotesUpTo(releaseNotes, APP_VERSION);
  const update = nightly
    ? null
    : planReleaseUpdate({
        entries,
        appVersion: APP_VERSION,
        previousVersion: readPreviousAppVersion(),
      });
  const [choice, setChoice] = useState<string | null>(
    nightly ? NIGHTLY_CHOICE : update ? UPDATE_CHOICE : (entries[0]?.version ?? null),
  );
  const entry = entries.find((candidate) => candidate.version === choice) ?? null;
  const choiceLabel = (value: string) =>
    value === NIGHTLY_CHOICE && nightly
      ? `Nightly ${nightly.build}`
      : value === UPDATE_CHOICE && update
        ? `Since ${describeBuild(update.since)}`
        : `v${value}${(() => {
            const day = entries.find((candidate) => candidate.version === value)?.date;
            return day ? ` · ${formatReleaseDay(day)}` : "";
          })()}`;
  const releases =
    choice === UPDATE_CHOICE && update
      ? update.releases
      : entry && pickReleaseFeatures([entry]).length > 0
        ? [entry]
        : null;
  const githubUrl =
    choice === UPDATE_CHOICE
      ? `https://github.com/${RELEASE_NOTES_REPOSITORY}/releases`
      : (entry?.githubRelease ?? releasePageUrl(APP_VERSION));

  return (
    <DialogPopup className="max-w-xl" data-testid="whats-new-dialog">
      <DialogHeader className="flex-row items-center gap-3 pe-12">
        <DialogTitle className="flex-1">What's new</DialogTitle>
        {choice !== null ? (
          <Select
            value={choice}
            onValueChange={(value) => {
              if (typeof value === "string") setChoice(value);
            }}
          >
            <SelectTrigger
              size="sm"
              className="w-auto min-w-0"
              aria-label="Show changes for"
              data-testid="whats-new-release-picker"
            >
              <SelectValue>{choiceLabel(choice)}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {nightly ? (
                <SelectItem value={NIGHTLY_CHOICE}>{choiceLabel(NIGHTLY_CHOICE)}</SelectItem>
              ) : null}
              {update ? (
                <SelectItem value={UPDATE_CHOICE}>{choiceLabel(UPDATE_CHOICE)}</SelectItem>
              ) : null}
              {entries.map((candidate) => (
                <SelectItem key={candidate.version} value={candidate.version}>
                  {choiceLabel(candidate.version)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        ) : null}
      </DialogHeader>
      <DialogPanel>
        {releases ? (
          // A new pick from the menu starts on its first feature.
          <WhatsNewFeatures key={choice} releases={releases} />
        ) : entry ? (
          <ReleaseNotesView entry={entry} />
        ) : choice === NIGHTLY_CHOICE ? (
          <NightlyChangesView lastStableVersion={entries[0]?.version ?? null} />
        ) : (
          <p className="text-sm text-muted-foreground">This build has no release notes.</p>
        )}
      </DialogPanel>
      <DialogFooter className="sm:justify-between">
        <Button variant="link" className="px-0" onClick={() => openExternalUrl(githubUrl)}>
          Every change on GitHub
        </Button>
        <Button onClick={closeWhatsNewDialog}>Done</Button>
      </DialogFooter>
    </DialogPopup>
  );
}

function ReleaseNotesView({ entry }: { readonly entry: ReleaseNotesEntry }) {
  return (
    <article className="grid gap-4" data-testid="whats-new-release" data-version={entry.version}>
      <div className="grid gap-1">
        <h3 className="font-semibold text-[15px] leading-snug">{entry.title}</h3>
        <p className="font-mono text-[11px] text-muted-foreground">
          v{entry.version} · {formatReleaseDay(entry.date, true)}
        </p>
        <p className="text-[13px] text-muted-foreground">{entry.summary}</p>
      </div>
      {entry.video ? <ReleaseVideo key={entry.version} video={entry.video} /> : null}
      <div className="grid gap-3">
        {entry.highlights.map((highlight) => (
          <section key={highlight.title} className="grid gap-0.5">
            <h4 className="font-semibold text-[13.5px]">{highlight.title}</h4>
            <p className="text-[13px] text-muted-foreground">{highlight.description}</p>
          </section>
        ))}
      </div>
      {entry.alsoImproved.length > 0 ? (
        <section className="grid gap-1.5">
          <h4 className="font-semibold text-muted-foreground text-xs">Also improved</h4>
          <ul className="grid list-disc gap-1 ps-4 text-[13px] text-muted-foreground">
            {entry.alsoImproved.map((improvement) => (
              <li key={improvement.description}>{improvement.description}</li>
            ))}
          </ul>
        </section>
      ) : null}
    </article>
  );
}

/**
 * A release's video from the marketing site: its poster with a play button
 * until clicked, then the video itself. Offline, the poster doesn't load and
 * the whole block steps aside.
 */
function ReleaseVideo({ video }: { readonly video: NonNullable<ReleaseNotesEntry["video"]> }) {
  const [state, setState] = useState<"poster" | "playing" | "unavailable">("poster");
  if (state === "unavailable") return null;
  const poster = new URL(video.poster, RELEASE_NOTES_SITE_URL).href;
  return (
    <figure className="grid gap-1.5">
      <div className="relative aspect-video overflow-hidden rounded-lg bg-black">
        {state === "playing" ? (
          <video
            className="size-full"
            controls
            autoPlay
            poster={poster}
            src={new URL(video.src, RELEASE_NOTES_SITE_URL).href}
            onError={() => setState("unavailable")}
          />
        ) : (
          <button
            type="button"
            className="group/video size-full cursor-pointer focus-ring"
            aria-label="Play the video"
            onClick={() => setState("playing")}
          >
            <img
              alt=""
              className="size-full object-cover"
              src={poster}
              onError={() => setState("unavailable")}
            />
            <span className="absolute inset-0 m-auto grid size-11 place-items-center rounded-full bg-black/55 text-white transition-colors group-hover/video:bg-black/70">
              <PlayIcon className="ms-0.5 size-4.5 fill-current" />
            </span>
          </button>
        )}
      </div>
      <figcaption className="text-muted-foreground text-xs">{video.caption}</figcaption>
    </figure>
  );
}

/**
 * A nightly's list: the changes since the build this device ran before,
 * grouped by type across builds, then the earlier nightlies back to the last
 * stable release (closed until opened), read from GitHub.
 */
function NightlyChangesView({ lastStableVersion }: { readonly lastStableVersion: string | null }) {
  const { since, range } = planNightlyList({
    appVersion: APP_VERSION,
    previousVersion: readPreviousAppVersion(),
    lastStableVersion,
  });
  const query = useNightlyBuilds(range);

  if (query.isPending) {
    return <p className="text-sm text-muted-foreground">Reading the changes from GitHub…</p>;
  }
  if (query.isError) {
    return (
      <p className="text-sm text-muted-foreground" data-testid="whats-new-nightly-error">
        GitHub didn't answer, so the changes can't show here. They're on GitHub.
      </p>
    );
  }
  const { builds, complete } = query.data;
  const { fresh, earlier } = splitNightlyBuilds(builds, since, APP_VERSION);
  // Any earlier build means the list reached back past the one you had.
  const freshComplete = complete || since === null || earlier.length > 0;
  const freshGroups = groupNightlyChanges(fresh);
  const earlierWithChanges = earlier.filter((build) => build.changes.length > 0);

  return (
    <div className="grid gap-4" data-testid="whats-new-nightly">
      <p className="text-[13px] text-muted-foreground">
        {describeNightlyLead({ fresh, since, freshComplete, appVersion: APP_VERSION })}
      </p>
      {freshGroups.length > 0 ? <NightlyChangeGroups groups={freshGroups} /> : null}
      {earlierWithChanges.length > 0 ? (
        <Collapsible className="border-t pt-2.5" data-testid="whats-new-nightly-earlier">
          <CollapsibleTrigger className="group -mx-2 flex w-[calc(100%+1rem)] select-none items-center gap-1.5 rounded-md px-2 py-1.5 text-left text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-ring">
            <ChevronRightIcon
              aria-hidden="true"
              className="size-3.5 shrink-0 transition-transform duration-150 group-data-[panel-open]:rotate-90"
            />
            <span className="min-w-0 flex-1">
              {range.after === null
                ? "Earlier builds"
                : `Earlier builds since ${describeBuild(range.after)}`}
            </span>
            <span className="shrink-0 font-mono text-[11px] font-normal text-muted-foreground tabular-nums">
              {describeEarlierBuildsSummary(earlierWithChanges, complete)}
            </span>
          </CollapsibleTrigger>
          <CollapsiblePanel>
            <div className="grid gap-4 pt-3">
              {earlierWithChanges.map((build) => (
                <NightlyBuildSection key={build.version} build={build} />
              ))}
              {!complete && freshComplete ? (
                <p className="text-muted-foreground text-xs">Older builds are on GitHub.</p>
              ) : null}
            </div>
          </CollapsiblePanel>
        </Collapsible>
      ) : !complete && freshComplete ? (
        <p className="text-muted-foreground text-xs">Older builds are on GitHub.</p>
      ) : null}
    </div>
  );
}

function changeKindHeadingClass(kind: NightlyChangeGroup["kind"]): string {
  switch (kind) {
    case "new":
      return "text-primary-readable";
    case "security":
      return "text-warning-foreground";
    default:
      return "text-foreground";
  }
}

function NightlyChangeGroups({
  groups,
  compact = false,
}: {
  readonly groups: ReadonlyArray<NightlyChangeGroup>;
  readonly compact?: boolean;
}) {
  const Heading = compact ? "h5" : "h3";
  return (
    <div className={compact ? "grid gap-2.5" : "grid gap-3.5"}>
      {groups.map((group) => (
        <section
          key={group.kind}
          className="grid gap-1.5"
          data-testid={compact ? undefined : `whats-new-group-${group.kind}`}
        >
          <Heading
            className={
              compact
                ? "flex items-baseline gap-1.5 font-semibold text-xs"
                : "flex items-baseline gap-1.5 font-semibold text-[13px]"
            }
          >
            <span className={changeKindHeadingClass(group.kind)}>
              {releaseChangeTag(group.kind)}
            </span>
            <span className="font-mono text-[11px] font-normal text-muted-foreground tabular-nums">
              {group.items.length}
            </span>
          </Heading>
          <ul className="grid list-disc gap-1 ps-4 text-[13px] leading-[19px] marker:text-muted-foreground">
            {group.items.map(({ build, change }, index) => (
              <li key={`${build}:${change.pullRequest ?? ""}:${index}:${change.text}`}>
                {change.text}
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

function NightlyBuildSection({ build }: { readonly build: NightlyBuildChanges }) {
  const day = build.publishedAt?.slice(0, 10);
  const groups = groupNightlyChanges([build]);
  return (
    <section className="grid gap-2">
      <h4 className="font-mono text-[11px] text-muted-foreground">
        Build {build.build}
        {day ? ` · ${formatReleaseDay(day)}` : ""}
      </h4>
      <NightlyChangeGroups groups={groups} compact />
    </section>
  );
}
