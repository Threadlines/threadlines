import AppKit
import Foundation

final class StdoutWriter {
  private let lock = NSLock()
  private let encoder = JSONEncoder()

  func write<T: Encodable>(_ payload: T) {
    lock.withLock {
      guard let data = try? encoder.encode(payload) else { return }
      FileHandle.standardOutput.write(data)
      FileHandle.standardOutput.write(Data([0x0A]))
    }
  }
}

final class HelperRuntime {
  let ownerPid: pid_t
  let writer = StdoutWriter()
  let axEngine = AccessibilityEngine()
  let inputEngine = InputEngine()
  var overlayController: OverlayController!

  init(ownerPid: pid_t) {
    self.ownerPid = ownerPid
  }

  func start() {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)

    DispatchQueue.main.syncIfNeeded {
      MainActor.assumeIsolated {
        self.overlayController = OverlayController(
          ownerPid: self.ownerPid,
          onEmitEvent: { [weak self] evt in
            self?.writer.write(evt)
          },
          onStopClicked: { [weak self] in
            // Immediately abort foreground input; let DesktopOverlayCoordinator either hide
            // all overlays (if no grants remain) or refresh the pill for a remaining grant.
            self?.inputEngine.requestAbort()
          }
        )
        self.inputEngine.onWindowActivated = { [weak self] wid in
          Task { @MainActor [weak self] in
            self?.overlayController?.refreshWindowBorderIfVisible(windowId: wid)
          }
        }
        self.inputEngine.onPointerTargetReady = { [weak self] wid, pt in
          Task { @MainActor [weak self] in
            self?.overlayController?.showPointerForAction(
              at: pt,
              targetWindowId: wid,
              agentLabel: "Agent",
              pulse: true
            )
          }
        }
      }
    }

    installParentExitWatchdog()
    installSignalHandlers()
    startStdinLoop()
    app.run()
  }

  private func shutdownImmediately() -> Never {
    inputEngine.requestAbort()
    if Thread.isMainThread {
      MainActor.assumeIsolated {
        overlayController?.destroyAllImmediately()
      }
    } else {
      DispatchQueue.main.sync {
        MainActor.assumeIsolated {
          overlayController?.destroyAllImmediately()
        }
      }
    }
    _exit(0)
  }

  private func installParentExitWatchdog() {
    let source = DispatchSource.makeProcessSource(
      identifier: ownerPid,
      eventMask: .exit,
      queue: DispatchQueue.global(qos: .userInteractive)
    )
    source.setEventHandler { [weak self] in
      self?.shutdownImmediately()
    }
    source.resume()
    // Retain permanently for process lifetime.
    _parentWatchdog = source
  }

  private var _parentWatchdog: DispatchSourceProcess?
  private var _sigTermSource: DispatchSourceSignal?
  private var _sigIntSource: DispatchSourceSignal?

  private func installSignalHandlers() {
    signal(SIGTERM, SIG_IGN)
    signal(SIGINT, SIG_IGN)
    let term = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .global(qos: .userInteractive))
    term.setEventHandler { [weak self] in self?.shutdownImmediately() }
    term.resume()
    _sigTermSource = term

    let intr = DispatchSource.makeSignalSource(signal: SIGINT, queue: .global(qos: .userInteractive))
    intr.setEventHandler { [weak self] in self?.shutdownImmediately() }
    intr.resume()
    _sigIntSource = intr
  }

  private func startStdinLoop() {
    DispatchQueue.global(qos: .userInitiated).async { [weak self] in
      guard let self else { return }
      while let line = Swift.readLine(strippingNewline: true) {
        let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { continue }
        guard let data = trimmed.data(using: .utf8) else { continue }
        do {
          let req = try JSONDecoder().decode(RpcRequestEnvelope.self, from: data)
          // Handle `abort` immediately on the reader thread so in-flight waits interrupt right away.
          if req.method == "abort" {
            self.inputEngine.requestAbort()
            self.writer.write(RpcResponseEnvelope(id: req.id, ok: true, result: EmptyResult(), error: nil))
            continue
          }
          // Capture abortEpoch synchronously on the stdin reader thread BEFORE detaching so
          // a subsequent `abort` line can never be erased by the detached task starting later.
          let requestEpoch = self.inputEngine.currentAbortEpoch()
          Task.detached(priority: .userInitiated) {
            await self.handleRequest(req, requestEpoch: requestEpoch)
          }
        } catch {
          self.writer.write(
            RpcResponseEnvelope<EmptyResult>(
              id: "",
              ok: false,
              result: nil,
              error: HelperErrorPayload(
                code: .invalidRequest,
                message: "Malformed JSON-RPC line: \(error.localizedDescription)",
                retryable: false
              )
            )
          )
        }
      }
      // EOF on stdin means parent closed pipe or exited: destroy overlays and exit cleanly.
      self.shutdownImmediately()
    }
  }

  private func handleRequest(_ req: RpcRequestEnvelope, requestEpoch: UInt64) async {
    do {
      switch req.method {
      case "probe":
        let res = await CaptureAndOcr.probePermissions()
        writer.write(RpcResponseEnvelope(id: req.id, ok: true, result: res, error: nil))

      case "apps":
        let p = try decodeParams(req.params, AppsParams.self) ?? AppsParams(approvedBundleIds: [], includeHidden: false)
        let res = CaptureAndOcr.listApps(
          approvedBundleIds: Set(p.approvedBundleIds ?? []),
          ownerPid: ownerPid,
          includeHidden: p.includeHidden ?? false
        )
        writer.write(RpcResponseEnvelope(id: req.id, ok: true, result: res, error: nil))

      case "snapshot":
        let p = try requireParams(req.params, SnapshotParams.self)
        try SafetyGuard.assertTargetAllowed(
          pid: p.pid,
          bundleId: p.bundleId,
          windowId: p.windowId,
          ownerPid: ownerPid
        )
        await MainActor.run {
          self.overlayController.refreshWindowBorderIfVisible(windowId: p.windowId)
        }
        let res = try await axEngine.snapshotWindow(params: p, ownerPid: ownerPid)
        writer.write(RpcResponseEnvelope(id: req.id, ok: true, result: res, error: nil))

      case "screenshot":
        let p = try requireParams(req.params, ScreenshotParams.self)
        let res = try await CaptureAndOcr.screenshotWindow(params: p, ownerPid: ownerPid)
        await MainActor.run {
          self.overlayController.refreshWindowBorderIfVisible(windowId: p.windowId)
        }
        writer.write(RpcResponseEnvelope(id: req.id, ok: true, result: res, error: nil))

      case "click":
        let p = try requireParams(req.params, ClickParams.self)
        let res = try await handleClick(p, requestEpoch: requestEpoch)
        writer.write(RpcResponseEnvelope(id: req.id, ok: true, result: res, error: nil))

      case "type":
        let p = try requireParams(req.params, TypeParams.self)
        let res = try await handleType(p, requestEpoch: requestEpoch)
        writer.write(RpcResponseEnvelope(id: req.id, ok: true, result: res, error: nil))

      case "submit":
        let p = try requireParams(req.params, SubmitParams.self)
        try SafetyGuard.assertTargetAllowed(
          pid: p.pid, bundleId: p.bundleId, windowId: p.windowId, ownerPid: ownerPid
        )
        let (_, target) = try axEngine.resolveRef(
          pid: p.pid, windowId: p.windowId, snapshotId: p.snapshotId, ref: p.ref
        )
        guard let element = target.element else {
          throw HelperErrorPayload(code: .staleSnapshot, message: "The edited field is unavailable.", retryable: false)
        }
        try inputEngine.foregroundPress(
          expectedEpoch: requestEpoch,
          pid: p.pid,
          windowId: p.windowId,
          bundleId: p.bundleId,
          key: "Enter",
          modifiers: [],
          expectedField: element,
          axEngine: axEngine
        )
        writer.write(RpcResponseEnvelope(
          id: req.id, ok: true,
          result: ActionResult(mode: "foreground_cgevent", detail: "Pressed Return in the edited field.", point: nil),
          error: nil
        ))

      case "press":
        let p = try requireParams(req.params, PressParams.self)
        try SafetyGuard.assertTargetAllowed(
          pid: p.pid,
          bundleId: p.bundleId,
          windowId: p.windowId,
          ownerPid: ownerPid
        )
        try inputEngine.foregroundPress(
          expectedEpoch: requestEpoch,
          pid: p.pid,
          windowId: p.windowId,
          bundleId: p.bundleId,
          key: p.key,
          modifiers: p.modifiers ?? [],
          axEngine: axEngine
        )
        writer.write(
          RpcResponseEnvelope(
            id: req.id,
            ok: true,
            result: ActionResult(mode: "foreground_cgevent", detail: "Pressed \(p.key).", point: nil),
            error: nil
          )
        )

      case "drag":
        let p = try requireParams(req.params, DragParams.self)
        let res = try await handleDrag(p, requestEpoch: requestEpoch)
        writer.write(RpcResponseEnvelope(id: req.id, ok: true, result: res, error: nil))

      case "scroll":
        let p = try requireParams(req.params, ScrollParams.self)
        let res = try await handleScroll(p, requestEpoch: requestEpoch)
        writer.write(RpcResponseEnvelope(id: req.id, ok: true, result: res, error: nil))

      case "app":
        let p = try requireParams(req.params, AppActionParams.self)
        let res = try await axEngine.performAppAction(params: p, ownerPid: ownerPid)
        if p.action == "focus" || p.action == "launch" || p.action == "move_resize" {
          let resolvedWid: CGWindowID? =
            p.windowId
            ?? {
              let targetPid =
                p.pid
                ?? NSRunningApplication.runningApplications(withBundleIdentifier: p.bundleId)
                  .first?.processIdentifier
              guard let pid = targetPid else { return nil }
              return SafetyGuard.listOnScreenWindows().first(where: {
                $0.ownerPid == pid && $0.layer >= 0 && $0.layer < 20 && $0.bounds.width > 10
                  && $0.bounds.height > 10
              })?.windowId
            }()
          if let wid = resolvedWid {
            await MainActor.run {
              self.overlayController.refreshWindowBorderIfVisible(windowId: wid)
            }
          }
        }
        writer.write(RpcResponseEnvelope(id: req.id, ok: true, result: res, error: nil))

      case "overlay_update":
        let p = try requireParams(req.params, OverlayUpdateParams.self)
        await MainActor.run {
          self.overlayController.update(p)
        }
        writer.write(RpcResponseEnvelope(id: req.id, ok: true, result: EmptyResult(), error: nil))

      case "overlay_hide":
        await MainActor.run {
          self.overlayController.hideAll()
        }
        writer.write(RpcResponseEnvelope(id: req.id, ok: true, result: EmptyResult(), error: nil))

      default:
        throw HelperErrorPayload(
          code: .invalidRequest,
          message: "Unknown method '\(req.method)'.",
          retryable: false
        )
      }
    } catch let err as HelperErrorPayload {
      writer.write(RpcResponseEnvelope<EmptyResult>(id: req.id, ok: false, result: nil, error: err))
    } catch {
      writer.write(
        RpcResponseEnvelope<EmptyResult>(
          id: req.id,
          ok: false,
          result: nil,
          error: HelperErrorPayload(
            code: .internalError,
            message: error.localizedDescription,
            retryable: false
          )
        )
      )
    }
  }

  private func handleClick(_ p: ClickParams, requestEpoch: UInt64) async throws -> ActionResult {
    try SafetyGuard.assertTargetAllowed(
      pid: p.pid,
      bundleId: p.bundleId,
      windowId: p.windowId,
      ownerPid: ownerPid
    )
    await MainActor.run {
      self.overlayController.refreshWindowBorderIfVisible(windowId: p.windowId)
    }
    let button = p.button ?? "left"
    let doubleClick = p.doubleClick ?? false
    let agentLabel = p.agentLabel ?? "Agent"

    if let ref = p.ref, !ref.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      guard let snapId = p.snapshotId else {
        throw HelperErrorPayload(
          code: .invalidRequest,
          message: "Clicking a ref requires snapshotId.",
          retryable: false
        )
      }
      let (snapshot, target) = try axEngine.resolveRef(
        pid: p.pid,
        windowId: p.windowId,
        snapshotId: snapId,
        ref: ref
      )
      let globalPt = axEngine.liveGlobalCenter(target: target, fallbackWindowBounds: snapshot.windowBounds)

      // Tier 1: non-blocking background AX click when supported.
      if p.allowForegroundFallback != true,
        try axEngine.performBackgroundClick(target: target, button: button, doubleClick: doubleClick) {
        await MainActor.run {
          self.overlayController.refreshWindowBorderIfVisible(windowId: p.windowId)
          if let pt = globalPt {
            self.overlayController.showPointerForAction(
              at: pt,
              targetWindowId: p.windowId,
              agentLabel: agentLabel,
              pulse: true
            )
          }
        }
        return ActionResult(
          mode: "background_ax",
          detail: "Clicked \(ref) via Accessibility without stealing focus.",
          point: globalPt.map { LogicalPoint(x: Double($0.x), y: Double($0.y)) }
        )
      }

      if p.allowForegroundFallback == false {
        throw HelperErrorPayload(
          code: .needsForeground,
          message: "Target element does not support background Accessibility click; foreground lock required.",
          retryable: true
        )
      }

      guard let pt = globalPt else {
        throw HelperErrorPayload(
          code: .targetNotFound,
          message: "Ref '\(ref)' has no clickable screen coordinates.",
          retryable: false
        )
      }

      try inputEngine.foregroundClick(
        expectedEpoch: requestEpoch,
        pid: p.pid,
        windowId: p.windowId,
        bundleId: p.bundleId,
        globalPoint: pt,
        button: button,
        doubleClick: doubleClick,
        ownerPid: ownerPid,
        axEngine: axEngine
      )
      return ActionResult(
        mode: "foreground_cgevent",
        detail: "Clicked \(ref) via foreground pointer.",
        point: LogicalPoint(x: Double(pt.x), y: Double(pt.y))
      )
    }

    if p.allowForegroundFallback == false {
      throw HelperErrorPayload(
        code: .needsForeground,
        message: "Coordinate click requires foreground input lock.",
        retryable: true
      )
    }

    guard let relPt = p.point, let info = SafetyGuard.windowInfo(for: p.windowId) else {
      throw HelperErrorPayload(
        code: .invalidRequest,
        message: "click requires either ref + snapshotId or point on an open window.",
        retryable: false
      )
    }
    let globalPt = CGPoint(x: info.bounds.origin.x + relPt.x, y: info.bounds.origin.y + relPt.y)
    guard info.bounds.contains(globalPt) else {
      throw HelperErrorPayload(
        code: .targetBlocked,
        message: "Requested click coordinate lies outside the approved window bounds.",
        retryable: false
      )
    }
    try inputEngine.foregroundClick(
      expectedEpoch: requestEpoch,
      pid: p.pid,
      windowId: p.windowId,
      bundleId: p.bundleId,
      globalPoint: globalPt,
      button: button,
      doubleClick: doubleClick,
      ownerPid: ownerPid,
      axEngine: axEngine
    )
    return ActionResult(
      mode: "foreground_cgevent",
      detail: "Clicked coordinate in window.",
      point: LogicalPoint(x: Double(globalPt.x), y: Double(globalPt.y))
    )
  }

  private func handleType(_ p: TypeParams, requestEpoch: UInt64) async throws -> ActionResult {
    try SafetyGuard.assertTargetAllowed(
      pid: p.pid,
      bundleId: p.bundleId,
      windowId: p.windowId,
      ownerPid: ownerPid
    )
    let clear = p.clear ?? false
    let submit = p.submit ?? false
    let agentLabel = p.agentLabel ?? "Agent"

    var clickPoint: CGPoint?
    var expectedField: AXUIElement?
    if let ref = p.ref, !ref.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      guard let snapId = p.snapshotId else {
        throw HelperErrorPayload(
          code: .invalidRequest,
          message: "Typing into a ref requires snapshotId.",
          retryable: false
        )
      }
      let (snapshot, target) = try axEngine.resolveRef(
        pid: p.pid,
        windowId: p.windowId,
        snapshotId: snapId,
        ref: ref
      )
      // The desktop already attempted the edit before acquiring the foreground lock.
      if p.allowForegroundFallback == true {
        let bounds = SafetyGuard.windowInfo(for: p.windowId)?.bounds ?? snapshot.windowBounds
        clickPoint = try axEngine.foregroundTypingPoint(target: target, windowBounds: bounds)
        expectedField = target.element
      } else {
        let globalPt = axEngine.liveGlobalCenter(target: target, fallbackWindowBounds: snapshot.windowBounds)
        switch axEngine.performBackgroundType(target: target, text: p.text, clear: clear, submit: submit) {
        case .succeeded(let detail):
          await MainActor.run {
            self.overlayController.refreshWindowBorderIfVisible(windowId: p.windowId)
            if let pt = globalPt {
              self.overlayController.showPointerForAction(
                at: pt,
                targetWindowId: p.windowId,
                agentLabel: agentLabel,
                pulse: true
              )
            }
          }
          return ActionResult(
            mode: "background_ax",
            detail: detail,
            point: globalPt.map { LogicalPoint(x: Double($0.x), y: Double($0.y)) }
          )
        case .insertedNeedsSubmit(let detail):
          throw HelperErrorPayload(code: .needsForegroundSubmitOnly, message: detail, retryable: false)
        case .needsForeground(let reason):
          throw HelperErrorPayload(code: .needsForeground, message: reason, retryable: true)
        case .partialOutcomeUnknown(let detail):
          throw HelperErrorPayload(
            code: .outcomeUnknown, message: detail, retryable: false, inspectBeforeRetry: true
          )
        }
      }
    } else if p.allowForegroundFallback == false {
      throw HelperErrorPayload(
        code: .needsForeground,
        message: "Focused-field typing without a ref requires foreground input lock.",
        retryable: true
      )
    }

    try inputEngine.foregroundType(
      expectedEpoch: requestEpoch,
      pid: p.pid,
      windowId: p.windowId,
      bundleId: p.bundleId,
      clickPoint: clickPoint,
      expectedField: expectedField,
      text: p.text,
      clear: clear,
      submit: submit,
      ownerPid: ownerPid,
      axEngine: axEngine
    )
    return ActionResult(
      mode: "foreground_cgevent",
      detail: "Typed text via foreground keyboard.",
      point: clickPoint.map { LogicalPoint(x: Double($0.x), y: Double($0.y)) }
    )
  }

  private func handleDrag(_ p: DragParams, requestEpoch: UInt64) async throws -> ActionResult {
    try SafetyGuard.assertTargetAllowed(
      pid: p.pid,
      bundleId: p.bundleId,
      windowId: p.windowId,
      ownerPid: ownerPid
    )
    guard let info = SafetyGuard.windowInfo(for: p.windowId) else {
      throw HelperErrorPayload(code: .targetNotFound, message: "Target window is not open.", retryable: false)
    }

    let fromPt: CGPoint
    if let ref = p.fromRef, let snapId = p.snapshotId {
      let (snap, target) = try axEngine.resolveRef(pid: p.pid, windowId: p.windowId, snapshotId: snapId, ref: ref)
      guard let pt = axEngine.liveGlobalCenter(target: target, fallbackWindowBounds: snap.windowBounds) else {
        throw HelperErrorPayload(code: .targetNotFound, message: "Start ref has no coordinates.", retryable: false)
      }
      fromPt = pt
    } else if let rel = p.fromPoint {
      fromPt = CGPoint(x: info.bounds.origin.x + rel.x, y: info.bounds.origin.y + rel.y)
    } else {
      throw HelperErrorPayload(code: .invalidRequest, message: "drag requires fromRef or fromPoint.", retryable: false)
    }

    let toPt: CGPoint
    if let ref = p.toRef, let snapId = p.snapshotId {
      let (snap, target) = try axEngine.resolveRef(pid: p.pid, windowId: p.windowId, snapshotId: snapId, ref: ref)
      guard let pt = axEngine.liveGlobalCenter(target: target, fallbackWindowBounds: snap.windowBounds) else {
        throw HelperErrorPayload(code: .targetNotFound, message: "End ref has no coordinates.", retryable: false)
      }
      toPt = pt
    } else if let rel = p.toPoint {
      toPt = CGPoint(x: info.bounds.origin.x + rel.x, y: info.bounds.origin.y + rel.y)
    } else {
      throw HelperErrorPayload(code: .invalidRequest, message: "drag requires toRef or toPoint.", retryable: false)
    }

    guard info.bounds.contains(fromPt) && info.bounds.contains(toPt) else {
      throw HelperErrorPayload(
        code: .targetBlocked,
        message: "Drag start and destination points must stay within the approved window bounds.",
        retryable: false
      )
    }

    try inputEngine.foregroundDrag(
      expectedEpoch: requestEpoch,
      pid: p.pid,
      windowId: p.windowId,
      bundleId: p.bundleId,
      from: fromPt,
      to: toPt,
      ownerPid: ownerPid,
      axEngine: axEngine
    )
    return ActionResult(
      mode: "foreground_cgevent",
      detail: "Dragged pointer.",
      point: LogicalPoint(x: Double(toPt.x), y: Double(toPt.y))
    )
  }

  private func handleScroll(_ p: ScrollParams, requestEpoch: UInt64) async throws -> ActionResult {
    try SafetyGuard.assertTargetAllowed(
      pid: p.pid,
      bundleId: p.bundleId,
      windowId: p.windowId,
      ownerPid: ownerPid
    )
    guard let info = SafetyGuard.windowInfo(for: p.windowId) else {
      throw HelperErrorPayload(code: .targetNotFound, message: "Target window is not open.", retryable: false)
    }

    let globalPt: CGPoint
    if let ref = p.ref, let snapId = p.snapshotId {
      let (snap, target) = try axEngine.resolveRef(pid: p.pid, windowId: p.windowId, snapshotId: snapId, ref: ref)
      globalPt = axEngine.liveGlobalCenter(target: target, fallbackWindowBounds: snap.windowBounds)
        ?? CGPoint(x: info.bounds.midX, y: info.bounds.midY)
    } else if let rel = p.point {
      globalPt = CGPoint(x: info.bounds.origin.x + rel.x, y: info.bounds.origin.y + rel.y)
    } else {
      globalPt = CGPoint(x: info.bounds.midX, y: info.bounds.midY)
    }

    guard info.bounds.contains(globalPt) else {
      throw HelperErrorPayload(
        code: .targetBlocked,
        message: "Scroll point must stay within the approved window bounds.",
        retryable: false
      )
    }

    try inputEngine.foregroundScroll(
      expectedEpoch: requestEpoch,
      pid: p.pid,
      windowId: p.windowId,
      bundleId: p.bundleId,
      globalPoint: globalPt,
      deltaX: p.deltaX ?? 0,
      deltaY: p.deltaY ?? 300,
      ownerPid: ownerPid,
      axEngine: axEngine
    )
    return ActionResult(
      mode: "foreground_cgevent",
      detail: "Scrolled window.",
      point: LogicalPoint(x: Double(globalPt.x), y: Double(globalPt.y))
    )
  }

  private func decodeParams<T: Decodable>(_ raw: JSONValue?, _ type: T.Type) throws -> T? {
    guard let raw else { return nil }
    return try raw.decodeAs(type)
  }

  private func requireParams<T: Decodable>(_ raw: JSONValue?, _ type: T.Type) throws -> T {
    guard let raw else {
      throw HelperErrorPayload(code: .invalidRequest, message: "Missing required params.", retryable: false)
    }
    return try raw.decodeAs(type)
  }
}

private extension DispatchQueue {
  func syncIfNeeded(_ work: () -> Void) {
    if Thread.isMainThread {
      work()
    } else {
      sync(execute: work)
    }
  }
}

func parseOwnerPid() -> pid_t {
  let args = CommandLine.arguments
  if let idx = args.firstIndex(of: "--owner-pid"), idx + 1 < args.count,
    let parsed = Int32(args[idx + 1]), parsed > 0
  {
    return pid_t(parsed)
  }
  return getppid()
}

let runtime = HelperRuntime(ownerPid: parseOwnerPid())
runtime.start()
