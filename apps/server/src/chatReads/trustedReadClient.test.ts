import {
  type AuthClientMetadata,
  type AuthSessionRole,
  type ServerAuthSessionMethod,
  RELAY_DEVICE_SESSION_SUBJECT,
} from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import { DESKTOP_BOOTSTRAP_SUBJECT } from "../auth/utils.ts";
import { loosensChatReads, mayAllowChatReads } from "./trustedReadClient.ts";

const OWN = "192.168.1.10";
const PAIRED = "one-time-token";

const client = (patch: Partial<AuthClientMetadata>): AuthClientMetadata => ({
  deviceType: "desktop",
  ...patch,
});

describe("which apps may let agents read chats", () => {
  it.each<
    [
      what: string,
      subject: string,
      client: Partial<AuthClientMetadata>,
      allowed: { readonly desktop: boolean; readonly web: boolean },
      role?: AuthSessionRole,
      method?: ServerAuthSessionMethod,
    ]
  >([
    // An agent can drive any browser here, and one on another computer it controls.
    ["a browser here", PAIRED, { browser: "Chrome", ipAddress: "127.0.0.1" }, no()],
    ["a browser elsewhere", PAIRED, { browser: "Chrome", ipAddress: "192.168.1.44" }, no()],
    ["a browser through the relay", RELAY_DEVICE_SESSION_SUBJECT, { deviceType: "unknown" }, no()],
    ["a script", PAIRED, { deviceType: "bot", ipAddress: "192.168.1.44" }, no()],
    [
      "a browser that calls itself a phone here",
      PAIRED,
      { deviceType: "mobile", ipAddress: OWN },
      no(),
    ],
    ["a linked computer", RELAY_DEVICE_SESSION_SUBJECT, {}, no(), "peer"],
    ["an app with no address", PAIRED, { deviceType: "mobile" }, no()],
    // An app connected over SSH reaches a server without one from its own address.
    [
      "the desktop app over SSH",
      PAIRED,
      { browser: "Electron", ipAddress: "127.0.0.1" },
      { desktop: false, web: true },
    ],
    // A page in the browser panel carries the app's name, but signs in like any page.
    [
      "the browser panel elsewhere",
      PAIRED,
      { browser: "Electron", ipAddress: "192.168.1.44" },
      no(),
      "owner",
      "browser-session-cookie",
    ],
    ["this computer's own window", DESKTOP_BOOTSTRAP_SUBJECT, { browser: "Electron" }, yes()],
    [
      "the desktop app elsewhere",
      PAIRED,
      { browser: "Electron", ipAddress: "192.168.1.44" },
      yes(),
    ],
    ["a phone elsewhere", PAIRED, { deviceType: "mobile", ipAddress: "192.168.1.44" }, yes()],
    ["a phone through the relay", RELAY_DEVICE_SESSION_SUBJECT, { deviceType: "mobile" }, yes()],
    ["the desktop app through the relay", RELAY_DEVICE_SESSION_SUBJECT, {}, yes()],
  ])("%s", (_, subject, metadata, allowed, role = "owner", method = "bearer-session-token") => {
    const session = { subject, role, method, client: client(metadata) };
    const own = () => new Set([OWN]);
    expect({
      desktop: mayAllowChatReads(session, "desktop", own),
      web: mayAllowChatReads(session, "web", own),
    }).toEqual(allowed);
  });

  it("counts only a step toward reading without asking as loosening", () => {
    expect(loosensChatReads("off", "ask")).toBe(true);
    expect(loosensChatReads("ask", "allowed")).toBe(true);
    expect(loosensChatReads("allowed", "ask")).toBe(false);
    expect(loosensChatReads("ask", "ask")).toBe(false);
    expect(loosensChatReads("ask", undefined)).toBe(false);
  });
});

function yes() {
  return { desktop: true, web: true };
}
function no() {
  return { desktop: false, web: false };
}
