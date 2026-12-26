import { useLocation } from "@tanstack/react-router";
import { type ComponentType, Suspense, useCallback, useEffect, useState } from "react";

import { lazyWithPreload } from "../lib/lazyWithPreload";
import { SuspenseEscapeTrap } from "./SuspenseEscapeTrap";

/**
 * The page stays usable while a dialog's code is on its way, so Escape or going
 * somewhere else drops the dialog: it was asked for here, and would otherwise
 * open over another thread or project.
 */
export function DialogLoading({ onClose }: { readonly onClose: () => void }) {
  const pathname = useLocation({ select: (location) => location.pathname });
  const [askedAt] = useState(pathname);
  const left = pathname !== askedAt;
  useEffect(() => {
    if (left) onClose();
  }, [left, onClose]);
  return <SuspenseEscapeTrap onClose={onClose} />;
}

interface DialogControl {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}

/**
 * A dialog fetched the first time it opens and, once shown, mounted from then
 * on, so what it does as it opens and closes is what it does when it is always
 * there. Closed before its code came, it is gone, and so is its download's
 * chance to fail on screen.
 */
export function lazyDialog<Props extends DialogControl>(load: () => Promise<ComponentType<Props>>) {
  const dialog = lazyWithPreload(load);

  /** Mounts closed and opens a moment later: a dialog mounted open skips its entrance. */
  function MountedClosed({
    dialogProps,
    shown,
    onShown,
  }: {
    readonly dialogProps: Props;
    readonly shown: boolean;
    readonly onShown: () => void;
  }) {
    useEffect(onShown, [onShown]);
    return <dialog.Component {...dialogProps} open={dialogProps.open && shown} />;
  }

  function LazyDialog(props: Props) {
    const { open, onOpenChange } = props;
    const [shown, setShown] = useState(false);
    const onShown = useCallback(() => setShown(true), []);
    if (!open && !shown) return null;
    return (
      <Suspense fallback={<DialogLoading onClose={() => onOpenChange(false)} />}>
        <MountedClosed dialogProps={props} shown={shown} onShown={onShown} />
      </Suspense>
    );
  }

  return { Component: LazyDialog, preload: dialog.preload };
}
