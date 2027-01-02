import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

import type * as Electron from "electron";
import { expect, it, vi } from "vitest";

import { CdpClient } from "./CdpClient.ts";
import { ChromeSignIn } from "./ChromeSignIn.ts";
import { discoverChromiumDebugEndpoints } from "./chromeDiscovery.ts";
import { findChromeForTestingBinary } from "./chromeForTesting.testing.ts";

const CHROME_BIN = findChromeForTestingBinary();

// Edge on Windows CI has its own suite (`DesktopLiveChrome.e2e.test.ts`); what
// is checked here is Chrome's answer, which does not differ by platform.
it.skipIf(process.platform === "win32" || CHROME_BIN === null)(
  "takes one site's cookies out of a real Chrome it never attaches to",
  async () => {
    const server = http.createServer((request, response) => {
      const host = request.headers.host?.split(":")[0] ?? "";
      response.setHeader("content-type", "text/html");
      response.setHeader("set-cookie", [
        `session=${host}; Path=/; HttpOnly; SameSite=Lax`,
        `wide=1; Domain=${host.split(".").slice(-2).join(".")}; Path=/; Max-Age=3600`,
      ]);
      response.end("<title>ok</title>");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    // macOS caps the length of the socket path Chrome puts in its profile.
    const profile = fs.mkdtempSync(
      path.join(process.platform === "darwin" ? "/tmp" : os.tmpdir(), "tl-sign-in-"),
    );
    const chrome = spawn(
      CHROME_BIN ?? "",
      [
        "--headless=new",
        "--no-sandbox",
        "--no-first-run",
        "--use-mock-keychain",
        "--remote-debugging-port=0",
        `--user-data-dir=${profile}`,
        "--host-resolver-rules=MAP *.test 127.0.0.1",
        `http://elsewhere.test:${port}/`,
      ],
      { stdio: "ignore" },
    );
    const written: Electron.CookiesSetDetails[] = [];
    const signIn = new ChromeSignIn({
      findTab: () => ({
        history: () => ({ urls: [`http://app.example.test:${port}/login`], activeIndex: 0 }),
        cookies: {
          set: async (cookie) => void written.push(cookie),
          flushStore: async () => {},
        },
        onClosed: () => () => {},
      }),
      findBrowsers: () =>
        discoverChromiumDebugEndpoints({
          candidates: [{ id: "chrome", label: "Google Chrome", userDataDir: profile }],
        }),
      connect: (browser, signal) => CdpClient.connect(browser.wsUrl, { signal }),
      threadlinesOrigins: async () => new Set(),
    });
    try {
      await vi.waitFor(
        async () => expect(await signIn.start(1)).toMatchObject({ status: "waiting" }),
        { timeout: 30_000, interval: 250 },
      );
      const result = await vi.waitFor(
        async () => {
          const next = await signIn.finish(1);
          expect(next.status).toBe("copied");
          return next;
        },
        { timeout: 15_000, interval: 250 },
      );
      expect(result).toMatchObject({
        site: "example.test",
        url: `http://app.example.test:${port}/login`,
        skipped: 0,
      });
      expect(
        written.map(({ name, value, domain, httpOnly }) => ({ name, value, domain, httpOnly })),
      ).toEqual(
        expect.arrayContaining([
          { name: "session", value: "app.example.test", domain: undefined, httpOnly: true },
          { name: "wide", value: "1", domain: "example.test", httpOnly: false },
        ]),
      );
      expect(written).toHaveLength(2);
    } finally {
      signIn.end();
      const exited = once(chrome, "exit");
      chrome.kill();
      await exited;
      server.close();
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  },
);
