import ApplicationServices
import XCTest
@testable import ThreadlinesComputerUse

final class TypingTests: XCTestCase {
  func testRequiresTheSameAccessibilityElementBeforeSendingKeys() throws {
    let expected = AXUIElementCreateApplication(getpid())
    let other = AXUIElementCreateSystemWide()
    try InputEngine.verifyFieldFocus(expected: expected, focused: expected)
    for focused in [other, nil] {
      XCTAssertThrowsError(try InputEngine.verifyFieldFocus(expected: expected, focused: focused)) { error in
        let failure = error as? HelperErrorPayload
        XCTAssertEqual(failure?.code, .outcomeUnknown)
        XCTAssertEqual(failure?.retryable, false)
        XCTAssertEqual(failure?.inspectBeforeRetry, true)
      }
    }
  }

  func testChildEditorIsAcceptedOnlyWhenResolvingTheInitialTarget() throws {
    let field = AXUIElementCreateApplication(getpid())
    let editor = AXUIElementCreateSystemWide()
    let resolved = try InputEngine.verifyFieldFocus(
      expected: field, focused: editor, allowChild: true, parent: { _ in field }
    )
    XCTAssertTrue(CFEqual(resolved, editor))
    XCTAssertThrowsError(try InputEngine.verifyFieldFocus(expected: resolved, focused: field))
    XCTAssertThrowsError(try InputEngine.verifyFieldFocus(
      expected: field, focused: editor, allowChild: true, parent: { $0 }
    ))
  }

  func testLosingTheWindowAfterInputDisablesRetry() {
    for started in [false, true] {
      XCTAssertThrowsError(try InputEngine.withTypingProgress { sent in
        sent = started
        throw HelperErrorPayload(code: .windowOccluded, message: "Lost focus.", retryable: true)
      }) { error in
        let failure = error as? HelperErrorPayload
        XCTAssertEqual(failure?.code, started ? .outcomeUnknown : .windowOccluded)
        XCTAssertEqual(failure?.retryable, !started)
        XCTAssertEqual(failure?.inspectBeforeRetry == true, started)
      }
    }
  }

  func testMissingPositionDoesNotBecomeFocusedFieldTyping() {
    let engine = AccessibilityEngine()
    for bounds in [nil, CGRect.zero] {
      let target = CachedTarget(element: nil, role: "OCRText", actions: [], windowRelativeBounds: bounds)
      XCTAssertThrowsError(try engine.foregroundTypingPoint(target: target, windowBounds: .zero)) { error in
        XCTAssertEqual((error as? HelperErrorPayload)?.code, .targetNotFound)
      }
    }
  }

  func testOcrPositionFollowsMovedWindow() throws {
    let target = CachedTarget(
      element: nil, role: "OCRText", actions: [],
      windowRelativeBounds: CGRect(x: 20, y: 30, width: 40, height: 10)
    )
    let point = try AccessibilityEngine().foregroundTypingPoint(
      target: target, windowBounds: CGRect(x: -600, y: 100, width: 500, height: 500)
    )
    XCTAssertEqual(point, CGPoint(x: -560, y: 135))
  }
}
