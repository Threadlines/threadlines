import Foundation

struct LogicalRect: Codable, Sendable {
  let x: Double
  let y: Double
  let width: Double
  let height: Double
}

struct LogicalPoint: Codable, Sendable {
  let x: Double
  let y: Double
}

enum HelperErrorCode: String, Codable, Sendable {
  case permissionDenied = "PERMISSION_DENIED"
  case relaunchRequired = "RELAUNCH_REQUIRED"
  case targetBlocked = "TARGET_BLOCKED"
  case targetNotFound = "TARGET_NOT_FOUND"
  case staleSnapshot = "STALE_SNAPSHOT"
  case userActiveBusy = "USER_ACTIVE_BUSY"
  case userTookControl = "USER_TOOK_CONTROL"
  case aborted = "ABORTED"
  case windowOccluded = "WINDOW_OCCLUDED"
  case unsupportedAction = "UNSUPPORTED_ACTION"
  case needsForeground = "NEEDS_FOREGROUND"
  case needsForegroundSubmitOnly = "NEEDS_FOREGROUND_SUBMIT_ONLY"
  case outcomeUnknown = "OUTCOME_UNKNOWN"
  case invalidRequest = "INVALID_REQUEST"
  case internalError = "INTERNAL_ERROR"
}

struct HelperErrorPayload: Codable, Sendable, Error {
  let code: HelperErrorCode
  let message: String
  let retryable: Bool
  let inspectBeforeRetry: Bool?

  init(
    code: HelperErrorCode,
    message: String,
    retryable: Bool,
    inspectBeforeRetry: Bool? = nil
  ) {
    self.code = code
    self.message = message
    self.retryable = retryable
    self.inspectBeforeRetry = inspectBeforeRetry
  }
}

struct RpcRequestEnvelope: Decodable {
  let id: String
  let method: String
  let params: JSONValue?
}

struct RpcResponseEnvelope<ResultType: Encodable>: Encodable {
  let id: String
  let ok: Bool
  let result: ResultType?
  let error: HelperErrorPayload?
}

struct RpcEventEnvelope: Encodable {
  let event: String
  let grantId: String?
  let threadId: String?
  let detail: String?
}

enum JSONValue: Codable, Sendable {
  case string(String)
  case number(Double)
  case bool(Bool)
  case object([String: JSONValue])
  case array([JSONValue])
  case null

  init(from decoder: Decoder) throws {
    let container = try decoder.singleValueContainer()
    if container.decodeNil() {
      self = .null
    } else if let b = try? container.decode(Bool.self) {
      self = .bool(b)
    } else if let n = try? container.decode(Double.self) {
      self = .number(n)
    } else if let s = try? container.decode(String.self) {
      self = .string(s)
    } else if let arr = try? container.decode([JSONValue].self) {
      self = .array(arr)
    } else if let obj = try? container.decode([String: JSONValue].self) {
      self = .object(obj)
    } else {
      throw DecodingError.dataCorruptedError(
        in: container,
        debugDescription: "Unsupported JSON value"
      )
    }
  }

  func encode(to encoder: Encoder) throws {
    var container = encoder.singleValueContainer()
    switch self {
    case .string(let s): try container.encode(s)
    case .number(let n): try container.encode(n)
    case .bool(let b): try container.encode(b)
    case .array(let arr): try container.encode(arr)
    case .object(let obj): try container.encode(obj)
    case .null: try container.encodeNil()
    }
  }

  func decodeAs<T: Decodable>(_ type: T.Type) throws -> T {
    let data = try JSONEncoder().encode(self)
    return try JSONDecoder().decode(T.self, from: data)
  }
}

// MARK: - Method parameter and result types

struct ProbeResult: Encodable {
  let accessibility: String
  let screenRecording: String
  let detail: String?
}

struct AppsParams: Decodable {
  let approvedBundleIds: [String]?
  let includeHidden: Bool?
}

struct WindowSummary: Encodable {
  let windowId: UInt32
  let title: String
  let bounds: LogicalRect
  let isOnScreen: Bool
  let isFocused: Bool
}

struct AppSummary: Encodable {
  let appName: String
  let bundleId: String
  let pid: Int32
  let running: Bool
  let windowCount: Int
  let approved: Bool
  let blocked: Bool
  let windows: [WindowSummary]?
}

struct AppsResult: Encodable {
  let apps: [AppSummary]
}

struct SnapshotParams: Decodable {
  let pid: Int32
  let windowId: UInt32
  let bundleId: String
  let maxDepth: Int?
  let maxNodes: Int?
  let includeOcr: Bool?
}

struct SnapshotNode: Encodable {
  let ref: String
  let role: String
  let title: String?
  let value: String?
  let enabled: Bool?
  let focused: Bool?
  let checked: Bool?
  let actions: [String]
  let bounds: LogicalRect?
}

struct OcrItem: Encodable {
  let ref: String
  let text: String
  let confidence: Double
  let bounds: LogicalRect
}

struct SnapshotResult: Encodable {
  let snapshotId: String
  let windowId: UInt32
  let windowBounds: LogicalRect
  let nodes: [SnapshotNode]
  let ocrItems: [OcrItem]?
  let truncated: Bool
}

struct ScreenshotParams: Decodable {
  let pid: Int32
  let windowId: UInt32
  let bundleId: String
  let crop: LogicalRect?
  let maxBytes: Int?
}

struct ScreenshotResult: Encodable {
  let mimeType: String
  let base64: String
  let width: Int
  let height: Int
  let logicalWidth: Int
  let logicalHeight: Int
  let scale: Double
  let windowBounds: LogicalRect
}

struct ClickParams: Decodable {
  let pid: Int32
  let windowId: UInt32
  let bundleId: String
  let ref: String?
  let snapshotId: String?
  let point: LogicalPoint?
  let button: String?
  let doubleClick: Bool?
  let allowForegroundFallback: Bool?
  let agentLabel: String?
  let actionLabel: String?
}

struct TypeParams: Decodable {
  let pid: Int32
  let windowId: UInt32
  let bundleId: String
  let ref: String?
  let snapshotId: String?
  let text: String
  let clear: Bool?
  let submit: Bool?
  let allowForegroundFallback: Bool?
  let agentLabel: String?
  let actionLabel: String?
}

struct SubmitParams: Decodable {
  let pid: Int32
  let windowId: UInt32
  let bundleId: String
  let ref: String
  let snapshotId: String
}

struct PressParams: Decodable {
  let pid: Int32
  let windowId: UInt32
  let bundleId: String
  let key: String
  let modifiers: [String]?
  let agentLabel: String?
  let actionLabel: String?
}

struct DragParams: Decodable {
  let pid: Int32
  let windowId: UInt32
  let bundleId: String
  let fromRef: String?
  let toRef: String?
  let snapshotId: String?
  let fromPoint: LogicalPoint?
  let toPoint: LogicalPoint?
  let agentLabel: String?
  let actionLabel: String?
}

struct ScrollParams: Decodable {
  let pid: Int32
  let windowId: UInt32
  let bundleId: String
  let point: LogicalPoint?
  let ref: String?
  let snapshotId: String?
  let deltaX: Double?
  let deltaY: Double?
  let agentLabel: String?
  let actionLabel: String?
}

struct PartialLogicalRect: Codable, Sendable {
  let x: Double?
  let y: Double?
  let width: Double?
  let height: Double?
}

struct AppActionParams: Decodable {
  let action: String
  let bundleId: String
  let pid: Int32?
  let windowId: UInt32?
  let bounds: PartialLogicalRect?
  let menuPath: [String]?
}

struct ActionResult: Encodable {
  let mode: String
  let detail: String?
  let point: LogicalPoint?
}

struct OverlayUpdateParams: Decodable {
  let grantId: String?
  let threadId: String?
  let agentLabel: String
  let targetLabel: String
  let modeLabel: String
  let actionLabel: String?
  let paused: Bool?
  let targetWindowId: UInt32?
  let targetWindowBounds: LogicalRect?
  let clearWindowBorder: Bool?
  let pointerPoint: LogicalPoint?
  let pulse: Bool?
}

struct EmptyResult: Encodable {}
