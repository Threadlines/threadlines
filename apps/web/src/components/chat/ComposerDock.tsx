/**
 * The rows docked to the top of the composer.
 *
 * One frame, not two: the pull request rows and the notice rows share the
 * composer's left and right edges and square off its top corners, so they read
 * as one statement about sending rather than a stack of separate cards. The
 * pull requests come first because they are standing context, the thread's own
 * before the ones its agent opened elsewhere, and a notice is news that has to
 * land closest to the thing it blocks.
 *
 * @module ComposerDock
 */
import type { ReactNode } from "react";

import { ComposerNoticeDock } from "./ComposerNoticeDock";
import { ComposerPullRequestRow, type ComposerPullRequest } from "./ComposerPullRequestRow";
import type { ComposerNotice } from "./composerNotices";

/** Whether the dock would draw anything, which is what squares the composer's top. */
export function hasComposerDockContent(input: {
  readonly pullRequests: ReadonlyArray<ComposerPullRequest>;
  readonly notices: ReadonlyArray<ComposerNotice>;
  /** Live agent control of Mac apps or Chrome tabs is on screen. */
  readonly liveControl?: boolean;
}): boolean {
  return input.pullRequests.length > 0 || input.notices.length > 0 || input.liveControl === true;
}

export function ComposerDock({
  pullRequests,
  notices,
  liveControl = null,
}: {
  readonly pullRequests: ReadonlyArray<ComposerPullRequest>;
  readonly notices: ReadonlyArray<ComposerNotice>;
  /**
   * Agents controlling Mac apps or Chrome tabs now: first, since it is about
   * the whole computer rather than this message. Null draws nothing.
   */
  readonly liveControl?: ReactNode;
}) {
  if (!hasComposerDockContent({ pullRequests, notices, liveControl: liveControl !== null })) {
    return null;
  }
  return (
    // The dock is always exactly as wide as the composer it docks to, so its
    // inline size is contained: without that, a row's fixed chrome raises the
    // composer's minimum width and can hold its footer out of the compact
    // layout that narrow widths depend on.
    <div
      data-composer-notice-dock="true"
      className="rounded-t-4xl border border-border border-b-0 bg-card [contain:inline-size]"
    >
      {liveControl !== null ? (
        <div
          className={
            pullRequests.length > 0 || notices.length > 0 ? "border-b border-border/60" : undefined
          }
        >
          {liveControl}
        </div>
      ) : null}
      {pullRequests.map((pullRequest, index) => (
        <ComposerPullRequestRow
          key={`${pullRequest.reference.repository}#${pullRequest.reference.number}`}
          pullRequest={pullRequest}
          divided={index < pullRequests.length - 1 || notices.length > 0}
        />
      ))}
      <ComposerNoticeDock notices={notices} />
    </div>
  );
}
