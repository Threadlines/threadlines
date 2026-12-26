import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import { app, BrowserWindow, dialog } from "electron";

import { createWindowsBrowserStop } from "../src/computerUse/WindowsBrowserStop.ts";
import { previewEphemeralPartition } from "../src/preview/previewPartitions.ts";
import { isSignInPopupRequest, signInPopupWindowOptions } from "../src/preview/signInPopups.ts";
import * as Automation from "../src/preview/PreviewAutomation.ts";
import * as Scopes from "../src/preview/PreviewScopes.ts";
import { choosePasskeyAccount } from "../src/preview/previewPasskeys.ts";

function fixture(req, res) {
  if (req.url === "/file") {
    console.log("Received the download request.");
    res.setHeader("Content-Disposition", "attachment; filename=sample.txt");
    return res.end("sample download");
  }
  res.setHeader("Content-Type", "text/html");
  if (req.url === "/popup") {
    res.setHeader("Set-Cookie", "login=local; HttpOnly; Path=/");
    return res.end('<script>window.opener.postMessage("signed",location.origin);close()</script>');
  }
  if (req.url === "/verify")
    return res.end(req.headers.cookie === "login=local" ? "verified" : "no");
  res.end(`
    <input type="file" id="upload">
    <a href="/file" id="download" onmousedown="window.downloadPressed = event.isTrusted">Download</a>
    <button id="login" onclick="window.open('/popup', 'sign-in', 'width=500,height=500')">Login</button>
    <script>window.signedIn = new Promise(resolve => {
      window.onmessage = e => { if (e.origin === location.origin) resolve(e.data) }
    })</script>
    <div style="display:flex;margin:18px;gap:100px">
      <div draggable="true" id="src" ondragstart="event.dataTransfer.setData('text/plain','item')">Item</div>
      <div id="dst" ondragover="event.preventDefault()" ondrop="event.preventDefault();this.textContent=event.dataTransfer.getData('text/plain')">Drop</div>
    </div>
    <iframe srcdoc="<input value='old'>"></iframe>`);
}

async function checkPasskey(guest) {
  // Only issue credential requests after installing a virtual authenticator.
  await guest.debugger.sendCommand("WebAuthn.enable");
  const { authenticatorId } = await guest.debugger.sendCommand("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  guest.session.on("select-webauthn-account", (_, details, callback) =>
    choosePasskeyAccount(details, callback),
  );
  const register = (user) =>
    guest.executeJavaScript(`navigator.credentials.create({ publicKey: {
    rp: {name: "Local QA"}, user: {id: new Uint8Array([${user}]), name: "demo${user}", displayName: "Demo"},
    challenge: crypto.getRandomValues(new Uint8Array(32)),
    pubKeyCredParams: [{type: "public-key", alg: -7}, {type: "public-key", alg: -257}],
    authenticatorSelection: {residentKey: "required", userVerification: "required"}, timeout: 5000
  }}).then(credential => credential.id)`);
  const signIn = () =>
    guest.executeJavaScript(`navigator.credentials.get({ publicKey: {
    challenge: crypto.getRandomValues(new Uint8Array(32)), userVerification: "required", timeout: 5000
  }}).then(credential => credential.id)`);
  console.log("Registering the first virtual passkey.");
  const id = await register(1);
  assert.ok(id);
  assert.equal(await signIn(), id);
  console.log("Checking the two-account chooser.");
  await register(2);
  // Exercise the real account event without presenting a native dialog.
  const show = dialog.showMessageBox;
  let prompted = false;
  try {
    dialog.showMessageBox = async (_parent, options) => {
      prompted = true;
      const response = options.buttons.indexOf("Demo (demo1)");
      return { response, checkboxChecked: false };
    };
    assert.equal(await signIn(), id);
    assert.ok(prompted);
    console.log("Checking passkey cancellation on reload.");
    const opened = Promise.withResolvers();
    let cancelled = false;
    dialog.showMessageBox = (_parent, options) =>
      new Promise((resolve) => {
        options.signal.addEventListener("abort", () => {
          cancelled = true;
          resolve({ response: options.cancelId, checkboxChecked: false });
        });
        opened.resolve();
      });
    // A navigation destroys the page that requested the credential.
    const request = signIn();
    await Promise.race([
      opened.promise,
      request.then(() => assert.fail("The chooser did not open.")),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("The chooser timed out.")), 8000).unref(),
      ),
    ]);
    console.log("Reloading with the chooser open.");
    const reloaded = once(guest, "did-finish-load", { signal: AbortSignal.timeout(10_000) });
    guest.reload();
    await reloaded;
    assert.ok(cancelled);
  } finally {
    dialog.showMessageBox = show;
  }
  await guest.debugger.sendCommand("WebAuthn.removeVirtualAuthenticator", { authenticatorId });
  await guest.debugger.sendCommand("WebAuthn.disable");
}

async function checkStopWindow(main) {
  let stops = 0;
  const grant = {
    grantId: "one",
    grants: ["one", "two"],
    target: "Editor <demo>",
    action: "Typing",
    mode: "Foreground",
    paused: false,
    canPause: true,
  };
  const show = createWindowsBrowserStop(
    () => {
      stops++;
      show(null);
    },
    (id, paused) => {
      assert.equal(id, grant.grantId);
      show({ ...grant, paused });
    },
  );
  for (const action of ["left", "middle", "close", "idle", "exit"]) {
    console.log("Checking Stop window action", action);
    show({ ...grant, mode: "Browser tab" });
    const stop = BrowserWindow.getAllWindows().find((window) => window !== main);
    assert.ok(stop);
    // Keep the smoke test off the user's screen.
    stop.showInactive = () => {};
    assert.notEqual(stop.webContents.session, main.webContents.session);
    await once(stop.webContents, "did-finish-load");
    const text = () => stop.webContents.executeJavaScript("document.body.innerText");
    assert.match(await text(), /Browser tab/);
    const click = async (selector, button) => {
      const { x, y } = await stop.webContents.executeJavaScript(
        `document.querySelector("${selector}").getBoundingClientRect().toJSON()`,
      );
      for (const type of ["mouseDown", "mouseUp"]) {
        if (stop.isDestroyed()) break; // Stop all acts on mouse-down.
        stop.webContents.sendInputEvent({
          type,
          button,
          x: Math.round(x + 10),
          y: Math.round(y + 10),
          clickCount: 1,
        });
      }
    };
    for (const mode of ["Background", "Foreground"]) {
      const changed = once(stop.webContents, "did-finish-load");
      show({ ...grant, mode });
      await changed;
      assert.ok((await text()).includes(mode + " · Typing"));
    }
    assert.match(await text(), /Editor <demo>/);
    for (const expected of action === "left" ? ["Resume", "Pause"] : []) {
      if (expected === "Pause") await new Promise((resolve) => setTimeout(resolve, 850));
      const changed = once(stop.webContents, "did-finish-load");
      await click("a", "left");
      await changed;
      assert.ok((await text()).includes(expected));
    }
    const closed = once(stop, "closed");
    if (action === "left" || action === "middle") {
      await click("a:last-child", action);
    } else if (action === "close") stop.close();
    else if (action === "idle") show(null);
    else main.destroy();
    await closed;
  }
  assert.equal(stops, 3);
}

async function checkBrowser() {
  console.log("Starting the hidden browser.");
  const auto = await Effect.runPromise(Automation.make.pipe(Effect.provide(Scopes.layer)));
  const server = createServer(fixture);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = "http://localhost:" + server.address().port;
  const win = new BrowserWindow({
    show: false,
    width: 870,
    height: 620,
    webPreferences: { webviewTag: true, backgroundThrottling: false },
  });
  const partition = previewEphemeralPartition();
  const attached = once(win.webContents, "did-attach-webview");
  const html = `<webview style="width:800px;height:540px" allowpopups partition="${partition}" src="${url}"></webview>`;
  await win.loadURL("data:text/html," + encodeURIComponent(html));
  const [, guest] = await attached;
  if (guest.isLoading()) await once(guest, "did-finish-load");
  const webContentsId = guest.id;
  const click = (selector) =>
    Effect.runPromise(auto.click({ webContentsId, target: { selector } }));
  await Effect.runPromise(auto.attachAhead(webContentsId));

  console.log("Checking file transfers.");
  const file = join(app.getPath("userData"), "test file ü.txt");
  writeFileSync(file, "upload payload");
  await Effect.runPromise(
    auto.upload({ webContentsId, target: { selector: "#upload" }, files: [file] }),
  );
  assert.equal(await guest.executeJavaScript("upload.files[0].text()"), "upload payload");

  // A cold webview can answer DOM queries while Chromium still drops presses.
  // Wait for the fixture to paint before sending the first click.
  await guest.executeJavaScript(`new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("The download page never painted.")), 5000);
    new PerformanceObserver((entries, observer) => {
      if (!entries.getEntriesByName("first-contentful-paint").length) return;
      observer.disconnect();
      clearTimeout(timer);
      resolve();
    }).observe({ type: "paint", buffered: true });
  })`);

  const saved = join(app.getPath("userData"), "saved.txt");
  const downloaded = Promise.withResolvers();
  guest.session.once("will-download", (_, item) => {
    console.log("Saving the download.");
    item.setSavePath(saved);
    item.once("done", (_, state) => downloaded.resolve(state));
  });
  await click("#download");
  assert.equal(
    await guest.executeJavaScript("window.downloadPressed"),
    true,
    "The download link missed the press.",
  );
  const timeout = setTimeout(
    () => downloaded.reject(new Error("The download did not finish.")),
    10_000,
  );
  assert.equal(await downloaded.promise, "completed");
  clearTimeout(timeout);
  assert.equal(readFileSync(saved, "utf8"), "sample download");

  console.log("Checking popup sign-in.");
  guest.setWindowOpenHandler((request) =>
    request.url === url + "/popup" && isSignInPopupRequest(request)
      ? {
          action: "allow",
          createWindow: (options) =>
            new BrowserWindow(signInPopupWindowOptions(options, win, { deferShow: true }))
              .webContents,
        }
      : { action: "deny" },
  );
  await click("#login");
  assert.equal(await guest.executeJavaScript("window.signedIn"), "signed");
  assert.equal(await guest.executeJavaScript('fetch("/verify").then(r => r.text())'), "verified");

  console.log("Checking iframe typing and drag-and-drop.");
  const point = await guest.executeJavaScript(`(() => {
    const r = document.querySelector("iframe").getBoundingClientRect();
    return { x: r.x + 25, y: r.y + 16 };
  })()`);
  await Effect.runPromise(auto.click({ webContentsId, target: { point } }));
  await win.webContents.executeJavaScript('document.querySelector("webview").focus()');
  await Effect.runPromise(auto.type({ webContentsId, text: "replaced", clear: true }));
  assert.equal(
    await guest.executeJavaScript('frames[0].document.querySelector("input").value'),
    "replaced",
  );

  await Effect.runPromise(
    auto.drag({ webContentsId, from: { selector: "#src" }, to: { selector: "#dst" } }),
  );
  assert.equal(await guest.executeJavaScript("dst.textContent"), "item");
  await checkPasskey(guest);
  await checkStopWindow(win);
  console.log("Browser smoke test passed.");
}

app.on("window-all-closed", () => {});
app
  .whenReady()
  .then(checkBrowser)
  .then(
    () => app.exit(0),
    (error) => {
      console.error(error);
      app.exit(1);
    },
  );
