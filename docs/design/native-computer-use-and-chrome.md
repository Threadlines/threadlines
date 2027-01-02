# Native macOS computer use and zero-extension Chrome control

Status: Implemented on branch (macOS 14+ native app control and zero-extension real Chrome control; real Chrome control also works on macOS 13).

## Goal and non-goals

Give agents full native control over macOS apps and the user's everyday Chrome browser without installing a browser extension, pasting pairing codes, or hijacking the user's mouse whenever background control is possible.

Core user promises:

- **One-time simple setup.** Turn on **Screen Recording** and **Accessibility** in Settings with direct links to macOS System Settings (plus a clear relaunch button if macOS requires restarting after the first Screen Recording grant). For real Chrome, flip Chrome's built-in remote debugging switch once (`chrome://inspect/#remote-debugging`) and click Allow.
- **Visible live control.** Whenever an agent acts on a Mac app or a real Chrome tab, show a click-through virtual pointer with the agent's name, a subtle hairline frame around the target window when visible, a floating Stop pill (which also identifies background Chrome tabs without activating them), and a live control bar inside Threadlines.
- **Do not block the rest of the Mac when possible.** Run snapshots, screenshots, Accessibility actions, and Chrome CDP calls in the background without stealing focus or moving the hardware cursor. When a canvas app requires a foreground click or drag, serialize foreground ownership desktop-wide, wait for a natural pause in human input, and yield immediately on any human click, scroll, keypress, or pointer move.
- **Clean teardown.** No ghost pointers, no zombie helper processes, no orphaned grants after a crash or sleep, and no sleep-wake assertions left behind.

Non-goals for Phase 1:

- Shipping a Chrome Web Store extension (deferred unless macOS App Data prompts or enterprise policies block Chrome's built-in toggle for too many users).
- Windows and Linux native computer-use helpers (the MCP contract stays OS-agnostic so Windows UI Automation and Linux portals can plug into the same tools later).
- Unrestricted full-display screenshots (Phase 1 captures only approved windows so overlapping password managers or unapproved apps never leak pixels).
- Virtual secondary macOS displays or headless Space virtualization.

## Architecture and process boundaries

In Threadlines, `apps/desktop` (`Threadlines.app`) owns the macOS app bundle, TCC privacy grants, AppKit GUI runloop, global shortcuts, and tray menu, while `apps/server` runs headless under `ELECTRON_RUN_AS_NODE=1` and serves MCP endpoints to model providers.

```text
Provider runtime (Claude, Codex, ACP, ...)
  |  Bearer token (thread-scoped, `computer` grant, no side runtimes)
  v
apps/server: McpComputerServer (/mcp/computer)
  - Validates scope, outsideLimit, live Settings toggles, per-app/tab approval
  - Renews short desktop grant leases while session is alive; revokes on session stop
  - Routes ONLY to the local desktop that spawned this server (no Fleet transfer)
  |  Loopback HTTP JSON-RPC (127.0.0.1:<ephemeralPort>, 48-byte bootstrap token)
  v
apps/desktop: DesktopControlServer (Electron main process)
  |-- DesktopOverlayCoordinator -> starts Swift overlay whenever ANY computer or Chrome grant is active
  |     - Click-through virtual pointer, target window hairline border, floating Stop pill
  |     - Global Cmd+Shift+. panic shortcut + tray Stop item
  |
  |-- DesktopComputerUse -> drives single macOS Swift helper (`threadlines-computer-use`)
  |     - AXUIElement tree + background AX actions (safe insertion via kAXSelectedTextAttribute)
  |     - ScreenCaptureKit window-only screenshots (SCContentFilter desktopIndependentWindow)
  |     - Apple Vision on-device OCR
  |     - Desktop-wide foreground input mutex + CGEvent fallback + full human-input yield tap
  |
  +-- DesktopLiveChrome -> connects directly to Chrome CDP
        (`DevToolsActivePort` -> ws://127.0.0.1:<port>/devtools/browser/...)
        - Single-tab grant enforcement in desktop code; blocks Threadlines origins
        - Reuses apps/desktop/src/preview/{injectedRuntime,keyEvents,screenshotFit}.ts
        - Dedicated strict URL sanitizer (origin-only popups, origin+path failed requests)
```

Why `apps/desktop` owns both backends instead of `apps/server` or the renderer:

1. **Consistent macOS TCC attribution.** Screen Recording, Accessibility, and Chrome App Data permissions attach to `Threadlines.app` rather than an external Node binary or shell.
2. **Works with the window closed or from a phone.** Routing through `DesktopBackendBootstrap` (`desktopControlUrl` and `desktopControlToken` in `packages/contracts/src/desktopBootstrap.ts`) avoids `PreviewAutomationBroker.ts`'s renderer dependency and its host-migration behavior across linked computers.
3. **Zero cross-machine leak.** Only the local `apps/server` spawned by this `apps/desktop` instance receives `desktopControlToken`. A linked remote computer cannot inherit a personal Chrome or desktop-control grant.

## Native macOS Swift helper (`apps/desktop/native/macos/computer-use/`)

A single small Swift executable (`threadlines-computer-use`) compiled for macOS 14+ (universal `arm64` + `x86_64` in releases) and bundled into `Threadlines.app/Contents/Resources/bin/threadlines-computer-use`. It speaks newline-delimited JSON-RPC over stdin and stdout with zero external dependencies. On macOS 13 (Darwin 22), `MacosComputerUseHelper` detects the kernel version before spawning and returns `UNSUPPORTED_OS_VERSION` cleanly without crashing, while real Chrome control stays available.

### Capabilities exposed by the helper

1. **Redacted app and window inventory (`NSWorkspace` + `CGWindowListCopyWindowInfo`).**
   - Before an app (`bundleId`) is approved for the calling thread, `computer_apps` returns only `{ appName, bundleId, running, windowCount, approved: false }` with **no window titles** (so Chrome tab titles, Slack DM names, email subjects, and password-manager vault names stay hidden until consent).
   - Once an app is approved for the thread, `computer_apps` includes its windows (`windowId`, `title`, logical `bounds`, `isOnScreen`, `isFocused`).
2. **Structured Accessibility snapshots (`AXUIElement`).**
   - Sets `AXManualAccessibility = true` on approved Chromium and Electron apps (VS Code, Slack, Linear, Notion, Discord) so their accessibility trees populate without VoiceOver.
   - Walks only the approved `windowId` (depth- and node-capped, pruning decorative containers) and assigns short ephemeral refs (`e1`, `e2`, ...) paired with a monotonic `snapshotId`.
   - Returns each node's role, title/label, value, enabled/checked/focused flags, supported actions, and logical window-relative bounds.
3. **On-device OCR (`Apple Vision` `VNRecognizeTextRequest`).** Runs against the approved window's `ScreenCaptureKit` image (`ocr: true`, or suggested automatically when an app's Accessibility tree is sparse, such as Figma canvases or PDFs) and returns recognized text with logical window-relative bounding boxes and refs (`t1`, `t2`, ...).
4. **Window-scoped background capture (`ScreenCaptureKit` `SCScreenshotManager`).**
   - Captures strictly one approved `windowId` using `SCContentFilter(desktopIndependentWindow: targetWindow)` (with optional crop rectangle inside that window).
   - Compositor-level window capture excludes every overlapping window, so an unlocked password manager or notification floating on top of the approved app cannot leak pixels.
   - Scales output to 1x logical screen points so screenshot coordinates match click coordinates 1:1 on Retina displays.
5. **Two-tier input execution (background first, single-owner foreground fallback).**
   - **Tier 1, non-blocking background actions (default).**
     - `click` on an AX ref invokes `AXUIElementPerformAction(el, kAXPressAction)` (or `kAXConfirmAction` / `kAXShowMenuAction` for right-click/context menu).
     - `type` on an AX text ref follows a strict non-destructive rule:
       - `clear: true` explicitly replaces the field via `kAXValueAttribute` (only when the element is a settable text control).
       - `clear: false` (default) never overwrites `kAXValueAttribute`. It requires a readable original value before writing, tries `kAXSelectedTextAttribute` to insert at the caret or replace only the active selection, and verifies the post-write value. If an app replaces the full field instead of the selection, the helper restores both `AXValue` and `AXSelectedTextRange` and verifies both read back before requesting foreground typing; if restoration or verification is uncertain, it returns `OUTCOME_UNKNOWN` with `inspectBeforeRetry: true` instead of typing twice. When `submit: true`, it checks that `AXConfirm` succeeded before reporting submit completion, and otherwise asks the desktop bridge to send Return only.
     - `menu` traverses `kAXMenuBarAttribute` and invokes `AXPress` directly on the target menu item.
     - None of these move the user's hardware mouse or steal window focus.
   - **Tier 2, desktop-wide single-owner foreground handoff (only when AX actions are unsupported, a coordinate/OCR target is used, or drag/scroll/raw keystrokes are requested).**
     - `DesktopControlServer` enforces a **single desktop-wide foreground input lock** across all threads and agents. Two foreground grants can never interleave activation and send one agent's keystrokes into another agent's window.
     - Checks `CGEventSource.secondsSinceLastEventType` across mouse, scroll, and keyboard events. If the user interacted within the last `1500ms`, waits up to `4000ms` for a natural pause (cancellable on sleep or revoke) and otherwise returns `USER_ACTIVE_BUSY`.
     - Activates the target app/window, verifies **both** that the target `windowId` is frontmost at `(x, y)` (for pointer actions) **and** that `NSWorkspace.shared.frontmostApplication?.processIdentifier == targetPid` with `kAXFocusedWindowAttribute` matching `targetWindowId` (before every keyboard or shortcut dispatch).
     - Tags all synthetic `CGEvent`s with a per-launch random `eventSourceUserData` marker and uses `CGEventKeyboardSetUnicodeString` for layout-independent Unicode typing.
     - Tracks every pressed mouse button and modifier flag. Any cancel, error, or human takeover dispatches matching `mouseUp` / `keyUp` / modifier-clear events immediately so buttons and modifiers never stay stuck.
     - Runs a passive `.listenOnly` `CGEventTap` throughout the foreground step watching for **any** untagged human input: pointer motion (>12pt), any mouse down/up click, any scroll wheel event, or any key event. The instant human input arrives, the step aborts, releases held buttons/modifiers, and returns `USER_TOOK_CONTROL`.

### Live visual overlays and zero-ghost lifecycle

Overlay controls activate whenever **either** a `computer_*` grant **or** a `chrome_*` grant is active (not just on `computer_*` calls):

1. **Click-through virtual pointer (`NSWindow`).** Small pointer in Threadlines' accent color with a compact agent badge (`Claude`, `Codex`). Configured with `isOpaque = false`, `backgroundColor = .clear`, `ignoresMouseEvents = true`, `canBecomeKey = false`, `canBecomeMain = false`, `level = .floating`, and `collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]`. The helper checks frontmost window occlusion before showing the pointer so background actions never draw a cursor over another app the user is looking at, and foreground actions show the pointer only after activating and verifying the target window is frontmost. When visible, the pointer moves to the target element, flashes a brief ripple or typing pulse, and fades after 1.5s idle.
2. **Target window hairline border (`NSWindow`).** A 2px click-through outline around only the controlled window's exact frame, hidden automatically when the target window is minimized or occluded.
3. **Floating Stop pill (`NSPanel`, `.nonactivatingPanel`).** Draggable pill anchored near bottom-center (never steals focus) displaying the active agent, target app or Chrome tab origin, current state (`Background`, `Background tab`, or `Foreground`), short action label (`Clicking "Export"`), a focus-thread button, **Pause**, and **Stop**. When a `chrome_*` grant acts on a hidden background tab, the pill and in-thread bar show the activity clearly without activating Chrome or switching tabs.
4. **Global panic shortcut.** `Cmd+Shift+.` (registered in Electron `globalShortcut` while any grant is active) immediately stops all active computer-use and Chrome grants, cancels queued operations, releases held input, and tears down overlays within 50ms.
5. **Session-bound lifetime, lease heartbeats, sleep handling, and crash teardown.**
   - Not a LaunchAgent or persistent daemon. `apps/desktop` spawns at most one helper when the first computer-use or Chrome grant activates, and terminates it after **30 seconds idle** with zero active grants, or immediately on Stop, toggle-off, or app quit.
   - **Session revocation hook.** `McpSessionRegistry.revoke(sessionKey, generation)` notifies `DesktopControlServer` to immediately revoke every grant owned by that stopped or replaced provider runtime.
   - **Expiring grant leases (15s TTL, 5s heartbeat) and backend-exit cleanup.** `apps/server` renews active leases every 5 seconds while the owning session is alive. If the backend process exits (`DesktopBackendManager` exit hook) or misses 3 heartbeats, `apps/desktop` revokes all grants from that backend, cancels queued actions, and tears down overlays and the helper.
   - **macOS sleep and screen-lock cleanup.** Electron `powerMonitor` `suspend` and `lock-screen` events immediately cancel any pending foreground wait or queued actions (discarding them so stale clicks never fire on wake) and revoke active foreground leases with `SYSTEM_SUSPENDED` / `OUTCOME_UNKNOWN`.
   - **Parent-death watchdog.** Inside Swift, `DispatchSource.makeProcessSource(identifier: getppid(), eventMask: .exit)` and `stdin` EOF both destroy all overlay `NSWindow`s and call `exit(0)`. If `Threadlines.app` crashes or receives `SIGKILL`, macOS WindowServer removes every overlay instantaneously.
   - Never creates `IOPMAssertion` or synthetic keep-awake events while idle.

## Zero-extension real Chrome control (`apps/desktop/src/liveChrome/`)

Connects directly to the user's everyday Chromium browser using Chrome 144+'s built-in remote debugging (`chrome://inspect/#remote-debugging`), with zero browser extension.

### Discovery and connection flow

1. Reads only the two-line `DevToolsActivePort` file from standard local Chromium paths on macOS (Google Chrome, Chrome Beta/Canary, Brave, Edge). Never reads `Cookies`, `Login Data`, `Local State`, or profile databases.
2. On macOS 15+, reading inside `~/Library/Application Support/Google/Chrome/` triggers a one-time macOS App Data prompt (_Threadlines would like to access data from other apps_). If `EPERM` occurs, Settings surfaces a direct button to open macOS Files & Folders settings.
3. Opens a CDP WebSocket to `ws://127.0.0.1:<port><wsPath>`. Chrome shows its native "Allow remote debugging?" dialog without naming Threadlines. Before opening a cold connection, Threadlines shows an inline connecting card ("Click Allow in `<Browser>`", with a Cancel button) and waits up to 60 seconds.
4. Keeps an approved browser-level connection warm on a 15-minute sliding idle timer only after a confirmed `Target.detachFromTarget` with zero tabs attached, so Chrome 144+ does not re-prompt on every follow-up task. Unshared tab-picker connections stay open for 135 seconds (longer than the 120-second approval window) and close right away on Deny, timeout, or cancel. If a detach is unconfirmed or times out, Threadlines closes the socket at once. Clicking **Disconnect** in Settings, **Stop all**, toggling Chrome control off, blocking the browser, sleep, screen lock, backend exit, or app quit all close the socket even when no tabs are attached.
5. Reuses Threadlines' vendored element engine and CDP helpers (`apps/desktop/src/preview/injectedRuntime.ts`, `keyEvents.ts`, `screenshotFit.ts`) so real Chrome speaks the exact same `[ref=eN]` aria snapshot and locator model as the built-in browser panel.

### Single-tab scoping and strict sanitization

Chrome 144+ CDP connects browser-wide (`Target.getTargets` sees every open profile and tab), so Threadlines enforces strict least-privilege scoping before any data reaches a model.

1. **User-picked tab grant or background new tab (with Threadlines origins excluded).** Agents never receive a raw dump of open Chrome tabs.
   - On `chrome_connect`, `apps/desktop` reads open page targets locally, filters out browser-internal schemes (`chrome://`, `chrome-extension://`, `devtools://`, `file://`) and all Threadlines app origins (local server loopback origins with default ports normalized, configured Tailscale Serve origin, and hosted Threadlines origins), and shows a compact, searchable Tab Picker approval card. The picker refreshes automatically from already-connected browsers when the user switches back to Threadlines (never popping a surprise Chrome prompt) and offers a **Refresh** button that can reconnect. Changing a picked tab's origin during refresh clears the pick so the user always confirms the real destination.
   - On `chrome_open_tab`, Threadlines validates an `http` or `https` URL with no credentials outside Threadlines origins and asks the user to confirm the site (**Deny**, **Open once**, or **Open for this thread**, with no Always allow). On approval, Threadlines creates the tab in the background (`Target.createTarget({ background: true })`), attaches, and locks control to that site's origin. During the initial load only, an exact HTTPS `apex` to `www` (or `www` to `apex`) redirect on the same registrable public-suffix domain (verified with `tldts`, never HTTP downgrades, custom ports, chained `www.` prefixes, or cross-tenant suffixes like `github.io`) promotes automatically without opening a second tab.
   - On `chrome_navigate`, an agent can load another URL on the exact same approved origin (scheme, host, and port) without a new prompt. Calls to another origin are rejected and direct the agent to `chrome_open_tab`.
2. **Per-target session binding.** `apps/desktop` attaches only to the approved `targetId` (`Target.attachToTarget({ targetId, flatten: true })`) and binds the grant to `(desktopLaunchId, threadId, participantId, agentId, targetId, approvedOrigin)`.
3. **Origin, redirect confirmation, iframe, occlusion, and disconnect invariants.**
   - Traverses only same-origin non-opaque frames (`frame.securityOrigin === approvedOrigin`); skips cross-origin and sandboxed iframes in snapshots and refuses screenshots whenever any cross-origin or sandboxed iframe is present (no agent override parameter).
   - Monitors `Page.frameNavigated` and `Page.navigatedWithinDocument` locally with zero `Fetch.enable` interception on user browsing. Leaving `approvedOrigin` revokes the grant immediately and awaits `Target.detachFromTarget` without closing the tab, losing form data, or sending cleanup commands to the unapproved page.
   - When an active tab redirects to another valid non-excluded `http` or `https` origin (such as `stripe.com/docs` to `docs.stripe.com` or an OAuth sign-in page), desktop passes a single-use, query-free, credential-free redirect record internally to the server so trusted clients see a **Stop / Follow** confirmation card for that same tab. Clicking **Follow** re-attaches the exact `targetId` only after desktop re-verifies its live origin. Read calls (`chrome_snapshot`, `chrome_screenshot`) retry on the new grant; input and ref mutations (`chrome_click`, `chrome_type`, `chrome_press`, `chrome_scroll`, `chrome_select`) never replay on the new origin and return `STALE_DOCUMENT_REF` naming the updated `grantId`. Clicking **Stop**, timing out, or cancelling returns `ORIGIN_CHANGED` without revealing the destination origin to the agent.
   - Ref-based clicks, typing, and selects require `expectedGeneration`, verify `elementFromPoint` is not occluded by an iframe, re-check document generation after the brief cursor beat before pressing, and verify main-document focus before keyboard input.
   - Mutations serialize per grant. On Stop, detach, sleep, or transport drop, queued mutations cancel before dispatch and an in-flight mutation returns `OUTCOME_UNKNOWN` with zero automatic replay.
4. **Dedicated strict URL sanitizer (`apps/desktop/src/liveChrome/urlSanitizer.ts`).** Does not reuse `sanitizeDiagnosticUrl` (which retains unrecognized query parameters and `#fragment` tokens).
   - `Page.windowOpen` (SSO popups) reports origin only (`https://sso.corp.example`, or `"restricted"` for non-http(s) URLs), stripping path, query, fragment, and userinfo completely, then pauses the grant with `SSO_POPUP_OPENED`.
   - Failed network requests and redirect confirmation display URLs keep origin and pathname only (`https://app.example.com/api/orders`), stripping all query parameters, fragments, and userinfo.
   - Console errors are filtered strictly to approved execution contexts (`context.origin === approvedOrigin`).
5. **Visible indicators inside real Chrome.** Inside our isolated world, `apps/desktop` adds a `"● "` prefix to `document.title` while an unpaused grant is active, paints a hairline page border, and animates a click cursor using inline styles and the Web Animations API (no `<style>` tag injection, so strict `style-src` CSP pages do not block it). The title prefix survives `chrome_screenshot` without flickering and strips cleanly on pause, detach, or idle without clobbering site title updates. In all cases (visible or background tab), `DesktopOverlayCoordinator` shows the floating Stop pill and updates the in-thread control bar.

## Sign in with Chrome (`apps/desktop/src/liveChrome/ChromeSignIn.ts`)

The in-app browser can't reach passkeys saved outside it on macOS, which needs an Apple entitlement meant for browsers. **Sign in with Chrome** in the browser panel's menu gets around that: the user signs in to the tab's site in their own Chrome, Brave or Edge, and Threadlines copies that site's cookies into the tab. The panel also offers it when a page's passkey request fails.

- **Only the user starts and finishes it**, from the app's own window over desktop IPC. No MCP tool reaches it, and it doesn't depend on **Control real Chrome** being on. It shares the discovery code and `CdpClient` with agent control, but opens a connection of its own, which Chrome asks the user to allow.
- **It never attaches to a tab.** It opens the page, then reads the tab's address and the profile's cookies when the user clicks **Copy sign-in**. The connection closes after the copy, on Cancel, when the panel tab closes, or after 15 minutes.
- **One site at a time.** Chrome can only list every cookie in the profile, so all but the site's own (by registrable domain) are dropped as the list arrives. Cookies for a host Threadlines is served from are dropped too (every address this computer has, not only the advertised one), and its pages and local servers are refused. If Chrome has moved to another site, the user has to agree to that site by name.
- **Nothing is logged or sent to the renderer** beyond the site, the address to open and how many cookies could not be copied. An address that carried a one-time code is cut back to the site's front page.
- **The panel's own cookies are only replaced, never cleared**, so a copy that finds nothing, fails or is cancelled first leaves its sign-ins alone. Once writing starts it runs to the end, because stopping partway would mix two sign-ins.
- **Copying is not site approval.** If Chrome ended on a host the project may not visit yet, the panel asks as it does when a page goes there.

Once copied, a sign-in is like any other in the panel: every tab on that browser profile has it, and so do agents working there.

Limits: cookies only. Sites that keep the sign-in in local storage stay signed out, because sharing those tokens could sign the user out of Chrome. Partitioned cookies can't be set in Electron and are counted as skipped. A site that ties a session to one device, or replaces it on each use, may ask for a new sign-in on either side.

## Security, unified browser policy, and trusted approvals

1. **Master settings (default off).** Two explicit toggles in `Settings -> Computer & Chrome`: **Control Mac apps** (`enableComputerUse`) and **Control real Chrome** (`enableChromeControl`), matching `DevicesSettings.tsx`. Turning either off immediately revokes active grants, detaches Chrome CDP, and terminates the helper.
2. **Unified browser policy across both backends.** Every web browser bundle ID (`com.google.Chrome`, `com.google.Chrome.beta`, `com.google.Chrome.canary`, `com.brave.Browser`, `com.microsoft.edgemac`, `company.thebrowser.Browser`, `company.thebrowser.dia`, `com.apple.Safari`, `org.mozilla.firefox`, `com.operasoftware.Opera`, `com.vivaldi.Vivaldi`) is governed by one policy:
   - Turning off **Control real Chrome** blocks browser bundle IDs in `computer_*` as well, so an agent cannot bypass tab-scoping or the Chrome toggle by requesting Chrome through native macOS control.
   - When **Control real Chrome** is on, Chromium browsers default strictly to tab-scoped `chrome_*` over CDP. Whole-window native browser control via `computer_*` is never an automatic fallback; it requires an explicit separate opt-in approval card warning that whole-window access is not limited to a single tab.
3. **Trusted approval surface (anti-self-approval across every path).**
   - Approvals for computer-use grants, Chrome tab shares, and **Computer & Chrome** settings changes require a **trusted approval path**: either the native Threadlines Electron window via `DesktopIpc` (never reachable from Chrome) or an authenticated remote client session on another device (such as the user's phone), never a web client running inside a Chrome instance with an active automation grant.
   - `DesktopLiveChrome` excludes all Threadlines web/server origins from tab picking and refuses to attach to or navigate onto them.
   - Inside the Swift helper, every mouse, keyboard, and AX mutation refuses `Threadlines.app`'s own PID, macOS security/TCC processes (`SecurityAgent`, `CoreServicesUIAgent`, `UserNotificationCenter`, `com.apple.systempreferences`, `com.apple.keychainaccess`), and Chrome's native remote-debugging consent dialog.
   - Password managers (`1Password`, `Bitwarden`, `Apple Passwords`, `KeePassXC`) are hard-blocked from inventory titles, snapshots, screenshots, and actions by default (no "Always allow").
4. **Outside-work and side-runtime lockdown.** Mirrors `McpDeviceServer.ts` and `outsideToolLimit.ts`:
   - Side runtimes never receive `scope.computer`.
   - Any session marked with `outsideLimit` is rejected on every call (`outsideComputerDetail`).
   - Multi-agent room grants pin `(threadId, participantId, agentId)` so a second agent cannot inherit another agent's grant.
5. **Just-in-time per-app approval.** First call targeting an unapproved `bundleId` posts an inline approval card in the thread with **Allow once**, **Allow for this thread**, **Always allow `<App>`**, and **Deny**.

## MCP tools (`threadlines_computer` at `/mcp/computer`)

Kept small and orthogonal so models choose cleanly without overlap with `threadlines_browser` (the built-in dev preview panel).

| Tool                                                                                                                                                               | Purpose                                                                                                                                                                    |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `computer_apps`                                                                                                                                                    | List running apps (`appName`, `bundleId`, `windowCount`, `approved`); returns window titles, `windowId`s, and `bounds` only for approved apps.                             |
| `computer_snapshot`                                                                                                                                                | Read an approved window's Accessibility tree with `[ref=eN]` and `snapshotId` (optional `ocr: true` for canvas apps via Apple Vision).                                     |
| `computer_screenshot`                                                                                                                                              | Capture one approved `windowId` (or crop inside that window) via ScreenCaptureKit `desktopIndependentWindow`, returned as an MCP image block scaled 1:1 to logical points. |
| `computer_click`                                                                                                                                                   | Click, double-click, or right-click by `ref` + `snapshotId` (prefers background `AXPress`) or window-relative `{x, y}`.                                                    |
| `computer_type`                                                                                                                                                    | Insert text into a `ref` + `snapshotId` (`clear: false` uses `kAXSelectedTextAttribute` or foreground typing; `clear: true` replaces value) or focused field (`submit`).   |
| `computer_press`                                                                                                                                                   | Press keys or shortcuts (`Cmd+K`, `Enter`, `Escape`, arrows) on an approved window after verifying frontmost app and focused window.                                       |
| `computer_drag` / `computer_scroll`                                                                                                                                | Drag between two refs/points or scroll smoothly inside an approved window.                                                                                                 |
| `computer_app`                                                                                                                                                     | Launch an approved app, focus/move/resize a window, or trigger a native menu bar item (`["File", "Export..."]`).                                                           |
| `chrome_connect`                                                                                                                                                   | Ask the user to share one eligible already-open tab in their real Chrome browser (`chrome://inspect/#remote-debugging`) and return its scoped `grantId`.                   |
| `chrome_open_tab`                                                                                                                                                  | Ask the user to open an `http` or `https` URL in a new background Chrome tab locked to that site's origin and return its scoped `grantId`.                                 |
| `chrome_navigate`                                                                                                                                                  | Navigate an approved real Chrome tab to another URL on the exact same origin without re-prompting, advancing `documentGeneration`.                                         |
| `chrome_status` / `chrome_snapshot` / `chrome_screenshot` / `chrome_click` / `chrome_type` / `chrome_press` / `chrome_scroll` / `chrome_select` / `chrome_release` | Scoped real-Chrome tab control reusing `playwrightInjected.js`, with approved-origin console errors and query-stripped failed-request URLs.                                |

Provider instructions set the clear tier order: use the built-in `threadlines_browser` panel for localhost and dev previews, use `chrome_*` when the user's real Chrome session, passkeys, or extensions are needed, and use `computer_*` for native Mac apps.

## Threadlines app UX integration

Owned by Opus 5.5 during implementation, following `docs/design/design-language.md` and `docs/design/polish-checklist.md`:

- **Settings -> Computer & Chrome** (in the Agents cluster of `apps/web/src/components/settings/settingsNavigation.ts`, next to `Devices`):
  - **Control Mac apps** switch + two live permission rows (**Screen Recording**, **Accessibility**).
  - **Screen Recording readiness states (verified live by the helper, not just `getMediaAccessStatus`):**
    1. `Not granted` with **Open System Settings** button.
    2. `Relaunch required` (when macOS reports the toggle enabled after launch or `SCShareableContent` still fails until restart, matching `DesktopScreenCapture.ts`) with a **Quit and reopen Threadlines** button (noting `Electron.app` during local dev).
    3. `Ready` (green indicator only after a live `SCShareableContent` probe succeeds).
    4. `Restricted` (managed macOS policy explanation).
  - **Control real Chrome** switch + live browser rows (`Connected` with a **Disconnect** button, `Ready`, `Turn on in Chrome`, `Needs Chrome folder permission`, or `Chrome not open`) + one-click **Open Chrome setting** / **Refresh** actions.
  - **Always-allowed apps** and **Blocked apps** lists with one-click remove/reset.
- **In-thread approval cards.** Per-app approval card (`Allow once`, `Allow for this thread`, `Always allow`, `Deny`), Chrome connecting cue (`Click Allow in <Browser>` with `Cancel`), compact searchable Chrome tab picker with focus auto-refresh and `Refresh`, new-tab open card (`Deny`, `Open once`, `Open for this thread`), and cross-origin redirect confirmation card (`Stop`, `Follow`), executable only from trusted desktop or paired remote clients.
- **In-thread live control bar (above the composer).** Appears only while at least one grant is active, naming the agent, target app or Chrome site and browser, background or foreground mode, last action label, **Pause**, and **Stop**.
- **Desktop tray menu.** Adds an active-control indicator and top-level **Stop agent control** action when any grant is active.

## Packaging, signing, and notarization

- **Source:** `apps/desktop/native/macos/computer-use/` (Swift Package, macOS 14+ deployment target).
- **Build:** `apps/desktop/scripts/build-macos-computer-use.mjs` compiles the binary into `apps/desktop/dist-native/threadlines-computer-use` on macOS (content-hash cached so incremental `vp build` stays fast) and no-ops cleanly on Windows/Linux.
- **Release bundling:** `scripts/build-desktop-artifact.ts` stages `threadlines-computer-use` into `macConfig.extraResources` (`to: "bin/threadlines-computer-use"`). `electron-builder` signs it with Hardened Runtime and `entitlements.mac.inherit.plist`, and `apps/desktop/resources/notarize-after-sign.cjs` notarizes the bundle with it inside.
- **Dev mode:** When running unpacked via `vp dev`, `DesktopComputerUse` resolves `apps/desktop/dist-native/threadlines-computer-use` directly and notes in Settings that macOS permissions attach to `Electron` during local dev.

## Phased delivery and verification

1. **Phase 1: Native macOS Swift helper, overlays, and desktop loopback bridge**
   - Build `apps/desktop/native/macos/computer-use/` + `apps/desktop/src/computerUse/` + `DesktopOverlayCoordinator` + `DesktopControlServer` wired through `DesktopBackendBootstrap`.
   - Verify on macOS:
     - Window-only `ScreenCaptureKit` capture excludes overlapping windows (`desktopIndependentWindow`).
     - Background `AXPress` runs without stealing focus; `computer_type` with `clear: false` inserts cleanly into existing text and partial selections without wiping drafts.
     - Vision OCR locates text on a canvas window; `computer_apps` hides titles of unapproved apps.
     - Desktop-wide foreground lock prevents two concurrent grants from interleaving input; held buttons and modifiers release cleanly on cancel/yield.
     - Human click, scroll, keypress, or >12pt mouse move immediately returns `USER_TOOK_CONTROL`.
     - Click-through virtual pointer, target window border, and floating Stop pill tear down immediately on Stop, provider session stop, backend crash, macOS sleep/lock, and Electron `SIGKILL`.
     - Self-click block rejects `Threadlines.app`'s PID, `SecurityAgent`, `CoreServicesUIAgent`, and password managers.
2. **Phase 2: Zero-extension real Chrome CDP controller**
   - Build `apps/desktop/src/liveChrome/` with `urlSanitizer.ts` (origin-only popups, origin+path failed requests) and reuse of `apps/desktop/src/preview/{injectedRuntime,keyEvents,screenshotFit}.ts`.
   - Verify with unit tests and live Chrome for Testing e2e tests (`DevToolsActivePort` discovery, Threadlines-origin exclusion, single-tab isolation, unified browser policy, cross-origin/sandboxed iframe block, occlusion rejection, diagnostics filtering, origin-change release, mid-submit `OUTCOME_UNKNOWN`, and floating Stop pill activation for Chrome-only grants).
3. **Phase 3: Server MCP endpoint (`threadlines_computer`), trusted approvals, and provider wiring**
   - Add contracts (`packages/contracts/src/computerUse.ts`, `desktopBootstrap.ts`, `settings.ts`), `apps/server/src/mcp/McpComputerServer.ts`, handlers, session-revocation + lease heartbeats, `outsideToolLimit` enforcement, and provider adapter registration (Claude, Codex, ACP, Pi, Cursor, Muse, OpenCode).
   - Verify with `McpHttpServer.test.ts`-style endpoint tests covering bearer scoping, side-runtime rejection, `outsideLimit` blocking, room participant pinning, trusted-client approval rejection from Chrome-hosted tabs, and image content blocks.
4. **Phase 4: Settings UI, inline approval cards, live control bar, and tray Stop control (Opus 5.5)**
   - Implement `Settings -> Computer & Chrome` (including live `SCShareableContent` probe + `Relaunch required` state), inline approval and tab-picker cards, live composer bar, tray Stop item, and visual polish in light and dark modes verified with `@threadlines/web#test:browser`.
5. **Phase 5: macOS packaging and notarization integration**
   - Wire universal Swift binary build into `scripts/build-desktop-artifact.ts` and extend `scripts/build-desktop-artifact.test.ts`.
