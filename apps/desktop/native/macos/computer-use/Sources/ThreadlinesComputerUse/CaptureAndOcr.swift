import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import ScreenCaptureKit
import Vision

enum CaptureAndOcr {
  static func probePermissions() async -> ProbeResult {
    let axTrusted = AXIsProcessTrusted()
    let preflightScreen = CGPreflightScreenCaptureAccess()

    var screenStatus: String
    var detail: String?

    do {
      let content = try await SCShareableContent.excludingDesktopWindows(
        false,
        onScreenWindowsOnly: false
      )
      if content.displays.isEmpty {
        screenStatus = preflightScreen ? "relaunch_required" : "not_granted"
        detail = "No capturable displays were returned by ScreenCaptureKit."
      } else {
        screenStatus = "ready"
      }
    } catch {
      if preflightScreen {
        screenStatus = "relaunch_required"
        detail = "Screen Recording is enabled in macOS, but Threadlines must quit and reopen before ScreenCaptureKit can capture windows."
      } else {
        screenStatus = "not_granted"
        detail = "Enable Screen Recording for Threadlines in System Settings > Privacy & Security."
      }
    }

    return ProbeResult(
      accessibility: axTrusted ? "ready" : "not_granted",
      screenRecording: screenStatus,
      detail: detail
    )
  }

  static func listApps(
    approvedBundleIds: Set<String>,
    ownerPid: pid_t,
    includeHidden: Bool = false
  ) -> AppsResult {
    let selfPid = getpid()
    let frontPid = NSWorkspace.shared.frontmostApplication?.processIdentifier
    let normalizedApproved = Set(
      approvedBundleIds.map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
    )
    let onScreenWindows = SafetyGuard.listOnScreenWindows().filter {
      $0.layer == 0 && $0.bounds.width >= 20 && $0.bounds.height >= 20
    }
    var windowsByPid: [pid_t: [SafetyGuard.RawWindowInfo]] = [:]
    for win in onScreenWindows {
      windowsByPid[win.ownerPid, default: []].append(win)
    }

    var summaries: [AppSummary] = []
    for app in NSWorkspace.shared.runningApplications {
      guard app.activationPolicy == .regular else { continue }
      if !includeHidden && app.isHidden { continue }
      let pid = app.processIdentifier
      if pid == selfPid || pid == ownerPid { continue }
      guard let bundleId = app.bundleIdentifier, !bundleId.isEmpty else { continue }
      let appName = app.localizedName ?? bundleId
      let blocked = SafetyGuard.isProcessBlocked(
        pid: pid,
        bundleId: bundleId,
        processName: appName,
        ownerPid: ownerPid
      )
      let approved = !blocked && normalizedApproved.contains(bundleId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased())
      let rawWins = windowsByPid[pid] ?? []

      let exposedWindows: [WindowSummary]?
      if approved {
        exposedWindows = rawWins.enumerated().map { idx, win in
          WindowSummary(
            windowId: win.windowId,
            title: win.title,
            bounds: LogicalRect(
              x: Double(win.bounds.origin.x),
              y: Double(win.bounds.origin.y),
              width: Double(win.bounds.size.width),
              height: Double(win.bounds.size.height)
            ),
            isOnScreen: win.isOnScreen,
            isFocused: pid == frontPid && idx == 0
          )
        }
      } else {
        // Strictly redact window titles, windowIds, and bounds before approval.
        exposedWindows = nil
      }

      summaries.append(
        AppSummary(
          appName: appName,
          bundleId: bundleId,
          pid: pid,
          running: true,
          windowCount: rawWins.count,
          approved: approved,
          blocked: blocked,
          windows: exposedWindows
        )
      )
    }

    summaries.sort { $0.appName.localizedCaseInsensitiveCompare($1.appName) == .orderedAscending }
    return AppsResult(apps: summaries)
  }

  static func captureWindowImage(
    windowId: CGWindowID,
    pid: Int32,
    bundleId: String,
    ownerPid: pid_t
  ) async throws -> (cgImage: CGImage, windowBounds: CGRect) {
    try SafetyGuard.assertTargetAllowed(
      pid: pid,
      bundleId: bundleId,
      windowId: windowId,
      ownerPid: ownerPid
    )

    let shareable: SCShareableContent
    do {
      shareable = try await SCShareableContent.excludingDesktopWindows(
        false,
        onScreenWindowsOnly: false
      )
    } catch {
      let preflight = CGPreflightScreenCaptureAccess()
      throw HelperErrorPayload(
        code: preflight ? .relaunchRequired : .permissionDenied,
        message: preflight
          ? "Screen Recording requires quitting and reopening Threadlines before window capture works."
          : "Screen Recording permission is required to capture windows.",
        retryable: false
      )
    }

    guard let scWindow = shareable.windows.first(where: { $0.windowID == windowId }) else {
      throw HelperErrorPayload(
        code: .targetNotFound,
        message: "Window \(windowId) is no longer open or capturable.",
        retryable: false
      )
    }

    if let owningApp = scWindow.owningApplication {
      if owningApp.processID != pid || owningApp.bundleIdentifier.lowercased() != bundleId.lowercased() {
        throw HelperErrorPayload(
          code: .targetBlocked,
          message: "Window \(windowId) belongs to '\(owningApp.bundleIdentifier)' (pid \(owningApp.processID)), not approved '\(bundleId)' (pid \(pid)).",
          retryable: false
        )
      }
      try SafetyGuard.assertTargetAllowed(
        pid: owningApp.processID,
        bundleId: owningApp.bundleIdentifier,
        windowId: windowId,
        ownerPid: ownerPid
      )
    }

    let filter = SCContentFilter(desktopIndependentWindow: scWindow)
    let config = SCStreamConfiguration()
    let logicalWidth = max(1, Int(round(scWindow.frame.width)))
    let logicalHeight = max(1, Int(round(scWindow.frame.height)))
    // Capture at 1x logical points so screenshot coordinates match click coordinates 1:1.
    config.width = logicalWidth
    config.height = logicalHeight
    config.showsCursor = false
    config.scalesToFit = true
    if #available(macOS 14.2, *) {
      config.ignoreShadowsSingleWindow = true
    }

    let image: CGImage
    do {
      image = try await SCScreenshotManager.captureImage(
        contentFilter: filter,
        configuration: config
      )
    } catch {
      throw HelperErrorPayload(
        code: .internalError,
        message: "ScreenCaptureKit failed to capture window \(windowId): \(error.localizedDescription)",
        retryable: true
      )
    }

    return (image, scWindow.frame)
  }

  static func screenshotWindow(params: ScreenshotParams, ownerPid: pid_t) async throws -> ScreenshotResult {
    let (fullImage, frame) = try await captureWindowImage(
      windowId: params.windowId,
      pid: params.pid,
      bundleId: params.bundleId,
      ownerPid: ownerPid
    )

    let targetImage: CGImage
    if let crop = params.crop {
      let scaleX = Double(fullImage.width) / max(1.0, Double(frame.width))
      let scaleY = Double(fullImage.height) / max(1.0, Double(frame.height))
      let rect = CGRect(
        x: max(0, crop.x * scaleX),
        y: max(0, crop.y * scaleY),
        width: max(1, crop.width * scaleX),
        height: max(1, crop.height * scaleY)
      ).intersection(CGRect(x: 0, y: 0, width: fullImage.width, height: fullImage.height))
      guard !rect.isNull, let cropped = fullImage.cropping(to: rect) else {
        throw HelperErrorPayload(
          code: .invalidRequest,
          message: "Requested crop rectangle lies outside the window bounds.",
          retryable: false
        )
      }
      targetImage = cropped
    } else {
      targetImage = fullImage
    }

    let logicalW = targetImage.width
    let logicalH = targetImage.height
    let maxBytes = params.maxBytes ?? 1_200_000
    let (mimeType, data, outW, outH, scale) = try encodeImageWithinBudget(
      targetImage,
      maxBytes: maxBytes
    )
    return ScreenshotResult(
      mimeType: mimeType,
      base64: data.base64EncodedString(),
      width: outW,
      height: outH,
      logicalWidth: logicalW,
      logicalHeight: logicalH,
      scale: scale,
      windowBounds: LogicalRect(
        x: Double(frame.origin.x),
        y: Double(frame.origin.y),
        width: Double(frame.size.width),
        height: Double(frame.size.height)
      )
    )
  }

  private static func encodeImageWithinBudget(
    _ image: CGImage,
    maxBytes: Int
  ) throws -> (String, Data, Int, Int, Double) {
    let rep = NSBitmapImageRep(cgImage: image)
    // Prefer 1:1 logical dimensions first (PNG, then JPEG at decreasing quality).
    if let png = rep.representation(using: .png, properties: [:]), png.count <= maxBytes {
      return ("image/png", png, image.width, image.height, 1.0)
    }
    for quality in [0.82, 0.65, 0.45] {
      if let jpeg = rep.representation(using: .jpeg, properties: [.compressionFactor: quality]),
        jpeg.count <= maxBytes
      {
        return ("image/jpeg", jpeg, image.width, image.height, 1.0)
      }
    }

    // Only downscale if even compressed 1:1 JPEG exceeds maxBytes, reporting exact scale.
    var scale = 0.75
    for _ in 0..<4 {
      let newW = max(1, Int(round(Double(image.width) * scale)))
      let newH = max(1, Int(round(Double(image.height) * scale)))
      guard
        let colorSpace = image.colorSpace ?? CGColorSpace(name: CGColorSpace.sRGB),
        let ctx = CGContext(
          data: nil,
          width: newW,
          height: newH,
          bitsPerComponent: 8,
          bytesPerRow: 0,
          space: colorSpace,
          bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        )
      else {
        break
      }
      ctx.interpolationQuality = .high
      ctx.draw(image, in: CGRect(x: 0, y: 0, width: newW, height: newH))
      if let resized = ctx.makeImage() {
        let resizedRep = NSBitmapImageRep(cgImage: resized)
        if let jpeg = resizedRep.representation(using: .jpeg, properties: [.compressionFactor: 0.72]),
          jpeg.count <= maxBytes
        {
          return ("image/jpeg", jpeg, newW, newH, scale)
        }
      }
      scale *= 0.75
    }

    throw HelperErrorPayload(
      code: .internalError,
      message: "Screenshot exceeds maximum byte budget (\(maxBytes) bytes) even after compression.",
      retryable: false
    )
  }

  static func runVisionOcr(on cgImage: CGImage, windowBounds: CGRect) throws -> [OcrItem] {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = true

    let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
    try handler.perform([request])

    guard let observations = request.results else { return [] }
    let w = Double(windowBounds.width)
    let h = Double(windowBounds.height)

    var items: [OcrItem] = []
    var idx = 1
    for obs in observations {
      guard let top = obs.topCandidates(1).first else { continue }
      let text = top.string.trimmingCharacters(in: .whitespacesAndNewlines)
      if text.isEmpty { continue }
      let box = obs.boundingBox
      // Convert Vision bottom-left normalized rect to top-left window-relative logical points.
      let rect = LogicalRect(
        x: Double(box.origin.x) * w,
        y: (1.0 - Double(box.origin.y) - Double(box.size.height)) * h,
        width: Double(box.size.width) * w,
        height: Double(box.size.height) * h
      )
      items.append(
        OcrItem(
          ref: "t\(idx)",
          text: text,
          confidence: Double(top.confidence),
          bounds: rect
        )
      )
      idx += 1
      if idx > 200 { break }
    }
    return items
  }
}
