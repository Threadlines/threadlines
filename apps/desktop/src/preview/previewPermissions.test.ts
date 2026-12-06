import { describe, expect, it } from "vite-plus/test";

import {
  isLoopbackPromptablePermission,
  isPreviewPermissionAllowed,
} from "./previewPermissions.ts";

describe("isPreviewPermissionAllowed", () => {
  it("lets any page write to the clipboard, so error overlays can copy", () => {
    expect(isPreviewPermissionAllowed("clipboard-sanitized-write", "https://example.com/")).toBe(
      true,
    );
    expect(isPreviewPermissionAllowed("clipboard-sanitized-write", undefined)).toBe(true);
  });

  it("answers as Chrome does for what Chrome gives every site without asking", () => {
    for (const permission of [
      "sensors",
      "background-sync",
      "payment-handler",
      "screen-wake-lock",
    ]) {
      expect(isPreviewPermissionAllowed(permission, "https://example.com/"), permission).toBe(true);
    }
  });

  it("limits automatic clipboard reads to loopback origins on this machine", () => {
    for (const url of [
      "http://localhost:5173/settings",
      "http://app.localhost:3000",
      "http://127.0.0.1:3000",
      "http://[::1]:4000/",
      "http://[::ffff:127.0.0.1]:4000/",
      "http://localhost:5173",
      "blob:http://localhost:5173/0b6c5bb4-5d0b-4a50-9a8e-1b8f9f1d2a3c",
    ]) {
      expect(isPreviewPermissionAllowed("clipboard-read", url), url).toBe(true);
    }
    for (const url of [
      "http://192.168.1.20:8080/",
      "http://100.64.0.1:3000/",
      "http://169.254.169.254/latest/meta-data/",
      "http://my-mac.local:3000",
      "http://box.tail1234.ts.net:3000",
      "https://example.com/",
      "https://localhost.example.com/",
      "about:blank",
      "null",
      "",
      undefined,
      null,
    ]) {
      expect(isPreviewPermissionAllowed("clipboard-read", url), String(url)).toBe(false);
    }
  });

  it("lets local and private-network pages notify, but not public or metadata origins", () => {
    for (const url of [
      "http://localhost:5173/settings",
      "http://app.localhost:3000",
      "http://127.0.0.1:3000",
      "http://192.168.1.20:8080/",
      "http://[::1]:4000/",
      "http://my-mac.local:3000",
      "http://localhost:5173",
      "blob:http://localhost:5173/0b6c5bb4-5d0b-4a50-9a8e-1b8f9f1d2a3c",
    ]) {
      expect(isPreviewPermissionAllowed("notifications", url), url).toBe(true);
    }
    for (const url of [
      "http://169.254.169.254/",
      "http://[fd00:0ec2:0:0:0:0:0:0254]/latest/meta-data/",
      "https://example.com/",
      "https://localhost.example.com/",
      "https://example.com/?next=http://localhost",
      "about:blank",
      "null",
      "",
      undefined,
      null,
    ]) {
      expect(isPreviewPermissionAllowed("notifications", url), String(url)).toBe(false);
    }
  });

  it("denies everything else, even to local pages", () => {
    for (const permission of ["media", "geolocation", "fullscreen", "clipboard-write", "midi"]) {
      expect(isPreviewPermissionAllowed(permission, "http://localhost:3000/"), permission).toBe(
        false,
      );
    }
  });
});

describe("isLoopbackPromptablePermission", () => {
  it("allows prompting only for media, geolocation, and fullscreen on loopback origins", () => {
    for (const permission of ["media", "geolocation", "fullscreen"]) {
      for (const url of [
        "http://localhost:3000/",
        "http://app.localhost:5173/demo",
        "http://127.0.0.1:8080/",
        "http://[::1]:4000/",
      ]) {
        expect(isLoopbackPromptablePermission(permission, url), `${permission} @ ${url}`).toBe(
          true,
        );
      }
      for (const url of [
        "http://192.168.1.20:3000/",
        "http://100.64.0.1:3000/",
        "http://169.254.169.254/",
        "https://example.com/",
        "about:blank",
        "",
        null,
        undefined,
      ]) {
        expect(
          isLoopbackPromptablePermission(permission, url),
          `${permission} @ ${String(url)}`,
        ).toBe(false);
      }
    }
    for (const permission of ["midi", "usb", "serial", "hid", "notifications", "clipboard-read"]) {
      expect(isLoopbackPromptablePermission(permission, "http://localhost:3000/"), permission).toBe(
        false,
      );
    }
  });
});
