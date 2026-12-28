import { useEffect, useState, useSyncExternalStore, type ComponentPropsWithRef } from "react";

/**
 * Notices sit below the app's overlay layer so a menu that opens into their
 * corner keeps its clicks. A dimmed backdrop is different: the user is in a
 * dialog or a sheet, and a notice raised then (a failed save, a bad path typed
 * into the command palette) has to stay readable and clickable above it. One
 * that was there before belongs to the page behind, and stays there: above, it
 * would cover the dialog's own buttons.
 *
 * Every backdrop wrapper in `components/ui` renders through `CoveringBackdrop`,
 * which counts itself while open; the notice viewport rises once a notice
 * arrives while the count is above zero. Clicking a raised notice doesn't
 * close the dialog: a modal only closes on a press that lands on its own
 * backdrop.
 */
let openBackdropCount = 0;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function changeOpenBackdropCount(delta: number) {
  openBackdropCount += delta;
  for (const listener of listeners) listener();
}

/** Whether a dialog, sheet or drawer covers the page right now. */
export function isBackdropOpen(): boolean {
  return openBackdropCount > 0;
}

/**
 * Where the notices belong while a dialog, sheet or drawer backdrop is `open`.
 * `leftBehind` is set once one of the `shown` notices came after it: the
 * notices from before, which sit out until the rest come down again. Null
 * leaves all of them where they were. `all` counts the ones still waiting for
 * room too. A notice that turns into another kind (work in progress that
 * fails) needs another key.
 */
export function useNoticesBehindBackdrops(keys: {
  readonly shown: ReadonlyArray<string>;
  readonly all: ReadonlyArray<string>;
}): { readonly open: boolean; readonly leftBehind: ReadonlySet<string> | null } {
  const count = useSyncExternalStore(
    subscribe,
    () => openBackdropCount,
    () => 0,
  );
  const [layer, setLayer] = useState<{ count: number; behind: ReadonlySet<string> }>({
    count: 0,
    behind: new Set(),
  });
  let { behind } = layer;
  if (count !== layer.count) {
    if (count > layer.count) behind = new Set(keys.all);
    setLayer({ count, behind });
  }
  const open = count > 0;
  return { open, leftBehind: open && keys.shown.some((key) => !behind.has(key)) ? behind : null };
}

/**
 * The element a backdrop renders, for its `render` prop:
 * `render={(props, state) => <CoveringBackdrop {...props} open={state.open} />}`.
 */
export function CoveringBackdrop({
  open,
  ...props
}: ComponentPropsWithRef<"div"> & { open: boolean }) {
  useEffect(() => {
    if (!open) return;
    changeOpenBackdropCount(1);
    return () => changeOpenBackdropCount(-1);
  }, [open]);
  return <div {...props} />;
}
