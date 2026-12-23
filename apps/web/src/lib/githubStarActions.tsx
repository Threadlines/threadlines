import type {
  EnvironmentId,
  GitHubStarPlacement,
  GitHubStarPromptExternalReason,
} from "@threadlines/contracts";
import { ExternalLinkIcon, StarIcon } from "lucide-react";

import { toastManager } from "../components/ui/toast";
import {
  celebrateGitHubStar,
  markGitHubStarStatus,
  recordGitHubStarEvent,
  starThreadlinesRepository,
  THREADLINES_GITHUB_URL,
  tryOpenGitHubRepositoryAfterAsync,
} from "./githubStar";

export const STAR_PROMPT_TITLE = "Enjoying Threadlines?";
export const STAR_PROMPT_DESCRIPTION =
  "A star on GitHub helps an indie open-source project get discovered.";
export const STAR_THANKS_TITLE = "Thanks for the star!";
export const STAR_BUTTON_LABEL = "Star on GitHub";

/** Hover tooltip text showing one-click starring and the active account without crowding buttons. */
export function formatStarLoginTooltip(login: string): string {
  return `One click stars as @${login}`;
}

function starPromptDescriptionFor(login: string | null): string {
  return login !== null
    ? `Helps an indie open-source project grow. One click stars it right here as @${login}.`
    : STAR_PROMPT_DESCRIPTION;
}

function starThanksDescriptionFor(login: string): string {
  return `Starred on GitHub as @${login}.`;
}

function starInPlaceButtonContent() {
  return (
    <span className="inline-flex items-center gap-1.5">
      <StarIcon aria-hidden className="size-3 mx-0!" />
      {STAR_BUTTON_LABEL}
    </span>
  );
}

function openGitHubLinkProps(label: string, onOpen: () => void) {
  return {
    href: THREADLINES_GITHUB_URL,
    target: "_blank",
    rel: "noopener noreferrer",
    onClick: onOpen,
    onAuxClick: (event: { readonly button: number }) => {
      if (event.button === 1) onOpen();
    },
    children: (
      <span className="inline-flex items-center gap-1.5">
        {label}
        <ExternalLinkIcon aria-hidden className="size-3 mx-0!" />
      </span>
    ),
  } as const;
}

/**
 * Displays the top-right notification inviting the user to star Threadlines.
 * Uses a neutral star glyph and normal stack priority so it never jumps ahead
 * of errors, warnings, or in-progress work.
 */
export function showStarPromptToast(input: {
  readonly environmentId: EnvironmentId | null;
  readonly initialLogin: string | null;
  readonly initialExternalReason?: GitHubStarPromptExternalReason;
  /** The second and last ask, after a first one nobody answered. */
  readonly repeat?: boolean;
}): string {
  let closed = false;
  let starred = false;
  let openedGitHub = false;
  let dismissalHandled = false;
  let activeLogin = input.initialLogin;

  const repeat = input.repeat ? { repeat: true } : {};
  void recordGitHubStarEvent(
    activeLogin !== null
      ? { kind: "prompt_shown", mode: "one_click", ...repeat }
      : {
          kind: "prompt_shown",
          mode: "external_link",
          ghStatus: input.initialExternalReason ?? "signed_out",
          ...repeat,
        },
    input.environmentId,
  );

  const markExternalGitHubOpened = (fallback: boolean) => {
    if (openedGitHub) return;
    openedGitHub = true;
    void recordGitHubStarEvent(
      { kind: "link_clicked", placement: "popup", target: "star", fallback },
      input.environmentId,
    );
  };

  const dismissPrompt = () => {
    if (dismissalHandled) return;
    dismissalHandled = true;
    if (!starred) {
      void markGitHubStarStatus("dismissed");
      if (!openedGitHub) {
        void recordGitHubStarEvent({ kind: "prompt_dismissed" }, input.environmentId);
      }
    }
  };

  const close = () => {
    toastManager.close(toastId);
  };

  const switchToFreshGitHubLink = (description: string, allowRetryLogin: string | null = null) => {
    if (closed) return;
    toastManager.update(toastId, {
      description,
      actionProps: undefined,
      data: {
        actionLayout: "stacked-end",
        leadingIcon: <StarIcon aria-hidden className="size-3.5 text-muted-foreground" />,
        secondaryActionVariant: "ghost",
        secondaryActionProps:
          allowRetryLogin !== null
            ? {
                children: "Try again",
                onClick: () => void starInPlace(allowRetryLogin, true),
              }
            : { children: "Dismiss", onClick: close },
        actionLinkProps: openGitHubLinkProps("Open GitHub", () => {
          markExternalGitHubOpened(true);
          close();
        }),
      },
    });
  };

  const starInPlace = async (login: string, retry = false) => {
    activeLogin = login;
    toastManager.update(toastId, {
      actionProps: { children: "Starring…", disabled: true },
      data: {
        actionLayout: "stacked-end",
        leadingIcon: <StarIcon aria-hidden className="size-3.5 text-muted-foreground" />,
        secondaryActionVariant: "ghost",
        secondaryActionProps: { children: "Dismiss", onClick: close },
      },
    });

    const result = await starThreadlinesRepository({
      login,
      environmentId: input.environmentId,
      placement: "popup",
      ...(retry ? { retry: true } : {}),
    });
    if (closed) return;

    switch (result.status) {
      case "starred":
        starred = true;
        toastManager.update(toastId, {
          type: "success",
          title: STAR_THANKS_TITLE,
          description: starThanksDescriptionFor(result.login),
          actionProps: undefined,
          data: { dismissAfterVisibleMs: 5_000 },
        });
        celebrateGitHubStar({ x: 0.86, y: 0.14 });
        return;

      case "accountMismatch":
        activeLogin = result.activeLogin;
        toastManager.update(toastId, {
          description: `GitHub on this computer is now signed in as @${result.activeLogin}. One click stars it right here.`,
          actionProps: {
            children: starInPlaceButtonContent(),
            onClick: () => void starInPlace(result.activeLogin, true),
          },
          data: {
            actionLayout: "stacked-end",
            leadingIcon: <StarIcon aria-hidden className="size-3.5 text-muted-foreground" />,
            secondaryActionVariant: "ghost",
            secondaryActionProps: { children: "Dismiss", onClick: close },
          },
        });
        return;

      case "permissionDenied":
      case "signedOut":
      case "noGitHubCli":
        if (tryOpenGitHubRepositoryAfterAsync()) {
          markExternalGitHubOpened(true);
          close();
          return;
        }
        switchToFreshGitHubLink(
          result.status === "permissionDenied" ? result.reason : "Open GitHub to star Threadlines.",
        );
        return;

      case "uncertain":
      case "unavailable":
        switchToFreshGitHubLink(result.reason, login);
        return;
    }
  };

  const toastId = toastManager.add({
    title: STAR_PROMPT_TITLE,
    description: starPromptDescriptionFor(activeLogin),
    timeout: 0,
    onClose: () => {
      closed = true;
      dismissPrompt();
    },
    ...(activeLogin !== null
      ? {
          actionProps: {
            children: starInPlaceButtonContent(),
            onClick: () => {
              if (activeLogin !== null) void starInPlace(activeLogin);
            },
          },
        }
      : {}),
    data: {
      actionLayout: "stacked-end",
      leadingIcon: <StarIcon aria-hidden className="size-3.5 text-muted-foreground" />,
      secondaryActionVariant: "ghost",
      secondaryActionProps: { children: "Dismiss", onClick: close },
      ...(activeLogin === null
        ? {
            actionLinkProps: openGitHubLinkProps(STAR_BUTTON_LABEL, () => {
              markExternalGitHubOpened(false);
              close();
            }),
          }
        : {}),
    },
  });

  return toastId;
}

/**
 * Shared one-click star action for Settings, empty-state links, and the command
 * palette, showing confirmation + confetti or a clean fallback notice.
 */
export async function starRepositoryWithFeedback(input: {
  readonly login: string;
  readonly environmentId: EnvironmentId | null;
  readonly placement: GitHubStarPlacement;
  readonly retry?: boolean;
}): Promise<boolean> {
  const result = await starThreadlinesRepository(input);

  switch (result.status) {
    case "starred": {
      toastManager.add({
        type: "success",
        title: STAR_THANKS_TITLE,
        description: starThanksDescriptionFor(result.login),
        data: { dismissAfterVisibleMs: 5_000 },
      });
      celebrateGitHubStar({ x: 0.86, y: 0.14 });
      return true;
    }

    case "accountMismatch": {
      const id = toastManager.add({
        title: `GitHub is signed in as @${result.activeLogin}`,
        description: "One click stars Threadlines from this account, or open GitHub instead.",
        timeout: 0,
        actionProps: {
          children: starInPlaceButtonContent(),
          onClick: () => {
            toastManager.close(id);
            void starRepositoryWithFeedback({
              login: result.activeLogin,
              environmentId: input.environmentId,
              placement: input.placement,
              retry: true,
            });
          },
        },
        data: {
          actionLayout: "stacked-end",
          leadingIcon: <StarIcon aria-hidden className="size-3.5 text-muted-foreground" />,
          secondaryActionVariant: "ghost",
          secondaryActionProps: {
            children: "Dismiss",
            onClick: () => toastManager.close(id),
          },
        },
      });
      return false;
    }

    case "permissionDenied":
    case "signedOut":
    case "noGitHubCli": {
      if (tryOpenGitHubRepositoryAfterAsync()) {
        void recordGitHubStarEvent(
          { kind: "link_clicked", placement: input.placement, target: "star", fallback: true },
          input.environmentId,
        );
        return false;
      }
      const id = toastManager.add({
        title: "Open GitHub to star Threadlines",
        description:
          result.status === "permissionDenied"
            ? result.reason
            : "GitHub CLI is not signed in on this computer.",
        timeout: 0,
        data: {
          actionLayout: "stacked-end",
          leadingIcon: <StarIcon aria-hidden className="size-3.5 text-muted-foreground" />,
          secondaryActionVariant: "ghost",
          secondaryActionProps: {
            children: "Dismiss",
            onClick: () => toastManager.close(id),
          },
          actionLinkProps: openGitHubLinkProps("Open GitHub", () => {
            void recordGitHubStarEvent(
              { kind: "link_clicked", placement: input.placement, target: "star", fallback: true },
              input.environmentId,
            );
            toastManager.close(id);
          }),
        },
      });
      return false;
    }

    case "uncertain":
    case "unavailable": {
      const id = toastManager.add({
        title: "Could not confirm GitHub star",
        description: result.reason,
        timeout: 0,
        data: {
          actionLayout: "stacked-end",
          leadingIcon: <StarIcon aria-hidden className="size-3.5 text-muted-foreground" />,
          secondaryActionVariant: "ghost",
          secondaryActionProps: {
            children: "Try again",
            onClick: () => {
              toastManager.close(id);
              void starRepositoryWithFeedback({ ...input, retry: true });
            },
          },
          actionLinkProps: openGitHubLinkProps("Open GitHub", () => {
            void recordGitHubStarEvent(
              { kind: "link_clicked", placement: input.placement, target: "star", fallback: true },
              input.environmentId,
            );
            toastManager.close(id);
          }),
        },
      });
      return false;
    }
  }
}
