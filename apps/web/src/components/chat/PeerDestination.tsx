import type { EnvironmentId } from "@threadlines/contracts";
import { MessageSquareIcon, XIcon } from "lucide-react";
import { createContext, type ReactNode } from "react";
import { selectEnvironmentState, useStore } from "~/store";
import {
  COMPOSER_INLINE_CHIP_CLASS_NAME,
  COMPOSER_INLINE_CHIP_DISMISS_BUTTON_CLASS_NAME,
  COMPOSER_INLINE_CHIP_ICON_CLASS_NAME,
  COMPOSER_INLINE_CHIP_LABEL_CLASS_NAME,
} from "../composerInlineChip";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

import {
  type PeerDestination,
  destinationPattern,
  parsePeerDestination,
} from "@threadlines/shared/peerDestination";

export const PeerDraftEnvironment = createContext<EnvironmentId | null>(null);

export function PeerDestinationChip({
  environmentId,
  destination,
  onRemove,
}: {
  environmentId: EnvironmentId | null;
  destination: PeerDestination;
  onRemove?: () => void;
}) {
  const name = useStore((state) => {
    const env = selectEnvironmentState(state, environmentId);
    const chat = env.threadShellById[destination.threadId];
    const project = env.projectById[destination.targetProjectId];
    return chat && project && chat.projectId === project.id
      ? `${project.name} / ${chat.title}`
      : null;
  });
  const label = name ?? "Unavailable chat";
  return (
    <span
      className={COMPOSER_INLINE_CHIP_CLASS_NAME}
      data-peer-destination=""
      contentEditable={false}
    >
      <Tooltip>
        <TooltipTrigger render={<span className="inline-flex min-w-0 items-center gap-1" />}>
          <MessageSquareIcon className={COMPOSER_INLINE_CHIP_ICON_CLASS_NAME} aria-hidden="true" />
          <span className={COMPOSER_INLINE_CHIP_LABEL_CLASS_NAME}>{label}</span>
        </TooltipTrigger>
        <TooltipPopup className="max-w-80 wrap-anywhere">
          {name ?? destination.threadId}
        </TooltipPopup>
      </Tooltip>
      {onRemove && (
        <button
          type="button"
          aria-label={`Remove ${label}`}
          className={COMPOSER_INLINE_CHIP_DISMISS_BUTTON_CLASS_NAME}
          onMouseDown={(event) => event.preventDefault()}
          onClick={onRemove}
        >
          <XIcon className="size-3" />
        </button>
      )}
    </span>
  );
}

export function renderPeerDestinations(
  text: string,
  environmentId: EnvironmentId | null,
  renderText: (text: string, start: number) => ReactNode,
) {
  if (!text.includes("@thread_peer_send(")) return renderText(text, 0);
  const nodes: ReactNode[] = [];
  let cursor = 0;
  for (const match of text.matchAll(destinationPattern)) {
    const destination = parsePeerDestination(match[0]);
    if (!destination) continue;
    if (cursor < match.index) nodes.push(renderText(text.slice(cursor, match.index), cursor));
    nodes.push(
      <PeerDestinationChip
        key={`peer-${match.index}`}
        environmentId={environmentId}
        destination={destination}
      />,
    );
    cursor = match.index + match[0].length;
  }
  if (cursor < text.length) nodes.push(renderText(text.slice(cursor), cursor));
  return nodes;
}
