import { ExternalLinkIcon, HeartIcon, MessageCircleWarningIcon, StarIcon } from "lucide-react";
import { useState } from "react";

import {
  recordGitHubStarEvent,
  THREADLINES_GITHUB_URL,
  THREADLINES_SPONSOR_URL,
  useEnsureGitHubStarStatus,
  useGitHubStarSurfaceState,
} from "../lib/githubStar";
import {
  formatStarLoginTooltip,
  STAR_BUTTON_LABEL,
  starRepositoryWithFeedback,
} from "../lib/githubStarActions";
import { cn } from "../lib/utils";
import { GitHubIcon } from "./Icons";
import { openReportProblemDialog } from "./ReportProblemDialog";
import { riseDelay } from "./ThreadlinesFigure";
import { TooltipWrapper } from "./ui/tooltip";

interface OpenSourceSupportLinksProps {
  delay?: string;
  /** Overrides the row's placement (margin, alignment, wrapping). */
  className?: string;
}

const LINK_CLASS_NAME =
  "inline-flex min-h-11 sm:min-h-8 items-center gap-1.5 rounded-md px-1.5 py-1.5 text-xs text-muted-foreground transition-colors hover:text-foreground focus-ring disabled:opacity-60";

/** Quiet repository links, and the way to report a problem, on the app's everyday empty states. */
export function OpenSourceSupportLinks({
  delay = "0.34s",
  className,
}: OpenSourceSupportLinksProps) {
  const { starred, sponsoring, isOwner, login, environmentId } = useGitHubStarSurfaceState();
  const [starring, setStarring] = useState(false);

  useEnsureGitHubStarStatus({ enabled: isOwner, environmentId });

  const canStarInPlace = !starred && isOwner && login !== null;

  const handleStarClick = async () => {
    if (!login || starring) return;
    setStarring(true);
    try {
      await starRepositoryWithFeedback({ login, environmentId, placement: "empty_state" });
    } finally {
      setStarring(false);
    }
  };

  return (
    <div
      className={cn(
        "no-thread-rise mt-10 flex flex-wrap items-center justify-center gap-x-4 gap-y-1",
        className,
      )}
      style={riseDelay(delay)}
    >
      {starred ? (
        <a
          className={LINK_CLASS_NAME}
          href={THREADLINES_GITHUB_URL}
          target="_blank"
          rel="noopener noreferrer"
        >
          <GitHubIcon className="size-3.5" aria-hidden="true" />
          View on GitHub
        </a>
      ) : canStarInPlace ? (
        <TooltipWrapper tooltip={formatStarLoginTooltip(login)}>
          <button
            type="button"
            className={LINK_CLASS_NAME}
            disabled={starring}
            onClick={() => void handleStarClick()}
          >
            <StarIcon className="size-3.5" aria-hidden="true" />
            {starring ? "Starring…" : STAR_BUTTON_LABEL}
          </button>
        </TooltipWrapper>
      ) : (
        <a
          className={LINK_CLASS_NAME}
          href={THREADLINES_GITHUB_URL}
          target="_blank"
          rel="noopener noreferrer"
          onClick={() => {
            void recordGitHubStarEvent(
              {
                kind: "link_clicked",
                placement: "empty_state",
                target: "star",
                fallback: false,
              },
              environmentId,
            );
          }}
          onAuxClick={(event) => {
            if (event.button === 1) {
              void recordGitHubStarEvent(
                {
                  kind: "link_clicked",
                  placement: "empty_state",
                  target: "star",
                  fallback: false,
                },
                environmentId,
              );
            }
          }}
        >
          <StarIcon className="size-3.5" aria-hidden="true" />
          {STAR_BUTTON_LABEL}
          <ExternalLinkIcon className="size-3" aria-hidden="true" />
        </a>
      )}
      {sponsoring ? (
        <TooltipWrapper tooltip="Thank you for sponsoring Threadlines">
          <a
            className={LINK_CLASS_NAME}
            href={THREADLINES_SPONSOR_URL}
            target="_blank"
            rel="noopener noreferrer"
          >
            <HeartIcon className="size-3.5 fill-current" aria-hidden="true" />
            Sponsoring
          </a>
        </TooltipWrapper>
      ) : (
        <a
          className={LINK_CLASS_NAME}
          href={THREADLINES_SPONSOR_URL}
          target="_blank"
          rel="noopener noreferrer"
          onClick={() => {
            void recordGitHubStarEvent(
              { kind: "link_clicked", placement: "empty_state", target: "sponsor" },
              environmentId,
            );
          }}
          onAuxClick={(event) => {
            if (event.button === 1) {
              void recordGitHubStarEvent(
                { kind: "link_clicked", placement: "empty_state", target: "sponsor" },
                environmentId,
              );
            }
          }}
        >
          <HeartIcon className="size-3.5" aria-hidden="true" />
          Sponsor
        </a>
      )}
      <button type="button" className={LINK_CLASS_NAME} onClick={openReportProblemDialog}>
        <MessageCircleWarningIcon className="size-3.5" aria-hidden="true" />
        Report a problem
      </button>
    </div>
  );
}
