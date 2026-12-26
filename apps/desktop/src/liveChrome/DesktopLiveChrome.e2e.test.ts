import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { chromium } from "playwright-core";
import { describe, expect, it, vi } from "vitest";

import { DesktopControlRuntime } from "../computerUse/DesktopControlServer.ts";
import { COMPUTER_CONTROL_PANIC_ACCELERATOR } from "../computerUse/DesktopOverlayCoordinator.ts";
import { AGENT_SCREENSHOT_BUDGET_BYTES } from "../preview/screenshotFit.ts";
import { CdpClient } from "./CdpClient.ts";
import { parseDevToolsActivePort } from "./chromeDiscovery.ts";
import { buildExcludedThreadlinesOrigins } from "./urlSanitizer.ts";

function findChromeForTestingBinary(): string | null {
  const fromEnv = process.env.CHROME_FOR_TESTING_BIN?.trim();
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;

  const installed = chromium.executablePath();
  if (fs.existsSync(installed)) return installed;

  const cacheRoots = [
    ...(process.platform === "win32" && process.env.LOCALAPPDATA
      ? [path.join(process.env.LOCALAPPDATA, "ms-playwright")]
      : []),
    path.join(os.homedir(), "Library", "Caches", "ms-playwright"),
    path.join(os.homedir(), ".cache", "ms-playwright"),
  ];
  for (const root of cacheRoots) {
    if (!fs.existsSync(root)) continue;
    const dirs = fs
      .readdirSync(root)
      .filter((name) => name.startsWith("chromium-"))
      .toSorted()
      .toReversed();
    for (const dir of dirs) {
      const candidates = [
        path.join(root, dir, "chrome-win64", "chrome.exe"),
        path.join(root, dir, "chrome-win", "chrome.exe"),
        path.join(
          root,
          dir,
          "chrome-mac-arm64",
          "Google Chrome for Testing.app",
          "Contents",
          "MacOS",
          "Google Chrome for Testing",
        ),
        path.join(
          root,
          dir,
          "chrome-mac",
          "Google Chrome for Testing.app",
          "Contents",
          "MacOS",
          "Google Chrome for Testing",
        ),
        path.join(root, dir, "chrome-linux", "chrome"),
      ];
      for (const candidate of candidates) {
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  }
  return null;
}

const CHROME_BIN = findChromeForTestingBinary();
const browserId =
  path.basename(CHROME_BIN ?? "").toLowerCase() === "msedge.exe" ? "edge" : "chrome";
const browserLabel = browserId === "edge" ? "Microsoft Edge" : "Google Chrome";
// Windows runners have no interactive desktop. Keep background pages running
// and avoid startup prompts in these fresh, disposable profiles.
const windowsTestArgs =
  process.platform === "win32"
    ? [
        "--enable-automation",
        "--host-resolver-rules=MAP localhost 127.0.0.1",
        // Match Playwright's headless screenshot path for background tabs.
        "--enable-features=CDPScreenshotNewSurface",
        "--disable-features=PaintHolding",
        "--disable-backgrounding-occluded-windows",
        "--disable-renderer-backgrounding",
        "--disable-background-timer-throttling",
        "--disable-search-engine-choice-screen",
      ]
    : [];
// Keep macOS SingletonSocket paths short and use the user's temp directory on Windows.
const profileRoot = process.platform === "darwin" ? "/tmp" : os.tmpdir();
const startupPortTimeoutMs = process.platform === "win32" ? 45_000 : 15_000;

const testCaller = {
  desktopLaunchId: "launch_chrome_e2e",
  sessionKey: "session_chrome_e2e",
  sessionGeneration: 1,
  threadId: "thread_chrome_e2e",
  participantId: "part_gemini",
  agentId: "agent_gemini",
};

async function postJson(
  url: string,
  route: string,
  token: string,
  body: Record<string, unknown> = {},
): Promise<{ readonly status: number; readonly json: Record<string, unknown> }> {
  const res = await fetch(`${url}${route}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  return {
    status: res.status,
    json: (await res.json()) as Record<string, unknown>,
  };
}

async function waitForFile(filePath: string, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const content = fs.readFileSync(filePath, "utf8");
      if (content.trim().split(/\r?\n/u).length >= 2) {
        return content;
      }
    } catch (err) {
      // Edge on Windows briefly locks DevToolsActivePort while writing it.
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "EBUSY") throw err;
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

function findRefForLine(ariaSnapshot: string, snippet: string): string | null {
  for (const line of ariaSnapshot.split("\n")) {
    if (line.includes(snippet)) {
      const match = /\[ref=((?:f\d+)?e\d+)\]/u.exec(line);
      if (match?.[1]) return match[1];
    }
  }
  return null;
}

async function stopTestBrowser(child: ChildProcess | null, userDataDir: string): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  // Terminating only the browser process on Windows can leave child processes
  // holding files in the test profile. Ask this disposable browser to exit first.
  const waitForExit = async () => {
    const deadline = Date.now() + 5_000;
    while (child.exitCode === null && child.signalCode === null && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return child.exitCode !== null || child.signalCode !== null;
  };
  if (process.platform === "win32") {
    let client: CdpClient | undefined;
    try {
      const port = parseDevToolsActivePort(
        fs.readFileSync(path.join(userDataDir, "DevToolsActivePort"), "utf8"),
      );
      if (port.ok) {
        client = await CdpClient.connect(port.wsUrl, { connectTimeoutMs: 2_000 });
        await client.send("Browser.close", {}, undefined, 2_000);
      }
    } catch {
      // Startup may have failed, or Chrome closed the socket before replying.
    } finally {
      client?.close();
    }
    if (client && (await waitForExit())) return;
  }
  child.kill("SIGTERM");
  if (!(await waitForExit())) child.kill("SIGKILL");
}

describe(`DesktopLiveChrome live ${browserLabel} e2e`, () => {
  it.skipIf(CHROME_BIN === null)(
    "enforces DevToolsActivePort discovery, Threadlines origin exclusion, single-tab boundaries, iframe/occlusion blocks, SSO popup stripping, origin release, and disconnect OUTCOME_UNKNOWN",
    async () => {
      const userDataDir = fs.mkdtempSync(path.join(profileRoot, "tl-cft-"));

      let serverA: http.Server | null = null;
      let serverB: http.Server | null = null;
      let serverThreadlines: http.Server | null = null;
      let chromeProc: ChildProcess | null = null;
      let runtime: DesktopControlRuntime | null = null;

      let portA = 0;
      let portB = 0;
      let portThreadlines = 0;
      let cleanFormSubmitCount = 0;

      try {
        // Origin B (cross-origin third party / OOPIF / bank / OAuth IdP)
        serverB = http.createServer((req, res) => {
          const reqPath = (req.url ?? "/").split("?")[0];
          if (reqPath === "/oopif-secret") {
            res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
            res.end(`<!doctype html><html><body style="margin:0;background:#ffe4e6;">
              <button id="oopif-btn">OOPIF_SECRET_BUTTON</button>
              <script>console.error("OOPIF_CONSOLE_SECRET");</script>
            </body></html>`);
            return;
          }
          if (reqPath === "/oauth/authorize") {
            res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
            res.end(
              "<!doctype html><html><title>SSO Login</title><body><h1>SSO Sign In</h1></body></html>",
            );
            return;
          }
          if (reqPath === "/bank") {
            res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
            res.end(
              "<!doctype html><html><title>Personal Bank</title><body><h1>BANK_BALANCE_9999</h1></body></html>",
            );
            return;
          }
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(
            "<!doctype html><html><title>External Site</title><body><h1>Left Approved Origin</h1></body></html>",
          );
        });
        await new Promise<void>((resolve) => serverB!.listen(0, "127.0.0.1", () => resolve()));
        portB = (serverB.address() as { port: number }).port;

        // Excluded Threadlines app origin (must never appear in tab picker or allow attach)
        serverThreadlines = http.createServer((_req, res) => {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(
            "<!doctype html><html><title>Threadlines App</title><body><button>Allow Control</button></body></html>",
          );
        });
        await new Promise<void>((resolve) =>
          serverThreadlines!.listen(0, "127.0.0.1", () => resolve()),
        );
        portThreadlines = (serverThreadlines.address() as { port: number }).port;

        // Origin A (approved work app + same-origin child iframe + sandboxed iframe + clean form)
        serverA = http.createServer((req, res) => {
          const reqPath = (req.url ?? "/").split("?")[0];
          if (reqPath === "/sign-in") {
            res.writeHead(302, {
              "set-cookie": "work_session=FIXTURE_COOKIE; HttpOnly; SameSite=Lax; Path=/app",
              location: "/app?session=TOP_SECRET_SESSION",
            });
            res.end();
            return;
          }
          if (reqPath === "/app" && req.headers.cookie !== "work_session=FIXTURE_COOKIE") {
            res.writeHead(401);
            res.end("Sign in required");
            return;
          }
          if (reqPath === "/api/fail") {
            res.writeHead(500, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "boom" }));
            return;
          }
          if (reqPath === "/api/slow-submit") {
            cleanFormSubmitCount += 1;
            setTimeout(() => {
              if (!res.writableEnded) {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({ submitted: cleanFormSubmitCount }));
              }
            }, 5_000);
            return;
          }
          if (reqPath === "/sandboxed-frame") {
            res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
            res.end(`<!doctype html><html><body>
              <p>SANDBOXED_DOM_SECRET</p>
              <script>console.error("SANDBOXED_CONSOLE_SECRET");</script>
            </body></html>`);
            return;
          }
          if (reqPath === "/same-origin-child") {
            res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
            res.end(`<!doctype html><html><body style="margin:0;padding:8px;">
              <input id="child-input" aria-label="Child Note" value="old" />
              <button id="child-btn" onclick="location.hash='#child-tab'; document.getElementById('child-status').textContent='CHILD_CLICKED'">Child Action</button>
              <span id="child-status">idle</span>
            </body></html>`);
            return;
          }
          if (reqPath === "/offscreen-parent-child") {
            res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
            res.end(`<!doctype html><html><body style="margin:0;">
              <iframe src="http://127.0.0.1:${portB}/oopif-secret" style="width:180px;height:80px;border:0;"></iframe>
            </body></html>`);
            return;
          }
          if (reqPath === "/clean-form") {
            res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
            res.end(`<!doctype html><html><head><title>Clean Form</title></head><body style="font-family:sans-serif;padding:24px;">
              <h1>Release Checklist</h1>
              <iframe id="hidden-cross-origin" src="http://127.0.0.1:${portB}/oopif-secret" style="display:none;width:0;height:0;border:0;"></iframe>
              <iframe id="offscreen-same-origin-parent" src="/offscreen-parent-child" style="position:absolute;top:5000px;left:0;width:220px;height:120px;border:0;"></iframe>
              <div id="l-shaped-wrapper" style="width:520px;margin:12px 0;">
                <a id="l-shaped-link" href="#l-link-clicked" onclick="event.preventDefault(); document.getElementById('l-link-status').textContent='L_LINK_OPENED'" style="display:inline;text-decoration:none;">
                  <span style="display:inline-block;width:120px;height:36px;">short-top</span>
                  <h3 style="margin:0;width:480px;height:28px;">Wide Search Result Heading</h3>
                </a>
                <span id="l-link-status">unclicked</span>
              </div>
              <input id="summary" aria-label="Summary Input" value="initial draft" />
              <input id="other-draft" aria-label="Protected Draft" value="KEEP_THIS_DRAFT" />
              <input id="redirect-input" aria-label="Redirecting Input" onfocus="document.getElementById('other-draft').focus()" />
              <select id="priority" aria-label="Priority Select">
                <option value="low">Low</option>
                <option value="high">High</option>
              </select>
              <button id="add-sandbox-btn" onclick="const f=document.createElement('iframe');f.setAttribute('sandbox','allow-same-origin');f.src='/same-origin-child';document.body.appendChild(f);">Add Sandboxed Frame</button>
              <button id="submit-btn" onclick="window.__submitPending = fetch('/api/slow-submit').then(() => { document.getElementById('form-out').textContent = 'DONE'; })">Submit Slowly</button>
              <div id="form-out">ready</div>
            </body></html>`);
            return;
          }
          // Default /app fixture with OOPIF, sandboxed iframe, same-origin child iframe, occluded button & select, diagnostics, SSO popup, and Leave Site link.
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(`<!doctype html><html><head><title>Loading</title></head><body onload="document.title='Work Tracker'" style="font-family:sans-serif;margin:16px;">
            <h1>Work Tracker</h1>
            <div style="position:relative;width:240px;height:84px;">
              <button id="occluded-btn" style="position:absolute;left:0;top:0;width:200px;height:36px;">Occluded Action</button>
              <select id="occluded-select" aria-label="Occluded Select" style="position:absolute;left:0;top:40px;width:200px;height:36px;">
                <option value="a">Option A</option>
                <option value="b">Option B</option>
              </select>
              <iframe src="http://127.0.0.1:${portB}/oopif-secret" style="position:absolute;left:0;top:0;width:220px;height:82px;border:0;"></iframe>
            </div>
            <iframe sandbox="allow-scripts" src="/sandboxed-frame" width="220" height="40"></iframe>
            <iframe id="same-origin-frame" src="/same-origin-child" width="320" height="90" style="display:block;border:1px solid #ccc;margin:8px 0;"></iframe>
            <button id="diag-btn" onclick="console.error('APPROVED_PAGE_ERROR'); fetch('/api/fail?token=TOP_SECRET_QUERY&step=1');">Trigger Diagnostics</button>
            <button id="sso-btn" onclick="window.open('http://127.0.0.1:${portB}/oauth/authorize?code=OAUTH_CODE_123#id_token=JWT_LEAK', '_blank')">Sign In With SSO</button>
            <a id="leave-link" href="http://127.0.0.1:${portB}/left">Leave Site</a>
          </body></html>`);
        });
        await new Promise<void>((resolve) => serverA!.listen(0, "127.0.0.1", () => resolve()));
        portA = (serverA.address() as { port: number }).port;

        // Spawn the test browser with DevToolsActivePort written to userDataDir.
        let chromeStderr = "";
        chromeProc = spawn(
          CHROME_BIN!,
          [
            "--headless=new",
            ...windowsTestArgs,
            "--remote-debugging-port=0",
            `--user-data-dir=${userDataDir}`,
            "--no-first-run",
            ...(process.platform === "darwin" ? ["--use-mock-keychain"] : []),
            "--no-default-browser-check",
            "--disable-background-networking",
            "--disable-component-update",
            "--disable-sync",
            "--disable-popup-blocking",
            "--window-size=1024,768",
            "about:blank",
          ],
          {
            stdio: ["ignore", "pipe", "pipe"],
            env: { ...process.env, TMPDIR: profileRoot },
          },
        );
        chromeProc.stdout?.resume();
        chromeProc.stderr?.on("data", (chunk: Buffer) => {
          chromeStderr = (chromeStderr + chunk.toString("utf8")).slice(-2000);
        });

        let activePortRaw = "";
        try {
          activePortRaw = await waitForFile(
            path.join(userDataDir, "DevToolsActivePort"),
            startupPortTimeoutMs,
          );
        } catch (err) {
          throw new Error(
            `${err instanceof Error ? err.message : String(err)} (exitCode=${String(chromeProc.exitCode)}, stderr=${chromeStderr})`,
            { cause: err },
          );
        }

        // On Windows the startup tab can list the requested URL without loading it.
        // Open every fixture through CDP once Chrome is ready.
        const parsedPort = parseDevToolsActivePort(activePortRaw);
        expect(parsedPort.ok).toBe(true);
        const setupClient = await CdpClient.connect(parsedPort.ok ? parsedPort.wsUrl : "", {
          connectTimeoutMs: 15_000,
        });
        try {
          await setupClient.send("Target.createTarget", {
            url: `http://localhost:${portA}/sign-in`,
          });
          await setupClient.send("Target.createTarget", {
            url: `http://localhost:${portA}/clean-form`,
          });
          await setupClient.send("Target.createTarget", {
            url: `http://localhost:${portThreadlines}/settings`,
          });
          await setupClient.send("Target.createTarget", {
            url: `http://127.0.0.1:${portB}/bank`,
          });
          await setupClient.send("Target.createTarget", {
            url: `${browserId}://version`,
          });
        } finally {
          setupClient.close("TEST_SETUP_DONE");
        }

        const registerShortcut = vi.fn();
        const unregisterShortcut = vi.fn();

        runtime = new DesktopControlRuntime({
          initialFlags: { enableComputerUse: true, enableChromeControl: true },
          helperOptions: {
            binaryPath: "/nonexistent-helper-for-chrome-e2e",
            idleTimeoutMs: 500,
          },
          overlayHooks: {
            registerGlobalShortcut: registerShortcut,
            unregisterGlobalShortcut: unregisterShortcut,
          },
          liveChromeOptions: {
            excludedOrigins: buildExcludedThreadlinesOrigins({
              localServerPorts: [portThreadlines],
            }),
            browserCandidates: [{ id: browserId, label: browserLabel, userDataDir }],
            connectTimeoutMs: 15_000,
            browserIdleCloseMs: 10_000,
          },
        });
        const endpoint = await runtime.start();

        // 1. /v1/chrome/probe discovers ready browser from real DevToolsActivePort.
        const probeRes = await postJson(endpoint.url, "/v1/chrome/probe", endpoint.token);
        expect(probeRes.status).toBe(200);
        const browsers = (
          probeRes.json.result as { browsers: Array<{ id: string; status: string }> }
        ).browsers;
        expect(browsers[0]).toMatchObject({ id: browserId, status: "ready" });

        // Chrome advertises target URLs before the documents commit. Wait for
        // the fixture titles so an initial blank frame cannot race approval.
        let tabs: Array<{
          readonly targetId: string;
          readonly title: string;
          readonly origin: string;
          readonly sanitizedUrl: string;
        }> = [];
        await vi.waitFor(
          async () => {
            const tabsRes = await postJson(endpoint.url, "/v1/chrome/tabs", endpoint.token);
            expect(tabsRes.json.ok, JSON.stringify(tabsRes.json.error)).toBe(true);
            tabs = (tabsRes.json.result as { tabs: typeof tabs }).tabs;
            expect(
              tabs.some((t) => t.sanitizedUrl.endsWith("/app") && t.title === "Work Tracker"),
            ).toBe(true);
            expect(tabs.some((t) => t.sanitizedUrl.endsWith("/clean-form"))).toBe(true);
          },
          { timeout: 20_000, interval: 200 },
        );

        // 2. Tab picker excludes browser settings and the Threadlines origin, and strips query strings.
        expect(tabs.some((t) => /^(chrome|edge):/.test(t.sanitizedUrl))).toBe(false);
        expect(tabs.some((t) => t.origin === `http://localhost:${portThreadlines}`)).toBe(false);
        const workTab = tabs.find((t) => t.sanitizedUrl === `http://localhost:${portA}/app`);
        const cleanTab = tabs.find(
          (t) => t.sanitizedUrl === `http://localhost:${portA}/clean-form`,
        );
        expect(workTab?.title).toBe("Work Tracker");
        expect(cleanTab).toBeDefined();
        expect(workTab!.sanitizedUrl).not.toContain("TOP_SECRET_SESSION");

        // Chrome returns targets in no guaranteed order. Only the selected page
        // should be shared, even when the window also contains a Threadlines tab.
        const browserClient = runtime.liveChrome["clientsByBrowser"].get(browserId)!;
        await browserClient.send("Target.activateTarget", { targetId: cleanTab!.targetId });
        const syncMode = (chromeApprovalMode: string) =>
          postJson(endpoint.url, "/v1/settings/sync", endpoint.token, {
            enableComputerUse: true,
            enableChromeControl: true,
            chromeApprovalMode,
          });
        await syncMode("always");
        await vi.waitFor(
          async () => {
            const selected = await postJson(endpoint.url, "/v1/chrome/tabs", endpoint.token, {
              browserId,
              automatic: true,
            });
            expect(selected.json).toMatchObject({
              ok: true,
              result: { tabs: [{ targetId: cleanTab!.targetId }] },
            });
          },
          { timeout: 5000, interval: 250 },
        );
        await syncMode("ask");

        // 3. Direct attach attempt to the excluded Threadlines tab fails closed with TARGET_BLOCKED.
        const allTargetsResp = await runtime.liveChrome["clientsByBrowser"]
          .get(browserId)!
          .send<{ readonly targetInfos: Array<{ targetId: string; url: string; type: string }> }>(
            "Target.getTargets",
          );
        const threadlinesTarget = allTargetsResp.targetInfos.find(
          (t) => t.type === "page" && t.url.includes(`localhost:${portThreadlines}`),
        );
        expect(threadlinesTarget).toBeDefined();
        const blockedAttach = await postJson(endpoint.url, "/v1/chrome/attach", endpoint.token, {
          browserId,
          targetId: threadlinesTarget!.targetId,
          expectedOrigin: `http://localhost:${portThreadlines}`,
          caller: testCaller,
          agentLabel: "Gemini",
        });
        expect(blockedAttach.json.ok).toBe(false);
        expect((blockedAttach.json.error as { code: string }).code).toBe("TARGET_BLOCKED");

        // Attach with mismatched expectedOrigin is rejected with ORIGIN_CHANGED.
        const originMismatchAttach = await postJson(
          endpoint.url,
          "/v1/chrome/attach",
          endpoint.token,
          {
            browserId,
            targetId: workTab!.targetId,
            expectedOrigin: `http://127.0.0.1:${portB}`,
            caller: testCaller,
            agentLabel: "Gemini",
          },
        );
        expect(originMismatchAttach.json.ok).toBe(false);
        expect((originMismatchAttach.json.error as { code: string }).code).toBe("ORIGIN_CHANGED");

        // 4. Attach to the Work Tracker tab activates the panic shortcut (Chrome-only session!).
        const attachWork = await postJson(endpoint.url, "/v1/chrome/attach", endpoint.token, {
          browserId,
          targetId: workTab!.targetId,
          expectedOrigin: workTab!.origin,
          caller: testCaller,
          agentLabel: "Gemini",
        });
        expect(attachWork.json.ok, JSON.stringify(attachWork.json.error)).toBe(true);
        const workGrant = attachWork.json.result as { readonly grantId: string };
        expect(registerShortcut).toHaveBeenCalledWith(
          COMPUTER_CONTROL_PANIC_ACCELERATOR,
          expect.any(Function),
        );

        // 5. Snapshot reads Work Tracker + same-origin child iframe, skips OOPIF + sandboxed iframe,
        //    and excludes OOPIF/sandboxed DOM & console errors.
        const snap1 = await postJson(endpoint.url, "/v1/chrome/op", endpoint.token, {
          grantId: workGrant.grantId,
          caller: testCaller,
          op: { op: "snapshot" },
        });
        expect(snap1.json.ok, JSON.stringify(snap1.json.error)).toBe(true);
        const snap1Res = snap1.json.result as {
          readonly documentGeneration: number;
          readonly ariaSnapshot: string;
          readonly skippedCrossOriginFrames: number;
          readonly consoleErrors: string[];
          readonly failedRequests: Array<{ url: string; detail: string }>;
        };
        expect(snap1Res.ariaSnapshot).toContain("Work Tracker");
        expect(JSON.stringify(snap1Res)).not.toContain("FIXTURE_COOKIE");
        expect(snap1Res.ariaSnapshot).toContain("Child Action");
        expect(snap1Res.ariaSnapshot).not.toContain("OOPIF_SECRET_BUTTON");
        expect(snap1Res.ariaSnapshot).not.toContain("SANDBOXED_DOM_SECRET");
        expect(snap1Res.ariaSnapshot).not.toContain("BANK_BALANCE_9999");
        expect(snap1Res.skippedCrossOriginFrames).toBeGreaterThanOrEqual(2);
        expect(snap1Res.consoleErrors.join(" ")).not.toContain("SANDBOXED_CONSOLE_SECRET");
        expect(snap1Res.consoleErrors.join(" ")).not.toContain("OOPIF_CONSOLE_SECRET");

        // 6. Trigger approved-page diagnostics and confirm query stripping + console capture.
        const diagRef = findRefForLine(snap1Res.ariaSnapshot, "Trigger Diagnostics");
        expect(diagRef).not.toBeNull();
        const clickDiag = await postJson(endpoint.url, "/v1/chrome/op", endpoint.token, {
          grantId: workGrant.grantId,
          caller: testCaller,
          op: { op: "click", ref: diagRef!, expectedGeneration: snap1Res.documentGeneration },
        });
        expect(clickDiag.json.ok, JSON.stringify(clickDiag.json.error)).toBe(true);
        const diagPayload = await vi.waitFor(
          async () => {
            const snapshot = await postJson(endpoint.url, "/v1/chrome/op", endpoint.token, {
              grantId: workGrant.grantId,
              caller: testCaller,
              op: { op: "snapshot" },
            });
            expect(snapshot.json.ok, JSON.stringify(snapshot.json.error)).toBe(true);
            const result = snapshot.json.result as typeof snap1Res;
            expect(result.failedRequests).toContainEqual({
              url: `http://localhost:${portA}/api/fail`,
              detail: "HTTP 500",
            });
            expect(result.consoleErrors.some((line) => line.includes("APPROVED_PAGE_ERROR"))).toBe(
              true,
            );
            return result;
          },
          { timeout: 5_000 },
        );
        expect(
          diagPayload.consoleErrors.some((line) => line.includes("SANDBOXED_CONSOLE_SECRET")),
        ).toBe(false);
        expect(JSON.stringify(diagPayload.failedRequests)).not.toContain("TOP_SECRET_QUERY");

        // 7. Same-origin child iframe click + type works cleanly.
        const childInputRef = findRefForLine(diagPayload.ariaSnapshot, "Child Note");
        const childBtnRef = findRefForLine(diagPayload.ariaSnapshot, "Child Action");
        expect(childInputRef).toMatch(/^f\d+e\d+$/u);
        expect(childBtnRef).toMatch(/^f\d+e\d+$/u);

        const typeChild = await postJson(endpoint.url, "/v1/chrome/op", endpoint.token, {
          grantId: workGrant.grantId,
          caller: testCaller,
          op: {
            op: "type",
            ref: childInputRef!,
            text: "updated note",
            clear: true,
            expectedGeneration: diagPayload.documentGeneration,
          },
        });
        expect(typeChild.json.ok, JSON.stringify(typeChild.json.error)).toBe(true);

        const clickChild = await postJson(endpoint.url, "/v1/chrome/op", endpoint.token, {
          grantId: workGrant.grantId,
          caller: testCaller,
          op: {
            op: "click",
            ref: childBtnRef!,
            expectedGeneration: diagPayload.documentGeneration,
          },
        });
        expect(clickChild.json.ok, JSON.stringify(clickChild.json.error)).toBe(true);
        const snapChildDone = await postJson(endpoint.url, "/v1/chrome/op", endpoint.token, {
          grantId: workGrant.grantId,
          caller: testCaller,
          op: { op: "snapshot" },
        });
        const snapChildPayload = snapChildDone.json.result as typeof snap1Res & {
          readonly url: string;
        };
        const snapChildText = snapChildPayload.ariaSnapshot;
        expect(snapChildText).toContain("CHILD_CLICKED");
        expect(snapChildText).toContain("updated note");
        // Child iframe hash change (#child-tab) must NOT overwrite top-level URL or bump documentGeneration.
        expect(snapChildPayload.url).toBe(`http://localhost:${portA}/app`);
        expect(snapChildPayload.documentGeneration).toBe(diagPayload.documentGeneration);

        // 8. Clicking occluded button OR selecting occluded <select> covered by OOPIF fails with TARGET_OCCLUDED; screenshot blocked.
        const occludedRef = findRefForLine(snapChildText, "Occluded Action");
        const occludedSelectRef = findRefForLine(snapChildText, "Occluded Select");
        expect(occludedRef).not.toBeNull();
        expect(occludedSelectRef).not.toBeNull();
        const occludedClick = await postJson(endpoint.url, "/v1/chrome/op", endpoint.token, {
          grantId: workGrant.grantId,
          caller: testCaller,
          op: {
            op: "click",
            ref: occludedRef!,
            expectedGeneration: diagPayload.documentGeneration,
          },
        });
        expect(occludedClick.json.ok).toBe(false);
        expect((occludedClick.json.error as { code: string }).code).toBe("TARGET_OCCLUDED");

        const occludedSelect = await postJson(endpoint.url, "/v1/chrome/op", endpoint.token, {
          grantId: workGrant.grantId,
          caller: testCaller,
          op: {
            op: "select",
            ref: occludedSelectRef!,
            values: ["b"],
            expectedGeneration: diagPayload.documentGeneration,
          },
        });
        expect(occludedSelect.json.ok).toBe(false);
        expect((occludedSelect.json.error as { code: string }).code).toBe("TARGET_OCCLUDED");

        const blockedShot = await postJson(endpoint.url, "/v1/chrome/op", endpoint.token, {
          grantId: workGrant.grantId,
          caller: testCaller,
          op: { op: "screenshot" },
        });
        expect(blockedShot.json.ok).toBe(false);
        expect((blockedShot.json.error as { code: string }).code).toBe(
          "CROSS_ORIGIN_IFRAME_VISIBLE",
        );

        const forbiddenOverride = await postJson(endpoint.url, "/v1/chrome/op", endpoint.token, {
          grantId: workGrant.grantId,
          caller: testCaller,
          op: { op: "screenshot", allowCrossOriginFrames: true },
        });
        expect(forbiddenOverride.json.ok).toBe(false);
        expect((forbiddenOverride.json.error as { code: string }).code).toBe("OP_NOT_ALLOWED");

        // 9. Triggering an SSO popup pauses grant with origin-only metadata (no OAuth code/fragment).
        const ssoRef = findRefForLine(snapChildText, "Sign In With SSO");
        expect(ssoRef).not.toBeNull();
        const clickSso = await postJson(endpoint.url, "/v1/chrome/op", endpoint.token, {
          grantId: workGrant.grantId,
          caller: testCaller,
          op: { op: "click", ref: ssoRef!, expectedGeneration: diagPayload.documentGeneration },
        });
        if (!clickSso.json.ok) {
          throw new Error(`clickSso failed: ${JSON.stringify(clickSso.json)}`);
        }
        expect(clickSso.json.ok, JSON.stringify(clickSso.json.error)).toBe(true);
        await vi.waitFor(
          () => expect(runtime?.registry.getGrant(workGrant.grantId)?.status).toBe("paused"),
          { timeout: 5_000 },
        );

        const pausedStatus = await postJson(endpoint.url, "/v1/chrome/op", endpoint.token, {
          grantId: workGrant.grantId,
          caller: testCaller,
          op: { op: "status" },
        });
        expect(pausedStatus.json.ok, JSON.stringify(pausedStatus.json.error)).toBe(true);
        const statusObj = pausedStatus.json.result as {
          readonly status: string;
          readonly pausedReason?: string;
          readonly pausedPopupOrigin?: string;
        };
        expect(statusObj.status).toBe("paused");
        expect(statusObj.pausedReason).toBe("SSO_POPUP_OPENED");
        expect(statusObj.pausedPopupOrigin).toBe(`http://127.0.0.1:${portB}`);
        expect(JSON.stringify(statusObj)).not.toContain("OAUTH_CODE_123");
        expect(JSON.stringify(statusObj)).not.toContain("JWT_LEAK");

        // Mutations fail with GRANT_PAUSED until user resumes.
        const whilePaused = await postJson(endpoint.url, "/v1/chrome/op", endpoint.token, {
          grantId: workGrant.grantId,
          caller: testCaller,
          op: { op: "scroll", deltaY: 10 },
        });
        expect(whilePaused.json.ok).toBe(false);
        expect((whilePaused.json.error as { code: string }).code).toBe("GRANT_PAUSED");

        // Resume grant via /v1/grants/pause.
        const resumed = await postJson(endpoint.url, "/v1/grants/pause", endpoint.token, {
          grantId: workGrant.grantId,
          paused: false,
        });
        expect(resumed.json.ok, JSON.stringify(resumed.json.error)).toBe(true);
        const activeStatus = await postJson(endpoint.url, "/v1/chrome/op", endpoint.token, {
          grantId: workGrant.grantId,
          caller: testCaller,
          op: { op: "status" },
        });
        expect((activeStatus.json.result as { status: string; pausedReason?: string }).status).toBe(
          "active",
        );
        expect(
          (activeStatus.json.result as { pausedReason?: string }).pausedReason,
        ).toBeUndefined();

        // 10. Navigating cross-origin revokes grant locally (ORIGIN_CHANGED) without closing the tab.
        const leaveRef = findRefForLine(snapChildText, "Leave Site");
        expect(leaveRef).not.toBeNull();
        const leave = await postJson(endpoint.url, "/v1/chrome/op", endpoint.token, {
          grantId: workGrant.grantId,
          caller: testCaller,
          op: { op: "click", ref: leaveRef!, expectedGeneration: diagPayload.documentGeneration },
        });
        if (!leave.json.ok) {
          expect(leave.json.error).toMatchObject({ code: "ORIGIN_CHANGED" });
        }

        // The click can return before Edge commits the navigation. Start the
        // revocation deadline when the new document is in the original tab.
        const expectExternalTab = async () => {
          const listed = await postJson(endpoint.url, "/v1/chrome/tabs", endpoint.token);
          expect(listed.json.ok, JSON.stringify(listed.json.error)).toBe(true);
          const { tabs: current } = listed.json.result as { tabs: typeof tabs };
          expect(current.find((tab) => tab.targetId === workTab!.targetId)).toMatchObject({
            sanitizedUrl: `http://127.0.0.1:${portB}/left`,
            title: "External Site",
          });
        };
        await vi.waitFor(expectExternalTab, { timeout: 5_000 });
        await vi.waitFor(
          () =>
            expect(runtime?.registry.getGrant(workGrant.grantId)).toMatchObject({
              status: "revoked",
              revokedReason: "ORIGIN_CHANGED",
            }),
          { timeout: 2_000 },
        );
        // Revocation must leave the tab open.
        await expectExternalTab();

        // 11. Clean tab (with hidden 0x0 cross-origin iframe): screenshot still succeeds, in-tab border paints and clears on thread-idle, clear+type, focus-redirect guard, select, sandboxed allow-same-origin screenshot block, stale generation, and deterministic mid-op disconnect.
        const attachClean = await postJson(endpoint.url, "/v1/chrome/attach", endpoint.token, {
          browserId,
          targetId: cleanTab!.targetId,
          expectedOrigin: cleanTab!.origin,
          caller: testCaller,
          agentLabel: "Gemini",
        });
        expect(attachClean.json.ok, JSON.stringify(attachClean.json.error)).toBe(true);
        const cleanGrant = attachClean.json.result as { readonly grantId: string };

        // In-tab border + Chrome tab-strip title indicator (`● `) are painted on attach
        // and cleared cleanly on /v1/overlay/thread-idle while keeping the grant active.
        const cleanSession = runtime.liveChrome["sessionsByGrantId"].get(cleanGrant.grantId)!;
        const cleanClient = runtime.liveChrome["clientsByBrowser"].get(browserId)!;
        const borderOnAttach = (await cleanClient.send(
          "Runtime.evaluate",
          {
            expression: `({ border: Boolean(document.getElementById("__threadlines_live_chrome_border")), title: document.title })`,
            returnByValue: true,
          },
          cleanSession.sessionId,
        )) as { result?: { value?: { border?: boolean; title?: string } } };
        expect(borderOnAttach.result?.value?.border).toBe(true);
        expect(borderOnAttach.result?.value?.title?.startsWith("● ")).toBe(true);

        const idleOverlayRes = await postJson(
          endpoint.url,
          "/v1/overlay/thread-idle",
          endpoint.token,
          { threadId: testCaller.threadId },
        );
        expect(idleOverlayRes.json.ok, JSON.stringify(idleOverlayRes.json.error)).toBe(true);
        const borderAfterIdle = (await cleanClient.send(
          "Runtime.evaluate",
          {
            expression: `({ border: Boolean(document.getElementById("__threadlines_live_chrome_border")), title: document.title })`,
            returnByValue: true,
          },
          cleanSession.sessionId,
        )) as { result?: { value?: { border?: boolean; title?: string } } };
        expect(borderAfterIdle.result?.value?.border).toBe(false);
        expect(borderAfterIdle.result?.value?.title?.startsWith("● ")).toBe(false);
        expect(runtime.registry.getGrant(cleanGrant.grantId)?.status).toBe("active");

        // Reloading the tab while the thread is idle must NOT resurrect the border or `● ` dot.
        // The screenshot checks every embedded frame, including the hidden
        // cross-origin frames. Wait for the new document and its children.
        const loaded = vi.fn();
        const unsubscribe = cleanClient.onEvent((event) => {
          if (
            event.sessionId === cleanSession.sessionId &&
            event.method === "Page.loadEventFired"
          ) {
            loaded();
          }
        });
        try {
          await cleanClient.send("Page.reload", undefined, cleanSession.sessionId);
          await vi.waitFor(() => expect(loaded).toHaveBeenCalled(), { timeout: 10_000 });
        } finally {
          unsubscribe();
        }
        const borderAfterIdleReload = (await cleanClient.send(
          "Runtime.evaluate",
          {
            expression: `({ border: Boolean(document.getElementById("__threadlines_live_chrome_border")), title: document.title })`,
            returnByValue: true,
          },
          cleanSession.sessionId,
        )) as { result?: { value?: { border?: boolean; title?: string } } };
        expect(borderAfterIdleReload.result?.value?.border).toBe(false);
        expect(borderAfterIdleReload.result?.value?.title?.startsWith("● ")).toBe(false);

        const shotRes = await postJson(endpoint.url, "/v1/chrome/op", endpoint.token, {
          grantId: cleanGrant.grantId,
          caller: testCaller,
          op: { op: "screenshot" },
        });
        expect(shotRes.json.ok, JSON.stringify(shotRes.json.error)).toBe(true);
        const shotData = shotRes.json.result as {
          readonly mimeType: string;
          readonly base64: string;
          readonly width: number;
          readonly height: number;
          readonly logicalWidth: number;
          readonly logicalHeight: number;
          readonly scale: number;
        };
        expect(["image/png", "image/jpeg"]).toContain(shotData.mimeType);
        expect(Buffer.byteLength(shotData.base64, "base64")).toBeLessThanOrEqual(
          AGENT_SCREENSHOT_BUDGET_BYTES,
        );
        expect(shotData.width).toBeGreaterThan(0);
        expect(shotData.height).toBeGreaterThan(0);
        expect(shotData.scale).toBeGreaterThan(0);

        const cleanSnap = await postJson(endpoint.url, "/v1/chrome/op", endpoint.token, {
          grantId: cleanGrant.grantId,
          caller: testCaller,
          op: { op: "snapshot" },
        });
        const cleanSnapRes = cleanSnap.json.result as typeof snap1Res;
        const summaryRef = findRefForLine(cleanSnapRes.ariaSnapshot, "Summary Input");
        const priorityRef = findRefForLine(cleanSnapRes.ariaSnapshot, "Priority Select");
        const submitRef = findRefForLine(cleanSnapRes.ariaSnapshot, "Submit Slowly");
        const lLinkRef = findRefForLine(
          cleanSnapRes.ariaSnapshot,
          "short-top Wide Search Result Heading",
        );
        expect(summaryRef).not.toBeNull();
        expect(priorityRef).not.toBeNull();
        expect(submitRef).not.toBeNull();
        expect(lLinkRef).not.toBeNull();

        // Clicking an L-shaped inline link (Google Search result pattern where the outer bbox
        // center lands on the parent div in blank space) must hit the actual link text/heading.
        const clickLLink = await postJson(endpoint.url, "/v1/chrome/op", endpoint.token, {
          grantId: cleanGrant.grantId,
          caller: testCaller,
          op: {
            op: "click",
            ref: lLinkRef!,
            expectedGeneration: cleanSnapRes.documentGeneration,
          },
        });
        expect(clickLLink.json.ok, JSON.stringify(clickLLink.json.error)).toBe(true);
        const lLinkStatus = (await cleanClient.send(
          "Runtime.evaluate",
          {
            expression: `document.getElementById("l-link-status")?.textContent`,
            returnByValue: true,
          },
          cleanSession.sessionId,
        )) as { result?: { value?: unknown } };
        expect(lLinkStatus.result?.value).toBe("L_LINK_OPENED");

        // Stale documentGeneration rejected before dispatch.
        const staleRes = await postJson(endpoint.url, "/v1/chrome/op", endpoint.token, {
          grantId: cleanGrant.grantId,
          caller: testCaller,
          op: { op: "click", ref: submitRef!, expectedGeneration: 999 },
        });
        expect(staleRes.json.ok).toBe(false);
        expect((staleRes.json.error as { code: string }).code).toBe("STALE_DOCUMENT_REF");

        // Clear + type + select succeed in background tab.
        const typedSummary = await postJson(endpoint.url, "/v1/chrome/op", endpoint.token, {
          grantId: cleanGrant.grantId,
          caller: testCaller,
          op: {
            op: "type",
            ref: summaryRef!,
            text: "Ship Phase 2",
            clear: true,
            expectedGeneration: cleanSnapRes.documentGeneration,
          },
        });
        expect(typedSummary.json.ok, JSON.stringify(typedSummary.json.error)).toBe(true);

        const readSummary = () =>
          cleanClient.send(
            "Runtime.evaluate",
            { expression: 'document.getElementById("summary").value', returnByValue: true },
            cleanSession.sessionId,
          );
        expect(await readSummary()).toMatchObject({ result: { value: "Ship Phase 2" } });

        const press = async (key: string, modifiers: string[]) => {
          const response = await postJson(endpoint.url, "/v1/chrome/op", endpoint.token, {
            grantId: cleanGrant.grantId,
            caller: testCaller,
            op: {
              op: "press",
              key,
              modifiers,
              expectedGeneration: cleanSnapRes.documentGeneration,
            },
          });
          expect(response.json.ok).toBe(true);
        };
        await press("a", [process.platform === "darwin" ? "Meta" : "Control"]);
        await press("s", ["Shift"]);
        if (process.platform === "darwin") {
          await press("z", ["Meta"]);
          expect(await readSummary()).toMatchObject({ result: { value: "Ship Phase 2" } });
          await press("z", ["Meta", "Shift"]);
          expect(await readSummary()).toMatchObject({ result: { value: "S" } });
        }

        await press("1", ["Shift"]);
        expect(await readSummary()).toMatchObject({ result: { value: "S!" } });

        const selectedPriority = await postJson(endpoint.url, "/v1/chrome/op", endpoint.token, {
          grantId: cleanGrant.grantId,
          caller: testCaller,
          op: {
            op: "select",
            ref: priorityRef!,
            values: ["high"],
            expectedGeneration: cleanSnapRes.documentGeneration,
          },
        });
        expect(selectedPriority.json.ok, JSON.stringify(selectedPriority.json.error)).toBe(true);

        const verifyClean = await postJson(endpoint.url, "/v1/chrome/op", endpoint.token, {
          grantId: cleanGrant.grantId,
          caller: testCaller,
          op: { op: "snapshot" },
        });
        const verifyCleanText = (verifyClean.json.result as typeof snap1Res).ariaSnapshot;
        expect(verifyCleanText).toContain("S!");

        // Typing into a focus-redirecting field with clear:true must fail with TARGET_NOT_FOCUSED and preserve Protected Draft.
        const redirectRef = findRefForLine(verifyCleanText, "Redirecting Input");
        expect(redirectRef).not.toBeNull();
        const redirectedType = await postJson(endpoint.url, "/v1/chrome/op", endpoint.token, {
          grantId: cleanGrant.grantId,
          caller: testCaller,
          op: {
            op: "type",
            ref: redirectRef!,
            text: "SHOULD_NOT_OVERWRITE",
            clear: true,
            expectedGeneration: cleanSnapRes.documentGeneration,
          },
        });
        expect(redirectedType.json.ok).toBe(false);
        expect((redirectedType.json.error as { code: string }).code).toBe("TARGET_NOT_FOCUSED");
        const afterRedirectSnap = await postJson(endpoint.url, "/v1/chrome/op", endpoint.token, {
          grantId: cleanGrant.grantId,
          caller: testCaller,
          op: { op: "snapshot" },
        });
        const afterRedirectText = (afterRedirectSnap.json.result as typeof snap1Res).ariaSnapshot;
        expect(afterRedirectText).toContain("KEEP_THIS_DRAFT");
        expect(afterRedirectText).not.toContain("SHOULD_NOT_OVERWRITE");

        // Visible 1px-tall cross-origin iframe must block screenshot (never treated as invisible).
        await cleanClient.send(
          "Runtime.evaluate",
          {
            expression: `(() => {
              const f = document.createElement("iframe");
              f.id = "one-px-cross-origin";
              f.src = ${JSON.stringify(`http://127.0.0.1:${portB}/oopif-secret`)};
              f.style.cssText = "position:fixed;left:0;top:0;width:200px;height:1px;border:0;";
              document.body.appendChild(f);
            })()`,
          },
          cleanSession.sessionId,
        );
        await new Promise((r) => setTimeout(r, 150));
        const onePxShot = await postJson(endpoint.url, "/v1/chrome/op", endpoint.token, {
          grantId: cleanGrant.grantId,
          caller: testCaller,
          op: { op: "screenshot" },
        });
        expect(onePxShot.json.ok).toBe(false);
        expect((onePxShot.json.error as { code: string }).code).toBe("CROSS_ORIGIN_IFRAME_VISIBLE");
        await cleanClient.send(
          "Runtime.evaluate",
          { expression: `document.getElementById("one-px-cross-origin")?.remove()` },
          cleanSession.sessionId,
        );

        // Visible cross-origin iframe inside a CLOSED shadow root must still block screenshot
        // even when a hidden ordinary-DOM cross-origin iframe also exists on the page.
        await cleanClient.send(
          "Runtime.evaluate",
          {
            expression: `(() => {
              const host = document.createElement("div");
              host.id = "closed-shadow-host";
              const sr = host.attachShadow({ mode: "closed" });
              const f = document.createElement("iframe");
              f.src = ${JSON.stringify(`http://127.0.0.1:${portB}/oopif-secret`)};
              f.style.cssText = "position:fixed;left:10px;top:10px;width:120px;height:60px;border:0;";
              sr.appendChild(f);
              document.body.appendChild(host);
            })()`,
          },
          cleanSession.sessionId,
        );
        await new Promise((r) => setTimeout(r, 150));
        const closedShadowShot = await postJson(endpoint.url, "/v1/chrome/op", endpoint.token, {
          grantId: cleanGrant.grantId,
          caller: testCaller,
          op: { op: "screenshot" },
        });
        expect(closedShadowShot.json.ok).toBe(false);
        expect((closedShadowShot.json.error as { code: string }).code).toBe(
          "CROSS_ORIGIN_IFRAME_VISIBLE",
        );
        await cleanClient.send(
          "Runtime.evaluate",
          { expression: `document.getElementById("closed-shadow-host")?.remove()` },
          cleanSession.sessionId,
        );

        // Adding a same-origin `<iframe sandbox="allow-same-origin">` must also block screenshots.
        const addSandboxRef = findRefForLine(afterRedirectText, "Add Sandboxed Frame");
        expect(addSandboxRef).not.toBeNull();
        const addedSandbox = await postJson(endpoint.url, "/v1/chrome/op", endpoint.token, {
          grantId: cleanGrant.grantId,
          caller: testCaller,
          op: {
            op: "click",
            ref: addSandboxRef!,
            expectedGeneration: cleanSnapRes.documentGeneration,
          },
        });
        expect(addedSandbox.json.ok, JSON.stringify(addedSandbox.json.error)).toBe(true);
        await new Promise((r) => setTimeout(r, 150));
        const sandboxShot = await postJson(endpoint.url, "/v1/chrome/op", endpoint.token, {
          grantId: cleanGrant.grantId,
          caller: testCaller,
          op: { op: "screenshot" },
        });
        expect(sandboxShot.json.ok).toBe(false);
        expect((sandboxShot.json.error as { code: string }).code).toBe(
          "CROSS_ORIGIN_IFRAME_VISIBLE",
        );

        // 12. Synchronize abrupt Chrome disconnect strictly mid-flight (after mousePressed reached
        //     Chrome and right before mouseReleased) while a second mutation is queued -> first
        //     MUST settle as OUTCOME_UNKNOWN (inspectBeforeRetry: true), second MUST cancel (GRANT_REVOKED), zero replay.
        const cdpClient = runtime.liveChrome["clientsByBrowser"].get(browserId)!;
        const origSend = cdpClient.send.bind(cdpClient);
        let armedDisconnect = false;
        const releaseGate: { fn: (() => void) | null } = { fn: null };
        const midClickReached = new Promise<void>((resolve) => {
          cdpClient.send = (async (
            method: string,
            params?: Record<string, unknown>,
            sessionId?: string,
            timeoutMs?: number,
          ) => {
            if (
              !armedDisconnect &&
              method === "Input.dispatchMouseEvent" &&
              params?.type === "mouseReleased"
            ) {
              armedDisconnect = true;
              resolve();
              await new Promise<void>((r) => {
                releaseGate.fn = r;
              });
            }
            return origSend(method, params, sessionId, timeoutMs);
          }) as typeof cdpClient.send;
        });

        const inFlightMutation = postJson(endpoint.url, "/v1/chrome/op", endpoint.token, {
          grantId: cleanGrant.grantId,
          caller: testCaller,
          op: { op: "click", ref: submitRef!, expectedGeneration: cleanSnapRes.documentGeneration },
        });
        await midClickReached;
        const queuedMutation = postJson(endpoint.url, "/v1/chrome/op", endpoint.token, {
          grantId: cleanGrant.grantId,
          caller: testCaller,
          op: { op: "click", ref: submitRef!, expectedGeneration: cleanSnapRes.documentGeneration },
        });
        // Wait briefly so the second mutation enters the grant queue, then disconnect Chrome!
        await new Promise((r) => setTimeout(r, 25));
        // The panic shortcut stays active while the browser connection is warm.
        // Ignore earlier disconnects during discovery and check this one.
        unregisterShortcut.mockClear();
        cdpClient.close("SIMULATED_CHROME_CRASH");
        releaseGate.fn?.();

        const [firstOutcome, secondOutcome] = await Promise.all([inFlightMutation, queuedMutation]);
        expect(firstOutcome.json.ok).toBe(false);
        expect(secondOutcome.json.ok).toBe(false);
        const firstErr = firstOutcome.json.error as { code: string; inspectBeforeRetry?: boolean };
        const secondErr = secondOutcome.json.error as { code: string };
        expect(firstErr.code).toBe("OUTCOME_UNKNOWN");
        expect(firstErr.inspectBeforeRetry).toBe(true);
        expect(secondErr.code).toBe("GRANT_REVOKED");
        expect(unregisterShortcut).toHaveBeenCalledWith(COMPUTER_CONTROL_PANIC_ACCELERATOR);
        // Zero replay: server received at most 1 submit, never 2.
        expect(cleanFormSubmitCount).toBeLessThanOrEqual(1);
      } finally {
        if (runtime) await runtime.close();
        await stopTestBrowser(chromeProc, userDataDir);
        for (const srv of [serverA, serverB, serverThreadlines]) {
          if (srv) {
            srv.closeAllConnections();
            await new Promise<void>((resolve) => srv.close(() => resolve()));
          }
        }
        await fs.promises.rm(userDataDir, {
          recursive: true,
          force: true,
          maxRetries: 8,
          retryDelay: 200,
        });
      }
    },
    process.platform === "win32" ? 90_000 : 45_000,
  );

  it.skipIf(CHROME_BIN === null)(
    "opens a background tab locked to origin, navigates same-origin with generation bump and indicators, blocks cross-origin navigate, and revokes (leaving tab open) on cross-origin redirect",
    async () => {
      const userDataDir = fs.mkdtempSync(path.join(profileRoot, "tl-cft-open-"));

      let serverA: http.Server | null = null;
      let serverB: http.Server | null = null;
      let serverThreadlines: http.Server | null = null;
      let chromeProc: ChildProcess | null = null;
      let runtime: DesktopControlRuntime | null = null;

      try {
        serverB = http.createServer((_req, res) => {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(
            "<!doctype html><html><head><title>External Site</title></head><body><h1>External Origin B</h1></body></html>",
          );
        });
        await new Promise<void>((resolve) => serverB!.listen(0, "127.0.0.1", () => resolve()));
        const portB = (serverB.address() as { port: number }).port;

        serverThreadlines = http.createServer((_req, res) => {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end("<!doctype html><html><title>Threadlines</title><body>App</body></html>");
        });
        await new Promise<void>((resolve) =>
          serverThreadlines!.listen(0, "127.0.0.1", () => resolve()),
        );
        const portThreadlines = (serverThreadlines.address() as { port: number }).port;

        serverA = http.createServer((req, res) => {
          const reqPath = (req.url ?? "/").split("?")[0];
          if (reqPath === "/orders") {
            res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
            res.end(`<!doctype html><html><head><title>Orders Page</title></head><body>
              <h1>Orders List</h1>
              <button id="orders-btn" onclick="document.getElementById('orders-out').textContent='ORDER_CLICKED'">Approve Order</button>
              <span id="orders-out">pending</span>
            </body></html>`);
            return;
          }
          if (reqPath === "/redirect-external") {
            res.writeHead(302, { location: `http://127.0.0.1:${portB}/landed` });
            res.end();
            return;
          }
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(`<!doctype html><html><head><title>Dashboard Home</title></head><body>
            <h1>Dashboard Home</h1>
            <button id="home-btn">Home Action</button>
          </body></html>`);
        });
        await new Promise<void>((resolve) => serverA!.listen(0, "127.0.0.1", () => resolve()));
        const portA = (serverA.address() as { port: number }).port;

        chromeProc = spawn(
          CHROME_BIN!,
          [
            "--headless=new",
            ...windowsTestArgs,
            "--remote-debugging-port=0",
            `--user-data-dir=${userDataDir}`,
            "--no-first-run",
            ...(process.platform === "darwin" ? ["--use-mock-keychain"] : []),
            "--no-default-browser-check",
            "--disable-background-networking",
            "--disable-component-update",
            "--disable-sync",
            "--window-size=1024,720",
            "about:blank",
          ],
          {
            env: { ...process.env, TMPDIR: profileRoot },
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        chromeProc.stdout?.resume();
        chromeProc.stderr?.resume();
        await waitForFile(path.join(userDataDir, "DevToolsActivePort"), startupPortTimeoutMs);

        runtime = new DesktopControlRuntime({
          initialFlags: { enableComputerUse: true, enableChromeControl: true },
          helperOptions: {
            binaryPath: "/nonexistent-helper-for-chrome-e2e",
            idleTimeoutMs: 500,
          },
          liveChromeOptions: {
            excludedOrigins: buildExcludedThreadlinesOrigins({
              localServerPorts: [portThreadlines],
            }),
            browserCandidates: [{ id: browserId, label: browserLabel, userDataDir }],
            connectTimeoutMs: 15_000,
          },
        });
        const endpoint = await runtime.start();

        // 1. Excluded Threadlines origin and non-http URLs rejected by prepare-open before opening any tab.
        const blockedSelf = await postJson(
          endpoint.url,
          "/v1/chrome/prepare-open",
          endpoint.token,
          {
            url: `http://127.0.0.1:${portThreadlines}/`,
            connect: false,
          },
        );
        expect(blockedSelf.json.ok).toBe(false);
        expect((blockedSelf.json.error as { code: string }).code).toBe("TARGET_BLOCKED");

        const badCreds = await postJson(endpoint.url, "/v1/chrome/prepare-open", endpoint.token, {
          url: `http://user:pass@127.0.0.1:${portA}/`,
          connect: false,
        });
        expect(badCreds.json.ok).toBe(false);
        expect((badCreds.json.error as { code: string }).code).toBe("INVALID_URL");

        // 2. Prepare + open a new background tab on Origin A.
        const prepared = await postJson(endpoint.url, "/v1/chrome/prepare-open", endpoint.token, {
          url: `http://127.0.0.1:${portA}/home`,
          connect: true,
        });
        expect(prepared.json.ok, JSON.stringify(prepared.json)).toBe(true);
        const prepResult = prepared.json.result as {
          browserId: string;
          origin: string;
          url: string;
        };
        expect(prepResult.browserId).toBe(browserId);
        expect(prepResult.origin).toBe(`http://127.0.0.1:${portA}`);

        const opened = await postJson(endpoint.url, "/v1/chrome/open-tab", endpoint.token, {
          browserId,
          url: prepResult.url,
          expectedOrigin: prepResult.origin,
          caller: testCaller,
          agentLabel: "Gemini",
        });
        expect(opened.json.ok, JSON.stringify(opened.json.error)).toBe(true);
        const openedGrant = opened.json.result as {
          grantId: string;
          targetId: string;
          title: string;
          sanitizedUrl: string;
          documentGeneration: number;
        };
        expect(openedGrant.title).toBe("Dashboard Home");
        expect(openedGrant.sanitizedUrl).toBe(`http://127.0.0.1:${portA}/home`);

        // Verify the tab-strip "● " indicator and in-tab border were painted on the opened tab.
        const session = runtime.liveChrome["sessionsByGrantId"].get(openedGrant.grantId)!;
        const client = runtime.liveChrome["clientsByBrowser"].get(browserId)!;
        const checkHomeVisuals = await client.send<{
          readonly result?: {
            readonly value?: { readonly title: string; readonly hasBorder: boolean };
          };
        }>(
          "Runtime.evaluate",
          {
            expression: `({ title: document.title, hasBorder: Boolean(document.getElementById("__threadlines_live_chrome_border")) })`,
            returnByValue: true,
          },
          session.sessionId,
        );
        expect(checkHomeVisuals.result?.value?.title).toBe("● Dashboard Home");
        expect(checkHomeVisuals.result?.value?.hasBorder).toBe(true);

        // Snapshot home page to capture generation before navigate.
        const homeSnap = await postJson(endpoint.url, "/v1/chrome/op", endpoint.token, {
          grantId: openedGrant.grantId,
          caller: testCaller,
          op: { op: "snapshot" },
        });
        expect(homeSnap.json.ok, JSON.stringify(homeSnap.json.error)).toBe(true);
        const homeSnapRes = homeSnap.json.result as {
          ariaSnapshot: string;
          documentGeneration: number;
        };
        expect(homeSnapRes.ariaSnapshot).toContain("Dashboard Home");
        const homeBtnRef = findRefForLine(homeSnapRes.ariaSnapshot, "Home Action");
        expect(homeBtnRef).not.toBeNull();

        // 3. Cross-origin chrome_navigate is rejected with CROSS_ORIGIN_NAVIGATION_BLOCKED and keeps grant alive.
        const crossNav = await postJson(endpoint.url, "/v1/chrome/op", endpoint.token, {
          grantId: openedGrant.grantId,
          caller: testCaller,
          op: { op: "navigate", url: `http://127.0.0.1:${portB}/landed` },
        });
        expect(crossNav.json.ok).toBe(false);
        expect((crossNav.json.error as { code: string }).code).toBe(
          "CROSS_ORIGIN_NAVIGATION_BLOCKED",
        );
        expect((crossNav.json.error as { message: string }).message).toContain("chrome_open_tab");

        // 4. Same-origin chrome_navigate succeeds, bumps documentGeneration, keeps indicators, and invalidates old refs.
        const sameNav = await postJson(endpoint.url, "/v1/chrome/op", endpoint.token, {
          grantId: openedGrant.grantId,
          caller: testCaller,
          op: { op: "navigate", url: `http://127.0.0.1:${portA}/orders` },
        });
        expect(sameNav.json.ok, JSON.stringify(sameNav.json.error)).toBe(true);
        const sameNavRes = sameNav.json.result as {
          navigated: boolean;
          url: string;
          title: string;
          documentGeneration: number;
        };
        expect(sameNavRes.navigated).toBe(true);
        expect(sameNavRes.url).toBe(`http://127.0.0.1:${portA}/orders`);
        expect(sameNavRes.title).toBe("Orders Page");
        expect(sameNavRes.documentGeneration).toBeGreaterThan(homeSnapRes.documentGeneration);

        // Stale generation from home page must be rejected.
        const staleClick = await postJson(endpoint.url, "/v1/chrome/op", endpoint.token, {
          grantId: openedGrant.grantId,
          caller: testCaller,
          op: {
            op: "click",
            ref: homeBtnRef!,
            expectedGeneration: homeSnapRes.documentGeneration,
          },
        });
        expect(staleClick.json.ok).toBe(false);
        expect((staleClick.json.error as { code: string }).code).toBe("STALE_DOCUMENT_REF");

        // Tab-strip "● " marker and in-tab border survive same-origin navigation.
        const checkOrdersVisuals = await client.send<{
          readonly result?: {
            readonly value?: { readonly title: string; readonly hasBorder: boolean };
          };
        }>(
          "Runtime.evaluate",
          {
            expression: `({ title: document.title, hasBorder: Boolean(document.getElementById("__threadlines_live_chrome_border")) })`,
            returnByValue: true,
          },
          session.sessionId,
        );
        expect(checkOrdersVisuals.result?.value?.title).toBe("● Orders Page");
        expect(checkOrdersVisuals.result?.value?.hasBorder).toBe(true);

        // Fresh snapshot + click on the navigated page works.
        const ordersSnap = await postJson(endpoint.url, "/v1/chrome/op", endpoint.token, {
          grantId: openedGrant.grantId,
          caller: testCaller,
          op: { op: "snapshot" },
        });
        expect(ordersSnap.json.ok, JSON.stringify(ordersSnap.json.error)).toBe(true);
        const ordersSnapRes = ordersSnap.json.result as {
          ariaSnapshot: string;
          documentGeneration: number;
        };
        const approveRef = findRefForLine(ordersSnapRes.ariaSnapshot, "Approve Order");
        expect(approveRef).not.toBeNull();
        const clickedOrder = await postJson(endpoint.url, "/v1/chrome/op", endpoint.token, {
          grantId: openedGrant.grantId,
          caller: testCaller,
          op: {
            op: "click",
            ref: approveRef!,
            expectedGeneration: ordersSnapRes.documentGeneration,
          },
        });
        expect(clickedOrder.json.ok, JSON.stringify(clickedOrder.json.error)).toBe(true);

        // 5. Same-origin chrome_navigate that 302-redirects off-origin revokes with ORIGIN_CHANGED,
        //    leaves tab open, and reports query-free redirect metadata for the same targetId.
        const redirNav = await postJson(endpoint.url, "/v1/chrome/op", endpoint.token, {
          grantId: openedGrant.grantId,
          caller: testCaller,
          op: { op: "navigate", url: `http://127.0.0.1:${portA}/redirect-external` },
        });
        expect(redirNav.json.ok).toBe(false);
        const redirNavErr = redirNav.json.error as {
          code: string;
          redirect?: {
            targetId: string;
            fromOrigin: string;
            toOrigin: string;
            toDisplayUrl: string;
          };
        };
        expect(redirNavErr.code).toBe("ORIGIN_CHANGED");
        expect(redirNavErr.redirect).toMatchObject({
          targetId: openedGrant.targetId,
          fromOrigin: `http://127.0.0.1:${portA}`,
          toOrigin: `http://127.0.0.1:${portB}`,
          toDisplayUrl: `http://127.0.0.1:${portB}/landed`,
        });
        const targetsAfterRedirNav = await client.send<{
          readonly targetInfos?: ReadonlyArray<{
            readonly targetId?: string;
            readonly url?: string;
          }>;
        }>("Target.getTargets");
        expect(
          targetsAfterRedirNav.targetInfos?.some(
            (t) =>
              t.targetId === openedGrant.targetId && t.url === `http://127.0.0.1:${portB}/landed`,
          ),
        ).toBe(true);

        // 6. open_tab whose FIRST load 302-redirects to Origin B revokes with ORIGIN_CHANGED,
        //    returns redirect metadata for that exact tab, and re-attaching that SAME targetId
        //    lets the agent read Origin B without opening a second tab.
        const openedRedir = await postJson(endpoint.url, "/v1/chrome/open-tab", endpoint.token, {
          browserId,
          url: `http://127.0.0.1:${portA}/redirect-external`,
          expectedOrigin: `http://127.0.0.1:${portA}`,
          caller: testCaller,
          agentLabel: "Gemini",
        });
        expect(openedRedir.json.ok).toBe(false);
        const openRedirErr = openedRedir.json.error as {
          code: string;
          redirect?: {
            browserId: string;
            targetId: string;
            fromOrigin: string;
            toOrigin: string;
            toDisplayUrl: string;
          };
        };
        expect(openRedirErr.code).toBe("ORIGIN_CHANGED");
        expect(openRedirErr.redirect?.toOrigin).toBe(`http://127.0.0.1:${portB}`);
        expect(openRedirErr.redirect?.targetId).toBeTruthy();

        const followedAttach = await postJson(endpoint.url, "/v1/chrome/attach", endpoint.token, {
          browserId: openRedirErr.redirect!.browserId,
          targetId: openRedirErr.redirect!.targetId,
          expectedOrigin: openRedirErr.redirect!.toOrigin,
          caller: testCaller,
          agentLabel: "Gemini",
        });
        expect(followedAttach.json.ok, JSON.stringify(followedAttach.json.error)).toBe(true);
        const followedGrant = followedAttach.json.result as {
          grantId: string;
          title: string;
          sanitizedUrl: string;
        };
        expect(followedGrant.title).toBe("External Site");
        const followedSnap = await postJson(endpoint.url, "/v1/chrome/op", endpoint.token, {
          grantId: followedGrant.grantId,
          caller: testCaller,
          op: { op: "snapshot" },
        });
        expect(followedSnap.json.ok, JSON.stringify(followedSnap.json.error)).toBe(true);
        expect((followedSnap.json.result as { ariaSnapshot: string }).ariaSnapshot).toContain(
          "External Origin B",
        );
        await postJson(endpoint.url, "/v1/chrome/op", endpoint.token, {
          grantId: followedGrant.grantId,
          caller: testCaller,
          op: { op: "release" },
        });

        // 7. Releasing an opened tab strips "● " and leaves the tab open in Chrome.
        const openedClean = await postJson(endpoint.url, "/v1/chrome/open-tab", endpoint.token, {
          browserId,
          url: `http://127.0.0.1:${portA}/orders`,
          expectedOrigin: `http://127.0.0.1:${portA}`,
          caller: testCaller,
          agentLabel: "Gemini",
        });
        expect(openedClean.json.ok, JSON.stringify(openedClean.json.error)).toBe(true);
        const cleanOpenGrant = openedClean.json.result as { grantId: string; targetId: string };
        const released = await postJson(endpoint.url, "/v1/chrome/op", endpoint.token, {
          grantId: cleanOpenGrant.grantId,
          caller: testCaller,
          op: { op: "release" },
        });
        expect(released.json.ok, JSON.stringify(released.json.error)).toBe(true);
        const targetsAfterRelease = await client.send<{
          readonly targetInfos?: ReadonlyArray<{
            readonly targetId?: string;
            readonly title?: string;
            readonly url?: string;
          }>;
        }>("Target.getTargets");
        const remaining = targetsAfterRelease.targetInfos?.find(
          (t) => t.targetId === cleanOpenGrant.targetId,
        );
        expect(remaining?.url).toBe(`http://127.0.0.1:${portA}/orders`);
        expect(remaining?.title).toBe("Orders Page");
      } finally {
        if (runtime) await runtime.close();
        await stopTestBrowser(chromeProc, userDataDir);
        for (const srv of [serverA, serverB, serverThreadlines]) {
          if (srv) {
            srv.closeAllConnections();
            await new Promise<void>((resolve) => srv.close(() => resolve()));
          }
        }
        await fs.promises.rm(userDataDir, {
          recursive: true,
          force: true,
          maxRetries: 8,
          retryDelay: 200,
        });
      }
    },
    process.platform === "win32" ? 90_000 : 45_000,
  );
});
