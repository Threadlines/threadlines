import {
  PEER_MESSAGE_ALREADY_DECIDED,
  PEER_MESSAGE_UNTRUSTED_CLIENT_DETAIL,
  type PeerMessageIncoming,
  type PeerMessageProposal,
  type PeerMessageReceipt,
  type ScopedThreadRef,
} from "@threadlines/contracts";
import * as Schema from "effect/Schema";
import { ChevronRightIcon, MailIcon, XIcon } from "lucide-react";
import { memo, useRef, useState } from "react";

import { readEnvironmentApi } from "~/environmentApi";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { LinkifiedText } from "~/lib/linkifiedText";
import { newCommandId } from "~/lib/utils";
import { selectThreadByRef, useStore } from "~/store";
import { addComputerNotConnectedNotice } from "../computerConnectionNotices";
import { Button } from "../ui/button";
import { failureNotice, toastManager } from "../ui/toast";

type PeerMessageDecision = "allowOnce" | "allowSession" | "deny";

export function ComposerPeerMessageApproval({
  threadRef,
  senderTitle,
  trustedClient,
  request,
  count,
}: {
  threadRef: ScopedThreadRef;
  senderTitle: string;
  trustedClient?: boolean | undefined;
  request: PeerMessageProposal;
  count: number;
}) {
  const pending = useRef(false);
  const [sending, setSending] = useState(false);
  // This connection may deny but not allow (a browser on the same computer).
  const [refused, setAllowRefused] = useState(false);
  const allowRefused = refused || trustedClient === false;

  async function decide(decision: PeerMessageDecision) {
    if (pending.current) return;
    const api = readEnvironmentApi(threadRef.environmentId);
    if (!api) {
      addComputerNotConnectedNotice({
        environmentId: threadRef.environmentId,
        fallbackLabel: "This computer",
      });
      return;
    }
    pending.current = true;
    setSending(true);
    try {
      await api.orchestration.dispatchCommand({
        type: "thread.peer-message.respond",
        commandId: newCommandId(),
        threadId: threadRef.threadId,
        requestId: request.requestId,
        decision,
        ...(request.crossProject && decision !== "deny"
          ? { confirmedTargetProjectId: request.crossProject.targetProjectId }
          : {}),
        createdAt: new Date().toISOString(),
      });
      // The saved decision removes this request from the thread.
    } catch (error) {
      pending.current = false;
      setSending(false);
      const state = selectThreadByRef(useStore.getState(), threadRef)?.peerMessages;
      const stillPending = state?.pending.some((item) => item.requestId === request.requestId);
      const reason = String(error instanceof Error ? error.message : error);
      if (stillPending === false || reason.includes(PEER_MESSAGE_ALREADY_DECIDED)) {
        const saved = state?.receipts.find((item) => item.proposal.requestId === request.requestId);
        const savedDecision = saved?.destinationGrantCeiling ? "allowSession" : saved?.decision;
        if (!saved || saved.expired || savedDecision !== decision) {
          toastManager.add({
            type: "info",
            title: "This message request was already settled",
            description: saved
              ? peerReceiptText(saved)
              : "Check the receipt in the sending chat for the outcome.",
            data: { hideCopyButton: true },
          });
        }
        return;
      }
      if (reason.includes(PEER_MESSAGE_UNTRUSTED_CLIENT_DETAIL)) {
        setAllowRefused(true);
        return;
      }
      toastManager.add(failureNotice({ title: "Couldn't save the message decision", error }));
    }
  }
  return (
    <section aria-label="Message approval" className="min-w-0 px-4 py-3.5 sm:px-5 sm:py-4">
      <h3 className="text-sm font-medium">Allow this message?</h3>
      {count > 1 && <p className="text-xs text-muted-foreground">1 of {count} requests</p>}
      <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
        <dt className="text-muted-foreground">From</dt>
        <dd className="min-w-0 wrap-anywhere">
          {request.crossProject && <>{request.crossProject.senderProjectTitle} / </>}
          {senderTitle}
        </dd>
        <dt className="text-muted-foreground">To</dt>
        <dd className="min-w-0 wrap-anywhere">
          {request.crossProject && <>{request.crossProject.targetProjectTitle} / </>}
          {request.targetTitle}
        </dd>
        <dt className="text-muted-foreground">Delivery</dt>
        <dd>{request.mode === "wake" ? "Wake if idle, queue if busy" : "Leave a quiet note"}</dd>
      </dl>
      <blockquote className="my-2 max-h-36 overflow-y-auto border-l-2 border-border pl-3 text-sm whitespace-pre-wrap wrap-anywhere">
        <LinkifiedText text={request.message} threadRef={threadRef} />
      </blockquote>
      {request.canRemember && (
        <p className="mb-2 text-xs text-muted-foreground">
          {request.crossProject
            ? "Session approval covers wake and quiet messages to this chat only, at this access level or lower."
            : "Session approval covers wake and quiet messages to any eligible chat in this project, at this access level or lower."}
        </p>
      )}
      <details className="text-xs text-muted-foreground">
        <summary className="w-fit cursor-pointer">
          {request.crossProject ? "Project and thread IDs" : "Thread IDs"}
        </summary>
        {request.crossProject && (
          <p className="mt-1 wrap-anywhere">From project {request.crossProject.senderProjectId}</p>
        )}
        <p className="mt-1 wrap-anywhere">From {threadRef.threadId}</p>
        {request.crossProject && (
          <p className="wrap-anywhere">To project {request.crossProject.targetProjectId}</p>
        )}
        <p className="wrap-anywhere">To {request.targetThreadId}</p>
      </details>
      {allowRefused && (
        <p role="status" className="mt-2 text-xs text-muted-foreground">
          {PEER_MESSAGE_UNTRUSTED_CLIENT_DETAIL} You can deny it here.
        </p>
      )}
      <div
        className="mt-3 flex flex-wrap items-center justify-end gap-2 max-sm:grid max-sm:grid-cols-[auto_1fr]"
        aria-busy={sending}
      >
        <Button size="sm" variant="ghost" disabled={sending} onClick={() => void decide("deny")}>
          Deny
        </Button>
        {request.canRemember && (
          <Button
            size="sm"
            variant="outline"
            disabled={sending || allowRefused}
            onClick={() => void decide("allowSession")}
          >
            Allow this session
          </Button>
        )}
        <Button
          size="sm"
          className={request.canRemember ? "max-sm:col-span-2 max-sm:row-start-1" : undefined}
          disabled={sending || allowRefused}
          onClick={() => void decide("allowOnce")}
        >
          Allow once
        </Button>
      </div>
    </section>
  );
}

// Memoized: the composer re-renders on every keystroke, and the notes rarely change.
export const QuietPeerMessageInbox = memo(function QuietPeerMessageInbox({
  notes,
  threadRef = null,
}: {
  notes: ReadonlyArray<PeerMessageIncoming>;
  threadRef?: ScopedThreadRef | null;
}) {
  if (notes.length === 0) return null;
  return (
    <details className="group/peer-inbox min-w-0 border-b border-border/65">
      <summary className="flex min-h-10 cursor-pointer list-none items-center gap-2 px-4 py-2 text-sm font-medium sm:px-5 [&::-webkit-details-marker]:hidden">
        <MailIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        Quiet messages ({notes.length})
        <ChevronRightIcon
          className="ml-auto size-4 shrink-0 text-muted-foreground group-open/peer-inbox:rotate-90"
          aria-hidden="true"
        />
      </summary>
      <ul className="max-h-52 divide-y divide-border/60 overflow-y-auto px-4 sm:px-5">
        {notes.map((note) => (
          <li key={`${note.senderThreadId}:${note.requestId}`} className="min-w-0 py-2">
            <p className="text-xs text-muted-foreground wrap-anywhere">
              From {note.crossProject && <>{note.crossProject.senderProjectTitle} / </>}
              {note.senderTitle} ·{" "}
              <time dateTime={note.createdAt}>{new Date(note.createdAt).toLocaleString()}</time>
            </p>
            <p className="mt-1 text-sm whitespace-pre-wrap wrap-anywhere">
              <LinkifiedText text={note.message} threadRef={threadRef} />
            </p>
          </li>
        ))}
      </ul>
    </details>
  );
});

function peerReceiptText(receipt: PeerMessageReceipt) {
  const { proposal, decision } = receipt;
  const quiet = proposal.mode === "quiet";
  const destination = proposal.crossProject
    ? `${proposal.crossProject.targetProjectTitle} / ${proposal.targetTitle}`
    : proposal.targetTitle;
  const text = receipt.expired
    ? `Message request to ${destination} expired before approval.`
    : decision === "deny"
      ? `${quiet ? "Quiet message" : "Wake request"} to ${destination} denied.`
      : quiet
        ? `Message added to the quiet inbox for ${destination}.`
        : `Message sent to ${destination}.`;
  if (receipt.destinationGrantCeiling)
    return text + " Session approval saved for this destination chat.";
  if (decision === "allowSession") return text + " Session approval saved.";
  if (decision === "remembered") return text + " Used this session’s approval.";
  return text;
}

/** The receipt records acceptance into the recipient's queue or inbox, before a provider runs. */
export function PeerMessageReceiptLine({
  threadKey,
  receipt,
}: {
  threadKey: string;
  receipt: PeerMessageReceipt;
}) {
  const [dismissedId, setDismissedId] = useLocalStorage(
    `threadlines:dismissed-peer-receipt:v1:${threadKey}`,
    "",
    Schema.String,
  );
  const { requestId } = receipt.proposal;
  if (dismissedId === requestId) return null;

  return (
    <div className="flex items-center gap-2 border-b border-border/65 px-4 py-1 text-muted-foreground sm:px-5">
      <p role="status" className="min-w-0 flex-1 text-xs wrap-anywhere">
        {peerReceiptText(receipt)}
      </p>
      <Button
        key={requestId}
        variant="ghost"
        size="icon-xs"
        aria-label="Dismiss message receipt"
        onClick={() => setDismissedId(requestId)}
      >
        <XIcon aria-hidden="true" />
      </Button>
    </div>
  );
}
