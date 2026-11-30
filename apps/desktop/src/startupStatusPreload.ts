import { ipcRenderer } from "electron";

import * as IpcChannels from "./ipc/channels.ts";
import type { StartupStatusRenderPayload } from "./window/startupStatusHtml.ts";

function isValidPayload(value: unknown): value is StartupStatusRenderPayload {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.title === "string" &&
    typeof candidate.description === "string" &&
    typeof candidate.stepLabel === "string" &&
    (candidate.progressPercent === null || typeof candidate.progressPercent === "number") &&
    typeof candidate.footerNote === "string" &&
    typeof candidate.dark === "boolean"
  );
}

let pendingPayload: StartupStatusRenderPayload | null = null;

function applyPayload(payload: StartupStatusRenderPayload): void {
  const root = document.documentElement;
  root.dataset.theme = payload.dark ? "dark" : "light";
  if (typeof payload.background === "string" && /^#[0-9a-fA-F]{6}$/.test(payload.background)) {
    document.body.style.setProperty("--bg", payload.background);
  } else {
    document.body.style.removeProperty("--bg");
  }
  document.title = payload.title;

  const titleEl = document.getElementById("status-title");
  if (titleEl) titleEl.textContent = payload.title;

  const descriptionEl = document.getElementById("status-description");
  if (descriptionEl) descriptionEl.textContent = payload.description;

  const stepEl = document.getElementById("status-step");
  if (stepEl) stepEl.textContent = payload.stepLabel;

  const noteEl = document.getElementById("status-note");
  if (noteEl) noteEl.textContent = payload.footerNote;

  const trackEl = document.getElementById("status-track");
  const fillEl = document.getElementById("status-fill");
  if (trackEl && fillEl) {
    if (payload.progressPercent === null) {
      trackEl.hidden = true;
    } else {
      const clamped = Math.max(0, Math.min(100, Math.round(payload.progressPercent)));
      trackEl.hidden = false;
      trackEl.setAttribute("aria-valuenow", String(clamped));
      fillEl.style.width = `${clamped}%`;
    }
  }
}

ipcRenderer.on(IpcChannels.STARTUP_STATUS_STATE_CHANNEL, (_event, payload: unknown) => {
  if (!isValidPayload(payload)) return;
  if (document.readyState === "loading") {
    pendingPayload = payload;
    return;
  }
  applyPayload(payload);
});

window.addEventListener("DOMContentLoaded", () => {
  if (pendingPayload !== null) {
    applyPayload(pendingPayload);
    pendingPayload = null;
  }
  const quitButton = document.getElementById("quit-button");
  quitButton?.addEventListener("click", () => {
    ipcRenderer.send(IpcChannels.STARTUP_STATUS_QUIT_CHANNEL);
  });
});
