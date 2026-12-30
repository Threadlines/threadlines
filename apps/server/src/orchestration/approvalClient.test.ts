import {
  type AuthClientMetadata,
  RELAY_DEVICE_SESSION_SUBJECT,
  type ServerAuthSessionMethod,
} from "@threadlines/contracts";
import * as Headers from "effect/http/Headers";
import { describe, expect, it } from "vite-plus/test";

import { DESKTOP_BOOTSTRAP_SUBJECT, webSocketRemoteAddress } from "../auth/utils.ts";
import { mayAllowRequests } from "./approvalClient.ts";

const OWN = "192.168.1.10";
const OWN_V6 = "fe80::1c2d:3e4f";
const ELSEWHERE = "192.168.1.44";
const PAIRED = "one-time-token";
const PANEL = "Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/142.0.0.0 Electron/39.2.0";

describe("which apps may allow what an agent asks for", () => {
  it.each<
    [
      what: string,
      subject: string,
      connectedFrom: string | undefined,
      whileDesktopRuns: boolean,
      client?: Partial<AuthClientMetadata>,
      method?: ServerAuthSessionMethod,
    ]
  >([
    ["the app's own window", DESKTOP_BOOTSTRAP_SUBJECT, "127.0.0.1", true],
    ["a browser on localhost", PAIRED, "127.0.0.1", false],
    ["a browser on this computer's network address", PAIRED, OWN, false],
    ["a browser on this computer's IPv6 address", PAIRED, `${OWN_V6}%en0`, false],
    ["a browser with no address", PAIRED, undefined, false],
    // An agent can open Safari in an iOS simulator here.
    ["a phone's browser here", PAIRED, "127.0.0.1", false, { deviceType: "mobile" }],
    ["a browser elsewhere", PAIRED, ELSEWHERE, true],
    // The network changed since these signed in.
    ["a browser here, paired at an old address", PAIRED, OWN, false, { ipAddress: ELSEWHERE }],
    ["a phone paired at what is now ours", PAIRED, ELSEWHERE, true, { ipAddress: OWN }],
    [
      "the desktop app on another computer, over SSH",
      PAIRED,
      "127.0.0.1",
      true,
      { browser: "Electron", userAgent: "Threadlines (Windows NT) Electron/39.2.0" },
      "bearer-session-token",
    ],
    [
      "an older desktop app over SSH, which gives no name",
      PAIRED,
      "127.0.0.1",
      true,
      { deviceType: "unknown" },
      "bearer-session-token",
    ],
    [
      "a page in the app's browser panel that keeps a token",
      PAIRED,
      "127.0.0.1",
      false,
      { browser: "Electron", userAgent: PANEL },
      "bearer-session-token",
    ],
    ["a relay device", RELAY_DEVICE_SESSION_SUBJECT, "127.0.0.1", true, { deviceType: "unknown" }],
    ["a CLI token", "cli-issued-session", ELSEWHERE, false, { deviceType: "bot" }],
    // Issued as the app's window before the CLI refused that subject.
    [
      "a CLI token posing as the app",
      DESKTOP_BOOTSTRAP_SUBJECT,
      "127.0.0.1",
      false,
      { deviceType: "bot" },
    ],
  ])(
    "%s",
    (_, subject, connectedFrom, whileDesktopRuns, client, method = "browser-session-cookie") => {
      const session = {
        subject,
        role: "owner" as const,
        method,
        client: { deviceType: "desktop" as const, ...client },
        connectedFrom,
      };
      const own = () => new Set([OWN, OWN_V6]);
      expect(mayAllowRequests(session, "desktop", own)).toBe(whileDesktopRuns);
      // Without the desktop app, a browser may be the only way to approve.
      expect(mayAllowRequests(session, "web", own)).toBe(true);
    },
  );

  it("believes the address a proxy names only from Tailscale Serve on this computer", () => {
    let tailscaleServeEnabled = true;
    const from = (remoteAddress: string, forwardedFor?: string) =>
      webSocketRemoteAddress(
        {
          source: { socket: { remoteAddress } },
          headers: Headers.fromInput(
            forwardedFor === undefined ? {} : { "x-forwarded-for": forwardedFor },
          ),
        },
        { tailscaleServeEnabled },
      );
    expect(from("::ffff:127.0.0.1", "100.64.0.7")).toBe("100.64.0.7");
    // Only the last one is the proxy's own; the sender can write the others.
    expect(from("127.0.0.1", `100.64.0.7, ${OWN}`)).toBe(OWN);
    expect(from("127.0.0.1", "someone")).toBe("127.0.0.1");
    expect(from("127.0.0.1")).toBe("127.0.0.1");
    expect(from(OWN, "100.64.0.7")).toBe(OWN);
    // Browser automation can send the header too, so it means nothing with Serve off.
    tailscaleServeEnabled = false;
    expect(from("127.0.0.1", "100.64.0.7")).toBe("127.0.0.1");
  });

  it("never counts a linked computer", () => {
    const session = {
      subject: RELAY_DEVICE_SESSION_SUBJECT,
      role: "peer" as const,
      method: "bearer-session-token" as const,
      client: { deviceType: "desktop" as const },
    };
    expect(mayAllowRequests(session, "desktop")).toBe(false);
    expect(mayAllowRequests(session, "web")).toBe(false);
  });
});
