import { describe, expect, it, vi } from "vite-plus/test";
import type * as Electron from "electron";

import { chooseClientCertificate, clientCertificateLabel } from "./previewClientCerts.ts";

vi.mock("electron", () => ({
  BrowserWindow: {
    fromWebContents: vi.fn(() => null),
  },
  dialog: {
    showMessageBox: vi.fn(),
  },
}));

function makeCert(subjectName: string, issuerName: string): Electron.Certificate {
  return {
    subjectName,
    issuerName,
    subject: { commonName: subjectName },
    issuer: { commonName: issuerName },
  } as Electron.Certificate;
}

function makeFakeContents(destroyed = false) {
  const onceHandlers = new Map<string, () => void>();
  return {
    isDestroyed: () => destroyed,
    hostWebContents: null,
    once: vi.fn((event: string, fn: () => void) => {
      onceHandlers.set(event, fn);
    }),
    removeListener: vi.fn((event: string) => {
      onceHandlers.delete(event);
    }),
    emitDestroyed: () => {
      onceHandlers.get("destroyed")?.();
    },
  };
}

describe("clientCertificateLabel", () => {
  it("combines subject and distinct issuer, or falls back cleanly", () => {
    expect(clientCertificateLabel(makeCert("Alice Smith", "Corp Root CA"))).toBe(
      "Alice Smith (Corp Root CA)",
    );
    expect(clientCertificateLabel(makeCert("Self Signed", "Self Signed"))).toBe("Self Signed");
    expect(clientCertificateLabel(makeCert("", ""))).toBe("Client certificate");
  });
});

describe("chooseClientCertificate", () => {
  it("cancels immediately when no certificates are available", () => {
    const callback = vi.fn();
    chooseClientCertificate(
      {
        url: "https://internal.corp.example/login",
        certificates: [],
        contents: makeFakeContents() as unknown as Electron.WebContents,
      },
      callback,
    );
    expect(callback).toHaveBeenCalledWith(undefined);
  });

  it("prompts with certificate choices and returns the selected certificate or cancels", async () => {
    const certA = makeCert("Alice Dev", "Corp CA");
    const certB = makeCert("Alice Prod", "Prod CA");
    const contents = makeFakeContents();
    const showMessageBox = vi.fn(async () => ({ response: 1, checkboxChecked: false }));
    const callback = vi.fn();

    chooseClientCertificate(
      {
        url: "https://sso.corp.example/auth",
        certificates: [certA, certB],
        contents: contents as unknown as Electron.WebContents,
        showMessageBox,
      },
      callback,
    );

    await vi.waitFor(() => expect(callback).toHaveBeenCalledTimes(1));
    expect(showMessageBox).toHaveBeenCalledWith(
      null,
      expect.objectContaining({
        message: "Select a certificate for sso.corp.example",
        buttons: ["Alice Dev (Corp CA)", "Alice Prod (Prod CA)", "Cancel"],
        cancelId: 2,
      }),
    );
    expect(callback).toHaveBeenCalledWith(certB);

    // Selecting Cancel invokes callback with undefined.
    const cancelCallback = vi.fn();
    chooseClientCertificate(
      {
        url: "https://sso.corp.example/auth",
        certificates: [certA],
        contents: makeFakeContents() as unknown as Electron.WebContents,
        showMessageBox: vi.fn(async () => ({ response: 1, checkboxChecked: false })),
      },
      cancelCallback,
    );
    await vi.waitFor(() => expect(cancelCallback).toHaveBeenCalledTimes(1));
    expect(cancelCallback).toHaveBeenCalledWith(undefined);
  });

  it("cancels once if the requesting page is destroyed before the user responds", async () => {
    const cert = makeCert("Alice Dev", "Corp CA");
    const contents = makeFakeContents();
    let resolveBox!: (value: Electron.MessageBoxReturnValue) => void;
    const showMessageBox = vi.fn(
      () =>
        new Promise<Electron.MessageBoxReturnValue>((resolve) => {
          resolveBox = resolve;
        }),
    );
    const callback = vi.fn();

    chooseClientCertificate(
      {
        url: "https://sso.corp.example/auth",
        certificates: [cert],
        contents: contents as unknown as Electron.WebContents,
        showMessageBox,
      },
      callback,
    );

    contents.emitDestroyed();
    expect(callback).toHaveBeenCalledTimes(1);
    expect(callback).toHaveBeenCalledWith(undefined);

    // Resolving the dialog afterward does not double-invoke callback.
    resolveBox({ response: 0, checkboxChecked: false });
    await Promise.resolve();
    expect(callback).toHaveBeenCalledTimes(1);
  });
});
