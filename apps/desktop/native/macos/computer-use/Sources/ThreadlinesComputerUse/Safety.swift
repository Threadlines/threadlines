import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

@_silgen_name("_AXUIElementGetWindow")
func _AXUIElementGetWindow(_ element: AXUIElement, _ outWindowId: UnsafeMutablePointer<CGWindowID>) -> AXError

enum SafetyGuard {
  static let blockedBundlePrefixes: [String] = [
    "com.1password.",
    "com.agilebits.",
    "com.bitwarden.",
    "dev.threadlines.",
    "com.threadlines.",
  ]

  static let blockedExactBundleIds: Set<String> = [
    "com.apple.Passwords",
    "com.apple.keychainaccess",
    "com.apple.systempreferences",
    "org.keepassxc.keepassxc",
    "com.apple.SecurityAgent",
    "com.apple.CoreServicesUIAgent",
    "com.apple.UserNotificationCenter",
    "com.apple.universalaccessAuthWarn",
  ]

  static let blockedSecurityProcessNames: Set<String> = [
    "SecurityAgent",
    "CoreServicesUIAgent",
    "UserNotificationCenter",
    "System Settings",
    "System Preferences",
    "Keychain Access",
    "Passwords",
    "universalAccessAuthWarn",
    "AuthorizationHost",
    "TCC",
  ]

  static let chromiumBundleIds: Set<String> = [
    "com.google.chrome",
    "com.google.chrome.beta",
    "com.google.chrome.canary",
    "com.google.chrome.dev",
    "com.google.chrome.for.testing",
    "org.chromium.chromium",
    "org.chromium.chromium.dev",
    "com.brave.browser",
    "com.brave.browser.beta",
    "com.brave.browser.nightly",
    "com.microsoft.edgemac",
    "com.microsoft.edgemac.beta",
    "com.microsoft.edgemac.dev",
    "com.microsoft.edgemac.canary",
    "company.thebrowser.browser",
    "company.thebrowser.dia",
    "com.operasoftware.opera",
    "com.vivaldi.vivaldi",
    "com.microsoft.vscode",
    "com.tinyspeck.slackmacgap",
    "com.linear",
    "notion.id",
    "com.hnc.discord",
  ]

  static func isChromiumBundle(_ bundleId: String) -> Bool {
    chromiumBundleIds.contains(bundleId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased())
  }

  static let consentDialogTitleSnippets: [String] = [
    "allow remote debugging",
    "remote debugging",
    "would like to access data from other apps",
    "would like to control this computer",
    "would like to record this computer",
  ]

  static func isBundleBlocked(_ bundleId: String) -> Bool {
    let lower = bundleId.lowercased()
    if blockedExactBundleIds.contains(where: { $0.lowercased() == lower }) {
      return true
    }
    return blockedBundlePrefixes.contains(where: { lower.hasPrefix($0.lowercased()) })
  }

  static func isProcessBlocked(
    pid: pid_t,
    bundleId: String?,
    processName: String?,
    ownerPid: pid_t,
    allowElectronDevSelfBypass: Bool = false
  ) -> Bool {
    if pid == getpid() || pid == ownerPid {
      return true
    }
    if let name = processName, blockedSecurityProcessNames.contains(name) {
      return true
    }
    if let bid = bundleId {
      if allowElectronDevSelfBypass && bid == "com.github.Electron" {
        return false
      }
      if isBundleBlocked(bid) {
        return true
      }
    }
    return false
  }

  static func assertTargetAllowed(
    pid: pid_t,
    bundleId: String,
    windowId: CGWindowID?,
    ownerPid: pid_t
  ) throws {
    if pid == getpid() || pid == ownerPid {
      throw HelperErrorPayload(
        code: .targetBlocked,
        message: "Actions targeting Threadlines itself are blocked.",
        retryable: false
      )
    }

    guard let running = NSRunningApplication(processIdentifier: pid),
      let liveBundleId = running.bundleIdentifier,
      !liveBundleId.isEmpty
    else {
      throw HelperErrorPayload(
        code: .targetNotFound,
        message: "Could not verify bundle identity for target process \(pid).",
        retryable: false
      )
    }
    let liveName = running.localizedName

    // Enforce exact binding between live PID and the approved grant's bundleId.
    if liveBundleId.lowercased() != bundleId.lowercased() {
      throw HelperErrorPayload(
        code: .targetBlocked,
        message: "Process \(pid) belongs to '\(liveBundleId)', not approved bundle '\(bundleId)'.",
        retryable: false
      )
    }

    if isProcessBlocked(pid: pid, bundleId: liveBundleId, processName: liveName, ownerPid: ownerPid) {
      throw HelperErrorPayload(
        code: .targetBlocked,
        message: "Target application '\(liveBundleId)' is protected and cannot be controlled.",
        retryable: false
      )
    }

    if let wid = windowId, let info = windowInfo(for: wid) {
      if info.ownerPid != pid {
        throw HelperErrorPayload(
          code: .targetNotFound,
          message: "Window \(wid) does not belong to process \(pid).",
          retryable: false
        )
      }
      let titleLower = info.title.lowercased()
      for snippet in consentDialogTitleSnippets {
        if titleLower.contains(snippet) {
          throw HelperErrorPayload(
            code: .targetBlocked,
            message: "System or browser permission prompts cannot be controlled by an agent.",
            retryable: false
          )
        }
      }
    }
  }

  struct RawWindowInfo {
    let windowId: CGWindowID
    let ownerPid: pid_t
    let ownerName: String
    let title: String
    let bounds: CGRect
    let layer: Int
    let alpha: Double
    let isOnScreen: Bool
  }

  static func listOnScreenWindows() -> [RawWindowInfo] {
    guard
      let rawList = CGWindowListCopyWindowInfo(
        [.optionOnScreenOnly, .excludeDesktopElements],
        kCGNullWindowID
      ) as? [[String: Any]]
    else {
      return []
    }
    var out: [RawWindowInfo] = []
    out.reserveCapacity(rawList.count)
    for entry in rawList {
      guard
        let widNum = entry[kCGWindowNumber as String] as? NSNumber,
        let pidNum = entry[kCGWindowOwnerPID as String] as? NSNumber,
        let layerNum = entry[kCGWindowLayer as String] as? NSNumber,
        let boundsDict = entry[kCGWindowBounds as String] as? NSDictionary,
        let bounds = CGRect(dictionaryRepresentation: boundsDict)
      else {
        continue
      }
      let ownerName = (entry[kCGWindowOwnerName as String] as? String) ?? ""
      let title = (entry[kCGWindowName as String] as? String) ?? ""
      let alpha = (entry[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0
      let onScreen = (entry[kCGWindowIsOnscreen as String] as? Bool) ?? true
      out.append(
        RawWindowInfo(
          windowId: CGWindowID(widNum.uint32Value),
          ownerPid: pid_t(pidNum.int32Value),
          ownerName: ownerName,
          title: title,
          bounds: bounds,
          layer: layerNum.intValue,
          alpha: alpha,
          isOnScreen: onScreen
        )
      )
    }
    return out
  }

  static func windowInfo(for windowId: CGWindowID) -> RawWindowInfo? {
    guard
      let rawList = CGWindowListCopyWindowInfo([.optionIncludingWindow], windowId)
        as? [[String: Any]],
      let entry = rawList.first,
      let pidNum = entry[kCGWindowOwnerPID as String] as? NSNumber,
      let layerNum = entry[kCGWindowLayer as String] as? NSNumber,
      let boundsDict = entry[kCGWindowBounds as String] as? NSDictionary,
      let bounds = CGRect(dictionaryRepresentation: boundsDict)
    else {
      return nil
    }
    return RawWindowInfo(
      windowId: windowId,
      ownerPid: pid_t(pidNum.int32Value),
      ownerName: (entry[kCGWindowOwnerName as String] as? String) ?? "",
      title: (entry[kCGWindowName as String] as? String) ?? "",
      bounds: bounds,
      layer: layerNum.intValue,
      alpha: (entry[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0,
      isOnScreen: (entry[kCGWindowIsOnscreen as String] as? Bool) ?? false
    )
  }

  private static let blockedHitOverlayRoles: Set<String> = [
    "AXMenu",
    "AXMenuItem",
    "AXMenuBar",
    "AXMenuBarItem",
    "AXPopover",
    "AXSheet",
  ]

  private static func axRole(of element: AXUIElement) -> String? {
    var ref: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, kAXRoleAttribute as CFString, &ref) == .success,
      let role = ref as? String
    else {
      return nil
    }
    return role
  }

  /// Queries macOS Accessibility hit-testing at `globalPoint` and returns true
  /// only when WindowServer routes clicks into the exact target window (never a
  /// menu, popover, sheet, or sibling window of the same app).
  private static func hitTestMatchesTargetWindow(
    at globalPoint: CGPoint,
    pid: pid_t,
    windowId: CGWindowID
  ) -> Bool {
    let sys = AXUIElementCreateSystemWide()
    var hitElem: AXUIElement?
    let err = AXUIElementCopyElementAtPosition(
      sys,
      Float(globalPoint.x),
      Float(globalPoint.y),
      &hitElem
    )
    guard err == .success, let elem = hitElem else {
      return false
    }
    var hitPid: pid_t = 0
    guard AXUIElementGetPid(elem, &hitPid) == .success, hitPid == pid else {
      return false
    }

    var cursor: AXUIElement = elem
    var resolvedWindow: AXUIElement? = nil
    for _ in 0..<24 {
      if let role = axRole(of: cursor) {
        if blockedHitOverlayRoles.contains(role) {
          return false
        }
        if role == (kAXWindowRole as String) {
          resolvedWindow = cursor
          break
        }
      }
      var parentRef: CFTypeRef?
      guard
        AXUIElementCopyAttributeValue(cursor, kAXParentAttribute as CFString, &parentRef)
          == .success,
        let nextParent = parentRef
      else {
        break
      }
      cursor = nextParent as! AXUIElement
    }

    if resolvedWindow == nil {
      var winRef: CFTypeRef?
      if AXUIElementCopyAttributeValue(elem, kAXWindowAttribute as CFString, &winRef) == .success,
        let win = winRef
      {
        resolvedWindow = (win as! AXUIElement)
      }
    }

    guard let winElem = resolvedWindow else {
      return false
    }
    if let winRole = axRole(of: winElem), blockedHitOverlayRoles.contains(winRole) {
      return false
    }
    var hitWid: CGWindowID = 0
    guard _AXUIElementGetWindow(winElem, &hitWid) == .success else {
      return false
    }
    return hitWid == windowId
  }

  /// Returns true when `windowId` is currently on-screen and not overlapped
  /// (even partially) by any normal or floating app window in front of it, so
  /// target borders never float over unrelated apps.
  static func isWindowVisibleToUser(windowId: CGWindowID, selfPid: pid_t) -> Bool {
    let windows = listOnScreenWindows()
    guard let target = windows.first(where: { $0.windowId == windowId }),
      target.isOnScreen,
      target.bounds.width > 10,
      target.bounds.height > 10
    else {
      return false
    }
    for win in windows {
      if win.ownerPid == selfPid {
        continue
      }
      if win.bounds.width < 2 || win.bounds.height < 2 || win.alpha < 0.05 {
        continue
      }
      if win.windowId == windowId {
        return true
      }
      // Ignore macOS system shell layers (Dock at 20, Window Server / Screenshot at 24,
      // MenuBarAgent at 26, loginwindow at 2001+). Only normal and floating app windows
      // (layers 0..<20) occlude the target window border.
      if win.layer >= 20 {
        continue
      }
      if win.layer >= 0 && win.bounds.intersects(target.bounds) {
        return false
      }
    }
    return false
  }

  /// Returns true when `globalPoint` lies inside `windowId` and the arrow cursor
  /// footprint at `globalPoint` is not covered by any normal or floating app window
  /// (layers 0..<20) stacked in front of `windowId`. Keeps virtual pointers from
  /// floating over unrelated apps the user is actively viewing.
  static func isPointVisibleOnWindow(
    windowId: CGWindowID,
    globalPoint: CGPoint,
    selfPid: pid_t
  ) -> Bool {
    let windows = listOnScreenWindows()
    guard let target = windows.first(where: { $0.windowId == windowId }),
      target.isOnScreen,
      target.bounds.width > 10,
      target.bounds.height > 10,
      target.bounds.contains(globalPoint)
    else {
      return false
    }
    // Cover the full rendered 48x48 click ping ring centered on globalPoint (radius 24pt)
    // plus the arrow body so neither the cursor nor its pulse ring overlaps an app in front.
    let cursorFootprint = CGRect(
      x: globalPoint.x - 24,
      y: globalPoint.y - 24,
      width: 48,
      height: 48
    )
    for win in windows {
      if win.ownerPid == selfPid {
        continue
      }
      if win.bounds.width < 2 || win.bounds.height < 2 || win.alpha < 0.05 {
        continue
      }
      if win.windowId == windowId {
        return true
      }
      if win.layer >= 20 {
        continue
      }
      if win.layer >= 0 && (win.bounds.contains(globalPoint) || win.bounds.intersects(cursorFootprint)) {
        return false
      }
    }
    return false
  }

  /// Verifies the target window is the topmost interactive window at a global Quartz screen point.
  static func verifyWindowFrontmostAtPoint(
    windowId: CGWindowID,
    pid: pid_t,
    globalPoint: CGPoint,
    ownerPid: pid_t
  ) throws {
    let selfPid = getpid()
    let windows = listOnScreenWindows()
    var cachedHitMatchesTarget: Bool? = nil
    let hitMatchesTarget = { () -> Bool in
      if let cached = cachedHitMatchesTarget {
        return cached
      }
      let matched = hitTestMatchesTargetWindow(at: globalPoint, pid: pid, windowId: windowId)
      cachedHitMatchesTarget = matched
      return matched
    }

    for win in windows {
      // Skip our own click-through overlays.
      if win.ownerPid == selfPid {
        continue
      }
      if win.bounds.width < 2 || win.bounds.height < 2 {
        continue
      }
      if !win.bounds.contains(globalPoint) {
        continue
      }
      if win.ownerPid == ownerPid {
        throw HelperErrorPayload(
          code: .targetBlocked,
          message: "Point is covered by a Threadlines window; refusing to click.",
          retryable: false
        )
      }
      if blockedSecurityProcessNames.contains(win.ownerName) {
        throw HelperErrorPayload(
          code: .targetBlocked,
          message: "Point is covered by macOS security UI (\(win.ownerName)); refusing to click.",
          retryable: false
        )
      }
      if win.windowId == windowId && win.ownerPid == pid {
        return
      }
      // System shell overlays (e.g. Dock at layer 20, Screenshot/Window Server at layer 24,
      // MenuBarAgent at layer 26, loginwindow at layer 2001+) and nearly transparent helper
      // windows can cover the screen with ignoresMouseEvents=true. Confirm via Accessibility
      // hit-test that WindowServer routes clicks at this point into the exact target window
      // (never a menu, popover, sheet, or sibling window).
      if win.layer >= 20 || win.alpha < 0.05 {
        if hitMatchesTarget() {
          continue
        }
      }
      // Another interactive window (dialog, popover, menu, or app) is covering this point.
      if win.layer >= 0 {
        throw HelperErrorPayload(
          code: .windowOccluded,
          message: "Target point is covered by '\(win.ownerName)'; refusing to click.",
          retryable: true
        )
      }
    }
    throw HelperErrorPayload(
      code: .targetNotFound,
      message: "Target window \(windowId) is not visible at the requested coordinates.",
      retryable: false
    )
  }

  /// Verifies both frontmost application PID and focused AXWindow match the intended target
  /// before any foreground keyboard event is dispatched.
  static func verifyFocusedWindow(pid: pid_t, windowId: CGWindowID) throws {
    guard let front = NSWorkspace.shared.frontmostApplication, front.processIdentifier == pid else {
      throw HelperErrorPayload(
        code: .windowOccluded,
        message: "Target application is no longer frontmost; refusing to send keyboard input.",
        retryable: true
      )
    }

    let appEl = AXUIElementCreateApplication(pid)
    var focusedWinRef: CFTypeRef?
    let err = AXUIElementCopyAttributeValue(appEl, kAXFocusedWindowAttribute as CFString, &focusedWinRef)
    guard err == .success, let ref = focusedWinRef else {
      throw HelperErrorPayload(
        code: .windowOccluded,
        message: "Could not verify the focused window for the target app.",
        retryable: true
      )
    }
    let focusedWin = ref as! AXUIElement
    var focusedWid: CGWindowID = 0
    guard _AXUIElementGetWindow(focusedWin, &focusedWid) == .success else {
      throw HelperErrorPayload(
        code: .windowOccluded,
        message: "Could not determine the focused window ID; refusing to send keyboard input.",
        retryable: true
      )
    }
    if focusedWid != windowId {
      throw HelperErrorPayload(
        code: .windowOccluded,
        message: "Another window in the target app currently has keyboard focus.",
        retryable: true
      )
    }
  }
}
