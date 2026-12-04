import type { EnvironmentId } from "@threadlines/contracts";
import { memo } from "react";

import { useIsMobile } from "../../hooks/useMediaQuery";
import type { EnvironmentOption } from "../BranchToolbar.logic";
import { BranchToolbarEnvironmentSelector } from "../BranchToolbarEnvironmentSelector";

interface GeneralChatRunsOnProps {
  environmentId: EnvironmentId;
  /** Every connected computer with General Chats, this one first. */
  availableEnvironments: readonly EnvironmentOption[];
  /** Not sent yet: the computer can still change. */
  isDraft: boolean;
  envLocked: boolean;
  onEnvironmentChange: (environmentId: EnvironmentId) => void;
}

/**
 * Under a general chat's message box, which computer it runs on. A new chat
 * says so as a sentence with the computer as a picker, as a new project thread
 * does; once sent, or on a phone, it is the same compact chip the branch bar
 * starts with. General chats have no branch or worktree, so that is all.
 */
export const GeneralChatRunsOn = memo(function GeneralChatRunsOn({
  environmentId,
  availableEnvironments,
  isDraft,
  envLocked,
  onEnvironmentChange,
}: GeneralChatRunsOnProps) {
  const isMobile = useIsMobile();
  const locked = envLocked || !isDraft || availableEnvironments.length < 2;

  if (isDraft && !isMobile) {
    return (
      <div
        className="mx-auto w-full max-w-4xl px-3 pb-3 pt-2 text-xs leading-5 text-muted-foreground select-none sm:px-3.5 draft-hero:max-w-[45rem]"
        data-testid="general-chat-runs-on"
      >
        Runs on{" "}
        <BranchToolbarEnvironmentSelector
          presentation="sentence"
          envLocked={locked}
          environmentId={environmentId}
          availableEnvironments={availableEnvironments}
          onEnvironmentChange={onEnvironmentChange}
        />
        .
      </div>
    );
  }

  return (
    <div
      className="mx-auto flex w-full max-w-4xl items-center gap-2 px-2.5 pb-3 pt-1 select-none sm:px-3 draft-hero:max-w-[45rem]"
      data-testid="general-chat-runs-on"
    >
      <BranchToolbarEnvironmentSelector
        envLocked={locked}
        environmentId={environmentId}
        availableEnvironments={availableEnvironments}
        onEnvironmentChange={onEnvironmentChange}
      />
    </div>
  );
});
