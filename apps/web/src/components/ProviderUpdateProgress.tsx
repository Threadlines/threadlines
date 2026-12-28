import { useLocation, useNavigate } from "@tanstack/react-router";
import {
  CheckIcon,
  CircleAlertIcon,
  CircleDashedIcon,
  LoaderCircleIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { useEffect, useRef, type ReactNode } from "react";

import {
  endProviderUpdateRun,
  stopProviderUpdateBlockersAndUpdate,
  syncProviderUpdateRun,
  takeProviderUpdateNotice,
  useProviderUpdateRunStore,
} from "../providerUpdateRunStore";
import { useServerConfig, useServerProviders } from "../rpc/serverState";
import {
  describeProviderUpdateRun,
  isProviderUpdateCandidate,
  providerUpdateGroupKey,
  selectProviderUpdateGroups,
  type ProviderUpdateProgressItem,
  type ProviderUpdateProgressStatus,
  type ProviderUpdateRunView,
} from "./ProviderUpdateLaunchNotification.logic";
import { useSecondAgentDialogStore } from "./chat/secondAgentDialogStore";
import { SETUP_ROUTE_PATH } from "./setup/firstRunGateState";
import { failureNotice, stackedThreadToast, toastManager, type NoticeAddOptions } from "./ui/toast";
import { cn } from "~/lib/utils";

const STATUS_TEXT: Record<ProviderUpdateProgressStatus, string> = {
  queued: "text-muted-foreground",
  running: "text-primary-readable",
  succeeded: "text-success",
  failed: "text-destructive",
  unchanged: "text-warning",
};

function StatusIcon({ status }: { status: ProviderUpdateProgressStatus }) {
  switch (status) {
    case "queued":
      return <CircleDashedIcon className="size-3 shrink-0 text-muted-foreground" />;
    case "running":
      return (
        <LoaderCircleIcon className="size-3 shrink-0 animate-spin text-primary-readable motion-reduce:animate-none" />
      );
    case "succeeded":
      return <CheckIcon className="size-3 shrink-0 text-success" />;
    case "failed":
      return <CircleAlertIcon className="size-3 shrink-0 text-destructive" />;
    case "unchanged":
      return <TriangleAlertIcon className="size-3 shrink-0 text-warning" />;
  }
}

/** One row per agent, with why a failed one stopped underneath. Spans: it sits in a `<p>`. */
function ProviderUpdateRows({
  items,
  footer,
}: {
  items: ReadonlyArray<ProviderUpdateProgressItem>;
  footer: string | null;
}) {
  return (
    <span className="grid gap-1 pt-0.5" data-testid="provider-update-rows">
      {items.map((item) => (
        <span
          className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-1.5"
          key={item.key}
        >
          {/* Boxed: a turning icon's corners would otherwise poke out of the
              notice's scroll area and flash a scrollbar. */}
          <span className="inline-flex size-3 overflow-hidden">
            <StatusIcon status={item.status} />
          </span>
          <span className="min-w-0 truncate text-foreground">{item.label}</span>
          <span className={cn("shrink-0 font-medium", STATUS_TEXT[item.status])}>
            {item.statusLabel}
          </span>
          {item.message ? (
            <span className="col-span-2 col-start-2 wrap-break-word">{item.message}</span>
          ) : null}
        </span>
      ))}
      {footer ? <span>{footer}</span> : null}
    </span>
  );
}

/** An agent a failed run left behind, as it was then. */
interface SettledGroup {
  readonly wasUpdateCandidate: boolean;
  /** Its program was missing, so the run was its install. */
  readonly wasMissing: boolean;
}

function describeNotice(view: ProviderUpdateRunView): ReactNode {
  return view.items.length === 1 ? (
    view.detail
  ) : (
    <ProviderUpdateRows footer={view.detail} items={view.items} />
  );
}

/**
 * The notice for an agent update run, however it started: work in progress
 * while it runs, then its result in the same place. A failed or unfinished
 * update stays until closed and offers Settings; a finished one fades.
 */
function noticeForRun(
  view: ProviderUpdateRunView,
  input: {
    readonly onClose: (() => void) | undefined;
    readonly openSettings: () => void;
    readonly onStopAndUpdate?: (() => void) | undefined;
  },
): NoticeAddOptions {
  const description = describeNotice(view);
  // Every phase sets its own timing and close callback: a launch prompt taken
  // over was "stay until closed", and an update keeps any field it doesn't
  // name. Base UI's `onClose` hears every way a notice closes (button, swipe,
  // Escape), which `data.onClose` doesn't.
  const notice = (options: NoticeAddOptions): NoticeAddOptions => ({
    ...options,
    timeout: undefined,
    onClose: input.onClose,
  });
  switch (view.phase) {
    case "running":
      return notice({
        ...stackedThreadToast({
          type: "loading",
          title: view.title,
          description,
          data: { hideCopyButton: true },
        }),
        // Taking over the launch prompt: its buttons go.
        actionProps: undefined,
      });
    case "succeeded":
      return notice({
        ...stackedThreadToast({
          type: "success",
          title: view.title,
          description,
          data: { hideCopyButton: true },
        }),
        actionProps: undefined,
      });
    case "failed":
    case "unchanged":
      return notice(
        view.phase === "failed"
          ? input.onStopAndUpdate
            ? failureNotice({
                title: view.title,
                reason: description,
                actionProps: {
                  children: view.items.length === 1 ? "Stop and update" : "Stop Claude and update",
                  onClick: input.onStopAndUpdate,
                },
                actionVariant: "default",
                data: {
                  secondaryActionProps: {
                    children: "Settings",
                    onClick: input.openSettings,
                  },
                  secondaryActionVariant: "outline",
                },
              })
            : failureNotice({
                title: view.title,
                reason: description,
                actionProps: { children: "Settings", onClick: input.openSettings },
                actionVariant: "outline",
              })
          : stackedThreadToast({
              type: "warning",
              title: view.title,
              description,
              actionProps: { children: "Settings", onClick: input.openSettings },
              actionVariant: "outline",
            }),
      );
  }
}

/**
 * Follows agent updates on the computer this window shows and reports them as
 * a notice: the launch prompt's Update, Settings, setup, another window or
 * device all end up here. Mounted once, in every kind of client.
 *
 * Closing the notice while it runs leaves the run going; a failure still
 * comes back as a new notice, a success finishes quietly. Over the setup
 * screen and the "Add a second agent" dialog, which show their own progress,
 * only failures appear, and a failed install doesn't: the agent's own row says
 * why and has the Retry a notice would cover. The same goes for Settings.
 */
export function ProviderUpdateProgress() {
  const navigate = useNavigate();
  const environmentId = useServerConfig()?.environment.environmentId ?? null;
  const providers = useServerProviders();
  // Changes when a caller starts an update; with a snapshot to apply, the
  // effect takes the run as that snapshot leaves it instead.
  const storedRun = useProviderUpdateRunStore((state) => state.run);
  const resolvingBlockers = useProviderUpdateRunStore((state) => state.resolvingBlockers);
  const onSetupScreen = useLocation({
    select: (location) => location.pathname === SETUP_ROUTE_PATH,
  });
  const inSecondAgentDialog = useSecondAgentDialogStore((state) => state.isOnScreen);
  const progressIsShown = onSetupScreen || inSecondAgentDialog;
  const onAgentSettings = useLocation({
    select: (location) => location.pathname.startsWith("/settings/providers"),
  });
  const rowsShowInstalls = progressIsShown || onAgentSettings;
  /** The running run's notice; `closed` once the user put it away. */
  const noticeRef = useRef<{
    id: string | null;
    readonly environmentId: string;
    closed: boolean;
    readonly onClose: () => void;
  } | null>(null);
  /** Every notice shown for a run, with its computer, so a switch can retire them. */
  const shownRef = useRef(new Map<string, string>());
  /**
   * Settled failure/warning notices still on screen, keyed by toast id, with
   * each unresolved agent and whether it was an update candidate or missing
   * when shown. Used to retire stale notices once every unresolved agent is
   * retried or up to date without dismissing another agent's recovery action.
   * `redraw` shows the notice again for just the agents still unresolved.
   */
  const settledNoticesRef = useRef(
    new Map<
      string,
      {
        readonly environmentId: string;
        readonly groups: ReadonlyMap<string, SettledGroup>;
        readonly redraw?: (groups: ReadonlySet<string>) => void;
      }
    >(),
  );

  useEffect(() => {
    // Notices about another computer no longer apply once the window shows this one.
    for (const [id, shownEnvironmentId] of shownRef.current) {
      if (shownEnvironmentId === environmentId) continue;
      toastManager.close(id);
      shownRef.current.delete(id);
      settledNoticesRef.current.delete(id);
    }
    if (noticeRef.current && noticeRef.current.environmentId !== environmentId) {
      noticeRef.current = null;
    }

    const activeResolvingGroups = new Set(
      environmentId === null
        ? []
        : resolvingBlockers
            .filter((entry) => entry.environmentId === environmentId)
            .map((entry) => entry.group),
    );
    const groupsByKey = selectProviderUpdateGroups(providers);
    // Apply this snapshot first, so a member that joined in it isn't lost to
    // another member finishing in it.
    const run =
      environmentId === null ? storedRun : syncProviderUpdateRun(environmentId, providers);
    const view =
      run && run.environmentId === environmentId ? describeProviderUpdateRun(run, providers) : null;
    const activeRunGroups =
      view?.phase === "running" && run
        ? new Set(run.members.map((member) => member.key))
        : new Set<string>();

    // Retire a settled failure/warning notice only once EVERY unresolved agent
    // it reported has been retried, is stopping blockers, or is now up to date
    // (so retrying another agent never drops Claude's recovery action).
    if (environmentId !== null) {
      const isFixed = (group: string, entry: SettledGroup) => {
        const live = groupsByKey.get(group);
        if (!live) return false;
        if (live.updateState?.status === "succeeded") return true;
        if (entry.wasMissing) return live.installed && live.runnable !== false;
        return entry.wasUpdateCandidate && !isProviderUpdateCandidate(live);
      };
      for (const [id, settled] of settledNoticesRef.current) {
        if (settled.environmentId !== environmentId || settled.groups.size === 0) continue;
        const unresolved = new Map(
          [...settled.groups].filter(([group, entry]) => !isFixed(group, entry)),
        );
        if (
          [...unresolved].every(
            ([group, entry]) =>
              activeResolvingGroups.has(group) ||
              activeRunGroups.has(group) ||
              (entry.wasMissing && rowsShowInstalls),
          )
        ) {
          toastManager.close(id);
          settledNoticesRef.current.delete(id);
          shownRef.current.delete(id);
        } else if (unresolved.size < settled.groups.size && settled.redraw) {
          settledNoticesRef.current.set(id, { ...settled, groups: unresolved });
          settled.redraw(new Set(unresolved.keys()));
        }
      }
    }

    if (!run || run.environmentId !== environmentId || !view) {
      noticeRef.current = null;
      return;
    }

    const remember = (id: string) => {
      shownRef.current.set(id, run.environmentId);
      return id;
    };
    const closeAndOpenSettings = (toastId: string | null) => {
      if (toastId !== null) {
        toastManager.close(toastId);
        shownRef.current.delete(toastId);
        settledNoticesRef.current.delete(toastId);
      }
      void navigate({ to: "/settings/providers" });
    };

    if (view.phase === "running") {
      const notice = noticeRef.current;
      if (notice?.id) {
        // Another update already owns the progress toast (e.g. Codex was
        // updating while Claude stopped blockers): close any extra toast
        // handed over by the joining agent so it never spins forever.
        const orphanedAdoptedId = takeProviderUpdateNotice();
        if (orphanedAdoptedId !== null && orphanedAdoptedId !== notice.id) {
          toastManager.close(orphanedAdoptedId);
          shownRef.current.delete(orphanedAdoptedId);
        }
        if (!notice.closed) {
          toastManager.update(
            notice.id,
            noticeForRun(view, {
              onClose: notice.onClose,
              openSettings: () => closeAndOpenSettings(notice.id),
            }),
          );
        }
        return;
      }
      const adoptedId = takeProviderUpdateNotice();
      if (adoptedId === null && progressIsShown) return;
      const handle = {
        id: null as string | null,
        environmentId: run.environmentId,
        closed: false,
        onClose: () => {
          handle.closed = true;
          if (handle.id !== null) shownRef.current.delete(handle.id);
        },
      };
      const options = noticeForRun(view, {
        onClose: handle.onClose,
        openSettings: () => closeAndOpenSettings(handle.id),
      });
      if (adoptedId !== null) toastManager.update(adoptedId, options);
      handle.id = remember(adoptedId ?? toastManager.add(options));
      noticeRef.current = handle;
      return;
    }

    // Finished. A run can end before it was ever seen running; the prompt it
    // started from then shows the result directly.
    const notice = noticeRef.current;
    const adoptedId = takeProviderUpdateNotice();
    const openNoticeId = notice ? (notice.closed ? null : notice.id) : adoptedId;
    if (adoptedId !== null && adoptedId !== openNoticeId) {
      toastManager.close(adoptedId);
      shownRef.current.delete(adoptedId);
    }
    // Installs that failed are left to the rows on screen.
    const reportedMembers =
      rowsShowInstalls && view.phase !== "succeeded"
        ? run.members.filter((member) => !member.installing)
        : run.members;
    if (reportedMembers.length === 0) {
      if (openNoticeId !== null) {
        toastManager.close(openNoticeId);
        shownRef.current.delete(openNoticeId);
      }
      noticeRef.current = null;
      endProviderUpdateRun();
      return;
    }
    const result =
      reportedMembers.length === run.members.length
        ? view
        : describeProviderUpdateRun({ ...run, members: reportedMembers }, providers);
    let settledToastId: string | null = openNoticeId;
    const clearSettled = () => {
      if (settledToastId !== null) {
        shownRef.current.delete(settledToastId);
        settledNoticesRef.current.delete(settledToastId);
      }
    };
    const openSettings = () => closeAndOpenSettings(settledToastId);
    const processLockCandidate = result.processLockCandidate;
    const onStopAndUpdate = processLockCandidate
      ? () => {
          const candidateGroup = providerUpdateGroupKey(processLockCandidate);
          const toastId = settledToastId;
          if (toastId !== null) {
            settledNoticesRef.current.delete(toastId);
          }
          let activeToastId = toastId;
          let stoppingClosed = false;
          const runStopAndUpdate = () => {
            void stopProviderUpdateBlockersAndUpdate(processLockCandidate, {
              onStale: () => {
                if (activeToastId !== null) {
                  toastManager.close(activeToastId);
                  shownRef.current.delete(activeToastId);
                  settledNoticesRef.current.delete(activeToastId);
                }
              },
              onStopping: () => {
                stoppingClosed = false;
                const stoppingOptions: NoticeAddOptions = {
                  ...stackedThreadToast({
                    type: "loading",
                    title: "Stopping Claude",
                    description: "Stopping background Claude processes before updating.",
                    data: { hideCopyButton: true },
                  }),
                  actionProps: undefined,
                  timeout: undefined,
                  onClose: () => {
                    stoppingClosed = true;
                    if (activeToastId !== null) {
                      shownRef.current.delete(activeToastId);
                    }
                  },
                };
                if (activeToastId !== null) {
                  toastManager.update(activeToastId, stoppingOptions);
                  remember(activeToastId);
                } else {
                  activeToastId = remember(toastManager.add(stoppingOptions));
                }
              },
              getNoticeId: () => (stoppingClosed ? undefined : (activeToastId ?? undefined)),
              onRemaining: (result) => {
                const retryOptions: NoticeAddOptions = {
                  ...failureNotice({
                    title: "Couldn't stop Claude",
                    reason: result.message,
                    actionProps: {
                      children: "Stop and update",
                      onClick: () => {
                        if (activeToastId !== null) {
                          settledNoticesRef.current.delete(activeToastId);
                        }
                        runStopAndUpdate();
                      },
                    },
                    actionVariant: "default",
                    data: {
                      secondaryActionProps: {
                        children: "Settings",
                        onClick: () => closeAndOpenSettings(activeToastId),
                      },
                      secondaryActionVariant: "outline",
                    },
                  }),
                  timeout: undefined,
                  onClose: () => {
                    if (activeToastId !== null) {
                      shownRef.current.delete(activeToastId);
                      settledNoticesRef.current.delete(activeToastId);
                    }
                  },
                };
                if (activeToastId !== null && !stoppingClosed) {
                  toastManager.update(activeToastId, retryOptions);
                  remember(activeToastId);
                } else {
                  activeToastId = remember(toastManager.add(retryOptions));
                }
                settledNoticesRef.current.set(activeToastId, {
                  environmentId: run.environmentId,
                  groups: new Map([
                    [candidateGroup, { wasUpdateCandidate: true, wasMissing: false }],
                  ]),
                });
              },
              onError: (error) => {
                const errorOptions: NoticeAddOptions = {
                  ...failureNotice({
                    title: "Couldn't stop Claude processes",
                    error,
                    actionProps: {
                      children: "Settings",
                      onClick: () => closeAndOpenSettings(activeToastId),
                    },
                    actionVariant: "outline",
                  }),
                  timeout: undefined,
                  onClose: () => {
                    if (activeToastId !== null) {
                      shownRef.current.delete(activeToastId);
                      settledNoticesRef.current.delete(activeToastId);
                    }
                  },
                };
                if (activeToastId !== null && !stoppingClosed) {
                  toastManager.update(activeToastId, errorOptions);
                  remember(activeToastId);
                } else {
                  activeToastId = remember(toastManager.add(errorOptions));
                }
                settledNoticesRef.current.set(activeToastId, {
                  environmentId: run.environmentId,
                  groups: new Map([
                    [candidateGroup, { wasUpdateCandidate: true, wasMissing: false }],
                  ]),
                });
              },
            });
          };
          runStopAndUpdate();
        }
      : undefined;

    const optionsFor = (shown: ProviderUpdateRunView) =>
      noticeForRun(shown, {
        onClose: shown.phase === "succeeded" ? undefined : clearSettled,
        openSettings,
        onStopAndUpdate: shown.processLockCandidate ? onStopAndUpdate : undefined,
      });
    const options = optionsFor(result);
    if (openNoticeId !== null) {
      toastManager.update(openNoticeId, options);
      settledToastId = remember(openNoticeId);
    } else if (result.phase !== "succeeded") {
      settledToastId = remember(toastManager.add(options));
    }
    if (result.phase !== "succeeded" && settledToastId !== null) {
      const noticeId = settledToastId;
      const unresolvedGroups = new Map(
        result.items
          .filter((item) => item.status === "failed" || item.status === "unchanged")
          .map((item) => {
            const live = groupsByKey.get(item.key);
            return [
              item.key,
              {
                wasUpdateCandidate: live !== undefined && isProviderUpdateCandidate(live),
                wasMissing: run.members.some(
                  (member) => member.key === item.key && member.installing,
                ),
              },
            ] as const;
          }),
      );
      settledNoticesRef.current.set(settledToastId, {
        environmentId: run.environmentId,
        groups: unresolvedGroups,
        redraw: (groups) =>
          toastManager.update(
            noticeId,
            optionsFor(
              describeProviderUpdateRun(
                { ...run, members: run.members.filter((member) => groups.has(member.key)) },
                providers,
              ),
            ),
          ),
      });
    }
    noticeRef.current = null;
    endProviderUpdateRun();
  }, [
    environmentId,
    navigate,
    progressIsShown,
    providers,
    resolvingBlockers,
    rowsShowInstalls,
    storedRun,
  ]);

  return null;
}
