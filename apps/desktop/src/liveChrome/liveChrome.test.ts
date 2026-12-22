import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { Duplex } from "node:stream";

import { describe, expect, it, vi } from "vitest";

import { ComputerGrantRegistry } from "../computerUse/computerUsePolicy.ts";
import { DesktopOverlayCoordinator } from "../computerUse/DesktopOverlayCoordinator.ts";
import { MacosComputerUseHelper } from "../computerUse/MacosComputerUseHelper.ts";
import { CdpClient, CdpError } from "./CdpClient.ts";
import { discoverChromiumDebugEndpoints, parseDevToolsActivePort } from "./chromeDiscovery.ts";
import { DesktopLiveChrome, parseChromeTabOp } from "./DesktopLiveChrome.ts";
import {
  buildExcludedThreadlinesOrigins,
  isExcludedThreadlinesOrigin,
  isValidAriaRef,
  originOfHttpUrl,
  resolveSameSiteHttpsWwwAlias,
  sanitizeFailedRequestUrl,
  sanitizePopupOrigin,
  validateChromeHttpUrl,
} from "./urlSanitizer.ts";

function encodeServerFrame(opcode: number, payload: Buffer, fin = true): Buffer {
  const firstByte = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
  if (payload.byteLength < 126) {
    return Buffer.concat([Buffer.from([firstByte, payload.byteLength]), payload]);
  }
  if (payload.byteLength < 65536) {
    const hdr = Buffer.allocUnsafe(4);
    hdr[0] = firstByte;
    hdr[1] = 126;
    hdr.writeUInt16BE(payload.byteLength, 2);
    return Buffer.concat([hdr, payload]);
  }
  const hdr = Buffer.allocUnsafe(10);
  hdr[0] = firstByte;
  hdr[1] = 127;
  hdr.writeBigUInt64BE(BigInt(payload.byteLength), 2);
  return Buffer.concat([hdr, payload]);
}

function decodeFirstClientFrame(
  buf: Buffer,
): { readonly opcode: number; readonly payload: Buffer } | null {
  if (buf.byteLength < 2) return null;
  const opcode = buf[0]! & 0x0f;
  const masked = (buf[1]! & 0x80) !== 0;
  let len = buf[1]! & 0x7f;
  let offset = 2;
  if (len === 126) {
    if (buf.byteLength < 4) return null;
    len = buf.readUInt16BE(2);
    offset = 4;
  } else if (len === 127) {
    if (buf.byteLength < 10) return null;
    len = Number(buf.readBigUInt64BE(2));
    offset = 10;
  }
  const maskLen = masked ? 4 : 0;
  if (buf.byteLength < offset + maskLen + len) return null;
  const mask = masked ? buf.subarray(offset, offset + 4) : null;
  const payload = Buffer.from(buf.subarray(offset + maskLen, offset + maskLen + len));
  if (mask) {
    for (let i = 0; i < payload.byteLength; i += 1) {
      payload[i] = (payload[i] ?? 0) ^ (mask[i & 3] ?? 0);
    }
  }
  return { opcode, payload };
}

describe("liveChrome urlSanitizer", () => {
  it("validates aria refs strictly and rejects script injection", () => {
    expect(isValidAriaRef("e1")).toBe(true);
    expect(isValidAriaRef("e42")).toBe(true);
    expect(isValidAriaRef("f1e4")).toBe(true);
    expect(isValidAriaRef("f12e999")).toBe(true);

    expect(isValidAriaRef("")).toBe(false);
    expect(isValidAriaRef("e1; alert(1)")).toBe(false);
    expect(isValidAriaRef("f1")).toBe(false);
    expect(isValidAriaRef("document.body")).toBe(false);
    expect(isValidAriaRef(123)).toBe(false);
  });

  it("strips paths, queries, fragments, and userinfo from popup origins and failed request URLs", () => {
    expect(originOfHttpUrl("HTTPS://App.Example.COM:8443/path?a=1#frag")).toBe(
      "https://app.example.com:8443",
    );
    expect(originOfHttpUrl("chrome://settings")).toBeNull();
    expect(originOfHttpUrl("file:///etc/passwd")).toBeNull();
    expect(originOfHttpUrl("javascript:alert(1)")).toBeNull();

    expect(
      sanitizePopupOrigin(
        "https://user:pass@idp.example.com/oauth2/authorize?code=SECRET#id_token=JWT",
      ),
    ).toBe("https://idp.example.com");
    expect(sanitizePopupOrigin("about:blank")).toBe("about:blank");
    expect(sanitizePopupOrigin("chrome-extension://abcdef/popup.html")).toBe("restricted");

    expect(
      sanitizeFailedRequestUrl("https://user:pass@api.example.com/v1/orders?token=SECRET&x=1#frag"),
    ).toBe("https://api.example.com/v1/orders");
    expect(sanitizeFailedRequestUrl("data:text/html,secret")).toBe("restricted");
  });

  it("excludes all configured local Threadlines ports, Tailscale/dev origins, and threadlines.dev domains", () => {
    const excluded = buildExcludedThreadlinesOrigins({
      localServerPorts: [3773, 5173],
      extraOrigins: ["https://macbook.tailnet.ts.net:8443/threads/123"],
    });

    expect(isExcludedThreadlinesOrigin("http://127.0.0.1:3773/settings", excluded)).toBe(true);
    expect(isExcludedThreadlinesOrigin("http://localhost:3773/chat", excluded)).toBe(true);
    expect(isExcludedThreadlinesOrigin("http://localhost.:3773/chat", excluded)).toBe(true);
    expect(isExcludedThreadlinesOrigin("http://0.0.0.0:3773/chat", excluded)).toBe(true);
    expect(isExcludedThreadlinesOrigin("http://[::1]:5173/", excluded)).toBe(true);
    expect(isExcludedThreadlinesOrigin("https://macbook.tailnet.ts.net:8443/foo", excluded)).toBe(
      true,
    );
    expect(isExcludedThreadlinesOrigin("https://app.threadlines.dev/t/1", excluded)).toBe(true);
    expect(isExcludedThreadlinesOrigin("https://app.threadlines.dev./t/1", excluded)).toBe(true);
    expect(isExcludedThreadlinesOrigin("https://staging.threadlines.dev./", excluded)).toBe(true);

    expect(isExcludedThreadlinesOrigin("http://localhost:8080/my-app", excluded)).toBe(false);
    expect(isExcludedThreadlinesOrigin("https://linear.app/issues", excluded)).toBe(false);
  });
});

describe("liveChrome chromeDiscovery", () => {
  it("parses strict two-line DevToolsActivePort format and rejects malformed files", () => {
    const ok = parseDevToolsActivePort("54321\n/devtools/browser/abc-123\n");
    expect(ok).toEqual({
      ok: true,
      port: 54321,
      wsPath: "/devtools/browser/abc-123",
      wsUrl: "ws://127.0.0.1:54321/devtools/browser/abc-123",
    });

    const crlf = parseDevToolsActivePort("9222\r\n/devtools/browser/guid-1\r\n");
    expect(crlf.ok).toBe(true);

    expect(parseDevToolsActivePort("80\n/devtools/browser/guid").ok).toBe(false);
    expect(parseDevToolsActivePort("70000\n/devtools/browser/guid").ok).toBe(false);
    expect(parseDevToolsActivePort("9222\n/evil/path").ok).toBe(false);
    expect(parseDevToolsActivePort("9222\n/devtools/browser/a b").ok).toBe(false);
    expect(parseDevToolsActivePort("9222").ok).toBe(false);
  });

  it("discovers Windows Chrome and Edge independently under a temporary user profile", () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "tl-win-profile-"));
    try {
      const local = path.join(homeDir, "AppData", "Local");
      const chrome = path.join(local, "Google", "Chrome", "User Data");
      const edge = path.join(local, "Microsoft", "Edge", "User Data");
      fs.mkdirSync(chrome, { recursive: true });
      fs.mkdirSync(edge, { recursive: true });
      const before = discoverChromiumDebugEndpoints({ platform: "win32", homeDir });
      expect(before.find((entry) => entry.id === "edge")).toMatchObject({
        status: "toggle_off",
        detail: expect.stringContaining("edge://inspect/#remote-debugging"),
      });
      fs.writeFileSync(
        path.join(edge, "DevToolsActivePort"),
        "49152\r\n/devtools/browser/edge-1\r\n",
      );
      const entries = discoverChromiumDebugEndpoints({ platform: "win32", homeDir });
      expect(entries.find((entry) => entry.id === "chrome")?.status).toBe("toggle_off");
      expect(entries.find((entry) => entry.id === "edge")).toMatchObject({
        status: "ready",
        wsUrl: "ws://127.0.0.1:49152/devtools/browser/edge-1",
      });
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it("classifies ready, toggle_off, not_installed, and invalid_port_file without reading profile databases", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "tl-chrome-disc-"));
    try {
      const readyDir = path.join(root, "ready");
      const toggleOffDir = path.join(root, "toggle-off");
      const invalidDir = path.join(root, "invalid");
      const missingDir = path.join(root, "missing");

      fs.mkdirSync(readyDir);
      fs.writeFileSync(
        path.join(readyDir, "DevToolsActivePort"),
        "49152\n/devtools/browser/id-1\n",
      );
      fs.mkdirSync(toggleOffDir);
      fs.mkdirSync(invalidDir);
      fs.writeFileSync(path.join(invalidDir, "DevToolsActivePort"), "bad-port\n/bad\n");

      const entries = discoverChromiumDebugEndpoints({
        candidates: [
          { id: "chrome", label: "Chrome", userDataDir: readyDir },
          { id: "chrome-beta", label: "Chrome Beta", userDataDir: toggleOffDir },
          { id: "brave", label: "Brave", userDataDir: invalidDir },
          { id: "edge", label: "Edge", userDataDir: missingDir },
        ],
      });

      expect(entries[0]?.status).toBe("ready");
      if (entries[0]?.status === "ready") {
        expect(entries[0].port).toBe(49152);
        expect(entries[0].wsUrl).toBe("ws://127.0.0.1:49152/devtools/browser/id-1");
      }
      expect(entries[1]?.status).toBe("toggle_off");
      expect(entries[2]?.status).toBe("invalid_port_file");
      expect(entries[3]?.status).toBe("not_installed");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("liveChrome parseChromeTabOp", () => {
  it("accepts bounded allowlisted ops and rejects arbitrary evaluation, raw CDP, or extra keys", () => {
    expect(parseChromeTabOp({ op: "status" }).ok).toBe(true);
    expect(parseChromeTabOp({ op: "snapshot", maxChars: 4000 }).ok).toBe(true);
    expect(parseChromeTabOp({ op: "screenshot" }).ok).toBe(true);
    expect(parseChromeTabOp({ op: "click", ref: "e5", expectedGeneration: 1 }).ok).toBe(true);
    expect(
      parseChromeTabOp({ op: "type", ref: "f1e2", text: "hi", clear: true, expectedGeneration: 2 })
        .ok,
    ).toBe(true);
    expect(parseChromeTabOp({ op: "press", key: "Enter", modifiers: ["Meta"] }).ok).toBe(true);
    expect(parseChromeTabOp({ op: "scroll", deltaY: 200 }).ok).toBe(true);
    expect(
      parseChromeTabOp({ op: "select", ref: "e3", values: ["b"], expectedGeneration: 1 }).ok,
    ).toBe(true);
    expect(parseChromeTabOp({ op: "release" }).ok).toBe(true);

    // Rejected arbitrary/forbidden ops and parameters.
    expect(parseChromeTabOp({ op: "evaluate", expression: "document.cookie" }).ok).toBe(false);
    expect(parseChromeTabOp({ op: "rawCdp", method: "Network.getCookies" }).ok).toBe(false);
    expect(parseChromeTabOp({ op: "screenshot", allowCrossOriginFrames: true }).ok).toBe(false);
    expect(parseChromeTabOp({ op: "click", ref: "e5" }).ok).toBe(false);
    expect(
      parseChromeTabOp({ op: "click", ref: "e5", targetId: "other", expectedGeneration: 1 }).ok,
    ).toBe(false);
    expect(parseChromeTabOp({ op: "click", ref: "e5;alert(1)", expectedGeneration: 1 }).ok).toBe(
      false,
    );
    expect(parseChromeTabOp({ op: "type", ref: "e2", text: "x" }).ok).toBe(false);
    expect(parseChromeTabOp({ op: "press", key: "a", modifiers: ["Super"] }).ok).toBe(false);
  });
});

describe("liveChrome CdpClient RFC 6455 loopback client", () => {
  it("rejects non-loopback WebSocket URLs and handles 403 consent denials", async () => {
    await expect(
      CdpClient.connect("ws://example.com:9222/devtools/browser/x"),
    ).rejects.toMatchObject({
      code: "NON_LOOPBACK_CDP_URL",
    });

    const server = http.createServer((_req, res) => {
      res.writeHead(403);
      res.end("Denied");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as { port: number };
    try {
      await expect(
        CdpClient.connect(`ws://127.0.0.1:${addr.port}/devtools/browser/deny`, {
          browserLabel: "Microsoft Edge",
        }),
      ).rejects.toMatchObject({
        code: "CHROME_CONSENT_DENIED",
        message: expect.stringContaining("Microsoft Edge"),
      });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // Rejects RFC 6455 upgrade responses with a missing or wrong Sec-WebSocket-Accept header.
    const badSockets = new Set<Duplex>();
    const badUpgradeServer = http.createServer();
    badUpgradeServer.on("upgrade", (_req, socket) => {
      badSockets.add(socket);
      socket.on("close", () => badSockets.delete(socket));
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          "Sec-WebSocket-Accept: invalid-accept-token\r\n\r\n",
      );
    });
    await new Promise<void>((resolve) => badUpgradeServer.listen(0, "127.0.0.1", () => resolve()));
    const badAddr = badUpgradeServer.address() as { port: number };
    try {
      await expect(
        CdpClient.connect(`ws://127.0.0.1:${badAddr.port}/devtools/browser/bad`),
      ).rejects.toMatchObject({ code: "CDP_INVALID_HANDSHAKE" });
    } finally {
      for (const s of badSockets) s.destroy();
      badUpgradeServer.closeAllConnections();
      await new Promise<void>((resolve) => badUpgradeServer.close(() => resolve()));
    }
  });

  it("reassembles fragmented frames with interleaved ping/pong and fails fast on half-open FIN", async () => {
    let sawPongPayload = "";
    const upgradedSockets = new Set<Duplex>();
    const server = http.createServer();
    server.on("upgrade", (req, socket) => {
      upgradedSockets.add(socket);
      socket.on("close", () => upgradedSockets.delete(socket));
      const key = req.headers["sec-websocket-key"];
      const accept = crypto
        .createHash("sha1")
        .update(`${String(key)}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64");
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );

      socket.on("data", (chunk: Buffer) => {
        const frame = decodeFirstClientFrame(chunk);
        if (!frame) return;
        if (frame.opcode === 0xa) {
          sawPongPayload = frame.payload.toString("utf8");
          return;
        }
        if (frame.opcode !== 0x1) return;
        const msg = JSON.parse(frame.payload.toString("utf8")) as { id: number; method: string };
        if (msg.method === "Test.fragmented") {
          const bigPayload = JSON.stringify({
            id: msg.id,
            result: { blob: "X".repeat(70_000) },
          });
          const raw = Buffer.from(bigPayload, "utf8");
          const part1 = raw.subarray(0, 100);
          const part2 = raw.subarray(100, 66_000);
          const part3 = raw.subarray(66_000);
          // Send fragmented text frame with an interleaved Ping control frame in the middle.
          socket.write(encodeServerFrame(0x1, part1, false));
          socket.write(encodeServerFrame(0x9, Buffer.from("keepalive", "utf8"), true));
          socket.write(encodeServerFrame(0x0, part2, false));
          socket.write(encodeServerFrame(0x0, part3, true));
        } else if (msg.method === "Test.dropFin") {
          // Simulate half-open FIN disconnect while command is in flight.
          socket.end();
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as { port: number };
    const client = await CdpClient.connect(`ws://127.0.0.1:${addr.port}/devtools/browser/test`);

    try {
      const res = await client.send<{ readonly blob: string }>("Test.fragmented");
      expect(res.blob.length).toBe(70_000);
      await vi.waitFor(() => expect(sawPongPayload).toBe("keepalive"));

      let caught: unknown = null;
      try {
        await client.send("Test.dropFin");
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(CdpError);
      expect((caught as CdpError).code).toBe("CDP_DISCONNECTED");
      expect(client.isOpen()).toBe(false);
    } finally {
      client.close();
      for (const s of upgradedSockets) s.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("deterministically settles an in-flight Chrome mutation as OUTCOME_UNKNOWN with zero replay when the socket drops", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tl-cdp-midflight-"));
    let mousePressedCount = 0;
    const upgradedSockets = new Set<Duplex>();

    const server = http.createServer();
    server.on("upgrade", (req, socket) => {
      upgradedSockets.add(socket);
      socket.on("close", () => upgradedSockets.delete(socket));
      const key = req.headers["sec-websocket-key"];
      const accept = crypto
        .createHash("sha1")
        .update(`${String(key)}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64");
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );

      let rxBuf: Buffer<ArrayBufferLike> = Buffer.alloc(0);
      socket.on("data", (chunk: Buffer) => {
        rxBuf = Buffer.concat([rxBuf, chunk]);
        while (rxBuf.byteLength >= 2) {
          const masked = (rxBuf[1]! & 0x80) !== 0;
          let len = rxBuf[1]! & 0x7f;
          let off = 2;
          if (len === 126) {
            if (rxBuf.byteLength < 4) return;
            len = rxBuf.readUInt16BE(2);
            off = 4;
          } else if (len === 127) {
            if (rxBuf.byteLength < 10) return;
            len = Number(rxBuf.readBigUInt64BE(2));
            off = 10;
          }
          const maskLen = masked ? 4 : 0;
          if (rxBuf.byteLength < off + maskLen + len) return;
          const frame = decodeFirstClientFrame(rxBuf.subarray(0, off + maskLen + len));
          rxBuf = rxBuf.subarray(off + maskLen + len);
          if (!frame || frame.opcode !== 0x1) continue;

          const msg = JSON.parse(frame.payload.toString("utf8")) as {
            id: number;
            method: string;
            params?: Record<string, unknown>;
          };
          const reply = (result: Record<string, unknown>) => {
            socket.write(
              encodeServerFrame(0x1, Buffer.from(JSON.stringify({ id: msg.id, result }))),
            );
          };

          if (msg.method === "Target.getTargets") {
            reply({
              targetInfos: [
                {
                  targetId: "t_1",
                  type: "page",
                  title: "Order Form",
                  url: "https://shop.example.com/checkout",
                },
              ],
            });
          } else if (msg.method === "Target.attachToTarget") {
            reply({ sessionId: "s_1" });
          } else if (msg.method === "Page.getFrameTree") {
            reply({
              frameTree: {
                frame: {
                  id: "f_main",
                  url: "https://shop.example.com/checkout",
                  securityOrigin: "https://shop.example.com",
                },
              },
            });
          } else if (msg.method === "Page.createIsolatedWorld") {
            reply({ executionContextId: 7 });
          } else if (msg.method === "Runtime.evaluate") {
            const expr = String(msg.params?.expression ?? "");
            if (expr.includes("elementFromPoint")) {
              reply({ result: { value: { ok: true, x: 50, y: 20 } } });
            } else {
              reply({ result: { value: true } });
            }
          } else if (
            msg.method === "Input.dispatchMouseEvent" &&
            msg.params?.type === "mousePressed"
          ) {
            mousePressedCount += 1;
            // Drop TCP socket right after the browser receives mousePressed (mid-submit!).
            socket.end();
          } else {
            reply({});
          }
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as { port: number }).port;
    fs.writeFileSync(path.join(tmpDir, "DevToolsActivePort"), `${port}\n/devtools/browser/mock\n`);

    const caller = {
      desktopLaunchId: "launch_1",
      sessionKey: "sess_1",
      sessionGeneration: 1,
      threadId: "thread_1",
      participantId: "p_1",
      agentId: "a_1",
    };

    const registry = new ComputerGrantRegistry({
      initialFlags: { enableComputerUse: true, enableChromeControl: true },
    });
    const helper = new MacosComputerUseHelper({
      binaryPath: "/nonexistent-helper",
      hasActiveGrants: () => false,
    });
    const overlay = new DesktopOverlayCoordinator({ registry, helper });
    const liveChrome = new DesktopLiveChrome({
      registry,
      overlay,
      excludedOrigins: new Set(),
      browserCandidates: [{ id: "chrome", label: "Mock Chrome", userDataDir: tmpDir }],
      getInjectedSource: () => "globalThis.__mock = true;",
    });

    try {
      // Mismatched expectedOrigin is rejected before attaching or creating a grant.
      const wrongOrigin = await liveChrome.attachApprovedTab({
        browserId: "chrome",
        targetId: "t_1",
        expectedOrigin: "https://other.example.com",
        caller,
        agentLabel: "Gemini",
      });
      expect(wrongOrigin.ok).toBe(false);
      if (!wrongOrigin.ok) {
        expect(wrongOrigin.error.code).toBe("ORIGIN_CHANGED");
      }
      expect(registry.listActiveGrants()).toHaveLength(0);

      const attached = await liveChrome.attachApprovedTab({
        browserId: "chrome",
        targetId: "t_1",
        expectedOrigin: "https://shop.example.com",
        caller,
        agentLabel: "Gemini",
      });
      expect(attached.ok).toBe(true);
      if (!attached.ok) return;

      const first = liveChrome.invokeTabOperation({
        grantId: attached.result.grantId,
        caller,
        op: { op: "click", ref: "e1", expectedGeneration: 1 },
      });
      const second = liveChrome.invokeTabOperation({
        grantId: attached.result.grantId,
        caller,
        op: { op: "click", ref: "e1", expectedGeneration: 1 },
      });

      const [res1, res2] = await Promise.all([first, second]);
      expect(res1.ok).toBe(false);
      if (!res1.ok) {
        expect(res1.error.code).toBe("OUTCOME_UNKNOWN");
        expect(res1.error.inspectBeforeRetry).toBe(true);
      }
      expect(res2.ok).toBe(false);
      if (!res2.ok) {
        expect(res2.error.code).toBe("GRANT_REVOKED");
      }
      expect(mousePressedCount).toBe(1);
    } finally {
      await liveChrome.closeAll();
      await overlay.dispose();
      for (const s of upgradedSockets) s.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("aborts an in-flight Chrome consent attach on closeAll() and halts multi-step type immediately on SSO popup pause", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tl-cdp-abort-"));
    let insertTextCalls = 0;
    let holdUpgrade = true;
    const upgradedSockets = new Set<Duplex>();

    const server = http.createServer();
    server.on("upgrade", (req, socket) => {
      upgradedSockets.add(socket);
      socket.on("close", () => upgradedSockets.delete(socket));
      if (holdUpgrade) {
        // Hold open without replying to simulate Chrome waiting on the native Allow dialog.
        return;
      }
      const key = req.headers["sec-websocket-key"];
      const accept = crypto
        .createHash("sha1")
        .update(`${String(key)}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64");
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );

      let rxBuf: Buffer<ArrayBufferLike> = Buffer.alloc(0);
      socket.on("data", (chunk: Buffer) => {
        rxBuf = Buffer.concat([rxBuf, chunk]);
        while (rxBuf.byteLength >= 2) {
          const masked = (rxBuf[1]! & 0x80) !== 0;
          let len = rxBuf[1]! & 0x7f;
          let off = 2;
          if (len === 126) {
            if (rxBuf.byteLength < 4) return;
            len = rxBuf.readUInt16BE(2);
            off = 4;
          } else if (len === 127) {
            if (rxBuf.byteLength < 10) return;
            len = Number(rxBuf.readBigUInt64BE(2));
            off = 10;
          }
          const maskLen = masked ? 4 : 0;
          if (rxBuf.byteLength < off + maskLen + len) return;
          const frame = decodeFirstClientFrame(rxBuf.subarray(0, off + maskLen + len));
          rxBuf = rxBuf.subarray(off + maskLen + len);
          if (!frame || frame.opcode !== 0x1) continue;

          const msg = JSON.parse(frame.payload.toString("utf8")) as {
            id: number;
            method: string;
            params?: Record<string, unknown>;
          };
          const reply = (result: Record<string, unknown>) => {
            socket.write(
              encodeServerFrame(0x1, Buffer.from(JSON.stringify({ id: msg.id, result }))),
            );
          };

          if (msg.method === "Target.getTargets") {
            reply({
              targetInfos: [
                { targetId: "t_2", type: "page", title: "App", url: "https://app.example.com/" },
              ],
            });
          } else if (msg.method === "Target.attachToTarget") {
            reply({ sessionId: "s_2" });
          } else if (msg.method === "Page.getFrameTree") {
            reply({
              frameTree: {
                frame: {
                  id: "f_main",
                  url: "https://app.example.com/",
                  securityOrigin: "https://app.example.com",
                },
              },
            });
          } else if (msg.method === "Page.createIsolatedWorld") {
            reply({ executionContextId: 9 });
          } else if (msg.method === "Runtime.evaluate") {
            const expr = String(msg.params?.expression ?? "");
            if (expr.includes("elementFromPoint")) {
              reply({ result: { value: { ok: true, x: 40, y: 20 } } });
            } else {
              reply({ result: { value: { ok: true } } });
            }
          } else if (
            msg.method === "Input.dispatchMouseEvent" &&
            msg.params?.type === "mouseReleased"
          ) {
            // Simulate Page.windowOpen pausing the grant right as the click triggers an SSO popup.
            socket.write(
              encodeServerFrame(
                0x1,
                Buffer.from(
                  JSON.stringify({
                    method: "Page.windowOpen",
                    sessionId: "s_2",
                    params: { url: "https://idp.example.com/oauth?code=SECRET" },
                  }),
                ),
              ),
            );
            reply({});
          } else if (msg.method === "Input.insertText") {
            insertTextCalls += 1;
            reply({});
          } else {
            reply({});
          }
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as { port: number }).port;
    fs.writeFileSync(path.join(tmpDir, "DevToolsActivePort"), `${port}\n/devtools/browser/abort\n`);

    const caller = {
      desktopLaunchId: "launch_2",
      sessionKey: "sess_2",
      sessionGeneration: 1,
      threadId: "thread_2",
      participantId: "p_2",
      agentId: "a_2",
    };
    const registry = new ComputerGrantRegistry({
      initialFlags: { enableComputerUse: true, enableChromeControl: true },
    });
    const helper = new MacosComputerUseHelper({
      binaryPath: "/nonexistent-helper",
      hasActiveGrants: () => false,
    });
    const overlay = new DesktopOverlayCoordinator({ registry, helper });
    const liveChrome = new DesktopLiveChrome({
      registry,
      overlay,
      excludedOrigins: new Set(),
      browserCandidates: [{ id: "chrome", label: "Mock Chrome", userDataDir: tmpDir }],
      getInjectedSource: () => "globalThis.__mock = true;",
    });

    try {
      // 1. closeAll() cancels a hanging Chrome consent attach with zero lingering grants.
      const pendingAttach = liveChrome.attachApprovedTab({
        browserId: "chrome",
        targetId: "t_2",
        expectedOrigin: "https://app.example.com",
        caller,
        agentLabel: "Gemini",
      });
      await new Promise((r) => setTimeout(r, 30));
      await liveChrome.closeAll();
      const cancelled = await pendingAttach;
      expect(cancelled.ok).toBe(false);
      if (!cancelled.ok) {
        expect(cancelled.error.code).toBe("CONNECT_CANCELLED");
      }
      expect(registry.listActiveGrants()).toHaveLength(0);

      // 2. Mid-type SSO popup pause halts BEFORE Input.insertText runs.
      holdUpgrade = false;
      const attached = await liveChrome.attachApprovedTab({
        browserId: "chrome",
        targetId: "t_2",
        expectedOrigin: "https://app.example.com",
        caller,
        agentLabel: "Gemini",
      });
      expect(attached.ok).toBe(true);
      if (!attached.ok) return;

      const typeRes = await liveChrome.invokeTabOperation({
        grantId: attached.result.grantId,
        caller,
        op: {
          op: "type",
          ref: "e1",
          text: "sensitive",
          clear: true,
          submit: true,
          expectedGeneration: 1,
        },
      });
      expect(typeRes.ok).toBe(false);
      if (!typeRes.ok) {
        expect(typeRes.error.code).toBe("GRANT_PAUSED");
      }
      expect(insertTextCalls).toBe(0);
    } finally {
      await liveChrome.closeAll();
      await overlay.dispose();
      for (const s of upgradedSockets) s.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("deduplicates concurrent connects, keeps browser socket warm after confirmed detach, and closes immediately on unconfirmed detach or explicit disconnect", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tl-cdp-warm-"));
    let upgradeCount = 0;
    let multipleTabs = false;
    let failAttach = false;
    let failDetach = false;
    let detachCount = 0;
    let resolveExcludedHook: (() => Promise<ReadonlySet<string>>) | null = null;
    const upgradedSockets = new Set<Duplex>();

    const server = http.createServer();
    server.on("upgrade", (req, socket) => {
      upgradeCount += 1;
      upgradedSockets.add(socket);
      socket.on("close", () => upgradedSockets.delete(socket));
      const key = req.headers["sec-websocket-key"];
      const accept = crypto
        .createHash("sha1")
        .update(`${String(key)}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64");
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );

      let rxBuf: Buffer<ArrayBufferLike> = Buffer.alloc(0);
      socket.on("data", (chunk: Buffer) => {
        rxBuf = Buffer.concat([rxBuf, chunk]);
        while (rxBuf.byteLength >= 2) {
          const masked = (rxBuf[1]! & 0x80) !== 0;
          let len = rxBuf[1]! & 0x7f;
          let off = 2;
          if (len === 126) {
            if (rxBuf.byteLength < 4) return;
            len = rxBuf.readUInt16BE(2);
            off = 4;
          } else if (len === 127) {
            if (rxBuf.byteLength < 10) return;
            len = Number(rxBuf.readBigUInt64BE(2));
            off = 10;
          }
          const maskLen = masked ? 4 : 0;
          if (rxBuf.byteLength < off + maskLen + len) return;
          const frame = decodeFirstClientFrame(rxBuf.subarray(0, off + maskLen + len));
          rxBuf = rxBuf.subarray(off + maskLen + len);
          if (!frame || frame.opcode !== 0x1) continue;

          const msg = JSON.parse(frame.payload.toString("utf8")) as {
            id: number;
            method: string;
            sessionId?: string;
            params?: { targetId?: string };
          };
          const reply = (payload: Record<string, unknown>) => {
            socket.write(encodeServerFrame(0x1, Buffer.from(JSON.stringify(payload))));
          };

          if (msg.method === "Target.getTargets") {
            reply({
              id: msg.id,
              result: {
                targetInfos: [
                  ...(multipleTabs
                    ? [
                        {
                          targetId: "selected",
                          type: "page",
                          url: "https://warm.example.com/selected",
                        },
                        { targetId: "excluded", type: "page", url: "chrome://settings/" },
                      ]
                    : []),
                  {
                    targetId: "t_warm",
                    type: "page",
                    title: "Warm App",
                    url: "https://warm.example.com/",
                  },
                ],
              },
            });
          } else if (msg.method === "Target.attachToTarget") {
            if (multipleTabs) {
              reply({ id: msg.id, result: { sessionId: msg.params?.targetId } });
            } else if (failAttach) {
              reply({
                id: msg.id,
                error: { code: -32000, message: "Attach timed out or failed" },
              });
            } else {
              reply({ id: msg.id, result: { sessionId: `s_warm_${detachCount + 1}` } });
            }
          } else if (msg.method === "Target.detachFromTarget") {
            detachCount += 1;
            if (failDetach) {
              reply({
                id: msg.id,
                error: { code: -32000, message: "Internal detach error" },
              });
            } else {
              reply({ id: msg.id, result: {} });
            }
          } else if (msg.method === "Page.getFrameTree") {
            reply({
              id: msg.id,
              result: {
                frameTree: {
                  frame: {
                    id: "f_main",
                    url: "https://warm.example.com/",
                    securityOrigin: "https://warm.example.com",
                  },
                },
              },
            });
          } else if (msg.method === "Page.createIsolatedWorld") {
            reply({ id: msg.id, result: { executionContextId: 11 } });
          } else if (msg.method === "Runtime.evaluate") {
            reply({
              id: msg.id,
              result: {
                result: {
                  value: multipleTabs ? (msg.sessionId === "selected" ? 2 : 0) : { ok: true },
                },
              },
            });
          } else {
            reply({ id: msg.id, result: {} });
          }
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as { port: number }).port;
    fs.writeFileSync(path.join(tmpDir, "DevToolsActivePort"), `${port}\n/devtools/browser/warm\n`);

    const caller = {
      desktopLaunchId: "launch_warm",
      sessionKey: "sess_warm",
      sessionGeneration: 1,
      threadId: "thread_warm",
      participantId: "p_warm",
      agentId: "a_warm",
    };
    let shortcutActive = false;
    let overlayRef: DesktopOverlayCoordinator | null = null;
    const registry = new ComputerGrantRegistry({
      initialFlags: { enableComputerUse: true, enableChromeControl: true },
      callbacks: {
        onActiveGrantsChanged(activeCount) {
          overlayRef?.onActiveGrantsChanged(activeCount);
        },
      },
    });
    const helper = new MacosComputerUseHelper({
      binaryPath: "/nonexistent-helper",
      hasActiveGrants: () => false,
    });
    const overlay = new DesktopOverlayCoordinator({
      registry,
      helper,
      hooks: {
        registerGlobalShortcut: () => {
          shortcutActive = true;
        },
        unregisterGlobalShortcut: () => {
          shortcutActive = false;
        },
      },
    });
    overlayRef = overlay;
    const liveChrome = new DesktopLiveChrome({
      registry,
      overlay,
      excludedOrigins: new Set(),
      resolveExcludedOrigins: async () =>
        resolveExcludedHook ? resolveExcludedHook() : new Set<string>(),
      browserCandidates: [{ id: "chrome", label: "Google Chrome", userDataDir: tmpDir }],
      pickerIdleCloseMs: 60_000,
      taskIdleCloseMs: 60_000,
      getInjectedSource: () => "globalThis.__mock = true;",
    });

    try {
      // 1. Concurrent listEligibleTabs deduplicates into ONE WebSocket handshake.
      const [listA, listB] = await Promise.all([
        liveChrome.listEligibleTabs({ browserId: "chrome" }),
        liveChrome.listEligibleTabs({ browserId: "chrome" }),
      ]);
      expect(listA.ok).toBe(true);
      expect(listB.ok).toBe(true);
      expect(upgradeCount).toBe(1);
      expect(liveChrome.connectedBrowsers()).toEqual([{ id: "chrome", label: "Google Chrome" }]);
      expect(shortcutActive).toBe(true);

      // 2. idleOnly disconnect closes an unshared picker socket immediately (never shared a tab).
      const closedUnshared = await liveChrome.disconnectBrowser({ idleOnly: true });
      expect(closedUnshared).toBe(1);
      expect(liveChrome.connectedBrowsers()).toEqual([]);
      expect(shortcutActive).toBe(false);

      // 3. Attach + confirmed release keeps the browser socket warm AND keeps the panic shortcut active.
      const attached1 = await liveChrome.attachApprovedTab({
        browserId: "chrome",
        targetId: "t_warm",
        expectedOrigin: "https://warm.example.com",
        caller,
        agentLabel: "Gemini",
      });
      expect(attached1.ok).toBe(true);
      if (!attached1.ok) return;
      expect(upgradeCount).toBe(2);
      expect(shortcutActive).toBe(true);

      const released1 = await liveChrome.invokeTabOperation({
        grantId: attached1.result.grantId,
        caller,
        op: { op: "release" },
      });
      expect(released1.ok).toBe(true);
      expect(detachCount).toBe(1);
      expect(registry.listActiveGrants()).toHaveLength(0);
      expect(liveChrome.connectedBrowsers()).toEqual([{ id: "chrome", label: "Google Chrome" }]);
      expect(shortcutActive).toBe(true);

      // idleOnly disconnect does NOT kill an already-warm post-task socket.
      const ignoredIdleOnly = await liveChrome.disconnectBrowser({ idleOnly: true });
      expect(ignoredIdleOnly).toBe(0);
      expect(liveChrome.connectedBrowsers()).toEqual([{ id: "chrome", label: "Google Chrome" }]);

      // Next task reuses the exact same WebSocket with zero new upgrades!
      const listWarm = await liveChrome.listEligibleTabs({ browserId: "chrome" });
      expect(listWarm.ok).toBe(true);
      const attached2 = await liveChrome.attachApprovedTab({
        browserId: "chrome",
        targetId: "t_warm",
        expectedOrigin: "https://warm.example.com",
        caller,
        agentLabel: "Gemini",
      });
      expect(attached2.ok).toBe(true);
      if (!attached2.ok) return;
      expect(upgradeCount).toBe(2);

      // 4. Unconfirmed Target.detachFromTarget closes the browser WebSocket immediately.
      failDetach = true;
      const released2 = await liveChrome.invokeTabOperation({
        grantId: attached2.result.grantId,
        caller,
        op: { op: "release" },
      });
      expect(released2.ok).toBe(true);
      expect(detachCount).toBe(2);
      expect(liveChrome.connectedBrowsers()).toEqual([]);

      // 5. Explicit disconnectBrowser closes a warm socket and revokes active grants.
      failDetach = false;
      const attached3 = await liveChrome.attachApprovedTab({
        browserId: "chrome",
        targetId: "t_warm",
        expectedOrigin: "https://warm.example.com",
        caller,
        agentLabel: "Gemini",
      });
      expect(attached3.ok).toBe(true);
      expect(upgradeCount).toBe(3);
      const disconnected = await liveChrome.disconnectBrowser({ reason: "USER_DISCONNECTED" });
      expect(disconnected).toBe(1);
      expect(liveChrome.connectedBrowsers()).toEqual([]);
      expect(registry.listActiveGrants()).toHaveLength(0);
      expect(shortcutActive).toBe(false);

      // 6. Target.attachToTarget failure before sessionId closes the socket (no un-timered leak).
      failAttach = true;
      const failedAttach = await liveChrome.attachApprovedTab({
        browserId: "chrome",
        targetId: "t_warm",
        expectedOrigin: "https://warm.example.com",
        caller,
        agentLabel: "Gemini",
      });
      expect(failedAttach.ok).toBe(false);
      expect(liveChrome.connectedBrowsers()).toEqual([]);
      expect(shortcutActive).toBe(false);
      failAttach = false;

      // 7. Teardown (closeAll) arriving while resolveExcludedOrigins awaits aborts before opening a socket.
      const upgradesBeforeAbort = upgradeCount;
      let releaseOrigins!: () => void;
      const originsGate = new Promise<void>((resolve) => {
        releaseOrigins = resolve;
      });
      let originsEntered!: () => void;
      const originsEnteredPromise = new Promise<void>((resolve) => {
        originsEntered = resolve;
      });
      resolveExcludedHook = async () => {
        originsEntered();
        await originsGate;
        return new Set<string>();
      };
      const abortedListPromise = liveChrome.listEligibleTabs({ browserId: "chrome" });
      await originsEnteredPromise;
      await liveChrome.closeAll("TEST_TEARDOWN");
      releaseOrigins();
      const abortedList = await abortedListPromise;
      expect(abortedList.ok).toBe(false);
      if (!abortedList.ok) {
        expect(abortedList.error.code).toBe("CONNECT_CANCELLED");
      }
      expect(upgradeCount).toBe(upgradesBeforeAbort);
      expect(liveChrome.connectedBrowsers()).toEqual([]);
      resolveExcludedHook = null;

      // 8. connectedOnly: true never opens a new WebSocket when disconnected, and reuses an open one when connected.
      const upgradesBeforeConnectedOnly = upgradeCount;
      const coldOnly = await liveChrome.listEligibleTabs({
        browserId: "chrome",
        connectedOnly: true,
      });
      expect(coldOnly.ok).toBe(true);
      if (coldOnly.ok) {
        expect(coldOnly.result.tabs).toEqual([]);
      }
      expect(upgradeCount).toBe(upgradesBeforeConnectedOnly);

      const warmOpen = await liveChrome.listEligibleTabs({ browserId: "chrome" });
      expect(warmOpen.ok).toBe(true);
      expect(upgradeCount).toBe(upgradesBeforeConnectedOnly + 1);
      const warmOnly = await liveChrome.listEligibleTabs({
        browserId: "chrome",
        connectedOnly: true,
      });
      expect(warmOnly.ok).toBe(true);
      if (warmOnly.ok) {
        expect(warmOnly.result.tabs).toHaveLength(1);
      }
      expect(upgradeCount).toBe(upgradesBeforeConnectedOnly + 1);
      const automatic = () => liveChrome.listEligibleTabs({ browserId: "chrome", automatic: true });
      expect((await automatic()).ok).toBe(false);
      registry.setFeatureFlags({ ...registry.getFeatureFlags(), chromeApprovalMode: "always" });
      expect(await automatic()).toMatchObject({
        ok: true,
        result: { tabs: [{ targetId: "t_warm" }] },
      });
      multipleTabs = true;
      const before = detachCount;
      expect(await automatic()).toMatchObject({
        ok: true,
        result: { tabs: [{ targetId: "selected" }] },
      });
      expect(detachCount - before).toBe(2);
      registry.setFeatureFlags({ ...registry.getFeatureFlags(), blockedBrowserIds: ["chrome"] });
      expect((await automatic()).ok).toBe(false);
    } finally {
      await liveChrome.closeAll();
      await overlay.dispose();
      for (const s of upgradedSockets) s.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("validates chrome_open_tab / chrome_navigate URLs, trims long queries, and picks warm browsers first", async () => {
    // Reject non-http(s), credentials, control chars, backslashes, and trailing dots.
    for (const bad of [
      "chrome://settings",
      "file:///etc/passwd",
      "data:text/html,<h1>hi</h1>",
      "javascript:alert(1)",
      "about:blank",
      "ftp://example.com/file",
      "https://user:pass@example.com/app",
      "https://user@example.com/app",
      "https://@example.com/app",
      "https://example.com./app",
      "https://example.com\\@evil.com/app",
      "https://example.com/a\nb",
      "https:example.com/no-slashes",
      "",
    ]) {
      expect(validateChromeHttpUrl(bad).ok).toBe(false);
    }

    const okSimple = validateChromeHttpUrl("https://Dashboard.Stripe.com/payments");
    expect(okSimple.ok).toBe(true);
    if (okSimple.ok) {
      expect(okSimple.value.origin).toBe("https://dashboard.stripe.com");
      expect(okSimple.value.displayUrl).toBe("https://dashboard.stripe.com/payments");
    }

    const okLongQuery = validateChromeHttpUrl(
      "https://dashboard.stripe.com/payments?status=failed&token=super_secret_long_value_1234567890#frag",
    );
    expect(okLongQuery.ok).toBe(true);
    if (okLongQuery.ok) {
      expect(okLongQuery.value.displayUrl).not.toContain("#frag");
      expect(okLongQuery.value.displayUrl.endsWith("...")).toBe(true);
      expect(okLongQuery.value.displayUrl.length).toBeLessThanOrEqual(120);
    }

    expect(parseChromeTabOp({ op: "navigate", url: "https://example.com/orders" }).ok).toBe(true);
    expect(parseChromeTabOp({ op: "navigate", url: "" }).ok).toBe(false);
    expect(parseChromeTabOp({ op: "navigate", url: "https://example.com", extra: 1 }).ok).toBe(
      false,
    );

    // prepareOpenTab rejects Threadlines origins before connecting, and prefers connected warm browsers.
    const tmpChrome = fs.mkdtempSync(path.join(os.tmpdir(), "tl-prep-chrome-"));
    const tmpBrave = fs.mkdtempSync(path.join(os.tmpdir(), "tl-prep-brave-"));
    const braveSockets: Duplex[] = [];
    const braveServer = http.createServer();
    braveServer.on("upgrade", (req, socket) => {
      braveSockets.push(socket);
      const key = String(req.headers["sec-websocket-key"] ?? "");
      const accept = crypto
        .createHash("sha1")
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64");
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      let rxBuf: Buffer<ArrayBufferLike> = Buffer.alloc(0);
      socket.on("data", (chunk: Buffer) => {
        rxBuf = Buffer.concat([rxBuf, chunk]);
        while (rxBuf.byteLength >= 2) {
          const masked = (rxBuf[1]! & 0x80) !== 0;
          let len = rxBuf[1]! & 0x7f;
          let off = 2;
          if (len === 126) {
            if (rxBuf.byteLength < 4) return;
            len = rxBuf.readUInt16BE(2);
            off = 4;
          } else if (len === 127) {
            if (rxBuf.byteLength < 10) return;
            len = Number(rxBuf.readBigUInt64BE(2));
            off = 10;
          }
          const maskLen = masked ? 4 : 0;
          if (rxBuf.byteLength < off + maskLen + len) return;
          const frame = decodeFirstClientFrame(rxBuf.subarray(0, off + maskLen + len));
          rxBuf = rxBuf.subarray(off + maskLen + len);
          if (!frame || frame.opcode !== 0x1) continue;
          const msg = JSON.parse(frame.payload.toString("utf8")) as { id: number };
          socket.write(
            encodeServerFrame(0x1, Buffer.from(JSON.stringify({ id: msg.id, result: {} }))),
          );
        }
      });
    });
    await new Promise<void>((resolve) => braveServer.listen(0, "127.0.0.1", () => resolve()));
    const bravePort = (braveServer.address() as { port: number }).port;
    fs.writeFileSync(
      path.join(tmpChrome, "DevToolsActivePort"),
      `49999\n/devtools/browser/chrome\n`,
    );
    fs.writeFileSync(
      path.join(tmpBrave, "DevToolsActivePort"),
      `${bravePort}\n/devtools/browser/brave\n`,
    );

    const registry = new ComputerGrantRegistry({
      initialFlags: { enableComputerUse: true, enableChromeControl: true },
    });
    const helper = new MacosComputerUseHelper({
      binaryPath: "/nonexistent-helper",
      hasActiveGrants: () => false,
    });
    const overlay = new DesktopOverlayCoordinator({ registry, helper });
    const liveChrome = new DesktopLiveChrome({
      registry,
      overlay,
      excludedOrigins: buildExcludedThreadlinesOrigins({ localServerPorts: [3773] }),
      browserCandidates: [
        { id: "chrome", label: "Google Chrome", userDataDir: tmpChrome },
        { id: "brave", label: "Brave", userDataDir: tmpBrave },
      ],
    });
    try {
      // Excluded Threadlines origin rejected before touching any browser, including default ports 80/443.
      const blockedSelf = await liveChrome.prepareOpenTab({
        url: "http://127.0.0.1:3773/settings",
        connect: false,
      });
      expect(blockedSelf.ok).toBe(false);
      if (!blockedSelf.ok) expect(blockedSelf.error.code).toBe("TARGET_BLOCKED");

      const defaultPortExcluded = buildExcludedThreadlinesOrigins({ localServerPorts: [80, 443] });
      expect(isExcludedThreadlinesOrigin("http://127.0.0.1/", defaultPortExcluded)).toBe(true);
      expect(isExcludedThreadlinesOrigin("http://localhost:80/app", defaultPortExcluded)).toBe(
        true,
      );
      expect(isExcludedThreadlinesOrigin("https://127.0.0.1/app", defaultPortExcluded)).toBe(true);
      expect(isExcludedThreadlinesOrigin("https://localhost:443/app", defaultPortExcluded)).toBe(
        true,
      );

      // Cold default picks first ready non-blocked browser (chrome).
      const coldDefault = await liveChrome.prepareOpenTab({
        url: "https://dashboard.stripe.com/orders",
        connect: false,
      });
      expect(coldDefault.ok).toBe(true);
      if (coldDefault.ok) {
        expect(coldDefault.result.browserId).toBe("chrome");
        expect(coldDefault.result.alreadyConnected).toBe(false);
      }

      // Blocking chrome falls back to Brave and connects it.
      const connectedBrave = await liveChrome.prepareOpenTab({
        url: "https://dashboard.stripe.com/orders",
        blockedBrowserIds: ["chrome"],
        connect: true,
      });
      expect(connectedBrave.ok).toBe(true);
      if (connectedBrave.ok) {
        expect(connectedBrave.result.browserId).toBe("brave");
      }

      // Now that Brave is warm-connected, omitting browserId prefers Brave over cold Chrome.
      const warmChoice = await liveChrome.prepareOpenTab({
        url: "https://dashboard.stripe.com/orders",
        connect: false,
      });
      expect(warmChoice.ok).toBe(true);
      if (warmChoice.ok) {
        expect(warmChoice.result.browserId).toBe("brave");
        expect(warmChoice.result.alreadyConnected).toBe(true);
      }
    } finally {
      await liveChrome.closeAll();
      await overlay.dispose();
      for (const s of braveSockets) s.destroy();
      braveServer.closeAllConnections();
      await new Promise<void>((resolve) => braveServer.close(() => resolve()));
      fs.rmSync(tmpChrome, { recursive: true, force: true });
      fs.rmSync(tmpBrave, { recursive: true, force: true });
    }
  });

  it("handles net::ERR_ABORTED honestly on navigate/open and keeps sibling tabs alive when a new open fails attach", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tl-open-edge-"));
    const sockets: Duplex[] = [];
    let nextTargetSeq = 0;
    let rejectAttachForTargetId: string | null = null;
    let abortNextNavigate = false;

    const server = http.createServer();
    server.on("upgrade", (req, socket) => {
      sockets.push(socket);
      const key = String(req.headers["sec-websocket-key"] ?? "");
      const accept = crypto
        .createHash("sha1")
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64");
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      let rxBuf: Buffer<ArrayBufferLike> = Buffer.alloc(0);
      socket.on("data", (chunk: Buffer) => {
        rxBuf = Buffer.concat([rxBuf, chunk]);
        while (rxBuf.byteLength >= 2) {
          const masked = (rxBuf[1]! & 0x80) !== 0;
          let len = rxBuf[1]! & 0x7f;
          let off = 2;
          if (len === 126) {
            if (rxBuf.byteLength < 4) return;
            len = rxBuf.readUInt16BE(2);
            off = 4;
          } else if (len === 127) {
            if (rxBuf.byteLength < 10) return;
            len = Number(rxBuf.readBigUInt64BE(2));
            off = 10;
          }
          const maskLen = masked ? 4 : 0;
          if (rxBuf.byteLength < off + maskLen + len) return;
          const frame = decodeFirstClientFrame(rxBuf.subarray(0, off + maskLen + len));
          rxBuf = rxBuf.subarray(off + maskLen + len);
          if (!frame || frame.opcode !== 0x1) continue;
          const msg = JSON.parse(frame.payload.toString("utf8")) as {
            id: number;
            method: string;
            params?: Record<string, unknown>;
          };
          const reply = (payload: Record<string, unknown>) => {
            socket.write(encodeServerFrame(0x1, Buffer.from(JSON.stringify(payload))));
          };
          if (msg.method === "Target.getTargets") {
            reply({
              id: msg.id,
              result: {
                targetInfos: [
                  {
                    targetId: "t_existing",
                    type: "page",
                    title: "Existing Tab",
                    url: "https://app.example.com/start",
                  },
                ],
              },
            });
          } else if (msg.method === "Target.createTarget") {
            nextTargetSeq += 1;
            reply({ id: msg.id, result: { targetId: `t_new_${nextTargetSeq}` } });
          } else if (msg.method === "Target.attachToTarget") {
            const tid = String(msg.params?.targetId ?? "");
            if (rejectAttachForTargetId !== null && tid === rejectAttachForTargetId) {
              reply({
                id: msg.id,
                error: { code: -32000, message: "No target with given id found" },
              });
            } else {
              reply({ id: msg.id, result: { sessionId: `s_${tid}` } });
            }
          } else if (msg.method === "Page.navigate") {
            if (abortNextNavigate) {
              abortNextNavigate = false;
              reply({
                id: msg.id,
                result: { frameId: "f_main", errorText: "net::ERR_ABORTED", isDownload: false },
              });
            } else {
              reply({ id: msg.id, result: { frameId: "f_main", isDownload: false } });
            }
          } else if (msg.method === "Page.getFrameTree") {
            reply({
              id: msg.id,
              result: {
                frameTree: {
                  frame: {
                    id: "f_main",
                    url: "https://app.example.com/start",
                    securityOrigin: "https://app.example.com",
                  },
                },
              },
            });
          } else if (msg.method === "Page.createIsolatedWorld") {
            reply({ id: msg.id, result: { executionContextId: 21 } });
          } else if (msg.method === "Runtime.evaluate") {
            const expr = String(msg.params?.expression ?? "");
            if (expr.includes("iframe")) {
              reply({ id: msg.id, result: { result: { value: false } } });
            } else {
              reply({ id: msg.id, result: { result: { value: { ok: true } } } });
            }
          } else {
            reply({ id: msg.id, result: {} });
          }
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as { port: number }).port;
    fs.writeFileSync(path.join(tmpDir, "DevToolsActivePort"), `${port}\n/devtools/browser/edge\n`);

    const callerA = {
      desktopLaunchId: "launch_edge",
      sessionKey: "sess_a",
      sessionGeneration: 1,
      threadId: "thread_a",
      participantId: "p_a",
      agentId: "a_a",
    };
    const callerB = {
      desktopLaunchId: "launch_edge",
      sessionKey: "sess_b",
      sessionGeneration: 1,
      threadId: "thread_b",
      participantId: "p_b",
      agentId: "a_b",
    };
    const registry = new ComputerGrantRegistry({
      initialFlags: { enableComputerUse: true, enableChromeControl: true },
    });
    const helper = new MacosComputerUseHelper({
      binaryPath: "/nonexistent-helper",
      hasActiveGrants: () => false,
    });
    const overlay = new DesktopOverlayCoordinator({ registry, helper });
    const liveChrome = new DesktopLiveChrome({
      registry,
      overlay,
      excludedOrigins: new Set(),
      browserCandidates: [{ id: "chrome", label: "Google Chrome", userDataDir: tmpDir }],
      getInjectedSource: () => "globalThis.__mock = true;",
    });

    try {
      // Attach an existing tab for thread A.
      const existing = await liveChrome.attachApprovedTab({
        browserId: "chrome",
        targetId: "t_existing",
        expectedOrigin: "https://app.example.com",
        caller: callerA,
        agentLabel: "Claude",
      });
      expect(existing.ok).toBe(true);
      if (!existing.ok) return;

      // 1. Aborted navigate on existing tab returns CHROME_NAVIGATE_ABORTED (not navigated: true)
      //    without bumping documentGeneration or revoking the active grant.
      abortNextNavigate = true;
      const abortedNav = await liveChrome.invokeTabOperation({
        grantId: existing.result.grantId,
        caller: callerA,
        op: { op: "navigate", url: "https://app.example.com/slow" },
      });
      expect(abortedNav.ok).toBe(false);
      if (!abortedNav.ok) expect(abortedNav.error.code).toBe("CHROME_NAVIGATE_ABORTED");
      const statusAfterAbort = await liveChrome.invokeTabOperation({
        grantId: existing.result.grantId,
        caller: callerA,
        op: { op: "status" },
      });
      expect(statusAfterAbort.ok).toBe(true);
      if (statusAfterAbort.ok) {
        expect(
          (statusAfterAbort.result as { readonly documentGeneration?: number }).documentGeneration,
        ).toBe(1);
      }

      // 2. Aborted initial load on openApprovedTab returns CHROME_NAVIGATE_FAILED (not ORIGIN_CHANGED).
      abortNextNavigate = true;
      const abortedOpen = await liveChrome.openApprovedTab({
        browserId: "chrome",
        url: "https://app.example.com/new",
        expectedOrigin: "https://app.example.com",
        caller: callerB,
        agentLabel: "Gemini",
      });
      expect(abortedOpen.ok).toBe(false);
      if (!abortedOpen.ok) expect(abortedOpen.error.code).toBe("CHROME_NAVIGATE_FAILED");

      // 3. Definitive Target.attachToTarget rejection for a new tab in thread B does NOT close
      //    the shared browser connection or revoke thread A's active tab grant.
      rejectAttachForTargetId = "t_new_2";
      const closedBeforeAttach = await liveChrome.openApprovedTab({
        browserId: "chrome",
        url: "https://app.example.com/closed-fast",
        expectedOrigin: "https://app.example.com",
        caller: callerB,
        agentLabel: "Gemini",
      });
      expect(closedBeforeAttach.ok).toBe(false);
      expect(liveChrome.connectedBrowsers()).toEqual([{ id: "chrome", label: "Google Chrome" }]);
      const threadAStillAlive = await liveChrome.invokeTabOperation({
        grantId: existing.result.grantId,
        caller: callerA,
        op: { op: "status" },
      });
      expect(threadAStillAlive.ok).toBe(true);
    } finally {
      await liveChrome.closeAll();
      await overlay.dispose();
      for (const s of sockets) s.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("auto-follows apex <-> www HTTPS aliases on openApprovedTab and returns query-free redirect metadata for other origins", async () => {
    const excluded = buildExcludedThreadlinesOrigins({ localServerPorts: [3773] });
    // Strict apex <-> www HTTPS alias checks
    expect(
      resolveSameSiteHttpsWwwAlias(
        "https://google.com",
        "https://www.google.com/search?q=1",
        excluded,
      ),
    ).toBe("https://www.google.com");
    expect(
      resolveSameSiteHttpsWwwAlias("https://www.stripe.com", "https://stripe.com/docs", excluded),
    ).toBe("https://stripe.com");
    // Multi-part ICANN ccTLD and private-PSL tenant domains work strictly between apex and www.
    expect(
      resolveSameSiteHttpsWwwAlias("https://bbc.co.uk", "https://www.bbc.co.uk/", excluded),
    ).toBe("https://www.bbc.co.uk");
    expect(
      resolveSameSiteHttpsWwwAlias("https://www.bbc.co.uk", "https://bbc.co.uk/", excluded),
    ).toBe("https://bbc.co.uk");
    expect(
      resolveSameSiteHttpsWwwAlias(
        "https://site.github.io",
        "https://www.site.github.io/",
        excluded,
      ),
    ).toBe("https://www.site.github.io");
    // Must reject public-suffix boundaries, chained www prefixes, non-apex subdomains, non-public TLDs,
    // HTTP downgrades, custom ports, arbitrary subdomains, localhost, IPs, and Threadlines domains.
    expect(
      resolveSameSiteHttpsWwwAlias("https://github.io", "https://www.github.io/", excluded),
    ).toBeNull();
    expect(
      resolveSameSiteHttpsWwwAlias("https://co.uk", "https://www.co.uk/", excluded),
    ).toBeNull();
    expect(
      resolveSameSiteHttpsWwwAlias(
        "https://www.example.com",
        "https://www.www.example.com/",
        excluded,
      ),
    ).toBeNull();
    expect(
      resolveSameSiteHttpsWwwAlias(
        "https://sub.example.com",
        "https://www.sub.example.com/",
        excluded,
      ),
    ).toBeNull();
    expect(
      resolveSameSiteHttpsWwwAlias("https://foo.internal", "https://www.foo.internal/", excluded),
    ).toBeNull();
    expect(
      resolveSameSiteHttpsWwwAlias("https://stripe.com", "http://www.stripe.com/", excluded),
    ).toBeNull();
    expect(
      resolveSameSiteHttpsWwwAlias("http://stripe.com", "http://www.stripe.com/", excluded),
    ).toBeNull();
    expect(
      resolveSameSiteHttpsWwwAlias("https://stripe.com", "https://www.stripe.com:8443/", excluded),
    ).toBeNull();
    expect(
      resolveSameSiteHttpsWwwAlias("https://stripe.com", "https://docs.stripe.com/", excluded),
    ).toBeNull();
    expect(
      resolveSameSiteHttpsWwwAlias("https://localhost", "https://www.localhost/", excluded),
    ).toBeNull();
    expect(
      resolveSameSiteHttpsWwwAlias(
        "https://threadlines.dev",
        "https://www.threadlines.dev/",
        excluded,
      ),
    ).toBeNull();

    // Mock CDP test for openApprovedTab: www alias promotes cleanly; docs subdomain returns redirect metadata; excluded origin returns no redirect metadata.
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tl-www-alias-"));
    const sockets: Duplex[] = [];
    let targetSeq = 0;
    let landedFrame: { url: string; securityOrigin: string } = {
      url: "https://www.google.com/",
      securityOrigin: "https://www.google.com",
    };

    const server = http.createServer();
    server.on("upgrade", (req, socket) => {
      sockets.push(socket);
      const key = String(req.headers["sec-websocket-key"] ?? "");
      const accept = crypto
        .createHash("sha1")
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64");
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      let rxBuf: Buffer<ArrayBufferLike> = Buffer.alloc(0);
      socket.on("data", (chunk: Buffer) => {
        rxBuf = Buffer.concat([rxBuf, chunk]);
        while (rxBuf.byteLength >= 2) {
          const masked = (rxBuf[1]! & 0x80) !== 0;
          let len = rxBuf[1]! & 0x7f;
          let off = 2;
          if (len === 126) {
            if (rxBuf.byteLength < 4) return;
            len = rxBuf.readUInt16BE(2);
            off = 4;
          } else if (len === 127) {
            if (rxBuf.byteLength < 10) return;
            len = Number(rxBuf.readBigUInt64BE(2));
            off = 10;
          }
          const maskLen = masked ? 4 : 0;
          if (rxBuf.byteLength < off + maskLen + len) return;
          const frame = decodeFirstClientFrame(rxBuf.subarray(0, off + maskLen + len));
          rxBuf = rxBuf.subarray(off + maskLen + len);
          if (!frame || frame.opcode !== 0x1) continue;
          const msg = JSON.parse(frame.payload.toString("utf8")) as {
            id: number;
            method: string;
            sessionId?: string;
            params?: Record<string, unknown>;
          };
          const reply = (payload: Record<string, unknown>) => {
            socket.write(encodeServerFrame(0x1, Buffer.from(JSON.stringify(payload))));
          };
          if (msg.method === "Target.createTarget") {
            targetSeq += 1;
            reply({ id: msg.id, result: { targetId: `t_www_${targetSeq}` } });
          } else if (msg.method === "Target.attachToTarget") {
            reply({ id: msg.id, result: { sessionId: `s_${String(msg.params?.targetId ?? "")}` } });
          } else if (msg.method === "Page.navigate") {
            // Emit frameNavigated with the simulated redirect destination before replying.
            reply({
              method: "Page.frameNavigated",
              sessionId: msg.sessionId,
              params: {
                frame: {
                  id: "f_main",
                  url: landedFrame.url,
                  securityOrigin: landedFrame.securityOrigin,
                },
              },
            });
            reply({ id: msg.id, result: { frameId: "f_main", isDownload: false } });
          } else if (msg.method === "Page.getFrameTree") {
            reply({
              id: msg.id,
              result: {
                frameTree: {
                  frame: {
                    id: "f_main",
                    url: landedFrame.url,
                    securityOrigin: landedFrame.securityOrigin,
                  },
                },
              },
            });
          } else if (msg.method === "Page.createIsolatedWorld") {
            reply({ id: msg.id, result: { executionContextId: 31 } });
          } else if (msg.method === "Runtime.evaluate") {
            const expr = String(msg.params?.expression ?? "");
            if (expr.includes("iframe")) {
              reply({ id: msg.id, result: { result: { value: false } } });
            } else {
              reply({ id: msg.id, result: { result: { value: { ok: true } } } });
            }
          } else {
            reply({ id: msg.id, result: {} });
          }
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as { port: number }).port;
    fs.writeFileSync(path.join(tmpDir, "DevToolsActivePort"), `${port}\n/devtools/browser/www\n`);

    const caller = {
      desktopLaunchId: "launch_www",
      sessionKey: "sess_www",
      sessionGeneration: 1,
      threadId: "thread_www",
      participantId: "p_www",
      agentId: "a_www",
    };
    const registry = new ComputerGrantRegistry({
      initialFlags: { enableComputerUse: true, enableChromeControl: true },
    });
    const helper = new MacosComputerUseHelper({
      binaryPath: "/nonexistent-helper",
      hasActiveGrants: () => false,
    });
    const overlay = new DesktopOverlayCoordinator({ registry, helper });
    const liveChrome = new DesktopLiveChrome({
      registry,
      overlay,
      excludedOrigins: excluded,
      browserCandidates: [{ id: "chrome", label: "Google Chrome", userDataDir: tmpDir }],
      getInjectedSource: () => "globalThis.__mock = true;",
    });

    try {
      // 1. https://google.com -> https://www.google.com promotes automatically without error.
      landedFrame = {
        url: "https://www.google.com/search?q=test",
        securityOrigin: "https://www.google.com",
      };
      const wwwOpen = await liveChrome.openApprovedTab({
        browserId: "chrome",
        url: "https://google.com/",
        expectedOrigin: "https://google.com",
        caller,
        agentLabel: "Opus",
      });
      expect(wwwOpen.ok).toBe(true);
      if (wwwOpen.ok) {
        expect(wwwOpen.result.approvedOrigin).toBe("https://www.google.com");
        expect(wwwOpen.result.targetLabel).toBe("Chrome (www.google.com)");
      }

      // 2. https://stripe.com/docs -> https://docs.stripe.com/api?token=SECRET revokes & detaches,
      //    returning query-stripped redirect metadata for Follow confirmation.
      landedFrame = {
        url: "https://docs.stripe.com/api?token=SECRET#frag",
        securityOrigin: "https://docs.stripe.com",
      };
      const docsOpen = await liveChrome.openApprovedTab({
        browserId: "chrome",
        url: "https://stripe.com/docs",
        expectedOrigin: "https://stripe.com",
        caller,
        agentLabel: "Opus",
      });
      expect(docsOpen.ok).toBe(false);
      if (!docsOpen.ok) {
        expect(docsOpen.error.code).toBe("ORIGIN_CHANGED");
        expect(docsOpen.error.redirect).toEqual({
          browserId: "chrome",
          browserLabel: "Google Chrome",
          targetId: "t_www_2",
          fromOrigin: "https://stripe.com",
          toOrigin: "https://docs.stripe.com",
          toDisplayUrl: "https://docs.stripe.com/api",
        });
      }

      // 3. Redirect to an excluded Threadlines origin returns ORIGIN_CHANGED with NO redirect metadata.
      landedFrame = {
        url: "https://app.threadlines.dev/settings",
        securityOrigin: "https://app.threadlines.dev",
      };
      const threadlinesRedir = await liveChrome.openApprovedTab({
        browserId: "chrome",
        url: "https://stripe.com/bounce",
        expectedOrigin: "https://stripe.com",
        caller,
        agentLabel: "Opus",
      });
      expect(threadlinesRedir.ok).toBe(false);
      if (!threadlinesRedir.ok) {
        expect(threadlinesRedir.error.code).toBe("ORIGIN_CHANGED");
        expect(threadlinesRedir.error.redirect).toBeUndefined();
      }
    } finally {
      await liveChrome.closeAll();
      await overlay.dispose();
      for (const s of sockets) s.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("handles redirect timing races safely: clears www alias on load, awaits detach before returning redirect, catches attach-time revoke, marks pre-op navigate redirects, and recovers screenshot redirects", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tl-redir-races-"));
    const sockets: Duplex[] = [];
    let targetSeq = 0;
    let lateScreenshot: (() => void) | undefined;
    let stalledCaptures = 0;
    let mode:
      | "load_then_www_during_frametree"
      | "attach_revoked_during_paint"
      | "inflight_nav_delayed_detach"
      | "idle_redirect_before_nav"
      | "stalled_frame_tree"
      | "stalled_screenshot"
      | "redirect_during_screenshot" = "load_then_www_during_frametree";

    let detachAcked = false;
    let detachCount = 0;
    let pageNavigateCount = 0;
    const postRedirectSessionCommands: string[] = [];
    let inRedirectDetachWindow = false;
    let currentFrame = {
      url: "https://stripe.com/",
      securityOrigin: "https://stripe.com",
    };

    const server = http.createServer();
    server.on("upgrade", (req, socket) => {
      sockets.push(socket);
      const key = String(req.headers["sec-websocket-key"] ?? "");
      const accept = crypto
        .createHash("sha1")
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64");
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      let rxBuf: Buffer<ArrayBufferLike> = Buffer.alloc(0);
      socket.on("data", (chunk: Buffer) => {
        rxBuf = Buffer.concat([rxBuf, chunk]);
        while (rxBuf.byteLength >= 2) {
          const masked = (rxBuf[1]! & 0x80) !== 0;
          let len = rxBuf[1]! & 0x7f;
          let off = 2;
          if (len === 126) {
            if (rxBuf.byteLength < 4) return;
            len = rxBuf.readUInt16BE(2);
            off = 4;
          } else if (len === 127) {
            if (rxBuf.byteLength < 10) return;
            len = Number(rxBuf.readBigUInt64BE(2));
            off = 10;
          }
          const maskLen = masked ? 4 : 0;
          if (rxBuf.byteLength < off + maskLen + len) return;
          const frame = decodeFirstClientFrame(rxBuf.subarray(0, off + maskLen + len));
          rxBuf = rxBuf.subarray(off + maskLen + len);
          if (!frame || frame.opcode !== 0x1) continue;
          const msg = JSON.parse(frame.payload.toString("utf8")) as {
            id: number;
            method: string;
            sessionId?: string;
            params?: Record<string, unknown>;
          };
          const reply = (payload: Record<string, unknown>) => {
            socket.write(encodeServerFrame(0x1, Buffer.from(JSON.stringify(payload))));
          };
          if (
            inRedirectDetachWindow &&
            msg.sessionId !== undefined &&
            msg.method !== "Target.detachFromTarget"
          ) {
            postRedirectSessionCommands.push(msg.method);
          }

          if (msg.method === "Target.createTarget") {
            targetSeq += 1;
            reply({ id: msg.id, result: { targetId: `t_race_${targetSeq}` } });
          } else if (msg.method === "Target.getTargets") {
            reply({
              id: msg.id,
              result: {
                targetInfos: [
                  {
                    targetId: "t_attach_race",
                    type: "page",
                    title: "Docs",
                    url: currentFrame.url,
                  },
                ],
              },
            });
          } else if (msg.method === "Target.attachToTarget") {
            reply({ id: msg.id, result: { sessionId: `s_${String(msg.params?.targetId ?? "")}` } });
          } else if (msg.method === "Target.detachFromTarget") {
            detachCount += 1;
            if (mode === "inflight_nav_delayed_detach" && inRedirectDetachWindow) {
              setTimeout(() => {
                detachAcked = true;
                inRedirectDetachWindow = false;
                reply({ id: msg.id, result: {} });
              }, 80);
            } else {
              detachAcked = true;
              inRedirectDetachWindow = false;
              reply({ id: msg.id, result: {} });
            }
          } else if (msg.method === "Page.navigate") {
            pageNavigateCount += 1;
            if (mode === "load_then_www_during_frametree") {
              reply({ id: msg.id, result: { frameId: "f_main", loaderId: "l_1" } });
              reply({
                method: "Page.loadEventFired",
                sessionId: msg.sessionId,
                params: { timestamp: 1 },
              });
            } else if (mode === "inflight_nav_delayed_detach") {
              inRedirectDetachWindow = true;
              detachAcked = false;
              reply({
                method: "Page.frameNavigated",
                sessionId: msg.sessionId,
                params: {
                  frame: {
                    id: "f_main",
                    url: "https://docs.stripe.com/api",
                    securityOrigin: "https://docs.stripe.com",
                  },
                },
              });
              reply({ id: msg.id, result: { frameId: "f_main", loaderId: "l_2" } });
            } else {
              reply({
                method: "Page.frameNavigated",
                sessionId: msg.sessionId,
                params: {
                  frame: {
                    id: "f_main",
                    url: currentFrame.url,
                    securityOrigin: currentFrame.securityOrigin,
                  },
                },
              });
              reply({ id: msg.id, result: { frameId: "f_main" } });
            }
          } else if (msg.method === "Page.getFrameTree") {
            if (mode === "stalled_frame_tree") continue;
            if (mode === "load_then_www_during_frametree") {
              // While Page.getFrameTree is pending after Page.loadEventFired, emit a second
              // navigation to www.google.com — must NOT silently auto-promote.
              setTimeout(() => {
                reply({
                  method: "Page.frameNavigated",
                  sessionId: msg.sessionId,
                  params: {
                    frame: {
                      id: "f_main",
                      url: "https://www.google.com/",
                      securityOrigin: "https://www.google.com",
                    },
                  },
                });
                reply({
                  id: msg.id,
                  result: {
                    frameTree: {
                      frame: {
                        id: "f_main",
                        url: "https://www.google.com/",
                        securityOrigin: "https://www.google.com",
                      },
                    },
                  },
                });
              }, 20);
            } else {
              reply({
                id: msg.id,
                result: {
                  frameTree: {
                    frame: {
                      id: "f_main",
                      url: currentFrame.url,
                      securityOrigin: currentFrame.securityOrigin,
                    },
                  },
                },
              });
            }
          } else if (msg.method === "Page.getLayoutMetrics") {
            reply({
              id: msg.id,
              result: {
                cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 100, clientHeight: 100 },
              },
            });
          } else if (msg.method === "Page.captureScreenshot") {
            if (mode === "stalled_screenshot") {
              stalledCaptures += 1;
              lateScreenshot = () => reply({ id: msg.id, result: { data: "late" } });
            } else if (mode === "redirect_during_screenshot") {
              // Tab redirects while captureScreenshot is in flight.
              reply({
                method: "Page.frameNavigated",
                sessionId: msg.sessionId,
                params: {
                  frame: {
                    id: "f_main",
                    url: "https://accounts.google.com/signin?code=SECRET",
                    securityOrigin: "https://accounts.google.com",
                  },
                },
              });
              setTimeout(() => {
                reply({
                  id: msg.id,
                  result: {
                    data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
                  },
                });
              }, 15);
            } else {
              reply({
                id: msg.id,
                result: {
                  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
                },
              });
            }
          } else if (msg.method === "Page.createIsolatedWorld") {
            reply({ id: msg.id, result: { executionContextId: 41 } });
          } else if (msg.method === "Runtime.evaluate") {
            if (mode === "attach_revoked_during_paint") {
              reply({
                method: "Page.frameNavigated",
                sessionId: msg.sessionId,
                params: {
                  frame: {
                    id: "f_main",
                    url: "https://evil.example.com/phish",
                    securityOrigin: "https://evil.example.com",
                  },
                },
              });
            }
            const expr = String(msg.params?.expression ?? "");
            if (expr.includes("injected.ariaSnapshot(")) {
              reply({ id: msg.id, result: { result: { value: "Orders" } } });
            } else if (expr.includes("iframe")) {
              reply({ id: msg.id, result: { result: { value: false } } });
            } else {
              reply({ id: msg.id, result: { result: { value: { ok: true } } } });
            }
          } else {
            reply({ id: msg.id, result: {} });
          }
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as { port: number }).port;
    fs.writeFileSync(path.join(tmpDir, "DevToolsActivePort"), `${port}\n/devtools/browser/races\n`);

    const caller = {
      desktopLaunchId: "launch_race",
      sessionKey: "sess_race",
      sessionGeneration: 1,
      threadId: "thread_race",
      participantId: "p_race",
      agentId: "a_race",
    };
    const registry = new ComputerGrantRegistry({
      initialFlags: { enableComputerUse: true, enableChromeControl: true },
    });
    const helper = new MacosComputerUseHelper({
      binaryPath: "/nonexistent-helper",
      hasActiveGrants: () => false,
    });
    const overlay = new DesktopOverlayCoordinator({ registry, helper });
    const liveChrome = new DesktopLiveChrome({
      registry,
      overlay,
      excludedOrigins: new Set(),
      browserCandidates: [{ id: "chrome", label: "Google Chrome", userDataDir: tmpDir }],
      screenshotTimeoutMs: 500,
      getInjectedSource: () => "globalThis.__mock = true;",
    });

    try {
      // 1. After Page.loadEventFired, a www navigation during Page.getFrameTree must NOT auto-promote.
      mode = "load_then_www_during_frametree";
      const lateWww = await liveChrome.openApprovedTab({
        browserId: "chrome",
        url: "https://google.com/",
        expectedOrigin: "https://google.com",
        caller,
        agentLabel: "Opus",
      });
      expect(lateWww.ok).toBe(false);
      if (!lateWww.ok) {
        expect(lateWww.error.code).toBe("ORIGIN_CHANGED");
        expect(lateWww.error.redirect?.toOrigin).toBe("https://www.google.com");
      }

      // 2. attachApprovedTab must NOT succeed if the tab navigated away while painting its border.
      mode = "attach_revoked_during_paint";
      currentFrame = {
        url: "https://docs.stripe.com/",
        securityOrigin: "https://docs.stripe.com",
      };
      const attachRace = await liveChrome.attachApprovedTab({
        browserId: "chrome",
        targetId: "t_attach_race",
        expectedOrigin: "https://docs.stripe.com",
        caller,
        agentLabel: "Opus",
      });
      expect(attachRace.ok).toBe(false);
      if (!attachRace.ok) {
        expect(attachRace.error.code).toBe("ORIGIN_CHANGED");
      }

      // 3. In-flight navigate redirect waits for Target.detachFromTarget before returning redirect,
      //    and sends zero session cleanup commands to the unapproved origin.
      mode = "idle_redirect_before_nav";
      currentFrame = {
        url: "https://stripe.com/",
        securityOrigin: "https://stripe.com",
      };
      const baseGrant = await liveChrome.attachApprovedTab({
        browserId: "chrome",
        targetId: "t_attach_race",
        expectedOrigin: "https://stripe.com",
        caller,
        agentLabel: "Opus",
      });
      expect(baseGrant.ok).toBe(true);
      if (!baseGrant.ok) return;

      mode = "inflight_nav_delayed_detach";
      postRedirectSessionCommands.length = 0;
      const detachCountBefore = detachCount;
      const navRedir = await liveChrome.invokeTabOperation({
        grantId: baseGrant.result.grantId,
        caller,
        op: { op: "navigate", url: "https://stripe.com/docs" },
      });
      expect(navRedir.ok).toBe(false);
      expect(detachAcked).toBe(true);
      expect(detachCount).toBe(detachCountBefore + 1);
      expect(postRedirectSessionCommands).toEqual([]);
      if (!navRedir.ok) {
        expect(navRedir.error.code).toBe("ORIGIN_CHANGED");
        expect(navRedir.error.redirect?.toOrigin).toBe("https://docs.stripe.com");
        expect(navRedir.error.redirect?.occurredBeforeOp).toBeUndefined();
      }

      // 4. Idle redirect before navigate sets occurredBeforeOp: true and never dispatches Page.navigate.
      mode = "idle_redirect_before_nav";
      currentFrame = {
        url: "https://stripe.com/",
        securityOrigin: "https://stripe.com",
      };
      const idleGrant = await liveChrome.attachApprovedTab({
        browserId: "chrome",
        targetId: "t_attach_race",
        expectedOrigin: "https://stripe.com",
        caller,
        agentLabel: "Opus",
      });
      expect(idleGrant.ok).toBe(true);
      if (!idleGrant.ok) return;
      // Push an idle cross-origin navigation event on the live WebSocket.
      const activeSock = sockets.at(-1)!;
      activeSock.write(
        encodeServerFrame(
          0x1,
          Buffer.from(
            JSON.stringify({
              method: "Page.frameNavigated",
              sessionId: "s_t_attach_race",
              params: {
                frame: {
                  id: "f_main",
                  url: "https://docs.stripe.com/changelog",
                  securityOrigin: "https://docs.stripe.com",
                },
              },
            }),
          ),
        ),
      );
      await new Promise((r) => setTimeout(r, 30));
      const navCallsBefore = pageNavigateCount;
      const preRevokedNav = await liveChrome.invokeTabOperation({
        grantId: idleGrant.result.grantId,
        caller,
        op: { op: "navigate", url: "https://stripe.com/billing" },
      });
      expect(pageNavigateCount).toBe(navCallsBefore);
      expect(preRevokedNav.ok).toBe(false);
      if (!preRevokedNav.ok) {
        expect(preRevokedNav.error.code).toBe("ORIGIN_CHANGED");
        expect(preRevokedNav.error.redirect?.occurredBeforeOp).toBe(true);
        expect(preRevokedNav.error.redirect?.toOrigin).toBe("https://docs.stripe.com");
      }

      // A stalled screenshot must leave the same grant usable for an accessibility snapshot.
      mode = "idle_redirect_before_nav";
      currentFrame = {
        url: "https://stripe.com/",
        securityOrigin: "https://stripe.com",
      };
      const shotGrant = await liveChrome.attachApprovedTab({
        browserId: "chrome",
        targetId: "t_attach_race",
        expectedOrigin: "https://stripe.com",
        caller,
        agentLabel: "Opus",
      });
      expect(shotGrant.ok).toBe(true);
      if (!shotGrant.ok) return;
      mode = "stalled_frame_tree";
      const unreachable = await liveChrome.invokeTabOperation({
        grantId: shotGrant.result.grantId,
        caller,
        op: { op: "screenshot" },
      });
      expect(unreachable).toMatchObject({ ok: false, error: { code: "TAB_UNREACHABLE" } });

      mode = "stalled_screenshot";
      const send = vi.spyOn(liveChrome["clientsByBrowser"].get("chrome")!, "send");
      const timedOut = await liveChrome.invokeTabOperation({
        grantId: shotGrant.result.grantId,
        caller,
        op: { op: "screenshot" },
      });
      const capture = send.mock.calls.find(([method]) => method === "Page.captureScreenshot");
      send.mockRestore();
      expect(capture?.[3]).toBeGreaterThan(0);
      expect(capture?.[3]).toBeLessThanOrEqual(500);
      expect(timedOut).toMatchObject({
        ok: false,
        error: {
          code: "CDP_TIMEOUT",
          retryable: false,
          message: expect.stringContaining("chrome_snapshot"),
        },
      });
      expect(stalledCaptures).toBe(1);
      lateScreenshot?.();
      const snapshot = await liveChrome.invokeTabOperation({
        grantId: shotGrant.result.grantId,
        caller,
        op: { op: "snapshot" },
      });
      expect(snapshot).toMatchObject({ ok: true, result: { ariaSnapshot: "Orders" } });

      // A redirect during capture still discards pixels and returns a query-free redirect.
      mode = "redirect_during_screenshot";
      const shotRedir = await liveChrome.invokeTabOperation({
        grantId: shotGrant.result.grantId,
        caller,
        op: { op: "screenshot" },
      });
      expect(shotRedir.ok).toBe(false);
      if (!shotRedir.ok) {
        expect(shotRedir.error.code).toBe("ORIGIN_CHANGED");
        expect(shotRedir.error.redirect?.toOrigin).toBe("https://accounts.google.com");
        expect(shotRedir.error.redirect?.toDisplayUrl).toBe("https://accounts.google.com/signin");
      }
    } finally {
      await liveChrome.closeAll();
      await overlay.dispose();
      for (const s of sockets) s.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
