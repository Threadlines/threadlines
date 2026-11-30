/**
 * Dedicated Swarm view inside the Agents panel (Antigravity `/swarm`),
 * mirroring WorkflowRunPanel's chrome: header with back button and live/last-
 * recorded status, underline tabs (Overview, Roster, Board), per-member
 * transcript drill-in, and filterable board feed.
 */
import type {
  EnvironmentId,
  SwarmBoardPost,
  SwarmMember,
  SwarmOverviewAttention,
  SwarmOverviewRef,
  SwarmOverviewWorkstream,
  SwarmSnapshot,
  ThreadId,
} from "@threadlines/contracts";
import { ChevronLeftIcon, ChevronRightIcon, NetworkIcon, RefreshCwIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef } from "react";

import {
  selectAgentsPanelSwarm,
  type SwarmSelection,
  type SwarmViewTab,
} from "../../agentsPanelStore";
import { cn } from "~/lib/utils";
import ChatMarkdown from "../ChatMarkdown";
import { RelativeTimeLabel } from "../RelativeTimeLabel";
import { Button } from "../ui/button";
import { moveBetweenTabs } from "../ui/page-tabs";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { LiveNode, SectionLabel } from "../ui/threadline";
import { SubagentTranscript, type SubagentTranscriptPageReader } from "./SubagentTranscript";
import { readSwarmMemberTranscriptPage } from "./swarmClient";

const TABS: ReadonlyArray<{ readonly id: SwarmViewTab; readonly label: string }> = [
  { id: "overview", label: "Overview" },
  { id: "roster", label: "Roster" },
  { id: "board", label: "Board" },
];

const ALL_FILTER_VALUE = "__all__";

function pluralize(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

export function formatSwarmSummaryMeta(swarm: SwarmSnapshot): string {
  const parts: Array<string> = [];
  const taskWorkers = swarm.members.filter(
    (member) => !member.isCoordinator && !member.isRoleWorker,
  );
  const working = taskWorkers.filter((member) => member.state === "working").length;
  const waiting = taskWorkers.filter((member) => member.state === "waiting").length;
  if (swarm.sessionLive && working > 0) {
    parts.push(`${working} working`);
    if (waiting > 0) parts.push(`${waiting} waiting`);
  } else if (swarm.totalWorkerCount > 0) {
    parts.push(pluralize(swarm.totalWorkerCount, "worker"));
  } else {
    parts.push(pluralize(swarm.members.length, "member"));
  }
  const postTotal = Math.max(swarm.headSeq, swarm.posts.length);
  if (postTotal > 0) {
    parts.push(pluralize(postTotal, "post"));
  }
  if (swarm.membersTruncated) {
    parts.push(`first ${swarm.members.length} of ${swarm.totalRosterEntries}`);
  }
  return parts.join(" · ");
}

function SwarmMemberDot({
  member,
  sessionLive,
  className,
}: {
  readonly member: SwarmMember;
  readonly sessionLive: boolean;
  readonly className?: string;
}) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "block shrink-0 rounded-full",
        member.lastError !== undefined
          ? "bg-destructive"
          : sessionLive && member.state === "working"
            ? "bg-primary-graph"
            : member.state === "killed"
              ? "bg-muted-foreground/30"
              : "bg-muted-foreground/45",
        className ?? "size-1.5",
      )}
    />
  );
}

function WorkstreamDot({ state }: { readonly state: SwarmOverviewWorkstream["state"] }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "block size-1.5 shrink-0 rounded-full",
        state === "active" && "bg-primary-graph",
        state === "blocked" && "bg-amber-500",
        state === "review" && "bg-amber-500",
        state === "failed" && "bg-destructive",
        state === "done" && "bg-muted-foreground/40",
        state === "queued" && "border border-muted-foreground/45",
      )}
    />
  );
}

function AttentionDot({ kind }: { readonly kind: SwarmOverviewAttention["kind"] }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "block size-1.5 shrink-0 rounded-full",
        (kind === "failure" || kind === "error") && "bg-destructive",
        (kind === "decision" || kind === "review" || kind === "stuck" || kind === "quota") &&
          "bg-amber-500",
        kind === "fyi" && "bg-muted-foreground/45",
      )}
    />
  );
}

function memberStateWord(member: SwarmMember, sessionLive: boolean): string {
  if (!sessionLive && member.state === "working") return "last working";
  if (member.state === "waiting" && member.wakeMode === "mentions") return "waiting for @mentions";
  if (member.state === "waiting" && member.wakeMode === "anything") return "waiting for posts";
  return member.state;
}

function memberMetaLine(member: SwarmMember, sessionLive: boolean): string {
  const parts: Array<string> = [memberStateWord(member, sessionLive)];
  if (member.model) parts.push(member.model);
  if (member.workspace) parts.push(member.workspace);
  if (member.postCount > 0) parts.push(pluralize(member.postCount, "post"));
  if (member.unreadCount > 0 && !member.isCoordinator && member.state !== "killed") {
    parts.push(`${member.unreadCount} unread`);
  }
  return parts.join(" · ");
}

function RefChips({
  refs,
  onOpenRef,
}: {
  readonly refs: ReadonlyArray<SwarmOverviewRef>;
  readonly onOpenRef: (ref: SwarmOverviewRef) => void;
}) {
  if (refs.length === 0) return null;
  return (
    <span className="mt-1 flex flex-wrap gap-1.5">
      {refs.map((ref, idx) => (
        <button
          key={ref.kind === "seq" ? `seq-${ref.seq}-${idx}` : `member-${ref.memberId}-${idx}`}
          type="button"
          className="rounded-sm px-1 font-mono text-[10.5px] text-primary-readable tabular-nums outline-none hover:underline focus-ring"
          onClick={() => onOpenRef(ref)}
        >
          {ref.kind === "seq" ? `#${ref.seq}` : `@${ref.memberLabel}`}
        </button>
      ))}
    </span>
  );
}

function SwarmOverviewTab({
  swarm,
  onOpenMember,
  onOpenRef,
  onOpenBoard,
}: {
  readonly swarm: SwarmSnapshot;
  readonly onOpenMember: (memberId: string) => void;
  readonly onOpenRef: (ref: SwarmOverviewRef) => void;
  readonly onOpenBoard: () => void;
}) {
  const overview = swarm.overview;
  const taskWorkers = useMemo(
    () => swarm.members.filter((member) => !member.isCoordinator && !member.isRoleWorker),
    [swarm.members],
  );
  const openingGoal = useMemo(() => {
    if (overview?.headline) return overview.headline;
    const brief = swarm.posts.find(
      (post) => post.kind === "brief" || post.agentId === swarm.coordinatorId,
    );
    if (brief?.text.trim()) {
      const firstLine = brief.text.split("\n").find((line) => line.trim().length > 0) ?? brief.text;
      return firstLine.trim();
    }
    return swarm.title ?? null;
  }, [overview?.headline, swarm.coordinatorId, swarm.posts, swarm.title]);

  const counts = useMemo(() => {
    let working = 0;
    let waiting = 0;
    let stopped = 0;
    let killed = 0;
    for (const worker of taskWorkers) {
      if (worker.state === "working") working += 1;
      else if (worker.state === "waiting") waiting += 1;
      else if (worker.state === "stopped") stopped += 1;
      else killed += 1;
    }
    return { working, waiting, stopped, killed };
  }, [taskWorkers]);

  return (
    <div className="divide-y divide-border/40" data-swarm-tab="overview">
      <div className="space-y-1.5 px-3 py-2.5">
        {openingGoal ? (
          <p className="text-[13px] leading-5 font-medium text-foreground">{openingGoal}</p>
        ) : null}
        {overview?.phase ? (
          <p className="font-mono text-[11px] text-muted-foreground tabular-nums">
            {overview.phase.total > 0
              ? `Phase ${overview.phase.index} of ${overview.phase.total} · ${overview.phase.label}`
              : overview.phase.label}
          </p>
        ) : null}
        {!overview || counts.stopped > 0 || counts.killed > 0 ? (
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[11px] text-muted-foreground tabular-nums">
            <span>
              {swarm.sessionLive ? `${counts.working} working` : `${taskWorkers.length} workers`}
            </span>
            {swarm.sessionLive ? <span>{`· ${counts.waiting} waiting`}</span> : null}
            {counts.stopped > 0 ? <span>{`· ${counts.stopped} stopped`}</span> : null}
            {counts.killed > 0 ? <span>{`· ${counts.killed} killed`}</span> : null}
            <span>{`· ${pluralize(Math.max(swarm.headSeq, swarm.posts.length), "post")}`}</span>
          </div>
        ) : null}
        {!swarm.sessionLive ? (
          <p className="text-[11.5px] text-muted-foreground">
            Session is not running. Showing the last recorded swarm state from disk.
          </p>
        ) : null}
        {overview?.stale ? (
          <p className="text-[11.5px] text-muted-foreground">
            Overview summary is behind the newest board posts.
          </p>
        ) : null}
        {swarm.membersTruncated ? (
          <p className="text-[11.5px] text-muted-foreground tabular-nums">
            Showing {swarm.members.length} of {swarm.totalRosterEntries} roster entries.
          </p>
        ) : null}
      </div>

      {overview && overview.attention.length > 0 ? (
        <section aria-label="Attention">
          <SectionLabel className="px-3 py-1.5" tick={false}>
            Needs attention
          </SectionLabel>
          <ul className="divide-y divide-border/40">
            {overview.attention.map((item) => (
              <li key={item.id} className="grid grid-cols-[auto_minmax(0,1fr)] gap-2 px-3 py-2">
                <span className="flex h-5 items-center">
                  <AttentionDot kind={item.kind} />
                </span>
                <div className="min-w-0">
                  <div className="flex min-w-0 items-baseline gap-1.5">
                    <span className="min-w-0 text-[12.5px] leading-5 font-medium text-foreground">
                      {item.title}
                    </span>
                    <span className="shrink-0 font-mono text-[10px] text-muted-foreground uppercase">
                      {item.kind}
                    </span>
                  </div>
                  {item.why ? (
                    <p className="mt-0.5 text-[12px] leading-4.5 text-muted-foreground">
                      {item.why}
                    </p>
                  ) : null}
                  <RefChips refs={item.refs} onOpenRef={onOpenRef} />
                </div>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {overview && overview.workstreams.length > 0 ? (
        <section aria-label="Workstreams">
          <SectionLabel className="px-3 py-1.5" tick={false}>
            Workstreams
          </SectionLabel>
          <ul className="divide-y divide-border/40">
            {overview.workstreams.map((stream) => (
              <li key={stream.id} className="grid grid-cols-[auto_minmax(0,1fr)] gap-2 px-3 py-2">
                <span className="flex h-5 items-center">
                  <WorkstreamDot state={stream.state} />
                </span>
                <div className="min-w-0">
                  <div className="flex min-w-0 items-baseline justify-between gap-2">
                    <span className="min-w-0 truncate text-[12.5px] leading-5 font-medium text-foreground">
                      {stream.title}
                    </span>
                    <span className="shrink-0 font-mono text-[10.5px] text-muted-foreground">
                      {stream.state}
                    </span>
                  </div>
                  {stream.owners.length > 0 ? (
                    <div className="mt-0.5 flex flex-wrap gap-1.5">
                      {stream.owners.map((owner) => (
                        <button
                          key={owner.id}
                          type="button"
                          className="font-mono text-[11px] text-muted-foreground outline-none hover:text-foreground focus-ring"
                          onClick={() => onOpenMember(owner.id)}
                        >
                          @{owner.label}
                        </button>
                      ))}
                    </div>
                  ) : null}
                  {stream.note ? (
                    <p className="mt-0.5 text-[12px] leading-4.5 text-muted-foreground">
                      {stream.note}
                    </p>
                  ) : null}
                  <RefChips refs={stream.refs} onOpenRef={onOpenRef} />
                </div>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {overview && overview.milestones.length > 0 ? (
        <section aria-label="Milestones">
          <SectionLabel className="px-3 py-1.5" tick={false}>
            Milestones
          </SectionLabel>
          <ul className="divide-y divide-border/40">
            {overview.milestones.map((item) => (
              <li key={item.id} className="px-3 py-2">
                <p className="text-[12.5px] leading-5 text-foreground/90">{item.text}</p>
                <RefChips refs={item.refs} onOpenRef={onOpenRef} />
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {overview && overview.risks.length > 0 ? (
        <section aria-label="Risks">
          <SectionLabel className="px-3 py-1.5" tick={false}>
            Risks
          </SectionLabel>
          <ul className="divide-y divide-border/40">
            {overview.risks.map((item) => (
              <li key={item.id} className="px-3 py-2">
                <p className="text-[12.5px] leading-5 text-foreground/90">{item.text}</p>
                <RefChips refs={item.refs} onOpenRef={onOpenRef} />
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {!overview && taskWorkers.length > 0 ? (
        <section aria-label="Workers">
          <SectionLabel className="px-3 py-1.5" tick={false}>
            Workers
          </SectionLabel>
          <ul className="divide-y divide-border/40">
            {taskWorkers.map((member) => {
              const body = (
                <>
                  <span className="flex h-5 items-center">
                    <SwarmMemberDot member={member} sessionLive={swarm.sessionLive} />
                  </span>
                  <span className="min-w-0">
                    <span className="block truncate text-[12.5px] leading-5 font-medium text-foreground">
                      @{member.name}
                    </span>
                    <span className="block truncate font-mono text-[10.5px] leading-4 text-muted-foreground tabular-nums">
                      {memberMetaLine(member, swarm.sessionLive)}
                    </span>
                    {member.lastError ? (
                      <span className="block truncate text-[11.5px] leading-4 text-destructive">
                        {member.lastError}
                      </span>
                    ) : member.latestActivity ? (
                      <span className="block truncate text-[11.5px] leading-4 text-muted-foreground">
                        {member.latestActivity}
                      </span>
                    ) : null}
                  </span>
                  {member.canOpenTranscript ? (
                    <ChevronRightIcon
                      aria-hidden="true"
                      className="mt-1 size-3 text-muted-foreground/45 group-hover/swarm-member:text-muted-foreground"
                    />
                  ) : (
                    <span />
                  )}
                </>
              );
              return (
                <li key={member.id}>
                  {member.canOpenTranscript ? (
                    <button
                      type="button"
                      className="group/swarm-member grid w-full min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-2 px-3 py-1.5 text-left outline-none hover:bg-foreground/[0.03] focus-ring"
                      onClick={() => onOpenMember(member.id)}
                    >
                      {body}
                    </button>
                  ) : (
                    <div className="grid w-full min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-2 px-3 py-1.5 text-left">
                      {body}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
          {swarm.posts.length > 0 ? (
            <div className="px-3 py-2">
              <Button type="button" variant="ghost" size="xs" onClick={onOpenBoard}>
                Open board ({pluralize(Math.max(swarm.headSeq, swarm.posts.length), "post")})
              </Button>
            </div>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}

function SwarmMemberRow({
  member,
  sessionLive,
  onOpen,
}: {
  readonly member: SwarmMember;
  readonly sessionLive: boolean;
  readonly onOpen: (memberId: string) => void;
}) {
  const meta = memberMetaLine(member, sessionLive);
  const showRoleTag =
    (member.isCoordinator || member.isRoleWorker) &&
    member.role.trim().toLowerCase() !== member.name.trim().toLowerCase();
  const content = (
    <>
      <span className="flex h-5 items-center">
        <SwarmMemberDot member={member} sessionLive={sessionLive} />
      </span>
      <span className="min-w-0">
        <span className="flex min-w-0 items-baseline gap-1.5">
          <span className="min-w-0 truncate text-[12.5px] leading-5 font-medium text-foreground">
            @{member.name}
          </span>
          {showRoleTag ? (
            <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
              {member.role}
            </span>
          ) : null}
        </span>
        <span className="block truncate font-mono text-[10.5px] leading-4 text-muted-foreground tabular-nums">
          {meta}
        </span>
        {member.lastError ? (
          <span className="block truncate text-[11.5px] leading-4 text-destructive">
            {member.lastError}
          </span>
        ) : member.latestActivity ? (
          <span className="block truncate text-[11.5px] leading-4 text-muted-foreground">
            {member.latestActivity}
          </span>
        ) : null}
      </span>
      {member.canOpenTranscript ? (
        <ChevronRightIcon
          aria-hidden="true"
          className="mt-1 size-3 text-muted-foreground/45 group-hover/swarm-member:text-muted-foreground"
        />
      ) : (
        <span />
      )}
    </>
  );

  if (member.canOpenTranscript) {
    return (
      <li>
        <button
          type="button"
          className="group/swarm-member grid w-full min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-2 px-3 py-1.5 text-left outline-none hover:bg-foreground/[0.03] focus-ring"
          onClick={() => onOpen(member.id)}
          data-swarm-roster-member={member.id}
        >
          {content}
        </button>
      </li>
    );
  }
  return (
    <li data-swarm-roster-member={member.id}>
      <div className="grid w-full min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-2 px-3 py-1.5 text-left">
        {content}
      </div>
    </li>
  );
}

function SwarmRosterTab({
  swarm,
  onOpenMember,
}: {
  readonly swarm: SwarmSnapshot;
  readonly onOpenMember: (memberId: string) => void;
}) {
  const coordinator = swarm.members.filter((member) => member.isCoordinator);
  const workers = swarm.members.filter((member) => !member.isCoordinator && !member.isRoleWorker);
  const roleWorkers = swarm.members.filter(
    (member) => !member.isCoordinator && member.isRoleWorker,
  );

  if (swarm.members.length === 0) {
    return <p className="px-3 py-6 text-[12px] text-muted-foreground">No swarm members yet.</p>;
  }

  return (
    <div className="py-1" data-swarm-tab="roster">
      {workers.length > 0 ? (
        <section aria-label="Workers" className="pb-1">
          <SectionLabel className="px-3 py-1.5" tick={false}>
            Workers
          </SectionLabel>
          <ul className="divide-y divide-border/40">
            {workers.map((member) => (
              <SwarmMemberRow
                key={member.id}
                member={member}
                sessionLive={swarm.sessionLive}
                onOpen={onOpenMember}
              />
            ))}
          </ul>
        </section>
      ) : null}
      {coordinator.length > 0 ? (
        <section aria-label="Coordinator" className="pb-1">
          <SectionLabel className="px-3 py-1.5" tick={false}>
            Coordinator
          </SectionLabel>
          <ul className="divide-y divide-border/40">
            {coordinator.map((member) => (
              <SwarmMemberRow
                key={member.id}
                member={member}
                sessionLive={swarm.sessionLive}
                onOpen={onOpenMember}
              />
            ))}
          </ul>
        </section>
      ) : null}
      {roleWorkers.length > 0 ? (
        <section aria-label="Support roles" className="pb-1">
          <SectionLabel className="px-3 py-1.5" tick={false}>
            Support
          </SectionLabel>
          <ul className="divide-y divide-border/40">
            {roleWorkers.map((member) => (
              <SwarmMemberRow
                key={member.id}
                member={member}
                sessionLive={swarm.sessionLive}
                onOpen={onOpenMember}
              />
            ))}
          </ul>
        </section>
      ) : null}
      {swarm.membersTruncated ? (
        <p className="px-3 py-2 text-[11.5px] text-muted-foreground tabular-nums">
          Showing {swarm.members.length} of {swarm.totalRosterEntries} roster entries.
        </p>
      ) : null}
    </div>
  );
}

function SwarmMemberDetail({
  environmentId,
  threadId,
  swarm,
  member,
  cwd,
  visible,
  onBack,
  onFilterBoardByMember,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly swarm: SwarmSnapshot;
  readonly member: SwarmMember;
  readonly cwd: string | undefined;
  readonly visible: boolean;
  readonly onBack: () => void;
  readonly onFilterBoardByMember: (memberId: string) => void;
}) {
  const running = visible && swarm.sessionLive && member.state === "working";
  const readPage = useCallback<SubagentTranscriptPageReader>(
    (page) =>
      readSwarmMemberTranscriptPage({
        environmentId,
        threadId,
        swarmId: swarm.swarmId,
        memberId: member.id,
        ...(page.limit !== undefined ? { limit: page.limit } : {}),
        ...(page.offset !== undefined ? { offset: page.offset } : {}),
        ...(page.fromEnd !== undefined ? { fromEnd: page.fromEnd } : {}),
      }),
    [environmentId, member.id, swarm.swarmId, threadId],
  );
  const agentIds = useMemo(() => [member.id], [member.id]);

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-swarm-member-detail={member.id}>
      <div className="shrink-0 border-b border-border/60 px-3 pt-2 pb-2">
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            className="inline-flex items-center gap-0.5 rounded-sm text-[11.5px] text-muted-foreground outline-none hover:text-foreground focus-ring"
            onClick={onBack}
          >
            <ChevronLeftIcon aria-hidden="true" className="size-3" />
            All members
          </button>
          {member.postCount > 0 ? (
            <button
              type="button"
              className="rounded-sm font-mono text-[11px] text-primary-readable tabular-nums outline-none hover:underline focus-ring"
              onClick={() => onFilterBoardByMember(member.id)}
            >
              {pluralize(member.postCount, "board post")}
            </button>
          ) : null}
        </div>
        <div className="mt-1 flex min-w-0 items-center gap-2">
          <SwarmMemberDot member={member} sessionLive={swarm.sessionLive} />
          <span className="min-w-0 truncate text-[13.5px] font-semibold">@{member.name}</span>
          {member.isRoleWorker ? (
            <span className="shrink-0 font-mono text-[10.5px] text-muted-foreground">
              {member.role}
            </span>
          ) : null}
        </div>
        <p className="mt-0.5 truncate font-mono text-[10.5px] text-muted-foreground tabular-nums">
          {memberMetaLine(member, swarm.sessionLive)}
        </p>
        {member.lastError ? (
          <p className="mt-1 text-[12px] text-destructive">{member.lastError}</p>
        ) : null}
      </div>
      {member.canOpenTranscript ? (
        <SubagentTranscript
          key={`${swarm.swarmId}:${member.id}`}
          environmentId={environmentId}
          threadId={threadId}
          agentIds={agentIds}
          readPage={readPage}
          follow={running}
          scrollable
          cwd={cwd}
          fallbackBody={member.latestActivity ?? null}
          className="min-h-0 flex-1"
        />
      ) : (
        <p className="px-3 py-6 text-[12px] text-muted-foreground">
          Transcript is not available for this member.
        </p>
      )}
    </div>
  );
}

function SwarmBoardPostRow({
  post,
  cwd,
  highlighted,
  onSelectAgent,
}: {
  readonly post: SwarmBoardPost;
  readonly cwd: string | undefined;
  readonly highlighted: boolean;
  readonly onSelectAgent: (agentId: string) => void;
}) {
  return (
    <article
      className={cn("px-3 py-2.5 transition-colors", highlighted && "bg-foreground/[0.04]")}
      data-swarm-post-seq={post.seq}
      data-swarm-post-highlighted={highlighted ? "true" : undefined}
    >
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <button
          type="button"
          className="truncate text-[12.5px] font-medium text-foreground outline-none hover:underline focus-ring"
          onClick={() => onSelectAgent(post.agentId)}
        >
          @{post.agent}
        </button>
        <span className="font-mono text-[10.5px] text-muted-foreground tabular-nums">
          #{post.seq}
        </span>
        {post.channelId !== "main" ? (
          <span className="truncate font-mono text-[10.5px] text-muted-foreground">
            #{post.channel}
          </span>
        ) : null}
        {post.time ? (
          <span className="ml-auto shrink-0 font-mono text-[10.5px] text-muted-foreground tabular-nums">
            <RelativeTimeLabel at={post.time} />
          </span>
        ) : null}
      </div>
      <div className="mt-1 min-w-0">
        <ChatMarkdown
          text={post.text}
          cwd={cwd}
          className="text-[12.5px] leading-5 text-foreground/90"
        />
      </div>
    </article>
  );
}

function SwarmBoardTab({
  swarm,
  memberFilter,
  channelFilter,
  highlightSeq,
  cwd,
  onChangeFilters,
  onDismissHighlight,
}: {
  readonly swarm: SwarmSnapshot;
  readonly memberFilter: string | null;
  readonly channelFilter: string | null;
  readonly highlightSeq: number | null;
  readonly cwd: string | undefined;
  readonly onChangeFilters: (next: {
    readonly boardMemberFilter?: string | null;
    readonly boardChannelFilter?: string | null;
  }) => void;
  readonly onDismissHighlight: () => void;
}) {
  const listRef = useRef<HTMLDivElement | null>(null);

  const memberOptions = useMemo(() => {
    const byId = new Map<string, string>();
    for (const member of swarm.members) {
      byId.set(member.id, member.name);
    }
    for (const post of swarm.posts) {
      if (!byId.has(post.agentId)) {
        byId.set(post.agentId, post.agent);
      }
    }
    return [...byId.entries()].map(([id, label]) => ({ id, label }));
  }, [swarm.members, swarm.posts]);

  const filteredPosts = useMemo(
    () =>
      swarm.posts.filter((post) => {
        if (memberFilter !== null && post.agentId !== memberFilter) return false;
        if (channelFilter !== null && post.channelId !== channelFilter) return false;
        return true;
      }),
    [channelFilter, memberFilter, swarm.posts],
  );

  const hasFilters = memberFilter !== null || channelFilter !== null;
  const memberSelectItems = useMemo(
    () => [
      { value: ALL_FILTER_VALUE, label: "All members" },
      ...memberOptions.map((item) => ({ value: item.id, label: `@${item.label}` })),
    ],
    [memberOptions],
  );
  const channelSelectItems = useMemo(
    () => [
      { value: ALL_FILTER_VALUE, label: "All channels" },
      ...swarm.channels.map((channel) => ({ value: channel.id, label: `#${channel.label}` })),
    ],
    [swarm.channels],
  );

  useEffect(() => {
    if (highlightSeq === null || !listRef.current) return;
    const node = listRef.current.querySelector<HTMLElement>(
      `[data-swarm-post-seq="${highlightSeq}"]`,
    );
    if (node) {
      node.scrollIntoView({ block: "nearest" });
    }
  }, [highlightSeq, filteredPosts.length, swarm.targetPost?.seq]);

  const targetInList =
    highlightSeq !== null && filteredPosts.some((post) => post.seq === highlightSeq);
  const showPinnedTarget =
    highlightSeq !== null &&
    !targetInList &&
    swarm.targetPost !== undefined &&
    swarm.targetPost.seq === highlightSeq;
  const showMissingNotice =
    highlightSeq !== null && !targetInList && !showPinnedTarget && swarm.targetSeqMissing === true;

  return (
    <div ref={listRef} className="flex min-h-0 flex-1 flex-col" data-swarm-tab="board">
      <div className="sticky top-0 z-10 flex flex-wrap items-center gap-1.5 border-b border-border bg-surface-solid px-2.5 py-1.5">
        <Select
          value={memberFilter ?? ALL_FILTER_VALUE}
          items={memberSelectItems}
          onValueChange={(value) =>
            onChangeFilters({
              boardMemberFilter: value && value !== ALL_FILTER_VALUE ? value : null,
            })
          }
        >
          <SelectTrigger
            variant="ghost"
            size="xs"
            className="h-6 max-w-[160px] text-[12px] text-foreground/80"
            aria-label="Filter board by member"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectPopup>
            {memberSelectItems.map((item) => (
              <SelectItem key={item.value} value={item.value}>
                {item.label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>

        {swarm.channels.length > 1 ? (
          <Select
            value={channelFilter ?? ALL_FILTER_VALUE}
            items={channelSelectItems}
            onValueChange={(value) =>
              onChangeFilters({
                boardChannelFilter: value && value !== ALL_FILTER_VALUE ? value : null,
              })
            }
          >
            <SelectTrigger
              variant="ghost"
              size="xs"
              className="h-6 max-w-[140px] text-[12px] text-foreground/80"
              aria-label="Filter board by channel"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectPopup>
              {channelSelectItems.map((item) => (
                <SelectItem key={item.value} value={item.value}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        ) : null}

        {hasFilters ? (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={() => onChangeFilters({ boardMemberFilter: null, boardChannelFilter: null })}
          >
            Clear
          </Button>
        ) : null}

        <span className="ml-auto shrink-0 font-mono text-[10.5px] text-muted-foreground tabular-nums">
          {swarm.postsTruncated
            ? `Recent ${filteredPosts.length} of ${swarm.posts.length}`
            : pluralize(filteredPosts.length, "post")}
        </span>
      </div>

      {showMissingNotice ? (
        <div className="flex items-center justify-between gap-2 border-b border-border/60 bg-group px-3 py-1.5 text-[11.5px] text-muted-foreground">
          <span className="tabular-nums">
            Post #{highlightSeq} is outside the loaded board history.
          </span>
          <Button type="button" variant="ghost" size="xs" onClick={onDismissHighlight}>
            Dismiss
          </Button>
        </div>
      ) : null}

      {showPinnedTarget && swarm.targetPost ? (
        <div className="border-b border-border bg-group">
          <div className="flex items-center justify-between gap-2 px-3 pt-1.5">
            <span className="font-mono text-[10.5px] text-muted-foreground">
              Referenced earlier post
            </span>
            <Button type="button" variant="ghost" size="xs" onClick={onDismissHighlight}>
              Dismiss
            </Button>
          </div>
          <SwarmBoardPostRow
            post={swarm.targetPost}
            cwd={cwd}
            highlighted
            onSelectAgent={(agentId) => onChangeFilters({ boardMemberFilter: agentId })}
          />
        </div>
      ) : null}

      {filteredPosts.length === 0 ? (
        <div className="px-3 py-6 text-[12px] text-muted-foreground">
          <p>
            {hasFilters
              ? swarm.postsTruncated
                ? "No matching posts in the recent board history."
                : "No posts match the current filter."
              : "No board posts yet."}
          </p>
          {hasFilters ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="mt-2"
              onClick={() => onChangeFilters({ boardMemberFilter: null, boardChannelFilter: null })}
            >
              Show all posts
            </Button>
          ) : null}
        </div>
      ) : (
        <div className="divide-y divide-border/40">
          {filteredPosts.map((post) => (
            <SwarmBoardPostRow
              key={post.seq}
              post={post}
              cwd={cwd}
              highlighted={highlightSeq === post.seq}
              onSelectAgent={(agentId) => onChangeFilters({ boardMemberFilter: agentId })}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export function SwarmPanel({
  environmentId,
  threadId,
  swarm,
  selection,
  cwd,
  visible = true,
  onBack,
  onRefresh,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly swarm: SwarmSnapshot;
  readonly selection: SwarmSelection;
  readonly cwd: string | undefined;
  readonly visible?: boolean;
  readonly onBack: () => void;
  readonly onRefresh: () => void;
}) {
  const title = swarm.title ?? "Swarm";
  const panelId = `swarm-panel-${swarm.swarmId}`;
  const select = useCallback(
    (next: Partial<SwarmSelection>) =>
      selectAgentsPanelSwarm({
        ...selection,
        ...next,
      }),
    [selection],
  );

  const selectedMember =
    selection.memberId !== null
      ? swarm.members.find((member) => member.id === selection.memberId)
      : undefined;

  const openMember = useCallback(
    (memberId: string) => {
      const target = swarm.members.find((member) => member.id === memberId);
      if (target?.canOpenTranscript) {
        select({ tab: "roster", memberId, highlightSeq: null });
      } else {
        select({
          tab: "board",
          memberId: null,
          boardMemberFilter: memberId,
          boardChannelFilter: null,
          highlightSeq: null,
        });
      }
    },
    [select, swarm.members],
  );

  const openRef = useCallback(
    (ref: SwarmOverviewRef) => {
      if (ref.kind === "seq") {
        // Clear filters before jumping so the referenced post is never hidden.
        select({
          tab: "board",
          memberId: null,
          boardMemberFilter: null,
          boardChannelFilter: null,
          highlightSeq: ref.seq,
        });
        return;
      }
      openMember(ref.memberId);
    },
    [openMember, select],
  );

  return (
    <section
      className="flex h-full min-h-0 flex-col bg-rail"
      aria-label={`Swarm: ${title}`}
      data-agents-panel="swarm"
      data-swarm-panel-id={swarm.swarmId}
    >
      <div className="shrink-0 border-b border-border px-2 pt-1.5 pb-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="Back to agents"
            onClick={onBack}
          >
            <ChevronLeftIcon className="size-3.5" aria-hidden="true" />
          </Button>
          <NetworkIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
          <h2 className="min-w-0 truncate text-[13px] font-semibold">{title}</h2>
          {!swarm.sessionLive ? (
            <span className="shrink-0 text-[12px] text-muted-foreground">Last recorded</span>
          ) : swarm.activeWorkerCount === 0 ? (
            <span className="shrink-0 text-[12px] text-muted-foreground">Idle</span>
          ) : null}
          <span className="ml-auto flex shrink-0 items-center gap-1">
            {swarm.sessionLive && swarm.activeWorkerCount > 0 ? (
              <LiveNode className="mr-1 size-1.5" />
            ) : null}
            {!swarm.sessionLive ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label="Refresh swarm"
                onClick={onRefresh}
              >
                <RefreshCwIcon className="size-3" aria-hidden="true" />
              </Button>
            ) : null}
          </span>
        </div>
        <div className="mt-0.5 flex flex-wrap pl-8 font-mono text-[10.5px] whitespace-pre text-muted-foreground tabular-nums">
          <span>{formatSwarmSummaryMeta(swarm)}</span>
        </div>
      </div>

      <div
        role="tablist"
        aria-label="Swarm views"
        className="flex shrink-0 gap-4 border-b border-border px-3"
      >
        {TABS.map((tab) => {
          const active = selection.tab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={active}
              aria-controls={panelId}
              tabIndex={active ? 0 : -1}
              className={cn(
                "-mb-px border-b-2 py-1.5 text-[12.5px] font-medium transition-colors outline-none focus-ring",
                active
                  ? "border-foreground text-foreground"
                  : "border-transparent text-muted-foreground hover:text-foreground",
              )}
              onClick={() => select({ tab: tab.id, memberId: null })}
              onKeyDown={moveBetweenTabs}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      <div id={panelId} role="tabpanel" className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        {selection.tab === "overview" ? (
          <SwarmOverviewTab
            swarm={swarm}
            onOpenMember={openMember}
            onOpenRef={openRef}
            onOpenBoard={() => select({ tab: "board", memberId: null })}
          />
        ) : null}
        {selection.tab === "roster" ? (
          selectedMember ? (
            <SwarmMemberDetail
              environmentId={environmentId}
              threadId={threadId}
              swarm={swarm}
              member={selectedMember}
              cwd={cwd}
              visible={visible}
              onBack={() => select({ memberId: null })}
              onFilterBoardByMember={(memberId) =>
                select({
                  tab: "board",
                  memberId: null,
                  boardMemberFilter: memberId,
                  boardChannelFilter: null,
                  highlightSeq: null,
                })
              }
            />
          ) : (
            <SwarmRosterTab swarm={swarm} onOpenMember={openMember} />
          )
        ) : null}
        {selection.tab === "board" ? (
          <SwarmBoardTab
            swarm={swarm}
            memberFilter={selection.boardMemberFilter}
            channelFilter={selection.boardChannelFilter}
            highlightSeq={selection.highlightSeq}
            cwd={cwd}
            onChangeFilters={(next) => select({ ...next, highlightSeq: null })}
            onDismissHighlight={() => select({ highlightSeq: null })}
          />
        ) : null}
      </div>
    </section>
  );
}
