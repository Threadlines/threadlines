/**
 * Reactions under an issue body or comment, with optimistic toggle and rollback
 * on error. Shares the reaction catalog and visual rhythm with pull requests.
 */
import type {
  EnvironmentId,
  IssueReaction,
  IssueReactionContent,
  IssueRef,
} from "@threadlines/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { SmilePlusIcon } from "lucide-react";
import { useState } from "react";

import { issueSetReactionMutationOptions } from "../../lib/issuesReactQuery";
import { cn } from "../../lib/utils";
import {
  PULL_REQUEST_REACTION_ORDER,
  applyPendingPullRequestReactions,
  pullRequestReactionEmoji,
  pullRequestReactionName,
} from "../pull-requests/pullRequests.logic";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { failureNotice, toastManager } from "../ui/toast";
import { TooltipWrapper } from "../ui/tooltip";

const CHIP_CLASS =
  "inline-flex h-5 shrink-0 cursor-pointer items-center gap-1 rounded-md px-1.5 font-mono text-[11px] leading-none tabular-nums transition-colors focus-ring pointer-coarse:h-8 pointer-coarse:px-2.5";

const EMPTY_PENDING: ReadonlyMap<IssueReactionContent, boolean> = new Map();

function reactionsSignature(reactions: readonly IssueReaction[]): string {
  return reactions
    .map((reaction) => `${reaction.content}:${reaction.count}:${reaction.viewerReacted ? 1 : 0}`)
    .join(" ");
}

export function IssueReactionBar({
  reactions,
  canReact,
  subjectId,
  environmentId,
  reference,
  className,
}: {
  readonly reactions: readonly IssueReaction[];
  readonly canReact: boolean;
  /** Absent reacts to the issue description itself; present reacts to that comment id. */
  readonly subjectId?: string;
  readonly environmentId: EnvironmentId;
  readonly reference: IssueRef;
  readonly className?: string;
}) {
  const queryClient = useQueryClient();
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pending, setPending] = useState<{
    readonly signature: string;
    readonly values: ReadonlyMap<IssueReactionContent, boolean>;
  }>({ signature: "", values: EMPTY_PENDING });
  const setReaction = useMutation(
    issueSetReactionMutationOptions({ environmentId, reference, queryClient }),
  );

  const signature = reactionsSignature(reactions);
  const values = pending.signature === signature ? pending.values : EMPTY_PENDING;
  const shown = applyPendingPullRequestReactions(reactions, values);

  const toggle = (content: IssueReactionContent, reacted: boolean) => {
    setPending({ signature, values: new Map([...values, [content, reacted]]) });
    setReaction.mutate(
      { ...(subjectId === undefined ? {} : { subjectId }), content, reacted },
      {
        onError: (error) => {
          setPending((current) => {
            const next = new Map(current.values);
            next.delete(content);
            return { signature: current.signature, values: next };
          });
          toastManager.add(
            failureNotice({
              title: "Couldn't save the reaction",
              error,
              data: { hideCopyButton: true },
            }),
          );
        },
      },
    );
  };

  if (shown.length === 0 && !canReact) {
    return null;
  }

  return (
    <div className={cn("flex flex-wrap items-center gap-1", className)}>
      {shown.map((reaction) => (
        <TooltipWrapper key={reaction.content} tooltip={pullRequestReactionName(reaction.content)}>
          <button
            type="button"
            aria-pressed={reaction.viewerReacted}
            aria-label={`${pullRequestReactionName(reaction.content)}, ${reaction.count}`}
            disabled={!canReact}
            className={cn(
              CHIP_CLASS,
              reaction.viewerReacted
                ? "bg-accent text-foreground"
                : "text-muted-foreground hover:text-foreground",
              canReact ? "hover:bg-accent" : "cursor-default",
            )}
            onClick={() => toggle(reaction.content, !reaction.viewerReacted)}
          >
            <span aria-hidden>{pullRequestReactionEmoji(reaction.content)}</span>
            {reaction.count}
          </button>
        </TooltipWrapper>
      ))}

      {canReact ? (
        <Popover open={pickerOpen} onOpenChange={setPickerOpen}>
          <PopoverTrigger
            render={
              <button
                type="button"
                aria-label="Add a reaction"
                data-testid="issue-reaction-add"
                className={cn(
                  CHIP_CLASS,
                  "px-1 text-muted-foreground hover:bg-accent hover:text-foreground",
                  shown.length === 0 &&
                    !pickerOpen &&
                    "opacity-0 transition-opacity group-hover/reactions:opacity-100 group-focus-within/reactions:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100",
                )}
              />
            }
          >
            <SmilePlusIcon aria-hidden className="size-3.5" />
          </PopoverTrigger>
          <PopoverPopup align="start" side="top" className="w-auto">
            <div className="flex items-center gap-0.5">
              {PULL_REQUEST_REACTION_ORDER.map((content) => {
                const reacted =
                  shown.find((reaction) => reaction.content === content)?.viewerReacted ?? false;
                return (
                  <button
                    key={content}
                    type="button"
                    aria-pressed={reacted}
                    aria-label={pullRequestReactionName(content)}
                    className={cn(
                      "flex size-7 cursor-pointer items-center justify-center rounded-md text-base transition-colors hover:bg-accent focus-ring",
                      reacted && "bg-accent",
                    )}
                    onClick={() => {
                      setPickerOpen(false);
                      toggle(content, !reacted);
                    }}
                  >
                    <span aria-hidden>{pullRequestReactionEmoji(content)}</span>
                  </button>
                );
              })}
            </div>
          </PopoverPopup>
        </Popover>
      ) : null}
    </div>
  );
}
