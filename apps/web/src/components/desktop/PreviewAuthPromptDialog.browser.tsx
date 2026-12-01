import "@fontsource-variable/schibsted-grotesk/index.css";
import "@fontsource-variable/cascadia-mono/index.css";
import "../../index.css";

import type {
  DesktopBridge,
  DesktopPreviewAuthPromptDismiss,
  DesktopPreviewAuthPromptRequest,
  DesktopPreviewAuthPromptResolutionInput,
} from "@threadlines/contracts";
import { page } from "vite-plus/test/browser";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";

import { PreviewAuthPromptDialog } from "./PreviewAuthPromptDialog";

function stubPreviewAuthBridge() {
  let onPrompt: ((request: DesktopPreviewAuthPromptRequest) => void) | null = null;
  let onDismiss: ((event: DesktopPreviewAuthPromptDismiss) => void) | null = null;
  const resolvePreviewAuthPrompt = vi.fn((_input: DesktopPreviewAuthPromptResolutionInput) =>
    Promise.resolve(),
  );
  window.desktopBridge = {
    onPreviewAuthPrompt: (listener: NonNullable<typeof onPrompt>) => {
      onPrompt = listener;
      return () => {
        if (onPrompt === listener) onPrompt = null;
      };
    },
    onPreviewAuthPromptDismiss: (listener: NonNullable<typeof onDismiss>) => {
      onDismiss = listener;
      return () => {
        if (onDismiss === listener) onDismiss = null;
      };
    },
    resolvePreviewAuthPrompt,
  } as unknown as DesktopBridge;
  return {
    ask: (request: DesktopPreviewAuthPromptRequest) => onPrompt?.(request),
    dismiss: (event: DesktopPreviewAuthPromptDismiss) => onDismiss?.(event),
    resolvePreviewAuthPrompt,
  };
}

let mounted: Awaited<ReturnType<typeof render>> | null = null;

afterEach(async () => {
  await mounted?.unmount();
  mounted = null;
  document.documentElement.classList.remove("dark");
  Reflect.deleteProperty(window, "desktopBridge");
});

describe("PreviewAuthPromptDialog", () => {
  it("submits credentials for an HTTP Basic Auth challenge", async () => {
    const bridge = stubPreviewAuthBridge();
    mounted = await render(<PreviewAuthPromptDialog />);

    bridge.ask({
      requestId: "auth-basic",
      webContentsId: 42,
      url: "https://staging.example.com/admin",
      host: "staging.example.com",
      port: 443,
      realm: "Admin Area",
      scheme: "basic",
      isProxy: false,
      firstAuthAttempt: true,
    });

    await expect.element(page.getByText("Sign in to staging.example.com")).toBeVisible();
    await expect.element(page.getByText(/The site says: "Admin Area"/)).toBeVisible();

    await page.getByLabelText("Username").fill("will");
    await page.getByLabelText("Password").fill("s3cr3t");
    await page.getByRole("button", { name: "Sign in" }).click();

    await vi.waitFor(() => {
      expect(bridge.resolvePreviewAuthPrompt).toHaveBeenCalledWith({
        requestId: "auth-basic",
        credentials: { username: "will", password: "s3cr3t" },
      });
    });
    await expect.element(page.getByText("Sign in to staging.example.com")).not.toBeInTheDocument();
  });

  it("shows proxy details for 407 and retry warning after a failed attempt, and dismisses when cancelled", async () => {
    const bridge = stubPreviewAuthBridge();
    mounted = await render(<PreviewAuthPromptDialog />);

    bridge.ask({
      requestId: "auth-proxy",
      webContentsId: 42,
      url: "https://api.example.com/v1",
      host: "proxy.corp.local",
      port: 8080,
      realm: "Corporate Proxy",
      scheme: "basic",
      isProxy: true,
      firstAuthAttempt: false,
    });

    await expect.element(page.getByText("Proxy authentication required")).toBeVisible();
    await expect.element(page.getByText("proxy.corp.local:8080")).toBeVisible();
    await expect
      .element(page.getByText("The username or password was not accepted. Try again."))
      .toBeVisible();

    await page.getByRole("button", { name: "Cancel" }).click();

    await vi.waitFor(() => {
      expect(bridge.resolvePreviewAuthPrompt).toHaveBeenCalledWith({
        requestId: "auth-proxy",
        credentials: null,
      });
    });
  });

  it("dismisses immediately when the main process cancels a stale prompt", async () => {
    const bridge = stubPreviewAuthBridge();
    mounted = await render(<PreviewAuthPromptDialog />);

    bridge.ask({
      requestId: "auth-stale",
      webContentsId: 42,
      url: "http://example.com/protected",
      host: "example.com",
      port: 80,
      realm: "",
      scheme: "basic",
      isProxy: false,
      firstAuthAttempt: true,
    });

    await expect.element(page.getByText("Sign in to example.com")).toBeVisible();
    await expect
      .element(page.getByText(/Your connection to this site is not private/))
      .toBeVisible();

    bridge.dismiss({ requestId: "auth-stale" });
    await expect.element(page.getByText("Sign in to example.com")).not.toBeInTheDocument();
    expect(bridge.resolvePreviewAuthPrompt).not.toHaveBeenCalled();
  });
});
