/**
 * The card behind every pull request chip: the one in a transcript and the
 * `#number` on the composer's pull request row.
 *
 * A chip is a number and a colour, which is the right size for a line of
 * prose and too small to answer "which one is that, and how is it going". The
 * card answers exactly that, and nothing more: the state, the repository, when
 * it last moved, its title, who wrote it and how big it is.
 *
 * One handle per surface, the way {@link ThreadHoverCard} does it: two preview
 * card roots sharing a handle is undefined behaviour, so each surface creates
 * its own and every chip inside points at that one. A chip rendered outside a
 * provider (a transcript in the pull request panel, say) stays a chip.
 *
 * @module PullRequestHoverCard
 */
import { useSurfaceAttended } from "~/lib/pageAttention";
import { PULL_REQUEST_WATCH_CLOSED_MS } from "~/lib/pullRequestWatch.logic";
import { pullRequestLookupQueryOptions } from "~/lib/pullRequestLookups";
import {
  pullRequestRecordKey,
  usePullRequestRecord,
  usePullRequestRecordOnAnyComputer,
} from "../../environments/pullRequests/pullRequestRecordsStore";
import type {
  EnvironmentId,
  PullRequestObservation,
  PullRequestRef,
  PullRequestState,
} from "@threadlines/contracts";
import { pullRequestArmedToMerge } from "@threadlines/shared/pullRequestPolling";
import {
  canonicalHostFromUrl,
  canonicalSourceControlHost,
} from "@threadlines/shared/sourceControl";
import { QueryClientContext, useQuery } from "@tanstack/react-query";
import { createContext, useContext, useMemo, useState, type ReactNode } from "react";
import { useShallow } from "zustand/shallow";

import { DiffStatLabel } from "../chat/DiffStatLabel";
import {
  pullRequestDetailQueryOptions,
  useLoadedPullRequestEntries,
} from "../../lib/pullRequestsReactQuery";
import { cn } from "../../lib/utils";
import { selectWorkspaceProjectsAcrossEnvironments, useStore } from "../../store";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { useRelativeTimeTick } from "../../hooks/useRelativeTimeTick";
import {
  PreviewCard,
  PreviewCardPopup,
  HOVER_CARD_DELAY_MS,
  PreviewCardTrigger,
  createPreviewCardHandle,
} from "../ui/previewCard";
import { PullRequestActorAvatar } from "./pullRequestPresentation";
import {
  projectProviderKind,
  projectRepository,
  projectRepositoryHost,
  pullRequestBadgeTone,
  pullRequestDetailOutranksListing,
  type ThreadPullRequest,
} from "./pullRequests.logic";

/** What a chip knows about its pull request before the card reads anything. */
export interface PullRequestChipState {
  readonly state: PullRequestState;
  readonly isDraft: boolean;
  /** The host is landing it on its own: armed, or already in the merge queue. */
  readonly autoMergeEnabled: boolean;
  /** When the read behind it began (milliseconds); null where the source does not say. */
  readonly observedAt: number | null;
}

/** A computer's shared record of a pull request, as a chip draws it. */
function chipStateFromRecord(record: PullRequestObservation): PullRequestChipState {
  const open = record.state === "open";
  return {
    state: record.state,
    isDraft: open && record.isDraft === true,
    autoMergeEnabled: open && record.autoMergeEnabled === true,
    observedAt: Date.parse(record.observedAt),
  };
}

/** The newer of two answers about one pull request; one that cannot say when it read loses. */
function newerChipState(
  surface: PullRequestChipState | null,
  record: PullRequestChipState | null,
): PullRequestChipState | null {
  if (surface === null || record === null) return surface ?? record;
  return surface.observedAt !== null &&
    record.observedAt !== null &&
    surface.observedAt > record.observedAt
    ? surface
    : record;
}

/** Everything the card needs to draw itself and then read the rest. */
export interface PullRequestHoverCardPayload extends PullRequestChipState {
  readonly environmentId: EnvironmentId;
  readonly reference: PullRequestRef;
}

type PullRequestCardHandle = ReturnType<
  typeof createPreviewCardHandle<PullRequestHoverCardPayload>
>;

/** The checkout whose host tool can read one repository. */
interface PullRequestRepositoryScope {
  readonly environmentId: EnvironmentId;
  readonly projectId: PullRequestRef["projectId"];
  readonly host: string;
  readonly repository: string;
}

function repositoryScopeMapKey(host: string, repository: string): string {
  return `${host.toLowerCase()}/${repository.toLowerCase()}`;
}

/** What the surface itself knows about a pull request, and the computer that read it. */
interface SurfaceChipState {
  readonly environmentId: EnvironmentId;
  readonly state: PullRequestChipState;
}

function isMerged(row: SurfaceChipState): boolean {
  return row.state.state === "merged";
}

interface PullRequestChipSurface {
  readonly handle: PullRequestCardHandle;
  /** The state a chip wears, keyed by {@link pullRequestRecordKey}: host, repository and number. */
  readonly stateByKey: ReadonlyMap<string, SurfaceChipState>;
  /** Which project on each computer can read a repository, keyed by `host/repository`. */
  readonly scopesByRepository: ReadonlyMap<string, readonly PullRequestRepositoryScope[]>;
  /** Canonical GitHub hostnames configured in workspace projects (includes custom GHES domains). */
  readonly allowedGitHubHosts: ReadonlySet<string>;
  /** Canonical GitLab hostnames configured in workspace projects (includes custom self-hosted domains). */
  readonly allowedGitLabHosts: ReadonlySet<string>;
  /** Canonical Bitbucket hostnames configured in workspace projects. */
  readonly allowedBitbucketHosts: ReadonlySet<string>;
  /** Canonical Azure DevOps hostnames configured in workspace projects. */
  readonly allowedAzureDevOpsHosts: ReadonlySet<string>;
  /** Canonical Gitea/Forgejo hostnames (including explicit ports) configured in workspace projects. */
  readonly allowedGiteaHosts: ReadonlySet<string>;
}

const PullRequestChipSurfaceContext = createContext<PullRequestChipSurface | null>(null);

/** GitHub hostnames configured across workspace projects (for parsing custom-domain GHES PR links). */
export function useAllowedGitHubHosts(): ReadonlySet<string> | undefined {
  return useContext(PullRequestChipSurfaceContext)?.allowedGitHubHosts;
}

/** GitLab hostnames configured across workspace projects (for parsing custom-domain GitLab MR links). */
export function useAllowedGitLabHosts(): ReadonlySet<string> | undefined {
  return useContext(PullRequestChipSurfaceContext)?.allowedGitLabHosts;
}

/** Bitbucket hostnames configured across workspace projects. */
export function useAllowedBitbucketHosts(): ReadonlySet<string> | undefined {
  return useContext(PullRequestChipSurfaceContext)?.allowedBitbucketHosts;
}

/** Azure DevOps hostnames configured across workspace projects. */
export function useAllowedAzureDevOpsHosts(): ReadonlySet<string> | undefined {
  return useContext(PullRequestChipSurfaceContext)?.allowedAzureDevOpsHosts;
}

/** Gitea/Forgejo hostnames configured across workspace projects (for parsing custom-domain PR links). */
export function useAllowedGiteaHosts(): ReadonlySet<string> | undefined {
  return useContext(PullRequestChipSurfaceContext)?.allowedGiteaHosts;
}

/** How often a pull request a link on screen points at is read while the user looks. */
const PULL_REQUEST_LINK_ON_SCREEN_POLL_INTERVAL_MS = 60_000;

/**
 * What one chip should look like and, where the workspace can read it, what the
 * card would address. A repository no project here points at still gets a chip,
 * drawn as an open pull request in the muted tone that says "state unknown".
 */
export function usePullRequestChip(
  url: string,
  repository: string,
  number: number,
): {
  readonly state: PullRequestChipState | null;
  readonly payload: PullRequestHoverCardPayload | null;
} {
  const surface = useContext(PullRequestChipSurfaceContext);
  const host = canonicalHostFromUrl(url) ?? "github.com";
  const subject = { url, host, repository, number };
  const key = pullRequestRecordKey(subject);
  const surfaceState = (key === null ? undefined : surface?.stateByKey.get(key)) ?? null;
  const scopes = surface?.scopesByRepository.get(repositoryScopeMapKey(host, repository));
  // The card reads on the computer the surface's answer came from where it
  // can, so the card and the chip weigh their reads on one clock.
  const scope =
    scopes?.find((candidate) => candidate.environmentId === surfaceState?.environmentId) ??
    scopes?.[0] ??
    null;
  // What a computer last heard about it, whoever asked. Read times are only
  // weighed on one computer's clock: the one behind the surface's answer, else
  // the one that reads this repository. A link nothing here reads (in an
  // agent's transcript, say) still shows what any computer heard.
  const environmentId = surfaceState?.environmentId ?? scope?.environmentId ?? null;
  const recordOnComputer = usePullRequestRecord(environmentId, subject);
  const recordAnywhere = usePullRequestRecordOnAnyComputer(environmentId === null ? subject : null);
  const record = recordOnComputer ?? recordAnywhere;
  const recordState = useMemo(() => (record ? chipStateFromRecord(record) : null), [record]);
  const state = newerChipState(surfaceState?.state ?? null, recordState);
  return useMemo(
    () => ({
      state,
      payload:
        scope === null
          ? null
          : {
              environmentId: scope.environmentId,
              reference: {
                projectId: scope.projectId,
                host: scope.host,
                repository: scope.repository,
                number,
              },
              state: state?.state ?? "open",
              isDraft: state?.isDraft ?? false,
              autoMergeEnabled: state?.autoMergeEnabled ?? false,
              // Another computer's clock says nothing next to the card's read.
              observedAt:
                scope.environmentId === environmentId ? (state?.observedAt ?? null) : null,
            },
    }),
    [environmentId, number, scope, state],
  );
}

/**
 * Keeps the pull request a link on screen points at read while the user looks,
 * so the link says what it is now even where nothing else here reads it. Reads
 * of one repository travel together, and a merged one is never read again.
 * Renders nothing; outside the app's query client (a bare render) it does
 * nothing either.
 */
export function PullRequestLinkRead({
  payload,
}: {
  readonly payload: PullRequestHoverCardPayload;
}) {
  return useContext(QueryClientContext) ? <PullRequestLinkReadQuery payload={payload} /> : null;
}

function PullRequestLinkReadQuery({ payload }: { readonly payload: PullRequestHoverCardPayload }) {
  const attended = useSurfaceAttended();
  const host = canonicalSourceControlHost(payload.reference.host) ?? "github.com";
  useQuery({
    ...pullRequestLookupQueryOptions(
      {
        key: `${host}/${payload.reference.repository.toLowerCase()}#${payload.reference.number}`,
        environmentId: payload.environmentId,
        projectId: payload.reference.projectId,
        host,
        repository: payload.reference.repository,
        item: { number: payload.reference.number },
      },
      "active",
    ),
    enabled: attended,
    refetchInterval: (query) =>
      attended &&
      query.state.data?.supported !== false &&
      query.state.data?.pullRequest?.state !== "merged"
        ? query.state.data?.pullRequest?.state === "closed"
          ? PULL_REQUEST_WATCH_CLOSED_MS
          : PULL_REQUEST_LINK_ON_SCREEN_POLL_INTERVAL_MS
        : false,
  });
  return null;
}

/**
 * A chip's half of the card: a trigger carrying its pull request as payload.
 * Renders its child untouched where the surface has no card, or where the
 * workspace cannot read this repository and there would be nothing to show.
 */
export function PullRequestHoverCard({
  payload,
  children,
}: {
  readonly payload: PullRequestHoverCardPayload | null;
  readonly children: ReactNode;
}) {
  const surface = useContext(PullRequestChipSurfaceContext);
  if (surface === null || payload === null) {
    return <>{children}</>;
  }
  return (
    <PreviewCardTrigger
      handle={surface.handle}
      delay={HOVER_CARD_DELAY_MS}
      closeDelay={120}
      payload={payload}
      render={children as never}
    />
  );
}

const NO_THREAD_PULL_REQUESTS: readonly ThreadPullRequest[] = [];

/**
 * A surface's card and the two lookups its chips read: which state a pull
 * request is in, and which checkout could read it. Both are computed once here
 * rather than per chip, so a transcript full of references costs one
 * subscription.
 */
export function PullRequestHoverCardProvider({
  threadPullRequests = NO_THREAD_PULL_REQUESTS,
  environmentId,
  children,
}: {
  /**
   * The thread's pull requests, its own and the ones its agent opened, whose
   * state the listings may not carry: a checkout reports a merge long before
   * the merged listing is re-read, and a lookup still knows one that fell off.
   */
  readonly threadPullRequests?: readonly ThreadPullRequest[];
  /** The computer the thread runs on, which read its pull requests. */
  readonly environmentId: EnvironmentId;
  readonly children: ReactNode;
}) {
  const [handle] = useState(() => createPreviewCardHandle<PullRequestHoverCardPayload>());
  const entries = useLoadedPullRequestEntries();
  const projects = useStore(useShallow(selectWorkspaceProjectsAcrossEnvironments));

  const stateByKey = useMemo(() => {
    const byKey = new Map<string, SurfaceChipState>();
    for (const entry of entries) {
      const key = pullRequestRecordKey(entry);
      if (key === null) continue;
      const row: SurfaceChipState = {
        environmentId: entry.environmentId,
        state: {
          state: entry.state,
          isDraft: entry.isDraft,
          autoMergeEnabled: entry.autoMergeEnabled === true,
          observedAt: entry.observedAt === undefined ? null : Date.parse(entry.observedAt),
        },
      };
      const held = byKey.get(key);
      // Where two computers list it, a row that saw a merge is kept (a merge
      // is never undone, so no clocks need comparing), else the thread's own
      // computer's row.
      const replaces =
        held === undefined ||
        (isMerged(held) !== isMerged(row) ? isMerged(row) : held.environmentId !== environmentId);
      if (replaces) byKey.set(key, row);
    }
    // The thread's own resolution wins: it is the read that can see a branch
    // land without waiting for the settled listing to come round again, and
    // the one that still knows a pull request the listings no longer carry.
    // Short of a merge another computer has seen.
    for (const pullRequest of threadPullRequests) {
      const key = pullRequestRecordKey(pullRequest);
      if (key === null) continue;
      const row: SurfaceChipState = {
        environmentId,
        state: {
          state: pullRequest.state,
          isDraft: pullRequest.isDraft,
          autoMergeEnabled: pullRequest.autoMergeEnabled,
          observedAt: pullRequest.observedAt,
        },
      };
      const held = byKey.get(key);
      if (held === undefined || !isMerged(held) || isMerged(row)) byKey.set(key, row);
    }
    return byKey;
  }, [entries, environmentId, threadPullRequests]);

  const {
    scopesByRepository,
    allowedGitHubHosts,
    allowedGitLabHosts,
    allowedBitbucketHosts,
    allowedAzureDevOpsHosts,
    allowedGiteaHosts,
  } = useMemo(() => {
    const byRepository = new Map<string, PullRequestRepositoryScope[]>();
    const githubHosts = new Set<string>();
    const gitlabHosts = new Set<string>();
    const bitbucketHosts = new Set<string>();
    const azureDevOpsHosts = new Set<string>();
    const giteaHosts = new Set<string>();
    for (const project of projects) {
      const repository = projectRepository(project);
      const provider = projectProviderKind(project);
      if (
        repository === null ||
        (provider !== "github" &&
          provider !== "gitlab" &&
          provider !== "bitbucket" &&
          provider !== "azure-devops" &&
          provider !== "gitea")
      ) {
        continue;
      }
      const host =
        projectRepositoryHost(project) ??
        (provider === "gitlab"
          ? "gitlab.com"
          : provider === "bitbucket"
            ? "bitbucket.org"
            : provider === "azure-devops"
              ? "dev.azure.com"
              : provider === "github"
                ? "github.com"
                : null);
      if (host === null) {
        continue;
      }
      if (provider === "gitlab") {
        gitlabHosts.add(host);
      } else if (provider === "bitbucket") {
        bitbucketHosts.add(host);
      } else if (provider === "azure-devops") {
        azureDevOpsHosts.add(host);
      } else if (provider === "gitea") {
        giteaHosts.add(host);
      } else {
        githubHosts.add(host);
      }
      const mapKey = repositoryScopeMapKey(host, repository);
      const scopes = byRepository.get(mapKey) ?? [];
      // One project per computer is all a read needs.
      if (scopes.some((scope) => scope.environmentId === project.environmentId)) continue;
      scopes.push({
        environmentId: project.environmentId,
        projectId: project.id,
        host,
        repository,
      });
      byRepository.set(mapKey, scopes);
    }
    return {
      scopesByRepository: byRepository,
      allowedGitHubHosts: githubHosts,
      allowedGitLabHosts: gitlabHosts,
      allowedBitbucketHosts: bitbucketHosts,
      allowedAzureDevOpsHosts: azureDevOpsHosts,
      allowedGiteaHosts: giteaHosts,
    };
  }, [projects]);

  const surface = useMemo<PullRequestChipSurface>(
    () => ({
      handle,
      scopesByRepository,
      stateByKey,
      allowedGitHubHosts,
      allowedGitLabHosts,
      allowedBitbucketHosts,
      allowedAzureDevOpsHosts,
      allowedGiteaHosts,
    }),
    [
      allowedAzureDevOpsHosts,
      allowedBitbucketHosts,
      allowedGiteaHosts,
      allowedGitHubHosts,
      allowedGitLabHosts,
      handle,
      scopesByRepository,
      stateByKey,
    ],
  );

  return (
    <PullRequestChipSurfaceContext.Provider value={surface}>
      {children}
      <PreviewCard handle={handle}>
        {({ payload }: { payload: PullRequestHoverCardPayload | undefined }) => (
          <PreviewCardPopup
            side="top"
            sideOffset={8}
            align="start"
            className="w-[372px] max-w-[calc(100vw-2rem)] rounded-md p-2.5 text-left shadow-none elevate-popover"
            data-testid="pull-request-hover-card"
          >
            {payload ? <PullRequestHoverCardContent {...payload} /> : null}
          </PreviewCardPopup>
        )}
      </PreviewCard>
    </PullRequestChipSurfaceContext.Provider>
  );
}

function PullRequestHoverCardContent({
  environmentId,
  reference,
  state,
  isDraft,
  autoMergeEnabled,
  observedAt,
}: PullRequestHoverCardPayload) {
  const attended = useSurfaceAttended();
  const nowMs = useRelativeTimeTick(60_000);
  const query = useQuery(pullRequestDetailQueryOptions({ environmentId, reference, attended }));
  const detail = query.data;
  // The newer read says what state it is in: this detail, or the chip's word.
  const stateSource = pullRequestDetailOutranksListing({
    listed: { state, observedAt },
    detail,
    detailCurrent: query.status === "success" && (query.isFetchedAfterMount || !query.isStale),
  })
    ? detail
    : undefined;
  const tone = pullRequestBadgeTone(
    stateSource?.state ?? state,
    stateSource?.isDraft ?? isDraft,
    stateSource ? pullRequestArmedToMerge(stateSource) : autoMergeEnabled,
  );
  const settledAt = detail ? (detail.mergedAt ?? detail.closedAt) : null;
  const timestamp = detail ? formatRelativeTimeLabel(settledAt ?? detail.updatedAt, nowMs) : null;
  const host = canonicalSourceControlHost(reference.host);
  const repositoryLabel =
    host &&
    host !== "github.com" &&
    host !== "gitlab.com" &&
    host !== "bitbucket.org" &&
    host !== "dev.azure.com"
      ? `${host}/${reference.repository}`
      : reference.repository;

  return (
    <>
      <div className="flex min-w-0 items-center gap-2">
        <span
          className={cn(
            // The tone tints its own background rather than naming a second
            // colour: one table decides what open, merged and closed look like.
            "inline-flex shrink-0 items-center gap-1 rounded-full bg-[color-mix(in_srgb,currentColor_14%,transparent)] px-1.5 font-medium",
            tone.className,
          )}
        >
          <tone.Icon aria-hidden className="size-3" />
          {tone.label}
        </span>
        <span className="min-w-0 truncate font-mono text-muted-foreground">
          {repositoryLabel} #{reference.number}
        </span>
        {timestamp ? (
          <span className="ml-auto shrink-0 text-muted-foreground">{timestamp}</span>
        ) : null}
      </div>
      <p
        className={cn(
          "mt-1.5 line-clamp-2 font-semibold text-[13px] leading-snug",
          detail ? "text-foreground" : "text-muted-foreground",
        )}
      >
        {detail?.title ?? "Loading…"}
      </p>
      {detail ? (
        <div className="mt-2 flex min-w-0 items-center gap-1.5 text-muted-foreground">
          <PullRequestActorAvatar actor={detail.author} />
          <span className="min-w-0 truncate">{detail.author?.login ?? "ghost"}</span>
          <span className="ml-auto flex shrink-0 items-center gap-1.5">
            <span className="rounded-sm bg-muted px-1.5 font-mono">
              <DiffStatLabel
                additions={detail.additions}
                deletions={detail.deletions}
                separator="space"
              />
            </span>
            <span className="rounded-sm bg-muted px-1.5 font-mono">
              {detail.changedFiles} {detail.changedFiles === 1 ? "file" : "files"}
            </span>
          </span>
        </div>
      ) : null}
    </>
  );
}
