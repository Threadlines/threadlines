import AppKit
import CoreGraphics
import Foundation
import QuartzCore

/// Converts top-left Quartz global coordinates to bottom-left AppKit screen coordinates.
func quartzRectToAppKit(_ rect: CGRect) -> NSRect {
  let primaryHeight = CGDisplayBounds(CGMainDisplayID()).height
  let appKitY = primaryHeight - (rect.origin.y + rect.size.height)
  return NSRect(x: rect.origin.x, y: appKitY, width: rect.size.width, height: rect.size.height)
}

func quartzPointToAppKit(_ point: CGPoint) -> NSPoint {
  let primaryHeight = CGDisplayBounds(CGMainDisplayID()).height
  return NSPoint(x: point.x, y: primaryHeight - point.y)
}

final class ClickThroughWindow: NSWindow {
  override var canBecomeKey: Bool { false }
  override var canBecomeMain: Bool { false }
}

final class NonActivatingPillPanel: NSPanel {
  override var canBecomeKey: Bool { false }
  override var canBecomeMain: Bool { false }
}

/// Matches Threadlines' internal browser `AgentPointer` (`apps/web/src/components/browser/AgentPointer.tsx`):
/// Lucide `MousePointer2` filled in `--primary-readable` with a rounded outer rim painted
/// under the fill, soft drop shadow, translucent click ping ring, and no text badge clutter.
final class VirtualPointerView: NSView {
  /// Hotspot sits at the exact center of the 72x72 view so the 48pt click ping ring
  /// and 24x24 arrow with rim + shadow never clip at any edge.
  static let viewSize = NSSize(width: 72, height: 72)
  static let hotspot = CGPoint(x: 36, y: 36)

  private let rippleLayer = CAShapeLayer()
  private let cursorRimLayer = CAShapeLayer()
  private let cursorFillLayer = CAShapeLayer()

  override init(frame frameRect: NSRect) {
    super.init(frame: frameRect)
    wantsLayer = true
    layer?.backgroundColor = NSColor.clear.cgColor

    // Translucent filled click ping ring centered on the pointer hotspot (matches `bg-primary-readable/30`).
    rippleLayer.strokeColor = nil
    rippleLayer.opacity = 0
    layer?.addSublayer(rippleLayer)

    // Exact 24x24 `MousePointer2` path positioned so the arrow tip (SVG 3.3, 3.3) lands on `hotspot`.
    let boxLeft = Self.hotspot.x - 3.3
    let boxTop = Self.hotspot.y + 3.3
    func pt(_ sx: CGFloat, _ sy: CGFloat) -> CGPoint {
      CGPoint(x: boxLeft + sx, y: boxTop - sy)
    }

    let path = CGMutablePath()
    path.move(to: pt(3.688, 3.037))
    path.addQuadCurve(to: pt(3.037, 3.688), control: pt(2.90, 2.90))
    path.addLine(to: pt(9.537, 19.687))
    path.addQuadCurve(to: pt(10.484, 19.625), control: pt(10.05, 20.18))
    path.addLine(to: pt(12.053, 13.542))
    path.addQuadCurve(to: pt(13.501, 12.063), control: pt(12.35, 12.35))
    path.addLine(to: pt(19.625, 10.484))
    path.addQuadCurve(to: pt(19.688, 9.537), control: pt(20.18, 10.05))
    path.closeSubpath()

    // Paint stroke UNDER fill (`paintOrder="stroke"`) so the rounded rim sits outside the arrow.
    cursorRimLayer.path = path
    cursorRimLayer.fillColor = nil
    cursorRimLayer.lineWidth = 3.2
    cursorRimLayer.lineJoin = .round
    cursorRimLayer.lineCap = .round
    cursorRimLayer.shadowColor = NSColor.black.cgColor
    cursorRimLayer.shadowOpacity = 0.45
    cursorRimLayer.shadowRadius = 3.0
    cursorRimLayer.shadowOffset = CGSize(width: 0, height: -1)
    layer?.addSublayer(cursorRimLayer)

    cursorFillLayer.path = path
    cursorFillLayer.strokeColor = nil
    layer?.addSublayer(cursorFillLayer)

    applyAppearanceColors()
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) { nil }

  override func viewDidChangeEffectiveAppearance() {
    super.viewDidChangeEffectiveAppearance()
    applyAppearanceColors()
  }

  private func primaryReadableColor() -> NSColor {
    let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
    if isDark {
      // Matches `--primary-readable` dark (`oklch(0.65 0.19 264)`).
      return NSColor(srgbRed: 0.357, green: 0.549, blue: 1.0, alpha: 1.0)
    }
    // Matches `--primary-readable` light (`oklch(0.488 0.217 264)`).
    return NSColor(srgbRed: 0.169, green: 0.333, blue: 0.875, alpha: 1.0)
  }

  private func applyAppearanceColors() {
    let primary = primaryReadableColor()
    let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
    let rim = isDark
      ? NSColor(srgbRed: 0.094, green: 0.094, blue: 0.106, alpha: 0.96)
      : NSColor.white
    cursorFillLayer.fillColor = primary.cgColor
    cursorRimLayer.strokeColor = rim.cgColor
    rippleLayer.fillColor = primary.withAlphaComponent(0.32).cgColor
  }

  func triggerPulse() {
    let tip = Self.hotspot
    let startPath = CGPath(ellipseIn: CGRect(x: tip.x - 10, y: tip.y - 10, width: 20, height: 20), transform: nil)
    let endPath = CGPath(ellipseIn: CGRect(x: tip.x - 24, y: tip.y - 24, width: 48, height: 48), transform: nil)

    rippleLayer.removeAllAnimations()
    rippleLayer.path = endPath

    let pathAnim = CABasicAnimation(keyPath: "path")
    pathAnim.fromValue = startPath
    pathAnim.toValue = endPath

    let opacityAnim = CABasicAnimation(keyPath: "opacity")
    opacityAnim.fromValue = 0.95
    opacityAnim.toValue = 0.0

    let group = CAAnimationGroup()
    group.animations = [pathAnim, opacityAnim]
    group.duration = 0.62
    group.timingFunction = CAMediaTimingFunction(controlPoints: 0.0, 0.0, 0.2, 1.0)
    rippleLayer.add(group, forKey: "pulse")
  }
}

final class WindowBorderView: NSView {
  override init(frame frameRect: NSRect) {
    super.init(frame: frameRect)
    wantsLayer = true
    layer?.backgroundColor = NSColor.clear.cgColor
    layer?.borderWidth = 2.5
    layer?.cornerRadius = 11.0
    applyAppearanceColors()
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) { nil }

  override func viewDidChangeEffectiveAppearance() {
    super.viewDidChangeEffectiveAppearance()
    applyAppearanceColors()
  }

  private func applyAppearanceColors() {
    let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
    let border = isDark
      ? NSColor(srgbRed: 0.357, green: 0.549, blue: 1.0, alpha: 0.85)
      : NSColor(srgbRed: 0.169, green: 0.333, blue: 0.875, alpha: 0.82)
    layer?.borderColor = border.cgColor
  }
}

final class DraggablePillView: NSVisualEffectView {
  private var dragOffset: NSPoint?

  override func mouseDown(with event: NSEvent) {
    dragOffset = event.locationInWindow
  }

  override func mouseDragged(with event: NSEvent) {
    guard let win = window, let offset = dragOffset else { return }
    let screenLoc = NSEvent.mouseLocation
    win.setFrameOrigin(NSPoint(x: screenLoc.x - offset.x, y: screenLoc.y - offset.y))
  }

  override func mouseUp(with event: NSEvent) {
    dragOffset = nil
  }
}

@MainActor
final class OverlayController: NSObject {
  private let ownerPid: pid_t
  private let onEmitEvent: (RpcEventEnvelope) -> Void
  private let onStopClicked: @MainActor () -> Void

  private var pointerWindow: ClickThroughWindow?
  private var pointerView: VirtualPointerView?
  private var pointerTargetWindowId: CGWindowID?
  private var lastPointerGlobalPoint: CGPoint?
  private var pointerSettleWorkItem: DispatchWorkItem?
  private var pointerFadeWorkItem: DispatchWorkItem?
  private var pointerTrackTimer: Timer?

  private var borderWindow: ClickThroughWindow?
  private var borderTargetWindowId: CGWindowID?
  private var borderFadeWorkItem: DispatchWorkItem?
  private var borderTrackTimer: Timer?

  private var pillPanel: NonActivatingPillPanel?
  private var pillStatusDot: NSView?
  private var pillTitleLabel: NSTextField?
  private var pillActionLabel: NSTextField?
  private var pillPauseButton: NSButton?
  private var pillUserPositioned = false

  private var activeGrantId: String?
  private var activeThreadId: String?
  private var isPaused = false

  init(
    ownerPid: pid_t,
    onEmitEvent: @escaping (RpcEventEnvelope) -> Void,
    onStopClicked: @escaping @MainActor () -> Void
  ) {
    self.ownerPid = ownerPid
    self.onEmitEvent = onEmitEvent
    self.onStopClicked = onStopClicked
    super.init()
  }

  func update(_ params: OverlayUpdateParams) {
    activeGrantId = params.grantId
    activeThreadId = params.threadId
    isPaused = params.paused ?? false

    ensurePillPanel()
    updatePillContent(
      agentLabel: params.agentLabel,
      targetLabel: params.targetLabel,
      modeLabel: params.modeLabel,
      actionLabel: params.actionLabel,
      paused: isPaused
    )
    pillPanel?.orderFrontRegardless()

    if params.clearWindowBorder == true {
      hideWindowBorder()
    } else if let bounds = params.targetWindowBounds, bounds.width > 10, bounds.height > 10 {
      let wid = params.targetWindowId.map { CGWindowID($0) }
      let visible = wid.map { SafetyGuard.isWindowVisibleToUser(windowId: $0, selfPid: getpid()) } ?? true
      if visible {
        showWindowBorder(
          CGRect(x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height),
          targetWindowId: wid
        )
      } else {
        hideWindowBorder()
      }
    } else if let rawWid = params.targetWindowId {
      let wid = CGWindowID(rawWid)
      if SafetyGuard.isWindowVisibleToUser(windowId: wid, selfPid: getpid()),
        let info = SafetyGuard.windowInfo(for: wid),
        info.bounds.width > 10, info.bounds.height > 10
      {
        showWindowBorder(info.bounds, targetWindowId: wid)
      } else {
        hideWindowBorder()
      }
    }

    if let pt = params.pointerPoint {
      showVirtualPointer(
        at: CGPoint(x: pt.x, y: pt.y),
        targetWindowId: params.targetWindowId.map { CGWindowID($0) },
        agentLabel: params.agentLabel,
        pulse: params.pulse ?? false
      )
    }
  }

  func showPointerForAction(
    at globalPoint: CGPoint,
    targetWindowId: CGWindowID?,
    agentLabel: String,
    pulse: Bool
  ) {
    showVirtualPointer(
      at: globalPoint,
      targetWindowId: targetWindowId,
      agentLabel: agentLabel,
      pulse: pulse
    )
  }

  func refreshWindowBorderIfVisible(windowId: CGWindowID) {
    if SafetyGuard.isWindowVisibleToUser(windowId: windowId, selfPid: getpid()),
      let info = SafetyGuard.windowInfo(for: windowId),
      info.bounds.width > 10, info.bounds.height > 10
    {
      showWindowBorder(info.bounds, targetWindowId: windowId)
    } else if borderTargetWindowId == windowId {
      hideWindowBorder()
    }
  }

  func hideAll() {
    hideVirtualPointer()
    hideWindowBorder()
    pillPanel?.orderOut(nil)
    activeGrantId = nil
    activeThreadId = nil
    isPaused = false
  }

  func destroyAllImmediately() {
    hideVirtualPointer()
    borderFadeWorkItem?.cancel()
    borderFadeWorkItem = nil
    borderTrackTimer?.invalidate()
    borderTrackTimer = nil
    borderTargetWindowId = nil
    pointerWindow?.close()
    pointerWindow = nil
    borderWindow?.orderOut(nil)
    borderWindow?.close()
    borderWindow = nil
    pillPanel?.orderOut(nil)
    pillPanel?.close()
    pillPanel = nil
  }

  private func hideVirtualPointer() {
    pointerSettleWorkItem?.cancel()
    pointerSettleWorkItem = nil
    pointerFadeWorkItem?.cancel()
    pointerFadeWorkItem = nil
    pointerTrackTimer?.invalidate()
    pointerTrackTimer = nil
    pointerTargetWindowId = nil
    lastPointerGlobalPoint = nil
    pointerWindow?.orderOut(nil)
  }

  private func showVirtualPointer(
    at globalPoint: CGPoint,
    targetWindowId: CGWindowID?,
    agentLabel _: String,
    pulse: Bool
  ) {
    // Never float a background agent pointer over an unrelated app covering the target window.
    if let wid = targetWindowId,
      !SafetyGuard.isPointVisibleOnWindow(windowId: wid, globalPoint: globalPoint, selfPid: getpid())
    {
      hideVirtualPointer()
      return
    }

    let winSize = VirtualPointerView.viewSize
    if pointerWindow == nil {
      let win = ClickThroughWindow(
        contentRect: NSRect(origin: .zero, size: winSize),
        styleMask: [.borderless],
        backing: .buffered,
        defer: false
      )
      win.isOpaque = false
      win.backgroundColor = .clear
      win.hasShadow = false
      win.ignoresMouseEvents = true
      win.level = .floating
      win.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
      let view = VirtualPointerView(frame: NSRect(origin: .zero, size: winSize))
      win.contentView = view
      pointerWindow = win
      pointerView = view
    }

    guard let win = pointerWindow, let view = pointerView else { return }

    let appKitPt = quartzPointToAppKit(globalPoint)
    let targetOrigin = NSPoint(
      x: appKitPt.x - VirtualPointerView.hotspot.x,
      y: appKitPt.y - VirtualPointerView.hotspot.y
    )
    let targetFrame = NSRect(origin: targetOrigin, size: winSize)

    let wasHidden = !win.isVisible || win.alphaValue < 0.05
    let previousPoint = wasHidden ? nil : lastPointerGlobalPoint
    pointerTargetWindowId = targetWindowId
    lastPointerGlobalPoint = globalPoint

    win.alphaValue = 1.0
    win.orderFrontRegardless()
    var canGlide = previousPoint != nil
    if let prev = previousPoint, let wid = targetWindowId {
      let selfPid = getpid()
      // Only glide when the path stays uncovered; if a foreground window sits between
      // the previous point and the new point, jump cleanly instead of crossing over it.
      for step in 1...4 {
        let t = CGFloat(step) / 5.0
        let sample = CGPoint(
          x: prev.x + (globalPoint.x - prev.x) * t,
          y: prev.y + (globalPoint.y - prev.y) * t
        )
        if !SafetyGuard.isPointVisibleOnWindow(windowId: wid, globalPoint: sample, selfPid: selfPid) {
          canGlide = false
          break
        }
      }
    }
    if canGlide, let prev = previousPoint {
      let distance = hypot(Double(globalPoint.x - prev.x), Double(globalPoint.y - prev.y))
      // Match `AgentPointer.tsx` travel bounds and hand-like cubic-bezier(0.32, 0.04, 0.22, 1).
      let duration = min(0.56, max(0.22, distance * 0.0009))
      NSAnimationContext.runAnimationGroup { ctx in
        ctx.duration = duration
        ctx.timingFunction = CAMediaTimingFunction(controlPoints: 0.32, 0.04, 0.22, 1.0)
        win.animator().setFrame(targetFrame, display: true)
      }
    } else {
      win.setFrame(targetFrame, display: true)
    }

    if pulse {
      view.triggerPulse()
    }

    // Hide the virtual pointer immediately if the user brings another app in front of the target.
    pointerTrackTimer?.invalidate()
    pointerTrackTimer = nil
    if let wid = targetWindowId {
      let timer = Timer(timeInterval: 0.10, repeats: true) { [weak self] _ in
        Task { @MainActor [weak self] in
          guard let self,
            self.pointerTargetWindowId == wid,
            let pt = self.lastPointerGlobalPoint,
            let w = self.pointerWindow,
            w.isVisible
          else {
            return
          }
          if !SafetyGuard.isPointVisibleOnWindow(windowId: wid, globalPoint: pt, selfPid: getpid()) {
            self.hideVirtualPointer()
          }
        }
      }
      RunLoop.main.add(timer, forMode: .common)
      pointerTrackTimer = timer
    }

    // Match `AgentPointer.tsx`: settle to 55% resting opacity after 0.9s, then fade out cleanly if idle.
    pointerSettleWorkItem?.cancel()
    let settle = DispatchWorkItem { [weak self] in
      guard let self, let w = self.pointerWindow, w.isVisible else { return }
      NSAnimationContext.runAnimationGroup { ctx in
        ctx.duration = 0.28
        ctx.timingFunction = CAMediaTimingFunction(name: .easeOut)
        w.animator().alphaValue = 0.55
      }
    }
    pointerSettleWorkItem = settle
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.9, execute: settle)

    pointerFadeWorkItem?.cancel()
    let fade = DispatchWorkItem { [weak self] in
      guard let self, let w = self.pointerWindow else { return }
      self.pointerTrackTimer?.invalidate()
      self.pointerTrackTimer = nil
      NSAnimationContext.runAnimationGroup(
        { ctx in
          ctx.duration = 0.42
          ctx.timingFunction = CAMediaTimingFunction(name: .easeOut)
          w.animator().alphaValue = 0.0
        },
        completionHandler: {
          Task { @MainActor in
            if w.alphaValue <= 0.01 {
              w.orderOut(nil)
              self.pointerTargetWindowId = nil
              self.lastPointerGlobalPoint = nil
            }
          }
        }
      )
    }
    pointerFadeWorkItem = fade
    DispatchQueue.main.asyncAfter(deadline: .now() + 2.4, execute: fade)
  }

  private func hideWindowBorder() {
    borderFadeWorkItem?.cancel()
    borderFadeWorkItem = nil
    borderTrackTimer?.invalidate()
    borderTrackTimer = nil
    borderTargetWindowId = nil
    borderWindow?.orderOut(nil)
  }

  private func showWindowBorder(_ quartzBounds: CGRect, targetWindowId: CGWindowID?) {
    let appKitRect = quartzRectToAppKit(quartzBounds)
    if borderWindow == nil {
      let win = ClickThroughWindow(
        contentRect: appKitRect,
        styleMask: [.borderless],
        backing: .buffered,
        defer: false
      )
      win.isOpaque = false
      win.backgroundColor = .clear
      win.hasShadow = false
      win.ignoresMouseEvents = true
      win.level = .floating
      win.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
      win.contentView = WindowBorderView(frame: NSRect(origin: .zero, size: appKitRect.size))
      borderWindow = win
    }
    borderTargetWindowId = targetWindowId
    borderWindow?.alphaValue = 1.0
    borderWindow?.setFrame(appKitRect, display: true)
    borderWindow?.contentView?.frame = NSRect(origin: .zero, size: appKitRect.size)
    borderWindow?.orderFrontRegardless()

    // Track the target window while the border is visible: follow moves, and hide
    // immediately if another app covers the target window (e.g. switching back to Threadlines).
    borderTrackTimer?.invalidate()
    if let wid = targetWindowId {
      let timer = Timer(timeInterval: 0.12, repeats: true) { [weak self] _ in
        Task { @MainActor [weak self] in
          guard let self, self.borderTargetWindowId == wid, let win = self.borderWindow, win.isVisible else {
            return
          }
          guard SafetyGuard.isWindowVisibleToUser(windowId: wid, selfPid: getpid()),
            let info = SafetyGuard.windowInfo(for: wid),
            info.bounds.width > 10, info.bounds.height > 10
          else {
            self.hideWindowBorder()
            return
          }
          let updatedRect = quartzRectToAppKit(info.bounds)
          if win.frame != updatedRect {
            win.setFrame(updatedRect, display: true)
            win.contentView?.frame = NSRect(origin: .zero, size: updatedRect.size)
          }
        }
      }
      RunLoop.main.add(timer, forMode: .common)
      borderTrackTimer = timer
    }

    // Auto-fade the target border 1.2s after the last action so it stays solid during
    // active steps and clears crisply as soon as the agent stops interacting.
    borderFadeWorkItem?.cancel()
    let fade = DispatchWorkItem { [weak self] in
      guard let self, let w = self.borderWindow else { return }
      self.borderTrackTimer?.invalidate()
      self.borderTrackTimer = nil
      NSAnimationContext.runAnimationGroup(
        { ctx in
          ctx.duration = 0.18
          w.animator().alphaValue = 0.0
        },
        completionHandler: {
          Task { @MainActor in
            if w.alphaValue <= 0.01 {
              w.orderOut(nil)
            }
          }
        }
      )
    }
    borderFadeWorkItem = fade
    DispatchQueue.main.asyncAfter(deadline: .now() + 1.2, execute: fade)
  }

  private func ensurePillPanel() {
    if pillPanel != nil { return }
    let width: CGFloat = 430
    let height: CGFloat = 46
    let screenFrame = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1280, height: 800)
    let origin = NSPoint(
      x: screenFrame.midX - width / 2,
      y: screenFrame.minY + 28
    )

    let panel = NonActivatingPillPanel(
      contentRect: NSRect(origin: origin, size: NSSize(width: width, height: height)),
      styleMask: [.nonactivatingPanel, .borderless],
      backing: .buffered,
      defer: false
    )
    panel.isFloatingPanel = true
    panel.becomesKeyOnlyIfNeeded = false
    panel.isOpaque = false
    panel.backgroundColor = .clear
    panel.hasShadow = true
    panel.level = .floating
    panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]

    let effect = DraggablePillView(frame: NSRect(x: 0, y: 0, width: width, height: height))
    effect.material = .hudWindow
    effect.state = .active
    effect.wantsLayer = true
    effect.layer?.cornerRadius = 12
    effect.layer?.masksToBounds = true
    effect.layer?.borderWidth = 1
    effect.layer?.borderColor = NSColor.separatorColor.withAlphaComponent(0.45).cgColor

    let dot = NSView(frame: NSRect(x: 14, y: 19, width: 8, height: 8))
    dot.wantsLayer = true
    dot.layer?.cornerRadius = 4
    dot.layer?.backgroundColor = NSColor.systemGreen.cgColor
    effect.addSubview(dot)
    pillStatusDot = dot

    let title = NSTextField(labelWithString: "Threadlines")
    title.font = NSFont.systemFont(ofSize: 12, weight: .semibold)
    title.textColor = .labelColor
    title.lineBreakMode = .byTruncatingTail
    title.frame = NSRect(x: 28, y: 22, width: 224, height: 16)
    effect.addSubview(title)
    pillTitleLabel = title

    let action = NSTextField(labelWithString: "Active")
    action.font = NSFont.systemFont(ofSize: 11, weight: .regular)
    action.textColor = .secondaryLabelColor
    action.lineBreakMode = .byTruncatingTail
    action.frame = NSRect(x: 28, y: 6, width: 224, height: 15)
    effect.addSubview(action)
    pillActionLabel = action

    let threadBtn = makePillButton(title: "Thread", x: 256, width: 54, destructive: false)
    threadBtn.target = self
    threadBtn.action = #selector(handleFocusThreadClick)
    effect.addSubview(threadBtn)

    let pauseBtn = makePillButton(title: "Pause", x: 314, width: 54, destructive: false)
    pauseBtn.target = self
    pauseBtn.action = #selector(handlePauseClick)
    effect.addSubview(pauseBtn)
    pillPauseButton = pauseBtn

    let stopBtn = makePillButton(title: "Stop", x: 372, width: 48, destructive: true)
    stopBtn.target = self
    stopBtn.action = #selector(handleStopClick)
    effect.addSubview(stopBtn)

    panel.contentView = effect
    pillPanel = panel
    pillUserPositioned = false
  }

  private func makePillButton(title: String, x: CGFloat, width: CGFloat, destructive: Bool) -> NSButton {
    let btn = NSButton(title: title, target: nil, action: nil)
    btn.frame = NSRect(x: x, y: 10, width: width, height: 26)
    btn.isBordered = false
    btn.wantsLayer = true
    btn.layer?.cornerRadius = 7
    btn.font = NSFont.systemFont(ofSize: 11.5, weight: .medium)
    if destructive {
      btn.layer?.backgroundColor = NSColor.systemRed.withAlphaComponent(0.18).cgColor
      btn.contentTintColor = .systemRed
    } else {
      btn.layer?.backgroundColor = NSColor.labelColor.withAlphaComponent(0.08).cgColor
      btn.contentTintColor = .labelColor
    }
    return btn
  }

  private func updatePillContent(
    agentLabel: String,
    targetLabel: String,
    modeLabel: String,
    actionLabel: String?,
    paused: Bool
  ) {
    pillStatusDot?.layer?.backgroundColor = (paused ? NSColor.systemOrange : NSColor.systemGreen).cgColor
    pillTitleLabel?.stringValue = "\(agentLabel) · \(targetLabel)"
    let subtitle = [modeLabel, actionLabel].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
    pillActionLabel?.stringValue = paused ? "Paused" : (subtitle.isEmpty ? "Active" : subtitle)
    pillPauseButton?.title = paused ? "Resume" : "Pause"
  }

  @objc private func handleFocusThreadClick() {
    if let ownerApp = NSRunningApplication(processIdentifier: ownerPid) {
      ownerApp.activate()
    }
    onEmitEvent(
      RpcEventEnvelope(
        event: "pill_focus_thread",
        grantId: activeGrantId,
        threadId: activeThreadId,
        detail: nil
      )
    )
  }

  @objc private func handlePauseClick() {
    let nextEvent = isPaused ? "pill_resume" : "pill_pause"
    onEmitEvent(
      RpcEventEnvelope(
        event: nextEvent,
        grantId: activeGrantId,
        threadId: activeThreadId,
        detail: nil
      )
    )
  }

  @objc private func handleStopClick() {
    onStopClicked()
    onEmitEvent(
      RpcEventEnvelope(
        event: "pill_stop",
        grantId: activeGrantId,
        threadId: activeThreadId,
        detail: "Stopped from floating Stop pill."
      )
    )
  }
}
