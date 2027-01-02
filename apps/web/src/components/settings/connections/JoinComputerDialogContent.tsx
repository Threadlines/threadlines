/**
 * The body of "Connect to a computer" (JoinComputerDialog.tsx): the code,
 * the other ways to connect, and what happens once a computer connects.
 */
import type { EnvironmentId, FleetLinkStepOutcome } from "@threadlines/contracts";
import { ChevronRightIcon, CircleCheckIcon, ClockIcon, TriangleAlertIcon } from "lucide-react";
import {
  type ReactNode,
  type SyntheticEvent,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";

import type { ComputerLinkTarget } from "~/environments/links/computerLinks";
import { usePrimaryEnvironmentId } from "~/environments/primary";
import {
  cancelPendingRelayJoin,
  canJoinWithCode,
  getPrimaryEnvironmentConnection,
  RelayJoinError,
  removeSavedEnvironment,
  startCodeJoin,
  type SubmitCodeJoinViaServer,
  useRelayJoinStore,
  useSavedEnvironmentRuntimeStore,
} from "~/environments/runtime";
import { isHostedStaticApp } from "~/hostedPairing";
import { cn } from "~/lib/utils";
import { recordFleetStep } from "../../fleet/fleetStepTelemetry";
import { DownloadAddress } from "./DownloadAddress";
import { NewComputerLinkStep, useNewComputerLinkOffer } from "./NewComputerLinkStep";
import { OtherWaysToConnect } from "./OtherWaysToConnect";
import { Button } from "../../ui/button";
import { Spinner } from "../../ui/spinner";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../ui/dialog";
import { describeJoinError } from "./JoinComputerDialog";

const CODE_LENGTH = 6;

/**
 * One real input drawn as six boxes, so typing, pasting, and screen readers
 * all treat it as a single code field. The input itself is invisible, so the
 * boxes draw its focus: the box the next digit goes into, or every box a
 * selection covers (typing replaces them).
 */
function CodeInput(props: {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly onSubmit: () => void;
  readonly disabled: boolean;
  readonly invalid: boolean;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  /** The input's selection while it has focus, else null. */
  const [selection, setSelection] = useState<{ start: number; end: number } | null>(null);
  // Reads the event's input, not the ref: autoFocus focuses it before React
  // attaches the ref.
  const syncSelection = (event: SyntheticEvent<HTMLInputElement>) => {
    const input = event.currentTarget;
    if (document.activeElement !== input) {
      setSelection(null);
      return;
    }
    const length = input.value.length;
    const start = input.selectionStart ?? length;
    const end = input.selectionEnd ?? length;
    // The boxes can't draw a caret between two digits, so a click or arrow
    // key that leaves it mid-code moves it to the end, where the boxes show it.
    if (start === end && end !== length) {
      input.setSelectionRange(length, length);
      setSelection({ start: length, end: length });
      return;
    }
    setSelection({ start, end });
  };
  const digits = props.value.padEnd(CODE_LENGTH, " ").slice(0, CODE_LENGTH).split("");
  const focused = selection !== null && !props.disabled;
  const caretIndex = Math.min(props.value.length, CODE_LENGTH - 1);
  const isActive = (index: number) =>
    focused &&
    (selection.start === selection.end
      ? index === caretIndex
      : index >= selection.start && index < selection.end);
  return (
    <div
      className="relative inline-flex items-center gap-1.5"
      onClick={() => inputRef.current?.focus()}
    >
      {digits.map((digit, index) => (
        <span
          // oxlint-disable-next-line react/no-array-index-key -- fixed-length positional boxes
          key={index}
          aria-hidden
          className={cn(
            "flex size-10 items-center justify-center rounded-lg border border-input bg-background font-mono text-lg text-foreground shadow-xs/5 dark:bg-input/32",
            index === 3 && "ms-2",
            props.invalid && "border-destructive/60",
            props.disabled && "opacity-64",
            isActive(index) && "ring-1 ring-focus-ring",
          )}
        >
          {digit.trim() ||
            (focused && index === caretIndex && selection.start === selection.end ? (
              <span className="h-5 w-px animate-caret-blink bg-foreground" />
            ) : null)}
        </span>
      ))}
      <input
        ref={inputRef}
        aria-label="Code from the other computer"
        autoComplete="one-time-code"
        autoFocus
        className="absolute inset-0 cursor-text opacity-0"
        disabled={props.disabled}
        inputMode="numeric"
        value={props.value}
        onChange={(event) =>
          props.onChange(event.target.value.replace(/\D/gu, "").slice(0, CODE_LENGTH))
        }
        onKeyDown={(event) => {
          if (event.key === "Enter") props.onSubmit();
        }}
        onFocus={syncSelection}
        onSelect={syncSelection}
        onBlur={() => setSelection(null)}
      />
    </div>
  );
}

function Notice(props: {
  readonly tone: "done" | "warn" | "info";
  readonly title: ReactNode;
  readonly children?: ReactNode;
}) {
  const Icon =
    props.tone === "done" ? CircleCheckIcon : props.tone === "warn" ? TriangleAlertIcon : ClockIcon;
  return (
    <div className="flex items-start gap-2.5">
      <Icon
        aria-hidden
        className={cn(
          "mt-0.5 size-4.5 shrink-0",
          props.tone === "done" && "text-success",
          props.tone === "warn" && "text-warning",
          props.tone === "info" && "text-muted-foreground",
        )}
      />
      <div className="space-y-1">
        <p className="text-sm font-medium text-foreground">{props.title}</p>
        {props.children ? (
          <p className="text-xs leading-relaxed text-muted-foreground">{props.children}</p>
        ) : null}
      </div>
    </div>
  );
}

/** Code joins go through this computer's own server, which describes itself to the relay. */
const submitCodeJoinViaPrimaryServer: SubmitCodeJoinViaServer = async (input) => {
  try {
    return await getPrimaryEnvironmentConnection().client.relay.submitJoin(input);
  } catch (error) {
    const detail =
      error && typeof error === "object" && "detail" in error
        ? String(error.detail)
        : error instanceof Error
          ? error.message
          : "That didn't work.";
    const code =
      error && typeof error === "object" && "code" in error && typeof error.code === "string"
        ? error.code
        : null;
    throw new RelayJoinError(detail, code);
  }
};

/** How long the connection gets before the step stops waiting to ask about linking. */
const LINK_QUESTION_WAIT_MS = 15_000;

/**
 * The step after a computer connects: the link question when it applies
 * (both computers connected and taking links), else the plain "Connected".
 * The question needs the connection open, which follows a moment after the
 * other computer's Allow, so until then it says so and offers no Done.
 */
function ConnectedStep({
  computer,
  connectedNote,
  onOutcome,
  onClose,
}: {
  readonly computer: ComputerLinkTarget;
  readonly connectedNote: string;
  /** How the link question stands, for when the dialog closes. */
  readonly onOutcome: (outcome: FleetLinkStepOutcome) => void;
  readonly onClose: () => void;
}) {
  const offer = useNewComputerLinkOffer(computer);
  // Once asked, the question stays: linking itself leaves nothing to ask, and
  // a connection that drops meanwhile says so when Link is pressed.
  const [asked, setAsked] = useState<Extract<typeof offer, { status: "ask" }> | null>(null);
  const [gaveUpWaiting, setGaveUpWaiting] = useState(false);
  if (
    offer.status === "ask" &&
    offer !== asked &&
    (asked !== null || offer.linksKnown || gaveUpWaiting)
  ) {
    setAsked(offer);
  }

  const connecting = asked === null && (offer.status === "connecting" || offer.status === "ask");
  useEffect(() => {
    if (!connecting) return;
    const timer = setTimeout(() => setGaveUpWaiting(true), LINK_QUESTION_WAIT_MS);
    return () => clearTimeout(timer);
  }, [connecting]);

  const standing: FleetLinkStepOutcome =
    asked !== null
      ? "closed"
      : connecting
        ? "closed_while_connecting"
        : offer.status === "too-old"
          ? "too_old"
          : "not_asked";
  const noteStanding = useEffectEvent(onOutcome);
  useEffect(() => noteStanding(standing), [standing]);

  if (asked !== null) {
    return (
      <NewComputerLinkStep
        newComputer={computer}
        partners={asked.partners}
        choosePartner={asked.choosePartner}
        connectedNote={connectedNote}
        onOutcome={onOutcome}
        onClose={onClose}
      />
    );
  }
  if (connecting && !gaveUpWaiting) {
    return (
      <>
        <DialogPanel>
          <Notice tone="done" title={connectedNote}>
            <span className="flex items-center gap-2">
              <Spinner className="size-3.5" />
              Finishing the connection
            </span>
          </Notice>
        </DialogPanel>
        <DialogFooter className="items-center">
          <span className="flex-1" />
          <Button size="sm" variant="outline" onClick={onClose}>
            Close
          </Button>
        </DialogFooter>
      </>
    );
  }
  return (
    <>
      <DialogPanel>
        <Notice tone="done" title={connectedNote}>
          {offer.status === "connecting"
            ? offer.newComputerConnected
              ? "Its projects are in your sidebar now. You can link it from its page in Fleet."
              : "Its projects will show up in your sidebar once it finishes connecting. Then you can link it from its page in Fleet."
            : offer.status === "too-old"
              ? `Its projects are in your sidebar now. To move threads between it and ${offer.partner.label}, update Threadlines on ${offer.outdated.label}, then link them in Fleet.`
              : "Its projects are in your sidebar now."}
        </Notice>
      </DialogPanel>
      <DialogFooter className="items-center">
        <span className="flex-1" />
        <Button size="sm" onClick={onClose}>
          Done
        </Button>
      </DialogFooter>
    </>
  );
}

/**
 * "Connect to a computer": type the code the other computer shows, match the
 * 2-digit number while it decides, and the computer joins this app's
 * computers. The older paths (address and pairing code, SSH on the desktop
 * app) sit behind "Other ways to connect". Once it is connected, the dialog
 * asks whether to link it with the app's other computer.
 */
export function JoinComputerDialog(props: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const { open, onOpenChange } = props;
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  // The hosted app and the phone have no server of their own: no SSH, and
  // code joins go straight to the relay.
  const hosted = isHostedStaticApp();
  const desktopBridge = window.desktopBridge;
  const [code, setCode] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [environmentId, setEnvironmentId] = useState<EnvironmentId | null>(null);
  const [showOtherWays, setShowOtherWays] = useState(false);
  /** A computer added another way (address, SSH): it is connected already. */
  const [addedOtherWay, setAddedOtherWay] = useState<ComputerLinkTarget | null>(null);
  /** How the link question stands, once a computer connected; counted when the dialog closes. */
  const linkStep = useRef<FleetLinkStepOutcome | null>(null);
  const outcome = useRelayJoinStore((state) =>
    environmentId ? (state.byEnvironmentId[environmentId] ?? null) : null,
  );
  const runtime = useSavedEnvironmentRuntimeStore((state) =>
    environmentId ? (state.byId[environmentId] ?? null) : null,
  );

  useEffect(() => {
    if (open) {
      setCode("");
      setError(null);
      setSubmitting(false);
      setEnvironmentId(null);
      setShowOtherWays(false);
      setAddedOtherWay(null);
      // An answer that came after the last one closed was counted then.
      linkStep.current = null;
    }
  }, [open]);

  const reset = () => {
    if (environmentId) useRelayJoinStore.getState().dismiss(environmentId);
    setEnvironmentId(null);
    setCode("");
    setError(null);
  };

  const submit = async () => {
    if (code.length !== CODE_LENGTH || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const joined = await startCodeJoin({
        code,
        viaServer: hosted ? null : submitCodeJoinViaPrimaryServer,
        replaceExisting: removeSavedEnvironment,
        selfEnvironmentId: primaryEnvironmentId,
      });
      setEnvironmentId(joined);
    } catch (joinError) {
      setError(describeJoinError(joinError));
    } finally {
      setSubmitting(false);
    }
  };

  const noteLinkStep = (outcome: FleetLinkStepOutcome) => {
    linkStep.current = outcome;
  };

  const close = () => {
    if (linkStep.current !== null) {
      recordFleetStep({ kind: "fleet_link_step_ended", outcome: linkStep.current });
      linkStep.current = null;
    }
    if (environmentId && outcome && outcome.state !== "waiting") {
      useRelayJoinStore.getState().dismiss(environmentId);
    }
    onOpenChange(false);
  };

  const cancelWaiting = async () => {
    if (environmentId) await cancelPendingRelayJoin(environmentId);
    setEnvironmentId(null);
    onOpenChange(false);
  };

  const hostLabel = outcome?.hostLabel ?? "the other computer";
  let description: ReactNode = "Use projects from another computer that runs Threadlines.";
  let content: ReactNode;

  if (addedOtherWay !== null) {
    description = null;
    content = (
      <ConnectedStep
        computer={addedOtherWay}
        connectedNote={`Connected to ${addedOtherWay.label}.`}
        onOutcome={noteLinkStep}
        onClose={close}
      />
    );
  } else if (outcome?.state === "waiting" && !outcome.matchNumber) {
    content = (
      <>
        <DialogPanel>
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <Spinner className="size-4" />
            Getting the number from {hostLabel}
          </p>
        </DialogPanel>
        <DialogFooter className="items-center">
          <span className="flex-1" />
          <Button size="sm" variant="outline" onClick={() => void cancelWaiting()}>
            Cancel
          </Button>
        </DialogFooter>
      </>
    );
  } else if (outcome?.state === "waiting") {
    content = (
      <>
        <DialogPanel>
          <div className="flex items-center gap-4 border-y border-group-divider py-3.5">
            <span className="font-mono text-[28px] leading-none tracking-[0.1em] text-foreground">
              {outcome.matchNumber}
            </span>
            <p className="text-xs leading-relaxed text-muted-foreground">
              On {hostLabel}, check it shows{" "}
              <span className="font-medium text-foreground">{outcome.matchNumber}</span> too, then
              click <span className="font-medium text-foreground">Allow</span>.
            </p>
          </div>
        </DialogPanel>
        <DialogFooter className="items-center">
          <span className="flex min-w-0 flex-1 items-center text-xs text-muted-foreground">
            Waiting for {hostLabel}
          </span>
          <Button size="sm" variant="outline" onClick={() => void cancelWaiting()}>
            Cancel
          </Button>
        </DialogFooter>
      </>
    );
  } else if (outcome?.state === "approved" && environmentId !== null) {
    description = null;
    content = (
      <ConnectedStep
        computer={{ environmentId, label: runtime?.descriptor?.label ?? hostLabel }}
        connectedNote={`Connected to ${hostLabel}.`}
        onOutcome={noteLinkStep}
        onClose={close}
      />
    );
  } else if (outcome) {
    description = null;
    const copy =
      outcome.state === "denied"
        ? {
            title: `${hostLabel} didn't allow this computer.`,
            detail: `If that was a mistake, make a new code on ${hostLabel} and try again.`,
          }
        : outcome.state === "cancelled"
          ? {
              title: "The code was cancelled.",
              detail: `Make a new code on ${hostLabel} and try again.`,
            }
          : outcome.state === "failed"
            ? {
                title: "That didn't connect.",
                detail: `${outcome.message ?? "Something went wrong."} Make a new code on ${hostLabel} and try again.`,
              }
            : {
                title: "Nobody allowed it in time.",
                detail: `Make a new code on ${hostLabel} and try again.`,
              };
    content = (
      <>
        <DialogPanel>
          <Notice tone="warn" title={copy.title}>
            {copy.detail}
          </Notice>
        </DialogPanel>
        <DialogFooter className="items-center">
          <span className="flex-1" />
          <Button size="sm" variant="outline" onClick={close}>
            Close
          </Button>
          <Button size="sm" onClick={reset}>
            Try another code
          </Button>
        </DialogFooter>
      </>
    );
  } else {
    content = (
      <>
        <DialogPanel>
          <div className="space-y-3">
            <p className="text-xs font-medium text-muted-foreground">
              Code from the other computer
            </p>
            <CodeInput
              value={code}
              onChange={(next) => {
                setCode(next);
                setError(null);
              }}
              onSubmit={() => void submit()}
              disabled={submitting}
              invalid={error !== null}
            />
            {!canJoinWithCode() ? (
              <p className="text-xs leading-relaxed text-warning">
                This page can't encrypt a code connection. Open Threadlines from its app on this
                computer, or use Other ways to connect below.
              </p>
            ) : error ? (
              <p className="text-xs text-destructive-foreground">{error}</p>
            ) : (
              <p className="text-xs leading-relaxed text-muted-foreground">
                On the other computer, open Threadlines and go to Settings › Connections ›{" "}
                <span className="font-medium text-foreground">Connect a device</span>. Not installed
                there yet? Get it at <DownloadAddress />
              </p>
            )}
            <div className="space-y-3 pt-1">
              <button
                type="button"
                className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
                aria-expanded={showOtherWays}
                onClick={() => setShowOtherWays((value) => !value)}
              >
                <ChevronRightIcon
                  aria-hidden
                  className={cn("size-3", showOtherWays && "rotate-90")}
                />
                Other ways to connect
                <span className="text-muted-foreground">
                  · {desktopBridge && !hosted ? "Address and code, SSH" : "Address and code"}
                </span>
              </button>
              {showOtherWays ? (
                <OtherWaysToConnect
                  hosted={hosted}
                  // The first to connect, when two were started: the step is about that one.
                  onConnected={(record) =>
                    setAddedOtherWay(
                      (current) =>
                        current ?? { environmentId: record.environmentId, label: record.label },
                    )
                  }
                />
              ) : null}
            </div>
          </div>
        </DialogPanel>
        <DialogFooter className="items-center">
          <span className="flex-1" />
          <Button size="sm" variant="outline" onClick={close}>
            Cancel
          </Button>
          <Button
            size="sm"
            disabled={code.length !== CODE_LENGTH || submitting || !canJoinWithCode()}
            onClick={() => void submit()}
          >
            {submitting ? "Connecting..." : "Connect"}
          </Button>
        </DialogFooter>
      </>
    );
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) close();
      }}
    >
      <DialogPopup className="max-h-[85dvh] max-w-lg" data-testid="connect-computer-dialog">
        <DialogHeader>
          <DialogTitle>Connect to a computer</DialogTitle>
          {description ? <DialogDescription>{description}</DialogDescription> : null}
        </DialogHeader>
        {content}
      </DialogPopup>
    </Dialog>
  );
}
