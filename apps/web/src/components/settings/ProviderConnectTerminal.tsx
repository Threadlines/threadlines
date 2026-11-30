/**
 * The sign-in panel's terminal (ProviderConnectFlow.tsx). Its own chunk, so
 * xterm loads only when a sign-in shows its details, never at startup.
 */
import type { Terminal } from "@xterm/xterm";
import { useEffect, useRef } from "react";

import { isEditableEventTarget } from "../../lib/editableTarget";
import { createXtermSurface, followTerminalTheme } from "../terminal/xtermSurface";
import { PROVIDER_CONNECT_TERMINAL_CLASS } from "./providerConnectFlow.logic";

interface ProviderConnectTerminalProps {
  readonly bufferRef: { current: string };
  readonly writeRef: { current: ((data: string) => void) | null };
  /** Typing, sent to the run on the computer that runs it. */
  readonly onInput: (data: string) => void;
  readonly onResize: (cols: number, rows: number) => void;
}

/**
 * The real interactive terminal behind "Show details". Mounted only while
 * expanded; it replays the buffered output the panel has seen so far, then
 * receives live chunks through `writeRef`.
 */
export function ProviderConnectTerminal({
  bufferRef,
  writeRef,
  onInput,
  onResize,
}: ProviderConnectTerminalProps) {
  const mountRef = useRef<HTMLDivElement>(null);
  // Read through refs: a new callback (the computer reconnected) must not
  // rebuild the terminal and lose what it shows.
  const onInputRef = useRef(onInput);
  const onResizeRef = useRef(onResize);
  useEffect(() => {
    onInputRef.current = onInput;
    onResizeRef.current = onResize;
  }, [onInput, onResize]);

  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;

    // Small ephemeral sign-in log; skip WebGL context creation to avoid GPU
    // startup overhead and reserve WebGL slots for interactive terminal tabs.
    const { terminal, fitAddon } = createXtermSurface({
      mount,
      fontSize: 11,
      scrollback: 2_000,
      webgl: false,
    });
    let disposed = false;

    if (bufferRef.current.length > 0) {
      terminal.write(bufferRef.current);
    }
    writeRef.current = (data: string) => {
      if (!disposed) terminal.write(data);
    };

    const dataSubscription = terminal.onData((data) => onInputRef.current(data));

    const pushSize = (activeTerminal: Terminal) => {
      onResizeRef.current(activeTerminal.cols, activeTerminal.rows);
    };

    let fitFrame: number | null = null;
    let resizeTimer: number | null = null;
    const refit = () => {
      if (disposed || fitFrame !== null) return;
      fitFrame = window.requestAnimationFrame(() => {
        fitFrame = null;
        if (disposed) return;
        fitAddon.fit();
        if (resizeTimer !== null) window.clearTimeout(resizeTimer);
        resizeTimer = window.setTimeout(() => {
          resizeTimer = null;
          if (!disposed) pushSize(terminal);
        }, 80);
      });
    };
    const resizeObserver = new ResizeObserver(refit);
    resizeObserver.observe(mount);
    // Follows the theme store, a same-base switch included.
    const stopFollowingTheme = followTerminalTheme({
      terminal,
      themeSource: () => mount,
      onFontChange: refit,
    });
    pushSize(terminal);
    // Ready for the run's prompt, unless the user is typing elsewhere: the
    // terminal can appear on its own (its chunk landing, or the stall
    // threshold opening it) while they paste the page's final address.
    if (!isEditableEventTarget(mount.ownerDocument.activeElement)) {
      terminal.focus();
    }

    return () => {
      disposed = true;
      writeRef.current = null;
      if (fitFrame !== null) window.cancelAnimationFrame(fitFrame);
      if (resizeTimer !== null) window.clearTimeout(resizeTimer);
      resizeObserver.disconnect();
      stopFollowingTheme();
      dataSubscription.dispose();
      terminal.dispose();
    };
  }, [bufferRef, writeRef]);

  return (
    <div ref={mountRef} className={PROVIDER_CONNECT_TERMINAL_CLASS} data-agent-row-toggle-ignore />
  );
}
