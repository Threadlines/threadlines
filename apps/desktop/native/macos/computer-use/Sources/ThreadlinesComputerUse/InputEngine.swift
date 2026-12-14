import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

final class InputEngine {
  var onWindowActivated: ((CGWindowID) -> Void)?
  var onPointerTargetReady: ((CGWindowID, CGPoint) -> Void)?
  private let syntheticEventTag: Int64 = Int64.random(in: 1_000_000...Int64.max / 2)
  private let stateLock = NSLock()
  private var abortEpoch: UInt64 = 0
  private var userTookControlFlag = false
  private var lastSyntheticPoint: CGPoint?
  private var heldButtons: Set<CGMouseButton> = []
  private var heldModifiers: CGEventFlags = []

  func currentAbortEpoch() -> UInt64 {
    stateLock.withLock { abortEpoch }
  }

  func requestAbort() {
    stateLock.withLock {
      abortEpoch &+= 1
    }
    releaseHeldInput()
  }

  private func resetTakeoverFlagForAttempt(expectedEpoch: UInt64) throws {
    try stateLock.withLock {
      if abortEpoch != expectedEpoch {
        throw HelperErrorPayload(
          code: .aborted,
          message: "Action was cancelled before starting.",
          retryable: false
        )
      }
      userTookControlFlag = false
    }
  }

  private func checkCancelled(expectedEpoch: UInt64) throws {
    let (currentEpoch, tookControl) = stateLock.withLock { (abortEpoch, userTookControlFlag) }
    if tookControl {
      throw HelperErrorPayload(
        code: .userTookControl,
        message: "Stopped immediately because you clicked, scrolled, typed, or moved the mouse.",
        retryable: true
      )
    }
    if currentEpoch != expectedEpoch {
      throw HelperErrorPayload(
        code: .aborted,
        message: "Action was cancelled before completion.",
        retryable: false
      )
    }
  }

  func releaseHeldInput() {
    let (buttons, mods, lastPt) = stateLock.withLock { () -> (Set<CGMouseButton>, CGEventFlags, CGPoint) in
      let b = heldButtons
      let m = heldModifiers
      let pt = lastSyntheticPoint ?? CGEvent(source: nil)?.location ?? .zero
      heldButtons.removeAll()
      heldModifiers = []
      return (b, m, pt)
    }

    for btn in buttons {
      let upType: CGEventType = btn == .right ? .rightMouseUp : .leftMouseUp
      if let ev = CGEvent(mouseEventSource: nil, mouseType: upType, mouseCursorPosition: lastPt, mouseButton: btn) {
        ev.setIntegerValueField(.eventSourceUserData, value: syntheticEventTag)
        ev.post(tap: .cghidEventTap)
      }
    }
    if !mods.isEmpty {
      if let clearFlags = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false) {
        clearFlags.type = .flagsChanged
        clearFlags.flags = []
        clearFlags.setIntegerValueField(.eventSourceUserData, value: syntheticEventTag)
        clearFlags.post(tap: .cghidEventTap)
      }
    }
  }

  /// Waits briefly for a 1.5s pause in human input so foreground steps never fight the user's hand.
  func waitForHumanPause(
    expectedEpoch: UInt64,
    minIdleSeconds: Double = 1.5,
    maxWaitSeconds: Double = 4.0
  ) throws {
    let eventTypes: [CGEventType] = [
      .mouseMoved,
      .leftMouseDragged,
      .rightMouseDragged,
      .otherMouseDragged,
      .leftMouseDown,
      .leftMouseUp,
      .rightMouseDown,
      .rightMouseUp,
      .otherMouseDown,
      .otherMouseUp,
      .scrollWheel,
      .keyDown,
      .keyUp,
      .flagsChanged,
    ]
    let deadline = Date().addingTimeInterval(maxWaitSeconds)
    while true {
      try checkCancelled(expectedEpoch: expectedEpoch)
      let minSinceInput = eventTypes
        .map { CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: $0) }
        .min() ?? minIdleSeconds
      if minSinceInput >= minIdleSeconds {
        return
      }
      if Date() >= deadline {
        throw HelperErrorPayload(
          code: .userActiveBusy,
          message: "You are actively using the mouse or keyboard; waiting instead of stealing focus.",
          retryable: true
        )
      }
      Thread.sleep(forTimeInterval: 0.05)
    }
  }

  /// Runs a foreground input closure while a passive `.listenOnly` CGEventTap watches for ANY
  /// untagged human click, mouse-up, scroll, key, modifier change, or >12pt pointer movement.
  /// Fails closed if the event tap cannot be installed.
  private func withHumanYieldTap<T>(_ body: () throws -> T) throws -> T {
    let mask =
      (1 << CGEventType.mouseMoved.rawValue)
      | (1 << CGEventType.leftMouseDragged.rawValue)
      | (1 << CGEventType.rightMouseDragged.rawValue)
      | (1 << CGEventType.otherMouseDragged.rawValue)
      | (1 << CGEventType.leftMouseDown.rawValue)
      | (1 << CGEventType.leftMouseUp.rawValue)
      | (1 << CGEventType.rightMouseDown.rawValue)
      | (1 << CGEventType.rightMouseUp.rawValue)
      | (1 << CGEventType.otherMouseDown.rawValue)
      | (1 << CGEventType.otherMouseUp.rawValue)
      | (1 << CGEventType.scrollWheel.rawValue)
      | (1 << CGEventType.keyDown.rawValue)
      | (1 << CGEventType.keyUp.rawValue)
      | (1 << CGEventType.flagsChanged.rawValue)

    let refcon = Unmanaged.passUnretained(self).toOpaque()
    let callback: CGEventTapCallBack = { _, type, event, userInfo in
      guard let userInfo else { return Unmanaged.passUnretained(event) }
      let engine = Unmanaged<InputEngine>.fromOpaque(userInfo).takeUnretainedValue()
      let tag = event.getIntegerValueField(.eventSourceUserData)
      if tag == engine.syntheticEventTag {
        return Unmanaged.passUnretained(event)
      }
      switch type {
      case .tapDisabledByTimeout, .tapDisabledByUserInput,
        .leftMouseDragged, .rightMouseDragged, .otherMouseDragged,
        .leftMouseDown, .leftMouseUp, .rightMouseDown, .rightMouseUp,
        .otherMouseDown, .otherMouseUp, .scrollWheel, .keyDown, .keyUp, .flagsChanged:
        engine.stateLock.withLock { engine.userTookControlFlag = true }
      case .mouseMoved:
        let loc = event.location
        let shouldYield: Bool = engine.stateLock.withLock {
          guard let refPt = engine.lastSyntheticPoint else { return true }
          let dx = loc.x - refPt.x
          let dy = loc.y - refPt.y
          return (dx * dx + dy * dy) > (12.0 * 12.0)
        }
        if shouldYield {
          engine.stateLock.withLock { engine.userTookControlFlag = true }
        }
      default:
        break
      }
      return Unmanaged.passUnretained(event)
    }

    var tapPort: CFMachPort?
    var runLoopSource: CFRunLoopSource?
    var tapRunLoop: CFRunLoop?
    var tapActive = false
    let tapReady = DispatchSemaphore(value: 0)

    let tapThread = Thread {
      tapPort = CGEvent.tapCreate(
        tap: .cgSessionEventTap,
        place: .headInsertEventTap,
        options: .listenOnly,
        eventsOfInterest: CGEventMask(mask),
        callback: callback,
        userInfo: refcon
      )
      if let port = tapPort {
        let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, port, 0)
        runLoopSource = source
        tapRunLoop = CFRunLoopGetCurrent()
        CFRunLoopAddSource(tapRunLoop, source, .commonModes)
        CGEvent.tapEnable(tap: port, enable: true)
        tapActive = true
        tapReady.signal()
        CFRunLoopRun()
      } else {
        tapReady.signal()
      }
    }
    tapThread.start()
    let waitResult = tapReady.wait(timeout: .now() + 0.5)

    defer {
      releaseHeldInput()
      if let port = tapPort {
        CGEvent.tapEnable(tap: port, enable: false)
      }
      if let rl = tapRunLoop {
        if let src = runLoopSource {
          CFRunLoopRemoveSource(rl, src, .commonModes)
        }
        CFRunLoopStop(rl)
      }
    }

    guard waitResult == .success && tapActive else {
      throw HelperErrorPayload(
        code: .permissionDenied,
        message: "Could not start the human-takeover event monitor; refusing unmonitored foreground input.",
        retryable: false
      )
    }

    return try body()
  }

  private func activateTargetWindow(pid: pid_t, windowId: CGWindowID, bundleId: String, axEngine: AccessibilityEngine) throws {
    if let (_, axWin, _) = try? axEngine.findAXWindow(pid: pid, windowId: windowId, bundleId: bundleId) {
      _ = AXUIElementPerformAction(axWin, kAXRaiseAction as CFString)
    }
    NSRunningApplication(processIdentifier: pid)?.activate()
    Thread.sleep(forTimeInterval: 0.08)
    onWindowActivated?(windowId)
  }

  private func postMouse(_ type: CGEventType, at point: CGPoint, button: CGMouseButton, clickState: Int64 = 1) {
    stateLock.withLock {
      lastSyntheticPoint = point
      if type == .leftMouseDown || type == .rightMouseDown {
        heldButtons.insert(button)
      } else if type == .leftMouseUp || type == .rightMouseUp {
        heldButtons.remove(button)
      }
    }
    guard let ev = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: button) else {
      return
    }
    ev.setIntegerValueField(.eventSourceUserData, value: syntheticEventTag)
    ev.setIntegerValueField(.mouseEventClickState, value: clickState)
    ev.post(tap: .cghidEventTap)
  }

  func foregroundClick(
    expectedEpoch: UInt64,
    pid: pid_t,
    windowId: CGWindowID,
    bundleId: String,
    globalPoint: CGPoint,
    button: String,
    doubleClick: Bool,
    ownerPid: pid_t,
    axEngine: AccessibilityEngine
  ) throws {
    try resetTakeoverFlagForAttempt(expectedEpoch: expectedEpoch)
    try waitForHumanPause(expectedEpoch: expectedEpoch)
    try activateTargetWindow(pid: pid, windowId: windowId, bundleId: bundleId, axEngine: axEngine)
    try SafetyGuard.verifyWindowFrontmostAtPoint(
      windowId: windowId,
      pid: pid,
      globalPoint: globalPoint,
      ownerPid: ownerPid
    )
    onPointerTargetReady?(windowId, globalPoint)

    let cgButton: CGMouseButton = button == "right" ? .right : .left
    let downType: CGEventType = button == "right" ? .rightMouseDown : .leftMouseDown
    let upType: CGEventType = button == "right" ? .rightMouseUp : .leftMouseUp

    try withHumanYieldTap {
      try checkCancelled(expectedEpoch: expectedEpoch)
      postMouse(.mouseMoved, at: globalPoint, button: cgButton)
      Thread.sleep(forTimeInterval: 0.02)
      try checkCancelled(expectedEpoch: expectedEpoch)
      try SafetyGuard.verifyWindowFrontmostAtPoint(
        windowId: windowId,
        pid: pid,
        globalPoint: globalPoint,
        ownerPid: ownerPid
      )
      try checkCancelled(expectedEpoch: expectedEpoch)
      postMouse(downType, at: globalPoint, button: cgButton, clickState: 1)
      Thread.sleep(forTimeInterval: 0.025)
      postMouse(upType, at: globalPoint, button: cgButton, clickState: 1)
      if doubleClick {
        Thread.sleep(forTimeInterval: 0.04)
        try checkCancelled(expectedEpoch: expectedEpoch)
        try SafetyGuard.verifyWindowFrontmostAtPoint(
          windowId: windowId, pid: pid, globalPoint: globalPoint, ownerPid: ownerPid
        )
        try checkCancelled(expectedEpoch: expectedEpoch)
        postMouse(downType, at: globalPoint, button: cgButton, clickState: 2)
        Thread.sleep(forTimeInterval: 0.025)
        postMouse(upType, at: globalPoint, button: cgButton, clickState: 2)
      }
      try checkCancelled(expectedEpoch: expectedEpoch)
    }
  }

  private static func elementAttribute(_ element: AXUIElement, _ attribute: String) -> AXUIElement? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success,
      let value, CFGetTypeID(value) == AXUIElementGetTypeID()
    else { return nil }
    return (value as! AXUIElement)
  }

  private static func focusedElement(pid: pid_t) -> AXUIElement? {
    elementAttribute(AXUIElementCreateApplication(pid), kAXFocusedUIElementAttribute)
  }

  private func verifyKeyboardTarget(pid: pid_t, windowId: CGWindowID, field: AXUIElement?, epoch: UInt64) throws {
    try SafetyGuard.verifyFocusedWindow(pid: pid, windowId: windowId)
    if let field {
      try Self.verifyFieldFocus(expected: field, focused: Self.focusedElement(pid: pid))
    }
    try checkCancelled(expectedEpoch: epoch)
  }

  // A combo box or table cell may focus its child editor. Bind subsequent keys to
  // that specific editor so a focus change within the container still stops typing.
  @discardableResult
  static func verifyFieldFocus(
    expected: AXUIElement, focused: AXUIElement?, allowChild: Bool = false,
    parent: (AXUIElement) -> AXUIElement? = { elementAttribute($0, kAXParentAttribute) }
  ) throws -> AXUIElement {
    if let focused {
      if CFEqual(expected, focused) { return focused }
      if allowChild {
        var element = focused
        for _ in 0..<6 {
          guard let next = parent(element) else { break }
          if CFEqual(expected, next) { return focused }
          element = next
        }
      }
    }
    throw HelperErrorPayload(
      code: .outcomeUnknown,
      message: "Could not verify focus on the requested field. Inspect the window before retrying.",
      retryable: false,
      inspectBeforeRetry: true
    )
  }

  static func withTypingProgress(_ body: (inout Bool) throws -> Void) throws {
    var started = false
    do {
      try body(&started)
    } catch let error as HelperErrorPayload where started && error.inspectBeforeRetry != true {
      throw HelperErrorPayload(
        code: .outcomeUnknown,
        message: "Input may have partially applied. \(error.message) Inspect the field before retrying.",
        retryable: false,
        inspectBeforeRetry: true
      )
    }
  }

  func foregroundType(
    expectedEpoch: UInt64,
    pid: pid_t,
    windowId: CGWindowID,
    bundleId: String,
    clickPoint: CGPoint?,
    expectedField: AXUIElement?,
    text: String,
    clear: Bool,
    submit: Bool,
    ownerPid: pid_t,
    axEngine: AccessibilityEngine
  ) throws {
    try resetTakeoverFlagForAttempt(expectedEpoch: expectedEpoch)
    try waitForHumanPause(expectedEpoch: expectedEpoch)
    try activateTargetWindow(pid: pid, windowId: windowId, bundleId: bundleId, axEngine: axEngine)

    try withHumanYieldTap {
      try Self.withTypingProgress { started in
        try checkCancelled(expectedEpoch: expectedEpoch)
        if let pt = clickPoint {
          try SafetyGuard.verifyWindowFrontmostAtPoint(
            windowId: windowId,
            pid: pid,
            globalPoint: pt,
            ownerPid: ownerPid
          )
          onPointerTargetReady?(windowId, pt)
          postMouse(.mouseMoved, at: pt, button: .left)
          Thread.sleep(forTimeInterval: 0.02)
          try SafetyGuard.verifyWindowFrontmostAtPoint(
            windowId: windowId, pid: pid, globalPoint: pt, ownerPid: ownerPid
          )
          try checkCancelled(expectedEpoch: expectedEpoch)
          started = true
          postMouse(.leftMouseDown, at: pt, button: .left)
          Thread.sleep(forTimeInterval: 0.02)
          postMouse(.leftMouseUp, at: pt, button: .left)
          Thread.sleep(forTimeInterval: 0.04)
        }

        try checkCancelled(expectedEpoch: expectedEpoch)
        let editor: AXUIElement?
        if let pt = clickPoint {
          let focused = Self.focusedElement(pid: pid)
          // An OCR label or container can leave an unrelated editor focused.
          // Only accept a different element if it actually covers the click.
          let coversClick = focused.flatMap { AccessibilityEngine.readFrame(of: $0) }?.contains(pt) == true
          if let expectedField {
            editor = try Self.verifyFieldFocus(expected: expectedField, focused: focused, allowChild: coversClick)
          } else {
            guard let focused, coversClick else {
              throw HelperErrorPayload(
                code: .targetNotFound, message: "Could not locate a focused editor at the OCR result.", retryable: false
              )
            }
            editor = focused
          }
        } else {
          editor = nil
        }
        try verifyKeyboardTarget(pid: pid, windowId: windowId, field: editor, epoch: expectedEpoch)

        if clear {
          started = true
          try dispatchKeyCode(0, flags: .maskCommand) // Cmd+A
          Thread.sleep(forTimeInterval: 0.02)
          try checkCancelled(expectedEpoch: expectedEpoch)
          try verifyKeyboardTarget(pid: pid, windowId: windowId, field: editor, epoch: expectedEpoch)
          try dispatchKeyCode(51, flags: []) // Delete
          Thread.sleep(forTimeInterval: 0.02)
        }

        if !text.isEmpty { started = true }
        try dispatchUnicodeText(
          text, expectedEpoch: expectedEpoch, pid: pid, windowId: windowId, expectedField: editor
        )

        if submit {
          try checkCancelled(expectedEpoch: expectedEpoch)
          try verifyKeyboardTarget(pid: pid, windowId: windowId, field: editor, epoch: expectedEpoch)
          started = true
          try dispatchKeyCode(36, flags: []) // Return
        }
        try checkCancelled(expectedEpoch: expectedEpoch)
      }
    }
  }

  func foregroundPress(
    expectedEpoch: UInt64,
    pid: pid_t,
    windowId: CGWindowID,
    bundleId: String,
    key: String,
    modifiers: [String],
    expectedField: AXUIElement? = nil,
    axEngine: AccessibilityEngine
  ) throws {
    try resetTakeoverFlagForAttempt(expectedEpoch: expectedEpoch)
    try waitForHumanPause(expectedEpoch: expectedEpoch)
    try activateTargetWindow(pid: pid, windowId: windowId, bundleId: bundleId, axEngine: axEngine)
    guard let keyCode = Self.mapKeyCode(key) else {
      throw HelperErrorPayload(
        code: .invalidRequest,
        message: "Unsupported key name '\(key)'.",
        retryable: false
      )
    }
    let flags = Self.mapModifiers(modifiers)

    try withHumanYieldTap {
      try checkCancelled(expectedEpoch: expectedEpoch)
      var editor: AXUIElement?
      if let expectedField {
        try SafetyGuard.verifyFocusedWindow(pid: pid, windowId: windowId)
        if (try? Self.verifyFieldFocus(
          expected: expectedField, focused: Self.focusedElement(pid: pid), allowChild: true
        )) == nil {
          try checkCancelled(expectedEpoch: expectedEpoch)
          _ = AXUIElementSetAttributeValue(expectedField, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        }
        editor = try Self.verifyFieldFocus(
          expected: expectedField, focused: Self.focusedElement(pid: pid), allowChild: true
        )
      }
      try verifyKeyboardTarget(pid: pid, windowId: windowId, field: editor, epoch: expectedEpoch)
      try dispatchKeyCode(keyCode, flags: flags)
      try checkCancelled(expectedEpoch: expectedEpoch)
    }
  }

  func foregroundDrag(
    expectedEpoch: UInt64,
    pid: pid_t,
    windowId: CGWindowID,
    bundleId: String,
    from: CGPoint,
    to: CGPoint,
    ownerPid: pid_t,
    axEngine: AccessibilityEngine
  ) throws {
    try resetTakeoverFlagForAttempt(expectedEpoch: expectedEpoch)
    try waitForHumanPause(expectedEpoch: expectedEpoch)
    try activateTargetWindow(pid: pid, windowId: windowId, bundleId: bundleId, axEngine: axEngine)
    try SafetyGuard.verifyWindowFrontmostAtPoint(
      windowId: windowId,
      pid: pid,
      globalPoint: from,
      ownerPid: ownerPid
    )
    try SafetyGuard.verifyWindowFrontmostAtPoint(
      windowId: windowId,
      pid: pid,
      globalPoint: to,
      ownerPid: ownerPid
    )
    onPointerTargetReady?(windowId, to)

    try withHumanYieldTap {
      try checkCancelled(expectedEpoch: expectedEpoch)
      postMouse(.mouseMoved, at: from, button: .left)
      Thread.sleep(forTimeInterval: 0.02)
      try SafetyGuard.verifyWindowFrontmostAtPoint(
        windowId: windowId, pid: pid, globalPoint: from, ownerPid: ownerPid
      )
      try checkCancelled(expectedEpoch: expectedEpoch)
      postMouse(.leftMouseDown, at: from, button: .left)
      let steps = 12
      for i in 1...steps {
        try checkCancelled(expectedEpoch: expectedEpoch)
        let t = Double(i) / Double(steps)
        let pt = CGPoint(x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t)
        try SafetyGuard.verifyWindowFrontmostAtPoint(
          windowId: windowId,
          pid: pid,
          globalPoint: pt,
          ownerPid: ownerPid
        )
        try checkCancelled(expectedEpoch: expectedEpoch)
        postMouse(.leftMouseDragged, at: pt, button: .left)
        Thread.sleep(forTimeInterval: 0.015)
      }
      try checkCancelled(expectedEpoch: expectedEpoch)
      try SafetyGuard.verifyWindowFrontmostAtPoint(
        windowId: windowId,
        pid: pid,
        globalPoint: to,
        ownerPid: ownerPid
      )
      postMouse(.leftMouseUp, at: to, button: .left)
      try checkCancelled(expectedEpoch: expectedEpoch)
    }
  }

  func foregroundScroll(
    expectedEpoch: UInt64,
    pid: pid_t,
    windowId: CGWindowID,
    bundleId: String,
    globalPoint: CGPoint,
    deltaX: Double,
    deltaY: Double,
    ownerPid: pid_t,
    axEngine: AccessibilityEngine
  ) throws {
    try resetTakeoverFlagForAttempt(expectedEpoch: expectedEpoch)
    try waitForHumanPause(expectedEpoch: expectedEpoch)
    try activateTargetWindow(pid: pid, windowId: windowId, bundleId: bundleId, axEngine: axEngine)
    try SafetyGuard.verifyWindowFrontmostAtPoint(
      windowId: windowId,
      pid: pid,
      globalPoint: globalPoint,
      ownerPid: ownerPid
    )
    onPointerTargetReady?(windowId, globalPoint)

    try withHumanYieldTap {
      try checkCancelled(expectedEpoch: expectedEpoch)
      postMouse(.mouseMoved, at: globalPoint, button: .left)
      Thread.sleep(forTimeInterval: 0.02)
      try SafetyGuard.verifyWindowFrontmostAtPoint(
        windowId: windowId, pid: pid, globalPoint: globalPoint, ownerPid: ownerPid
      )
      try checkCancelled(expectedEpoch: expectedEpoch)
      // macOS CGEvent scroll wheel uses negative values to scroll downward.
      // Clamp finite Doubles before Int conversion so huge values never trap.
      let safeY = (-deltaY).isFinite ? max(-50_000.0, min(50_000.0, -deltaY)) : 0.0
      let safeX = (-deltaX).isFinite ? max(-50_000.0, min(50_000.0, -deltaX)) : 0.0
      let wheelY = Int32(clamping: Int(round(safeY)))
      let wheelX = Int32(clamping: Int(round(safeX)))
      if let ev = CGEvent(
        scrollWheelEvent2Source: nil,
        units: .pixel,
        wheelCount: 2,
        wheel1: wheelY,
        wheel2: wheelX,
        wheel3: 0
      ) {
        ev.location = globalPoint
        ev.setIntegerValueField(.eventSourceUserData, value: syntheticEventTag)
        ev.post(tap: .cghidEventTap)
      }
      try checkCancelled(expectedEpoch: expectedEpoch)
    }
  }

  private static func mapAsciiPrintableKey(_ char: Character) -> (keyCode: CGKeyCode, flags: CGEventFlags)? {
    let shifted: [Character: CGKeyCode] = [
      "!": 18, "@": 19, "#": 20, "$": 21, "%": 23, "^": 22, "&": 26, "*": 28, "(": 25, ")": 29,
      "_": 27, "+": 24, "{": 33, "}": 30, "|": 42, ":": 41, "\"": 39, "<": 43, ">": 47, "?": 44, "~": 50,
    ]
    if let code = shifted[char] {
      return (code, .maskShift)
    }
    let str = String(char)
    if let code = mapKeyCode(str) {
      let isUpper = str.count == 1 && str >= "A" && str <= "Z"
      return (code, isUpper ? .maskShift : [])
    }
    return nil
  }

  private func dispatchUnicodeText(
    _ text: String,
    expectedEpoch: UInt64,
    pid: pid_t,
    windowId: CGWindowID,
    expectedField: AXUIElement?
  ) throws {
    // Dispatch one character per keyDown/keyUp event: apps like macOS Calculator
    // and SwiftUI key handlers only read the first character of a multi-unit CGEvent.
    for char in text {
      try checkCancelled(expectedEpoch: expectedEpoch)
      try verifyKeyboardTarget(pid: pid, windowId: windowId, field: expectedField, epoch: expectedEpoch)
      if char == "\n" || char == "\r" {
        try dispatchKeyCode(36, flags: [])
        Thread.sleep(forTimeInterval: 0.02)
        continue
      }
      if char == "\t" {
        try dispatchKeyCode(48, flags: [])
        Thread.sleep(forTimeInterval: 0.02)
        continue
      }
      let utf16 = Array(String(char).utf16)
      let mapped = Self.mapAsciiPrintableKey(char)
      let keyCode = mapped?.keyCode ?? 0
      let flags = mapped?.flags ?? []
      if let down = CGEvent(keyboardEventSource: nil, virtualKey: keyCode, keyDown: true),
        let up = CGEvent(keyboardEventSource: nil, virtualKey: keyCode, keyDown: false)
      {
        if !flags.isEmpty {
          down.flags = flags
          up.flags = flags
        }
        down.setIntegerValueField(.eventSourceUserData, value: syntheticEventTag)
        up.setIntegerValueField(.eventSourceUserData, value: syntheticEventTag)
        utf16.withUnsafeBufferPointer { ptr in
          if let base = ptr.baseAddress {
            down.keyboardSetUnicodeString(stringLength: utf16.count, unicodeString: base)
            up.keyboardSetUnicodeString(stringLength: utf16.count, unicodeString: base)
          }
        }
        down.post(tap: .cghidEventTap)
        Thread.sleep(forTimeInterval: 0.008)
        up.post(tap: .cghidEventTap)
      } else {
        throw HelperErrorPayload(code: .internalError, message: "Could not create a keyboard event.", retryable: false)
      }
      Thread.sleep(forTimeInterval: 0.015)
    }
  }

  private func dispatchKeyCode(_ keyCode: CGKeyCode, flags: CGEventFlags) throws {
    stateLock.withLock { heldModifiers = flags }
    guard
      let down = CGEvent(keyboardEventSource: nil, virtualKey: keyCode, keyDown: true),
      let up = CGEvent(keyboardEventSource: nil, virtualKey: keyCode, keyDown: false)
    else {
      throw HelperErrorPayload(code: .internalError, message: "Failed to construct CGEvent.", retryable: false)
    }
    down.flags = flags
    up.flags = flags
    down.setIntegerValueField(.eventSourceUserData, value: syntheticEventTag)
    up.setIntegerValueField(.eventSourceUserData, value: syntheticEventTag)
    down.post(tap: .cghidEventTap)
    Thread.sleep(forTimeInterval: 0.02)
    up.post(tap: .cghidEventTap)
    stateLock.withLock { heldModifiers = [] }
  }

  private static func mapModifiers(_ modifiers: [String]) -> CGEventFlags {
    var flags: CGEventFlags = []
    for mod in modifiers {
      switch mod.lowercased() {
      case "meta", "cmd", "command": flags.insert(.maskCommand)
      case "control", "ctrl": flags.insert(.maskControl)
      case "alt", "option": flags.insert(.maskAlternate)
      case "shift": flags.insert(.maskShift)
      default: break
      }
    }
    return flags
  }

  private static func mapKeyCode(_ key: String) -> CGKeyCode? {
    switch key.lowercased() {
    case "enter", "return": return 36
    case "tab": return 48
    case "space", " ": return 49
    case "backspace", "delete": return 51
    case "escape", "esc": return 53
    case "arrowleft", "left": return 123
    case "arrowright", "right": return 124
    case "arrowdown", "down": return 125
    case "arrowup", "up": return 126
    case "home": return 115
    case "end": return 119
    case "pageup": return 116
    case "pagedown": return 121
    case "forwarddelete": return 117
    case "a": return 0
    case "s": return 1
    case "d": return 2
    case "f": return 3
    case "h": return 4
    case "g": return 5
    case "z": return 6
    case "x": return 7
    case "c": return 8
    case "v": return 9
    case "b": return 11
    case "q": return 12
    case "w": return 13
    case "e": return 14
    case "r": return 15
    case "y": return 16
    case "t": return 17
    case "1": return 18
    case "2": return 19
    case "3": return 20
    case "4": return 21
    case "6": return 22
    case "5": return 23
    case "=": return 24
    case "9": return 25
    case "7": return 26
    case "-": return 27
    case "8": return 28
    case "0": return 29
    case "]": return 30
    case "o": return 31
    case "u": return 32
    case "[": return 33
    case "i": return 34
    case "p": return 35
    case "l": return 37
    case "j": return 38
    case "'": return 39
    case "k": return 40
    case ";": return 41
    case "\\": return 42
    case ",": return 43
    case "/": return 44
    case "n": return 45
    case "m": return 46
    case ".": return 47
    case "`": return 50
    default: return nil
    }
  }
}
