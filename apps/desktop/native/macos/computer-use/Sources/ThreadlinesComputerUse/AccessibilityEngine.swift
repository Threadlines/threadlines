import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

struct CachedTarget {
  let element: AXUIElement?
  let role: String
  let actions: [String]
  let windowRelativeBounds: CGRect?
}

struct CachedSnapshot {
  let snapshotId: String
  let pid: pid_t
  let windowId: CGWindowID
  let windowBounds: CGRect
  let targets: [String: CachedTarget]
}

enum BackgroundTypeOutcome {
  case succeeded(detail: String)
  case insertedNeedsSubmit(detail: String)
  case needsForeground(reason: String)
  case partialOutcomeUnknown(detail: String)
}

final class AccessibilityEngine {
  private let lock = NSLock()
  private var snapshotsByWindow: [CGWindowID: [CachedSnapshot]] = [:]
  private let maxSnapshotsPerWindow = 3

  func assertAccessibilityGranted() throws {
    if !AXIsProcessTrusted() {
      throw HelperErrorPayload(
        code: .permissionDenied,
        message: "Accessibility permission is required to inspect or control Mac apps.",
        retryable: false
      )
    }
  }

  func findAXWindow(pid: pid_t, windowId: CGWindowID, bundleId: String) throws -> (
    appElement: AXUIElement, windowElement: AXUIElement, windowBounds: CGRect
  ) {
    try assertAccessibilityGranted()
    let appEl = AXUIElementCreateApplication(pid)

    // Wake Chromium and Electron accessibility trees without requiring VoiceOver.
    if SafetyGuard.isChromiumBundle(bundleId) {
      AXUIElementSetAttributeValue(appEl, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    }

    let rawInfo = SafetyGuard.windowInfo(for: windowId)
    var windowsRef: CFTypeRef?
    let err = AXUIElementCopyAttributeValue(appEl, kAXWindowsAttribute as CFString, &windowsRef)
    guard err == .success, let axWindows = windowsRef as? [AXUIElement], !axWindows.isEmpty else {
      throw HelperErrorPayload(
        code: .targetNotFound,
        message: "Could not read accessibility windows for \(bundleId) (pid \(pid)).",
        retryable: false
      )
    }

    // Primary match: exact CGWindowID match via _AXUIElementGetWindow.
    for win in axWindows {
      var wid: CGWindowID = 0
      if _AXUIElementGetWindow(win, &wid) == .success && wid == windowId {
        let bounds = Self.readFrame(of: win) ?? rawInfo?.bounds ?? .zero
        return (appEl, win, bounds)
      }
    }

    // Fallback: match by frame + title when _AXUIElementGetWindow is unavailable.
    if let info = rawInfo {
      for win in axWindows {
        let title = Self.readString(win, kAXTitleAttribute) ?? ""
        if let frame = Self.readFrame(of: win),
          abs(frame.origin.x - info.bounds.origin.x) <= 4,
          abs(frame.origin.y - info.bounds.origin.y) <= 4,
          abs(frame.size.width - info.bounds.size.width) <= 4,
          abs(frame.size.height - info.bounds.size.height) <= 4,
          (info.title.isEmpty || title == info.title)
        {
          return (appEl, win, frame)
        }
      }
    }

    throw HelperErrorPayload(
      code: .targetNotFound,
      message: "Window \(windowId) could not be matched in the Accessibility tree.",
      retryable: false
    )
  }

  func snapshotWindow(params: SnapshotParams, ownerPid: pid_t) async throws -> SnapshotResult {
    try SafetyGuard.assertTargetAllowed(
      pid: params.pid,
      bundleId: params.bundleId,
      windowId: params.windowId,
      ownerPid: ownerPid
    )
    let (_, axWindow, winBounds) = try findAXWindow(
      pid: params.pid,
      windowId: params.windowId,
      bundleId: params.bundleId
    )

    let maxDepth = min(max(params.maxDepth ?? 14, 1), 24)
    let maxNodes = min(max(params.maxNodes ?? 350, 20), 800)

    var nodes: [SnapshotNode] = []
    var targets: [String: CachedTarget] = [:]
    var nextRef = 1
    var truncated = false

    let decorativeRoles: Set<String> = [
      "AXGroup",
      "AXGenericElement",
      "AXScrollArea",
      "AXSplitGroup",
      "AXLayoutArea",
      "AXLayoutItem",
      "AXSection",
    ]

    func walk(_ element: AXUIElement, depth: Int) {
      if depth > maxDepth { return }
      if nodes.count >= maxNodes {
        truncated = true
        return
      }

      let role = Self.readString(element, kAXRoleAttribute) ?? "AXUnknown"
      let title = Self.readString(element, kAXTitleAttribute)
        ?? Self.readString(element, kAXDescriptionAttribute)
        ?? Self.readString(element, kAXHelpAttribute)
      let value = Self.readValuePreview(element)
      let actions = Self.readActions(element)
      let globalFrame = Self.readFrame(of: element)
      let relRect: CGRect? = globalFrame.map { frame in
        CGRect(
          x: frame.origin.x - winBounds.origin.x,
          y: frame.origin.y - winBounds.origin.y,
          width: frame.size.width,
          height: frame.size.height
        )
      }

      let hasText = (title != nil && !title!.isEmpty) || (value != nil && !value!.isEmpty)
      let isInteractive = actions.contains("AXPress") || actions.contains("AXConfirm")
        || actions.contains("AXShowMenu") || role == "AXButton" || role == "AXTextField"
        || role == "AXTextArea" || role == "AXSearchField" || role == "AXCheckBox"
        || role == "AXRadioButton" || role == "AXPopUpButton" || role == "AXComboBox"
        || role == "AXLink" || role == "AXTab" || role == "AXMenuItem" || role == "AXSlider"

      let shouldInclude = (depth == 0) || isInteractive || (hasText && !decorativeRoles.contains(role))

      if shouldInclude {
        let ref = "e\(nextRef)"
        nextRef += 1
        let enabled = Self.readBool(element, kAXEnabledAttribute)
        let focused = Self.readBool(element, kAXFocusedAttribute)
        let checked = Self.readChecked(element, role: role)

        nodes.append(
          SnapshotNode(
            ref: ref,
            role: role,
            title: title?.prefix(160).description,
            value: value?.prefix(200).description,
            enabled: enabled,
            focused: focused,
            checked: checked,
            actions: actions,
            bounds: relRect.map {
              LogicalRect(
                x: Double($0.origin.x),
                y: Double($0.origin.y),
                width: Double($0.size.width),
                height: Double($0.size.height)
              )
            }
          )
        )
        targets[ref] = CachedTarget(
          element: element,
          role: role,
          actions: actions,
          windowRelativeBounds: relRect
        )
      }

      var childrenRef: CFTypeRef?
      if AXUIElementCopyAttributeValue(element, kAXChildrenAttribute as CFString, &childrenRef) == .success,
        let children = childrenRef as? [AXUIElement]
      {
        for child in children {
          if nodes.count >= maxNodes {
            truncated = true
            break
          }
          walk(child, depth: depth + 1)
        }
      }
    }

    walk(axWindow, depth: 0)

    var ocrItems: [OcrItem]?
    if params.includeOcr == true {
      let (cgImage, frame) = try await CaptureAndOcr.captureWindowImage(
        windowId: params.windowId,
        pid: params.pid,
        bundleId: params.bundleId,
        ownerPid: ownerPid
      )
      let items = try CaptureAndOcr.runVisionOcr(on: cgImage, windowBounds: frame)
      ocrItems = items
      for item in items {
        targets[item.ref] = CachedTarget(
          element: nil,
          role: "OCRText",
          actions: [],
          windowRelativeBounds: CGRect(
            x: item.bounds.x,
            y: item.bounds.y,
            width: item.bounds.width,
            height: item.bounds.height
          )
        )
      }
    }

    let snapshotId: String = lock.withLock {
      let id = "snap_\(UUID().uuidString)"
      let entry = CachedSnapshot(
        snapshotId: id,
        pid: params.pid,
        windowId: params.windowId,
        windowBounds: winBounds,
        targets: targets
      )
      var list = snapshotsByWindow[params.windowId] ?? []
      list.append(entry)
      if list.count > maxSnapshotsPerWindow {
        list.removeFirst(list.count - maxSnapshotsPerWindow)
      }
      snapshotsByWindow[params.windowId] = list
      return id
    }

    return SnapshotResult(
      snapshotId: snapshotId,
      windowId: params.windowId,
      windowBounds: LogicalRect(
        x: Double(winBounds.origin.x),
        y: Double(winBounds.origin.y),
        width: Double(winBounds.size.width),
        height: Double(winBounds.size.height)
      ),
      nodes: nodes,
      ocrItems: ocrItems,
      truncated: truncated
    )
  }

  func resolveRef(
    pid: pid_t,
    windowId: CGWindowID,
    snapshotId: String,
    ref: String
  ) throws -> (snapshot: CachedSnapshot, target: CachedTarget) {
    let found: CachedSnapshot? = lock.withLock {
      snapshotsByWindow[windowId]?.first(where: { $0.snapshotId == snapshotId })
    }
    guard let snapshot = found, snapshot.pid == pid else {
      throw HelperErrorPayload(
        code: .staleSnapshot,
        message: "Snapshot '\(snapshotId)' is stale or expired. Take a fresh snapshot before acting.",
        retryable: false
      )
    }
    guard let target = snapshot.targets[ref] else {
      throw HelperErrorPayload(
        code: .targetNotFound,
        message: "Ref '\(ref)' does not exist in snapshot '\(snapshotId)'.",
        retryable: false
      )
    }
    return (snapshot, target)
  }

  /// Resolves the live global screen center of an AX element (preferring live bounds over cached).
  func liveGlobalCenter(target: CachedTarget, fallbackWindowBounds: CGRect) -> CGPoint? {
    if let el = target.element, let frame = Self.readFrame(of: el), frame.width > 0, frame.height > 0 {
      return CGPoint(x: frame.midX, y: frame.midY)
    }
    if let rel = target.windowRelativeBounds, rel.width > 0, rel.height > 0 {
      return CGPoint(
        x: fallbackWindowBounds.origin.x + rel.midX,
        y: fallbackWindowBounds.origin.y + rel.midY
      )
    }
    return nil
  }

  func foregroundTypingPoint(target: CachedTarget, windowBounds: CGRect) throws -> CGPoint {
    // Only OCR refs lack an AX element. Never click a cached position for a vanished field.
    let frame: CGRect?
    if let element = target.element {
      frame = Self.readFrame(of: element)
    } else {
      frame = target.windowRelativeBounds?.offsetBy(dx: windowBounds.minX, dy: windowBounds.minY)
    }
    guard let frame, !frame.isEmpty else {
      throw HelperErrorPayload(
        code: .targetNotFound, message: "The requested field has no clickable position.", retryable: false
      )
    }
    return CGPoint(x: frame.midX, y: frame.midY)
  }

  func performBackgroundClick(target: CachedTarget, button: String, doubleClick: Bool) throws -> Bool {
    guard !doubleClick, let el = target.element else { return false }
    let action: String
    if button == "right" && target.actions.contains("AXShowMenu") {
      action = kAXShowMenuAction
    } else if button == "left" && target.actions.contains("AXPress") {
      action = kAXPressAction
    } else if button == "left" && target.actions.contains("AXConfirm") {
      action = kAXConfirmAction
    } else {
      return false
    }
    let result = AXUIElementPerformAction(el, action as CFString)
    switch result {
    case .success: return true
    case .actionUnsupported, .notImplemented: return false
    default:
      throw HelperErrorPayload(
        code: .outcomeUnknown,
        message: "The app did not confirm the click. Inspect the window before retrying.",
        retryable: false,
        inspectBeforeRetry: true
      )
    }
  }

  /// Non-destructive background typing:
  /// - `clear: true` replaces `kAXValueAttribute` when settable on an editable text control.
  /// - `clear: false` NEVER overwrites `kAXValueAttribute`. It tries `kAXSelectedTextAttribute`
  ///   and verifies it did not wipe existing text; otherwise requests Tier 2 foreground typing.
  func performBackgroundType(
    target: CachedTarget,
    text: String,
    clear: Bool,
    submit: Bool
  ) -> BackgroundTypeOutcome {
    guard let el = target.element else {
      return .needsForeground(reason: "Target ref is not an Accessibility element.")
    }

    let editableRoles: Set<String> = [
      "AXTextField",
      "AXTextArea",
      "AXSearchField",
      "AXComboBox",
    ]
    if !editableRoles.contains(target.role) {
      return .needsForeground(reason: "Role '\(target.role)' is not a direct AX text control.")
    }

    if clear {
      var settable: DarwinBoolean = false
      let canSet = AXUIElementIsAttributeSettable(el, kAXValueAttribute as CFString, &settable) == .success
        && settable.boolValue
      guard canSet else {
        return .needsForeground(reason: "AXValue is not settable on this control.")
      }
      let result = AXUIElementSetAttributeValue(el, kAXValueAttribute as CFString, text as CFTypeRef)
      switch result {
      case .success: break
      case .attributeUnsupported, .notImplemented:
        return .needsForeground(reason: "This control does not support background editing.")
      default:
        return .partialOutcomeUnknown(detail: "The app did not confirm the edit. Inspect the field before retrying.")
      }
      guard Self.readString(el, kAXValueAttribute) == text else {
        return .partialOutcomeUnknown(detail: "Could not verify the replacement. Inspect the field before retrying.")
      }
      if submit { return confirmEdit(target: target, element: el) }
      return .succeeded(detail: "Replaced text via AXValue in background.")
    }

    // clear == false: insert at caret or replace selection ONLY via kAXSelectedTextAttribute.
    var selSettable: DarwinBoolean = false
    let canSetSelected = AXUIElementIsAttributeSettable(
      el,
      kAXSelectedTextAttribute as CFString,
      &selSettable
    ) == .success && selSettable.boolValue
    guard canSetSelected else {
      return .needsForeground(reason: "Control does not support settable AXSelectedText.")
    }

    // Require a readable AXValue AND a strictly decoded, in-bounds AXSelectedTextRange
    // BEFORE mutating so we can compute the exact expected outcome and safely verify rollback.
    guard let beforeValue = Self.readString(el, kAXValueAttribute) else {
      return .needsForeground(reason: "Control AXValue is unreadable before background insertion.")
    }

    var rangeRef: CFTypeRef?
    let hasRange = AXUIElementCopyAttributeValue(
      el,
      kAXSelectedTextRangeAttribute as CFString,
      &rangeRef
    ) == .success && rangeRef != nil
    var beforeRange = CFRange(location: -1, length: -1)
    let decodedRange: Bool
    if hasRange, let r = rangeRef, CFGetTypeID(r) == AXValueGetTypeID() {
      decodedRange = AXValueGetValue(r as! AXValue, .cfRange, &beforeRange)
    } else {
      decodedRange = false
    }
    let beforeUtf16Count = beforeValue.utf16.count
    guard
      decodedRange,
      beforeRange.location >= 0,
      beforeRange.length >= 0,
      beforeRange.location <= beforeUtf16Count,
      beforeRange.length <= beforeUtf16Count - beforeRange.location
    else {
      return .needsForeground(
        reason: "Control has no readable in-bounds AXSelectedTextRange."
      )
    }

    let expectedValue = (beforeValue as NSString).replacingCharacters(
      in: NSRange(location: beforeRange.location, length: beforeRange.length),
      with: text
    )

    let setErr = AXUIElementSetAttributeValue(
      el,
      kAXSelectedTextAttribute as CFString,
      text as CFTypeRef
    )
    switch setErr {
    case .success: break
    case .attributeUnsupported, .notImplemented:
      return .needsForeground(reason: "This control does not support background editing.")
    default:
      return .partialOutcomeUnknown(detail: "The app did not confirm the insertion. Inspect the field before retrying.")
    }

    guard let afterValue = Self.readString(el, kAXValueAttribute) else {
      return .partialOutcomeUnknown(
        detail:
          "Background text insertion was sent, but the control's AXValue could not be read back to verify whether it applied; inspect the window before retrying."
      )
    }

    var afterRangeRef: CFTypeRef?
    var afterRange = CFRange(location: -1, length: -1)
    let hasAfterRange: Bool
    if AXUIElementCopyAttributeValue(
      el,
      kAXSelectedTextRangeAttribute as CFString,
      &afterRangeRef
    ) == .success,
      let ar = afterRangeRef,
      CFGetTypeID(ar) == AXValueGetTypeID()
    {
      hasAfterRange = AXValueGetValue(ar as! AXValue, .cfRange, &afterRange)
    } else {
      hasAfterRange = false
    }

    // Guard against apps that buggy-replace the entire field when AXSelectedText is set!
    if !beforeValue.isEmpty && beforeRange.length < beforeUtf16Count
      && afterValue == text && afterValue != expectedValue
    {
      // Attempt to restore BOTH original value and selection range, and verify both
      // read back cleanly before permitting foreground retry. If either is uncertain,
      // stop with OUTCOME_UNKNOWN instead of typing a second time.
      let restoredValOk =
        AXUIElementSetAttributeValue(el, kAXValueAttribute as CFString, beforeValue as CFTypeRef)
          == .success
        && Self.readString(el, kAXValueAttribute) == beforeValue
      var mutableBeforeRange = beforeRange
      var restoredRangeOk = false
      if restoredValOk, let axRange = AXValueCreate(.cfRange, &mutableBeforeRange) {
        if AXUIElementSetAttributeValue(el, kAXSelectedTextRangeAttribute as CFString, axRange)
          == .success
        {
          var verifyRangeRef: CFTypeRef?
          var verifyRange = CFRange(location: -1, length: -1)
          if AXUIElementCopyAttributeValue(
            el,
            kAXSelectedTextRangeAttribute as CFString,
            &verifyRangeRef
          ) == .success,
            let vr = verifyRangeRef,
            CFGetTypeID(vr) == AXValueGetTypeID(),
            AXValueGetValue(vr as! AXValue, .cfRange, &verifyRange)
          {
            restoredRangeOk =
              verifyRange.location == beforeRange.location
              && verifyRange.length == beforeRange.length
          }
        }
      }
      if restoredValOk && restoredRangeOk {
        return .needsForeground(
          reason:
            "App replaced whole draft on AXSelectedText; verified value and selection restore, falling back."
        )
      }
      return .partialOutcomeUnknown(
        detail:
          "Target app replaced the field value on background insertion and the original draft/caret could not be verified restored; inspect the window before retrying."
      )
    }

    if afterValue == beforeValue && !text.isEmpty {
      if expectedValue == beforeValue {
        // Selected text equaled `text`: AX replacement succeeds by collapsing the selection
        // to a caret at `beforeRange.location + text.utf16.count`. Do NOT retry foreground
        // typing in that case or `text` would be inserted a second time at the collapsed caret.
        let expectedCaret = beforeRange.location + text.utf16.count
        if hasAfterRange && afterRange.location == expectedCaret && afterRange.length == 0 {
          // Replacement applied cleanly; fall through to optional submit / success below.
        } else if hasAfterRange
          && afterRange.location == beforeRange.location
          && afterRange.length == beforeRange.length
        {
          return .needsForeground(
            reason: "AXSelectedText accepted call without modifying identical selection."
          )
        } else {
          return .partialOutcomeUnknown(
            detail:
              "Target app reported the same value after replacing identical selected text and the resulting caret could not be confirmed; inspect the window before retrying."
          )
        }
      } else if hasAfterRange
        && afterRange.location == beforeRange.location
        && afterRange.length == beforeRange.length
      {
        return .needsForeground(reason: "AXSelectedText accepted call without modifying text.")
      } else {
        return .partialOutcomeUnknown(
          detail:
            "Target app left AXValue unchanged after AXSelectedText but the selection state changed or could not be read; inspect the window before retrying."
        )
      }
    }

    guard afterValue == expectedValue else {
      return .partialOutcomeUnknown(detail: "The field changed unexpectedly. Inspect it before retrying.")
    }
    if submit { return confirmEdit(target: target, element: el) }
    return .succeeded(detail: "Inserted text via AXSelectedText in background.")
  }

  private func confirmEdit(target: CachedTarget, element: AXUIElement) -> BackgroundTypeOutcome {
    if target.actions.contains("AXConfirm") {
      switch AXUIElementPerformAction(element, kAXConfirmAction as CFString) {
      case .success:
        return .succeeded(detail: "Edited and submitted via Accessibility.")
      case .actionUnsupported, .notImplemented:
        break
      default:
        return .partialOutcomeUnknown(detail: "The text was edited but submission is uncertain. Inspect before retrying.")
      }
    }
    return .insertedNeedsSubmit(detail: "Edited text via Accessibility. Return is still required.")
  }

  func triggerMenuItem(pid: pid_t, bundleId: String, path: [String], ownerPid: pid_t) throws {
    try SafetyGuard.assertTargetAllowed(pid: pid, bundleId: bundleId, windowId: nil, ownerPid: ownerPid)
    try assertAccessibilityGranted()
    guard !path.isEmpty else {
      throw HelperErrorPayload(code: .invalidRequest, message: "menuPath cannot be empty.", retryable: false)
    }

    let appEl = AXUIElementCreateApplication(pid)
    var menuBarRef: CFTypeRef?
    guard
      AXUIElementCopyAttributeValue(appEl, kAXMenuBarAttribute as CFString, &menuBarRef) == .success,
      let menuBar = menuBarRef
    else {
      throw HelperErrorPayload(
        code: .targetNotFound,
        message: "Could not read menu bar for '\(bundleId)'.",
        retryable: false
      )
    }

    func normalizeMenuTitle(_ raw: String) -> String {
      raw.trimmingCharacters(in: .whitespacesAndNewlines)
        .replacingOccurrences(of: "…", with: "")
        .replacingOccurrences(of: "...", with: "")
        .lowercased()
    }

    var currentContainer = menuBar as! AXUIElement
    var matchedItem: AXUIElement?

    for (index, segment) in path.enumerated() {
      let targetNorm = normalizeMenuTitle(segment)
      var childrenRef: CFTypeRef?
      guard
        AXUIElementCopyAttributeValue(currentContainer, kAXChildrenAttribute as CFString, &childrenRef)
          == .success,
        let children = childrenRef as? [AXUIElement]
      else {
        throw HelperErrorPayload(
          code: .targetNotFound,
          message: "Menu item '\(segment)' was not found.",
          retryable: false
        )
      }

      guard
        let found = children.first(where: { item in
          let title = Self.readString(item, kAXTitleAttribute) ?? ""
          return normalizeMenuTitle(title) == targetNorm
        })
      else {
        throw HelperErrorPayload(
          code: .targetNotFound,
          message: "Menu item '\(segment)' was not found in '\(bundleId)'.",
          retryable: false
        )
      }

      if index == path.count - 1 {
        matchedItem = found
      } else {
        // Submenu is the first child AXMenu inside an AXMenuBarItem / AXMenuItem.
        var subChildrenRef: CFTypeRef?
        guard
          AXUIElementCopyAttributeValue(found, kAXChildrenAttribute as CFString, &subChildrenRef)
            == .success,
          let subChildren = subChildrenRef as? [AXUIElement],
          let submenu = subChildren.first
        else {
          throw HelperErrorPayload(
            code: .targetNotFound,
            message: "Menu '\(segment)' has no submenu.",
            retryable: false
          )
        }
        currentContainer = submenu
      }
    }

    guard let item = matchedItem else {
      throw HelperErrorPayload(code: .targetNotFound, message: "Target menu item not found.", retryable: false)
    }
    let err = AXUIElementPerformAction(item, kAXPressAction as CFString)
    if err != .success {
      throw HelperErrorPayload(
        code: .unsupportedAction,
        message: "Menu item '\(path.joined(separator: " > "))' refused AXPress (code \(err.rawValue)).",
        retryable: false
      )
    }
  }

  func performAppAction(params: AppActionParams, ownerPid: pid_t) async throws -> ActionResult {
    if SafetyGuard.isBundleBlocked(params.bundleId) {
      throw HelperErrorPayload(
        code: .targetBlocked,
        message: "Target application '\(params.bundleId)' is protected.",
        retryable: false
      )
    }

    switch params.action {
    case "launch":
      guard let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: params.bundleId) else {
        throw HelperErrorPayload(
          code: .targetNotFound,
          message: "Application '\(params.bundleId)' is not installed.",
          retryable: false
        )
      }
      let config = NSWorkspace.OpenConfiguration()
      config.activates = true
      _ = try await NSWorkspace.shared.openApplication(at: url, configuration: config)
      return ActionResult(mode: "app", detail: "Launched \(params.bundleId).", point: nil)

    case "focus":
      guard let pid = params.pid else {
        throw HelperErrorPayload(code: .invalidRequest, message: "focus requires pid.", retryable: false)
      }
      try SafetyGuard.assertTargetAllowed(
        pid: pid,
        bundleId: params.bundleId,
        windowId: params.windowId,
        ownerPid: ownerPid
      )
      if let wid = params.windowId {
        let (_, axWin, _) = try findAXWindow(pid: pid, windowId: wid, bundleId: params.bundleId)
        _ = AXUIElementPerformAction(axWin, kAXRaiseAction as CFString)
      }
      NSRunningApplication(processIdentifier: pid)?.activate()
      return ActionResult(mode: "app", detail: "Focused \(params.bundleId).", point: nil)

    case "move", "resize":
      guard let pid = params.pid, let wid = params.windowId, let bounds = params.bounds else {
        throw HelperErrorPayload(
          code: .invalidRequest,
          message: "\(params.action) requires pid, windowId, and bounds.",
          retryable: false
        )
      }
      if params.action == "move" && (bounds.x == nil || bounds.y == nil) {
        throw HelperErrorPayload(
          code: .invalidRequest,
          message: "move requires x and y coordinates.",
          retryable: false
        )
      }
      if params.action == "resize" && (bounds.width == nil || bounds.height == nil) {
        throw HelperErrorPayload(
          code: .invalidRequest,
          message: "resize requires width and height.",
          retryable: false
        )
      }
      try SafetyGuard.assertTargetAllowed(
        pid: pid,
        bundleId: params.bundleId,
        windowId: wid,
        ownerPid: ownerPid
      )
      let (_, axWin, _) = try findAXWindow(pid: pid, windowId: wid, bundleId: params.bundleId)
      if let x = bounds.x, let y = bounds.y {
        var pt = CGPoint(x: x, y: y)
        if let posVal = AXValueCreate(.cgPoint, &pt) {
          _ = AXUIElementSetAttributeValue(axWin, kAXPositionAttribute as CFString, posVal)
        }
      }
      if let width = bounds.width, let height = bounds.height, width > 0 && height > 0 {
        var sz = CGSize(width: width, height: height)
        if let sizeVal = AXValueCreate(.cgSize, &sz) {
          _ = AXUIElementSetAttributeValue(axWin, kAXSizeAttribute as CFString, sizeVal)
        }
      }
      return ActionResult(mode: "background_ax", detail: "Updated window bounds.", point: nil)

    case "menu":
      guard let pid = params.pid, let path = params.menuPath else {
        throw HelperErrorPayload(
          code: .invalidRequest,
          message: "menu requires pid and menuPath.",
          retryable: false
        )
      }
      try triggerMenuItem(pid: pid, bundleId: params.bundleId, path: path, ownerPid: ownerPid)
      return ActionResult(
        mode: "background_ax",
        detail: "Triggered menu \(path.joined(separator: " > ")).",
        point: nil
      )

    default:
      throw HelperErrorPayload(
        code: .invalidRequest,
        message: "Unsupported app action '\(params.action)'.",
        retryable: false
      )
    }
  }

  // MARK: - AX attribute helpers

  static func readString(_ el: AXUIElement, _ attr: String) -> String? {
    var ref: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, attr as CFString, &ref) == .success else { return nil }
    return ref as? String
  }

  static func readBool(_ el: AXUIElement, _ attr: String) -> Bool? {
    var ref: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, attr as CFString, &ref) == .success else { return nil }
    if let b = ref as? Bool { return b }
    if let n = ref as? NSNumber { return n.boolValue }
    return nil
  }

  static func readChecked(_ el: AXUIElement, role: String) -> Bool? {
    guard role == "AXCheckBox" || role == "AXRadioButton" || role == "AXSwitch" else { return nil }
    var ref: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, kAXValueAttribute as CFString, &ref) == .success else {
      return nil
    }
    if let n = ref as? NSNumber { return n.intValue != 0 }
    return nil
  }

  static func readValuePreview(_ el: AXUIElement) -> String? {
    var ref: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, kAXValueAttribute as CFString, &ref) == .success else {
      return nil
    }
    if let s = ref as? String { return s }
    if let n = ref as? NSNumber { return n.stringValue }
    return nil
  }

  static func readActions(_ el: AXUIElement) -> [String] {
    var ref: CFArray?
    guard AXUIElementCopyActionNames(el, &ref) == .success, let arr = ref as? [String] else {
      return []
    }
    return arr
  }

  static func readFrame(of el: AXUIElement) -> CGRect? {
    var posRef: CFTypeRef?
    var sizeRef: CFTypeRef?
    guard
      AXUIElementCopyAttributeValue(el, kAXPositionAttribute as CFString, &posRef) == .success,
      AXUIElementCopyAttributeValue(el, kAXSizeAttribute as CFString, &sizeRef) == .success,
      let p = posRef,
      let s = sizeRef,
      CFGetTypeID(p) == AXValueGetTypeID(),
      CFGetTypeID(s) == AXValueGetTypeID()
    else {
      return nil
    }
    var pt = CGPoint.zero
    var sz = CGSize.zero
    AXValueGetValue(p as! AXValue, .cgPoint, &pt)
    AXValueGetValue(s as! AXValue, .cgSize, &sz)
    return CGRect(origin: pt, size: sz)
  }
}
