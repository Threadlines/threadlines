import type { DesktopPreviewAuthPromptRequest } from "@threadlines/contracts";
import { isPrivateNetworkHost } from "@threadlines/shared/preview";
import { useEffect, useId, useRef, useState } from "react";

import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { LabeledField } from "../ui/labeled-field";
import {
  removeBufferedPreviewAuthPrompt,
  subscribePreviewAuthPrompt,
  subscribePreviewAuthPromptDismiss,
} from "./desktopDialogBridge";

function formatAuthHost(request: DesktopPreviewAuthPromptRequest): string {
  const host = request.host.trim() || "this site";
  if (request.port <= 0) return host;
  if (request.isProxy) return `${host}:${request.port}`;
  try {
    const parsed = new URL(request.url);
    const isDefaultPort =
      (parsed.protocol === "http:" && request.port === 80) ||
      (parsed.protocol === "https:" && request.port === 443);
    return isDefaultPort ? host : `${host}:${request.port}`;
  } catch {
    return `${host}:${request.port}`;
  }
}

function isUnencryptedPublicOrigin(request: DesktopPreviewAuthPromptRequest): boolean {
  if (request.isProxy) return false;
  try {
    const parsed = new URL(request.url);
    return parsed.protocol === "http:" && !isPrivateNetworkHost(parsed.hostname);
  } catch {
    return false;
  }
}

function PreviewAuthPromptForm({
  request,
  isResponding,
  onRespond,
}: {
  readonly request: DesktopPreviewAuthPromptRequest;
  readonly isResponding: boolean;
  readonly onRespond: (credentials: { username: string; password: string } | null) => void;
}) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const usernameRef = useRef<HTMLInputElement | null>(null);
  const formId = useId();

  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      usernameRef.current?.focus();
    });
    return () => {
      window.cancelAnimationFrame(frame);
    };
  }, []);

  const hostLabel = formatAuthHost(request);
  const realm = request.realm.trim();
  const unencryptedPublic = isUnencryptedPublicOrigin(request);

  return (
    <>
      <DialogHeader>
        <DialogTitle className="break-words">
          {request.isProxy ? "Proxy authentication required" : `Sign in to ${hostLabel}`}
        </DialogTitle>
        <DialogDescription className="break-words">
          {request.isProxy ? (
            <>
              The proxy <code className="font-mono text-foreground">{hostLabel}</code> requires a
              username and password.
              {realm !== "" ? ` It says: "${realm}".` : ""}
            </>
          ) : (
            <>
              <code className="font-mono text-foreground">{hostLabel}</code> requires a username and
              password.
              {realm !== "" ? ` The site says: "${realm}".` : ""}
            </>
          )}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel className="space-y-3" scrollFade={false}>
        <form
          className="space-y-3"
          id={formId}
          onSubmit={(event) => {
            event.preventDefault();
            onRespond({ username, password });
          }}
        >
          <LabeledField label="Username">
            <Input
              ref={usernameRef}
              autoComplete="username"
              disabled={isResponding}
              name="preview-auth-username"
              type="text"
              value={username}
              onChange={(event) => setUsername(event.target.value)}
            />
          </LabeledField>
          <LabeledField label="Password">
            <Input
              autoComplete="current-password"
              disabled={isResponding}
              name="preview-auth-password"
              type="password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
          </LabeledField>
          {!request.firstAuthAttempt ? (
            <p className="text-xs text-destructive">
              The username or password was not accepted. Try again.
            </p>
          ) : null}
          {unencryptedPublic ? (
            <p className="text-xs text-muted-foreground">
              Your connection to this site is not private. Credentials will be sent unencrypted.
            </p>
          ) : null}
        </form>
      </DialogPanel>
      <DialogFooter>
        <Button
          disabled={isResponding}
          type="button"
          variant="outline"
          onClick={() => onRespond(null)}
        >
          Cancel
        </Button>
        <Button disabled={isResponding} form={formId} type="submit">
          Sign in
        </Button>
      </DialogFooter>
    </>
  );
}

export function PreviewAuthPromptDialog() {
  const [queue, setQueue] = useState<readonly DesktopPreviewAuthPromptRequest[]>([]);
  const [isResponding, setIsResponding] = useState(false);
  const currentRequest = queue[0] ?? null;
  const isRespondingRef = useRef(false);

  useEffect(() => {
    const unsubscribePrompt = subscribePreviewAuthPrompt((request) => {
      setQueue((currentQueue) =>
        currentQueue.some((existing) => existing.requestId === request.requestId)
          ? currentQueue
          : [...currentQueue, request],
      );
    });
    const unsubscribeDismiss = subscribePreviewAuthPromptDismiss(({ requestId }) => {
      setQueue((currentQueue) => currentQueue.filter((item) => item.requestId !== requestId));
    });
    return () => {
      unsubscribePrompt();
      unsubscribeDismiss();
    };
  }, []);

  const respond = async (credentials: { username: string; password: string } | null) => {
    if (currentRequest === null || isRespondingRef.current) {
      return;
    }
    const requestId = currentRequest.requestId;
    isRespondingRef.current = true;
    setIsResponding(true);
    try {
      await window.desktopBridge?.resolvePreviewAuthPrompt?.({ requestId, credentials });
    } catch {
      // A prompt that already closed main-side still clears locally.
    } finally {
      removeBufferedPreviewAuthPrompt(requestId);
      setQueue((currentQueue) => currentQueue.filter((item) => item.requestId !== requestId));
      isRespondingRef.current = false;
      setIsResponding(false);
    }
  };

  return (
    <Dialog
      open={currentRequest !== null}
      onOpenChange={(open) => {
        if (!open) {
          void respond(null);
        }
      }}
    >
      <DialogPopup className="max-w-md" showCloseButton={false}>
        {currentRequest !== null ? (
          <PreviewAuthPromptForm
            key={currentRequest.requestId}
            isResponding={isResponding}
            request={currentRequest}
            onRespond={(credentials) => void respond(credentials)}
          />
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}
