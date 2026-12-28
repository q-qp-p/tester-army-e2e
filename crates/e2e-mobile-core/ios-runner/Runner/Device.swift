import CoreLocation
import XCTest

/// Turns each request into XCTest calls. The client owns every decision, such as which node, which point, and when to
/// wait, so nothing here outlives a request except the private paths found to be missing.
final class Device {
  private static let springboard = "com.apple.springboard"

  /// The private paths this Xcode still has. A request falls back to public XCTest for the rest.
  private var fast: Set<String>
  private var apps: [String: XCUIApplication] = [:]
  /// The apps a request named, the latest last: where to look for the one in front without the private call for it.
  private var named: [String] = []

  init() {
    fast = E2EPrivate.capabilities()
    // Prove the two that can be tried without touching the device.
    if fast.contains("snapshot"), (try? E2EPrivate.snapshot(app(Self.springboard).processID(), maxDepth: 2, maxChildren: 0)) == nil { fast.remove("snapshot") }
    if fast.contains("screenshot"), (try? E2EPrivate.screenshot("public.jpeg", quality: 0.1)) == nil { fast.remove("screenshot") }
  }

  func handle(_ r: [String: Any]) throws -> Response {
    func n(_ key: String, _ fallback: Double = 0) -> Double { (r[key] as? NSNumber)?.doubleValue ?? fallback }
    func at(_ x: String, _ y: String) -> CGPoint { CGPoint(x: n(x), y: n(y)) }
    let done = Response(json: "null")

    switch r["op"] as? String ?? "" {
    case "ping":
      return ping()
    case "snapshot":
      return try snapshot(app: r["app"] as? String, levels: Int(n("levels")), children: Int(n("maxChildren")))
    case "foreground_app":
      return foregroundApp(behind: r["app"] as? String)
    case "screenshot":
      return Response(json: "null", blob: try screenshot(jpeg: r["format"] as? String == "jpeg", quality: n("quality", 0.7)))

    case "tap", "multi_tap", "long_press":
      // Each tap is a finger of its own, which takes a moment to come up: a short one is gone before it touches. They
      // follow each other as fast as testmanagerd plays them, whatever the time between them says.
      let single = r["op"] as? String != "multi_tap"
      let hold = max(n("holdMs", single ? 30 : 100), 1) / 1000, step = hold + 0.06
      let strokes = (0..<max(Int(n("count", 1)), 1)).map { i in
        E2EStroke(from: at("x", "y"), to: at("x", "y"), start: Double(i) * step, hold: 0, move: 0, lift: hold)
      }
      try touch(strokes)
      return done
    case "drag":
      let hold = n("holdMs") / 1000, move = max(n("durationMs"), 1) / 1000
      // A carried element is held where it lands, so that it drops there and is not flung.
      let rest = hold > 0 ? 0.1 : 0
      try touch([E2EStroke(from: at("x", "y"), to: at("toX", "toY"), start: 0, hold: hold, move: move, lift: hold + move + rest)])
      return done

    case "type_text":
      try type(r["text"] as? String ?? "", rate: n("rate", 60), sensitive: r["sensitive"] as? Bool ?? true)
      return done
    case "press_key":
      try pressKey(r["key"] as? String ?? "")
      return done
    case "toggle_keyboard":
      try prefer("key") { try E2EPrivate.toggleKeyboard() } else: { throw Failure("this Xcode cannot hide the keyboard", code: "UNSUPPORTED_CAPABILITY") }
      return done

    case "open_url":
      guard let url = URL(string: r["url"] as? String ?? "") else { throw Failure("the url is not valid", code: "INVALID_ARGUMENT") }
      if r["app"] is String { try named(r).open(url) } else { XCUIDevice.shared.system.open(url) }
      return done

    case "home":
      XCUIDevice.shared.press(.home)
      return done
    case "press_button":
      try pressButton(r["button"] as? String ?? "")
      return done
    case "set_orientation":
      guard let orientation = UIDeviceOrientation(rawValue: Int(n("orientation"))), orientation.isPortrait || orientation.isLandscape else {
        throw Failure("the orientation is not valid", code: "INVALID_ARGUMENT")
      }
      XCUIDevice.shared.orientation = orientation
      return done
    case "set_appearance":
      XCUIDevice.shared.appearance = r["dark"] as? Bool == true ? .dark : .light
      return done
    case "set_location":
      XCUIDevice.shared.location = XCUILocation(location: CLLocation(latitude: n("latitude"), longitude: n("longitude")))
      return done
    case "clear_location":
      XCUIDevice.shared.location = nil
      return done

    case "clipboard_read":
      return try readClipboard()
    case "clipboard_write":
      UIPasteboard.general.string = r["text"] as? String ?? ""
      return done
    case let op:
      throw Failure("the runner has no operation \"\(op)\"", code: "INVALID_ARGUMENT")
    }
  }

  // MARK: Apps

  private func app(_ id: String) -> XCUIApplication {
    if let app = apps[id] { return app }
    let app = XCUIApplication(bundleIdentifier: id)
    apps[id] = app
    return app
  }

  private func named(_ r: [String: Any]) throws -> XCUIApplication {
    guard let id = r["app"] as? String, !id.isEmpty else { throw Failure("the request names no app", code: "INVALID_ARGUMENT") }
    remember(id)
    return app(id)
  }

  private func remember(_ id: String) {
    named.removeAll { $0 == id }
    named.append(id)
  }

  /// The app in front. SpringBoard is on the home screen, and while a system alert is up.
  private func foreground() -> XCUIApplication {
    if fast.contains("foreground"), let first = E2EPrivate.foreground().first { return first }
    return named.reversed().lazy.map(app).first { $0.state == .runningForeground } ?? app(Self.springboard)
  }

  private func bundle(_ app: XCUIApplication) -> String {
    apps.first { $0.value === app }?.key ?? (fast.contains("foreground") ? app.bundleID() : "")
  }

  private func foregroundApp(behind known: String?) -> Response {
    // The client's own tools launched it, and no other request may have named it.
    if let known { remember(known) }
    let front = foreground()
    var id = bundle(front), pid = fast.contains("foreground") ? front.processID() : 0
    // An alert puts SpringBoard in front of an app that is still in the foreground.
    if id == Self.springboard, let known, known != id, app(known).state == .runningForeground {
      id = known
      pid = fast.contains("foreground") ? app(known).processID() : 0
    }
    var out = JSON()
    out.text = "{\"bundleId\":"
    out.string(id)
    out.text += ",\"pid\":\(pid)}"
    return Response(json: out.text)
  }

  private func ping() -> Response {
    #if targetEnvironment(simulator)
      // Every session starts with a ping, and Simulator.app may have plugged it in again since the last one.
      E2EPrivate.detachHardwareKeyboard()
    #endif
    return Response(json: "{\"scale\":\(UIScreen.main.scale)}")
  }

  // MARK: Input

  /// Runs a private call, or its public equivalent once this Xcode turned out not to have it.
  private func prefer<T>(_ path: String, _ call: () throws -> T, else fallback: () throws -> T) throws -> T {
    if fast.contains(path) {
      do { return try call() } catch let error as NSError where error.domain == "e2e" && error.code == E2EFailureMissing { fast.remove(path) }
    }
    return try fallback()
  }

  private func touch(_ strokes: [E2EStroke]) throws {
    let front = foreground()
    try prefer("touch") {
      let turned = strokes.map { stroke in
        var stroke = stroke
        stroke.from = Self.portrait(stroke.from, front.interfaceOrientation())
        stroke.to = Self.portrait(stroke.to, front.interfaceOrientation())
        return stroke
      }
      // The confirmation names no touch, so only a single one can wait for it.
      try E2EPrivate.touch(turned, count: turned.count, confirm: turned.count == 1)
    } else: {
      let origin = front.coordinate(withNormalizedOffset: .zero)
      func coordinate(_ point: CGPoint) -> XCUICoordinate { origin.withOffset(CGVector(dx: point.x, dy: point.y)) }
      for stroke in strokes {
        let from = coordinate(stroke.from)
        if stroke.move > 0 {
          let speed = hypot(stroke.to.x - stroke.from.x, stroke.to.y - stroke.from.y) / stroke.move
          from.press(forDuration: stroke.hold, thenDragTo: coordinate(stroke.to), withVelocity: XCUIGestureVelocity(speed), thenHoldForDuration: stroke.lift - stroke.hold - stroke.move)
        } else if stroke.lift > 0.1 {
          from.press(forDuration: stroke.lift)
        } else {
          from.tap()
        }
      }
    }
  }

  /// A point of the interface as it is turned, on the display as it is built, which is where touches go.
  private static func portrait(_ point: CGPoint, _ orientation: Int) -> CGPoint {
    let size = UIScreen.main.fixedCoordinateSpace.bounds.size
    switch UIInterfaceOrientation(rawValue: orientation) {
    case .portraitUpsideDown: return CGPoint(x: size.width - point.x, y: size.height - point.y)
    case .landscapeLeft: return CGPoint(x: point.y, y: size.height - point.x)
    case .landscapeRight: return CGPoint(x: size.width - point.y, y: point.x)
    default: return point
    }
  }

  private func type(_ text: String, rate: Double, sensitive: Bool) throws {
    try prefer("text") { try E2EPrivate.type(text, rate: UInt(min(max(rate, 1), 1000))) } else: {
      // XCTest writes what `typeText` types to its log.
      if sensitive { throw Failure("this Xcode cannot type a secret without logging it", code: "UNSUPPORTED_CAPABILITY") }
      foreground().typeText(text)
    }
  }

  private func pressKey(_ name: String) throws {
    switch name {
    case "Enter": try type("\n", rate: 60, sensitive: false)
    case "Backspace": try type(XCUIKeyboardKey.delete.rawValue, rate: 60, sensitive: false)
    case "Tab", "Escape":
      let key = name == "Tab" ? XCUIKeyboardKey.tab : .escape
      try prefer("text") { try E2EPrivate.pressKey(key.rawValue) } else: { foreground().typeKey(key, modifierFlags: []) }
    default: throw Failure("iOS has no \(name) key that XCTest can press", code: "UNSUPPORTED_CAPABILITY")
    }
  }

  private func pressButton(_ name: String) throws {
    #if targetEnvironment(simulator)
      throw Failure("a simulator has no \(name) button that XCTest can press", code: "UNSUPPORTED_CAPABILITY")
    #else
      switch name {
      case "volume-up": XCUIDevice.shared.press(.volumeUp)
      case "volume-down": XCUIDevice.shared.press(.volumeDown)
      default: throw Failure("XCTest cannot press the \(name) button", code: "UNSUPPORTED_CAPABILITY")
      }
    #endif
  }

  // MARK: Clipboard

  /// Text another app copied makes iOS ask whether the runner may paste it, and the read blocks until someone answers.
  /// It is this runner that asks, so it lets itself in, and only for that.
  private func readClipboard() throws -> Response {
    let done = DispatchSemaphore(value: 0)
    let read = Box("")
    Thread.detachNewThread {
      read.value = UIPasteboard.general.string ?? ""
      done.signal()
    }
    if done.wait(timeout: .now() + 0.25) == .timedOut {
      let mine = Bundle.main.object(forInfoDictionaryKey: "CFBundleName") as? String ?? "E2EMobileRunner"
      let alert = app(Self.springboard).alerts.matching(NSPredicate(format: "label CONTAINS %@", mine)).firstMatch
      // "Allow Paste" comes before "Don't Allow Paste" in every language.
      if alert.waitForExistence(timeout: 3) { alert.buttons.element(boundBy: 0).tap() }
      if done.wait(timeout: .now() + 3) == .timedOut { throw Failure("iOS did not let the runner read the clipboard") }
    }
    var out = JSON()
    out.string(read.value)
    return Response(json: out.text)
  }

  // MARK: Screen

  private func screenshot(jpeg: Bool, quality: Double) throws -> Data {
    let data = try prefer("screenshot") { try E2EPrivate.screenshot(jpeg ? "public.jpeg" : "public.png", quality: quality) } else: {
      let image = XCUIScreen.main.screenshot().image
      return (jpeg ? image.jpegData(compressionQuality: quality) : image.pngData()) ?? Data()
    }
    // The pixels are portrait, with a tag that says how to turn them, which most decoders ignore.
    guard let image = UIImage(data: data), image.imageOrientation != .up else { return data }
    let format = UIGraphicsImageRendererFormat()
    format.scale = image.scale
    format.opaque = true
    let upright = UIGraphicsImageRenderer(size: image.size, format: format)
    let draw = { (_: UIGraphicsImageRendererContext) in image.draw(at: .zero) }
    return jpeg ? upright.jpegData(withCompressionQuality: quality, actions: draw) : upright.pngData(actions: draw)
  }

  /// The tree of the app in front, or of `app`, as preorder rows `[depth, type, flags, x, y, width, height, identifier,
  /// label, value, placeholder]` with trailing empty texts left out. Flags: 1 disabled, 2 selected, 4 keyboard focus,
  /// 8 heading, 16 scroller overflows its bounds. A very deep tree makes accessibility fail, so the depth steps down until it answers.
  private func snapshot(app named: String?, levels: Int, children: Int) throws -> Response {
    let front = named.map(app) ?? foreground()
    let deepest = levels > 0 ? levels : 56
    let steps = [deepest] + [40, 24, 12].filter { $0 < deepest }
    var limit = deepest
    let root = try prefer("snapshot") {
      for step in steps.dropLast() {
        limit = step
        do { return try E2EPrivate.snapshot(front.processID(), maxDepth: step, maxChildren: children > 0 ? children + 1 : 0) } catch let error as NSError {
          if error.code == E2EFailureMissing { throw error }
        }
      }
      limit = steps.last ?? deepest
      return try E2EPrivate.snapshot(front.processID(), maxDepth: limit, maxChildren: children > 0 ? children + 1 : 0)
    } else: { try front.snapshot() }
    var truncated = limit < deepest
    var keyboardTruncated = false

    var captured: [Captured] = []
    captured.reserveCapacity(256)
    func noteCut(_ node: XCUIElementSnapshot, _ depth: Int) {
      truncated = true
      keyboardTruncated = keyboardTruncated || depth <= 2 || node.elementType == .window
    }
    func visit(_ node: XCUIElementSnapshot, _ depth: Int) {
      let own = E2EPrivate.flags(of: node)
      let flags = (node.isEnabled ? 0 : 1) | (node.isSelected ? 2 : 0) | own << 2
      captured.append(Captured(node: node, depth: depth, flags: flags))
      // Accessibility cuts the tree here without saying whether there was more.
      if depth + 1 >= limit { return noteCut(node, depth) }
      for (position, child) in node.children.enumerated() {
        if children > 0, position == children { return noteCut(node, depth) }
        visit(child, depth + 1)
      }
    }
    visit(root, 0)

    if fast.contains("snapshot") {
      Self.markOverflowScrollers(&captured)
    }

    var rows = JSON()
    rows.text.reserveCapacity(64 << 10)
    for item in captured {
      if !rows.text.isEmpty { rows.text += "," }
      let node = item.node, frame = node.frame
      rows.text += "[\(item.depth),\(node.elementType.rawValue),\(item.flags)"
      for value in [frame.minX, frame.minY, frame.width, frame.height] {
        rows.text += ","
        rows.number(value)
      }
      var texts = [node.identifier, node.label, node.value.map { "\($0)" } ?? "", node.placeholderValue ?? ""]
      while texts.last == "" { texts.removeLast() }
      for text in texts {
        rows.text += ","
        rows.string(text)
      }
      rows.text += "]"
    }

    var out = JSON()
    out.text = "{\"app\":"
    out.string(named ?? bundle(front))
    out.text += ",\"orientation\":\(fast.contains("touch") ? front.interfaceOrientation() : 0),\"scale\":\(UIScreen.main.scale)"
    out.text += ",\"screen\":[\(UIScreen.main.bounds.width),\(UIScreen.main.bounds.height)],\"truncated\":\(truncated),\"keyboardTruncated\":\(keyboardTruncated),\"nodes\":[\(rows.text)]}"
    return Response(json: out.text)
  }

  private struct Captured {
    let node: XCUIElementSnapshot
    let depth: Int
    var flags: Int
  }

  /// Sets flag bit 16 on the scrollers with a control that is wholly outside their frame and passes UIKit's hit test
  /// there. Text and rows that a scroller cuts at its edge are what any list has, and are not asked about.
  private static func markOverflowScrollers(_ captured: inout [Captured]) {
    var screen = CGRect.zero
    for item in captured {
      let type = item.node.elementType
      let frame = item.node.frame
      if (type == .application || type == .window), !frame.isNull, !frame.isEmpty,
         frame.width.isFinite, frame.height.isFinite, frame.width * frame.height > screen.width * screen.height
      {
        screen = frame
      }
    }
    if screen.isEmpty { return }

    var scrollers: [(at: Int, candidates: [Int])] = []
    var open: [(at: Int, slot: Int?, skip: Bool)] = []
    for (at, item) in captured.enumerated() {
      while let last = open.last, captured[last.at].depth >= item.depth { open.removeLast() }
      let type = item.node.elementType
      let frame = item.node.frame
      let finite = !frame.isNull && !frame.isEmpty && frame.minX.isFinite && frame.minY.isFinite && frame.width.isFinite && frame.height.isFinite
      let skip = (open.last?.skip ?? false) || type == .webView
      let onScreen = finite ? frame.intersection(screen) : .null
      let interactive = type == .button || type == .link || type == .textField || type == .secureTextField
        || type == .searchField || type == .textView || type == .switch || type == .toggle
        || type == .checkBox || type == .radioButton || type == .slider
      if !skip, interactive, !onScreen.isNull, !onScreen.isEmpty {
        for ancestor in open {
          guard let slot = ancestor.slot else { continue }
          if scrollers[slot].candidates.count < 3, !captured[ancestor.at].node.frame.intersects(onScreen) {
            scrollers[slot].candidates.append(at)
          }
        }
      }
      let isScroller = !skip && finite && (type == .scrollView || type == .table || type == .collectionView) && frame.intersects(screen)
      let slot: Int? = isScroller ? {
        scrollers.append((at, []))
        return scrollers.count - 1
      }() : nil
      open.append((at, slot, skip))
    }

    var remaining = 8
    let deadline = Date(timeIntervalSinceNow: 0.25)
    var points: [Int: CGPoint?] = [:]
    for entry in scrollers {
      let scrollerFrame = captured[entry.at].node.frame
      for candidate in entry.candidates {
        let point: CGPoint?
        if let probed = points[candidate] {
          point = probed
        } else {
          if remaining == 0 { continue }
          remaining -= 1
          var timedOut = ObjCBool(false)
          let probed = E2EPrivate.visiblePoint(of: captured[candidate].node, before: deadline, timedOut: &timedOut)?.cgPointValue
          if timedOut.boolValue { return }
          points[candidate] = probed
          point = probed
        }
        guard let point, point.x.isFinite, point.y.isFinite else { continue }
        if screen.contains(point), captured[candidate].node.frame.contains(point), !scrollerFrame.contains(point) {
          captured[entry.at].flags |= 16
          break
        }
      }
    }
  }
}

/// Carries a value out of a thread that a semaphore orders.
private final class Box<T>: @unchecked Sendable {
  var value: T
  init(_ value: T) { self.value = value }
}
