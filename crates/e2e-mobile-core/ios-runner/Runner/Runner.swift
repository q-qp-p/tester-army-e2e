import XCTest

/// One XCTest method that serves requests until none has come for a while. XCUITest wants the main thread, so each request hops there from its connection's thread, and the main run loop turns in between.
final class Runner: XCTestCase {
  /// What XCTest reported while a request ran: it answers that request instead of failing the test.
  private var issues: [String] = []

  override func record(_ issue: XCTIssue) { issues.append(issue.compactDescription) }

  func testServe() throws {
    continueAfterFailure = true
    let environment = ProcessInfo.processInfo.environment
    guard let port = UInt16(environment["E2E_PORT"] ?? ""), let token = environment["E2E_TOKEN"], token.utf8.count >= 16 else {
      return print("E2E_REFUSED the runner needs E2E_PORT, and an E2E_TOKEN of 16 bytes or more")
    }
    let device = Device()
    let server: Server
    do {
      server = try Server(port: port, anyInterface: environment["E2E_BIND"] == "any", token: token, idle: Double(environment["E2E_IDLE_SECONDS"] ?? "") ?? 600)
    } catch {
      return print("E2E_REFUSED \((error as? Failure)?.message ?? error.localizedDescription)")
    }
    let done = expectation(description: "nobody asks any more")
    Thread.detachNewThread {
      server.serve { request in DispatchQueue.main.sync { self.answer(request, device) } }
      done.fulfill()
    }
    // The waiter turns the main run loop, which drains the main queue.
    _ = XCTWaiter.wait(for: [done], timeout: 7 * 24 * 3600)
  }

  private func answer(_ request: [String: Any], _ device: Device) -> Response {
    issues = []
    var response = Response(json: "null")
    do {
      var raised: Error?
      try E2EPrivate.catching { do { response = try device.handle(request) } catch { raised = error } }
      if let raised { throw raised }
      if let issue = issues.first { throw Failure(issue, delivered: true) }
    } catch let failure as Failure {
      response = Response(failure)
    } catch {
      response = Response(Failure(error.localizedDescription, delivered: (error as NSError).code == E2EFailureDelivered))
    }
    return response
  }
}

/// Why a request failed. `code` is one of the driver's own error codes, or `BUSY`.
struct Failure: Error {
  let code: String
  let message: String
  /// The request may have changed the device before it failed.
  let delivered: Bool

  init(_ message: String, code: String = "ENGINE_FAILURE", delivered: Bool = false) {
    self.code = code
    self.message = message
    self.delivered = delivered
  }
}
