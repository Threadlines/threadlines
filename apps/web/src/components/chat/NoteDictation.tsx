/**
 * Dictation for a highlight's note field: the composer's mic, gestures and
 * session, with the words going to the note.
 *
 * @module NoteDictation
 */
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import {
  dictationControlFor,
  type DictationTarget,
  spaceDictatedText,
} from "../../dictation/useDictation";
import { useIsPhoneViewport } from "../../hooks/useMediaQuery";
import { SurfaceShownContext } from "../../lib/pageAttention";
import { ComposerDictationControl, useDictationGestures } from "./ComposerDictationControl";
import {
  DICTATION_IN_USE_REASON,
  type DictationHost,
  type DictationHostSnapshot,
  useDictationHost,
} from "./dictationHost";

const subscribeNothing = () => () => undefined;

export function useNoteDictation(input: {
  readonly formRef: RefObject<HTMLFormElement | null>;
  readonly textareaRef: RefObject<HTMLTextAreaElement | null>;
  readonly value: string;
  readonly onChange: (value: string) => void;
}) {
  const host = useDictationHost();
  const snapshot = useSyncExternalStore(
    host?.subscribe ?? subscribeNothing,
    () => host?.getSnapshot() ?? null,
  );

  const latestRef = useRef(input);
  const caretRef = useRef<number | null>(null);
  useLayoutEffect(() => {
    latestRef.current = input;
    const caret = caretRef.current;
    if (caret !== null) {
      caretRef.current = null;
      input.textareaRef.current?.setSelectionRange(caret, caret);
    }
  });

  // One object for the field's life: it is how the session knows whose words these are.
  const [target] = useState<DictationTarget>(() => ({
    onText: (text) => {
      const { textareaRef, value, onChange } = latestRef.current;
      const cursor = textareaRef.current?.selectionEnd ?? value.length;
      const inserted = spaceDictatedText(value, cursor, text);
      caretRef.current = cursor + inserted.length;
      onChange(`${value.slice(0, cursor)}${inserted}${value.slice(cursor)}`);
    },
  }));

  const hasFocus = () =>
    latestRef.current.formRef.current?.contains(document.activeElement) ?? false;
  const hasFocusRef = useRef(hasFocus);

  useEffect(() => {
    if (!host) {
      return;
    }
    const remove = host.addNote(hasFocusRef.current);
    return () => {
      remove();
      host.getSnapshot()?.session.discard(target);
    };
  }, [host, target]);

  const control = snapshot ? dictationControlFor(snapshot.session, target) : null;
  /** Words are on their way, so the note is not finished. */
  const pending = control !== null && control.status !== "idle";

  return {
    host,
    snapshot,
    target,
    hasFocus,
    pending,
    error: control?.error ?? null,
    discard: () => host?.getSnapshot()?.session.discard(target),
    textareaRef: input.textareaRef,
    /** The first Escape ends the dictation and leaves the note as it is. */
    onKeyDownCapture: (event: ReactKeyboardEvent) => {
      const session = host?.getSnapshot()?.session;
      if (event.key !== "Escape" || !session?.isOwner(target) || !session.isBusy()) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      session.cancel();
    },
  };
}

type NoteDictationState = ReturnType<typeof useNoteDictation>;

export function NoteDictationControl({ dictation }: { dictation: NoteDictationState }) {
  const { host, snapshot } = dictation;
  return host && snapshot ? (
    <NoteMic dictation={dictation} host={host} snapshot={snapshot} />
  ) : null;
}

export function NoteDictationError({ dictation }: { dictation: NoteDictationState }) {
  // The composer's notices can be out of sight behind a full-size page.
  return dictation.error ? (
    <p role="alert" className="mt-1.5 text-destructive-foreground text-xs leading-snug">
      {dictation.error}
    </p>
  ) : null;
}

function NoteMic({
  dictation,
  host,
  snapshot,
}: {
  dictation: NoteDictationState;
  host: DictationHost;
  snapshot: DictationHostSnapshot;
}) {
  const { target } = dictation;
  const { session, environmentId } = snapshot;
  const control = dictationControlFor(session, target);
  const busyElsewhere = session.owner !== target && session.status !== "idle";
  const disabledReason =
    snapshot.disabledReason ?? (busyElsewhere ? DICTATION_IN_USE_REASON : null);
  const isMobileViewport = useIsPhoneViewport();
  const gestures = useDictationGestures({
    environmentId,
    disabled: disabledReason !== null,
    micShown: useContext(SurfaceShownContext),
    dictation: control,
    keybindings: snapshot.keybindings,
    terminalOpen: snapshot.terminalOpen,
    modelPickerOpen: snapshot.modelPickerOpen,
    takesShortcut: () => {
      const latest = host.getSnapshot()?.session;
      return latest?.isBusy() ? latest.isOwner(target) : dictation.hasFocus();
    },
  });

  return (
    <span
      className="flex shrink-0 items-center"
      // Pressing the mic leaves the caret in the note, or puts it there.
      onPointerDownCapture={(event) => {
        // Menus and popovers opened from here bubble through React, not the DOM.
        if (event.currentTarget.contains(event.target as Node)) {
          dictation.textareaRef.current?.focus({ preventScroll: true });
        }
      }}
      onMouseDown={(event) => {
        if (event.currentTarget.contains(event.target as Node)) {
          event.preventDefault();
        }
      }}
    >
      <ComposerDictationControl
        environmentId={environmentId}
        disabledReason={disabledReason}
        isMobileViewport={isMobileViewport}
        dictation={control}
        gestures={gestures}
      />
    </span>
  );
}
