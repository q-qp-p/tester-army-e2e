// The desktop testbed's sign-in form: AppKit controls with accessibility
// identifiers. Sign in writes what it read into the status line, so a test
// can check every control reached the app. "Controls…" opens a second
// window with one control per engine capability the form does not reach
// (a scrolling list, a key handler, a context menu, a slider, a disabled
// button, a SwiftUI alert, and double-click and hover targets for physical
// input), each writing what happened into that window's status line. The
// Format menu has one shortcut a key window answers and one the app does.

import AppKit
import SwiftUI

final class Controller: NSObject, NSApplicationDelegate {
  var window: SignInWindow!
  let username = NSTextField()
  let password = NSSecureTextField()
  let remember = NSButton(checkboxWithTitle: "Remember me", target: nil, action: nil)
  let plan = NSPopUpButton()
  let status = NSTextField(labelWithString: "Not signed in")

  func applicationDidFinishLaunching(_ note: Notification) {
    installMenu()
    window = SignInWindow(contentRect: NSRect(x: 200, y: 200, width: 420, height: 320),
                      styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
    window.title = "Sign In"
    let heading = NSTextField(labelWithString: "Sign in to the testbed")
    heading.font = .boldSystemFont(ofSize: 16)
    username.placeholderString = "Username"
    username.setAccessibilityIdentifier("username")
    username.setAccessibilityLabel("Username")
    password.placeholderString = "Password"
    password.setAccessibilityIdentifier("password")
    password.setAccessibilityLabel("Password")
    remember.setAccessibilityIdentifier("remember")
    plan.addItems(withTitles: ["Free", "Pro", "Team", "Enterprise", "Enterprise (new)", "Legacy"])
    plan.autoenablesItems = false
    // Two Enterprise items, the disabled one first (a pop-up keeps titles unique, so the second is renamed after it is
    // added): a select of Enterprise must choose the enabled one.
    plan.item(withTitle: "Enterprise")?.isEnabled = false
    plan.item(withTitle: "Enterprise (new)")?.title = "Enterprise"
    // Legacy stays disabled: a select of it must wait, then refuse it as disabled, not as missing.
    plan.item(withTitle: "Legacy")?.isEnabled = false
    plan.selectItem(withTitle: "Pro")
    plan.setAccessibilityIdentifier("plan")
    plan.setAccessibilityLabel("Plan")
    status.setAccessibilityIdentifier("status")
    let signIn = NSButton(title: "Sign in", target: self, action: #selector(signIn(_:)))
    signIn.setAccessibilityIdentifier("sign-in")
    let more = NSButton(title: "Controls…", target: self, action: #selector(openControls(_:)))
    more.setAccessibilityIdentifier("open-controls")
    let stack = NSStackView(views: [heading, username, password, remember, plan, signIn, status, more])
    stack.orientation = .vertical
    stack.alignment = .leading
    stack.edgeInsets = NSEdgeInsets(top: 20, left: 20, bottom: 20, right: 20)
    username.widthAnchor.constraint(equalToConstant: 260).isActive = true
    password.widthAnchor.constraint(equalToConstant: 260).isActive = true
    status.widthAnchor.constraint(equalToConstant: 360).isActive = true
    window.contentView = stack
    window.onMark = { [weak self] in self?.status.stringValue = "Marked" }
    // No activation: the engine launches the app in the background unless the run is headed or allows physical input, and the suites drive it there.
    window.makeKeyAndOrderFront(nil)
  }

  /// The menu bar's Format menu. Mark (Command-B) has no target, so AppKit enables it only while a key window answers
  /// it, as an app's Bold or Close: in the background it is disabled and its shortcut does nothing. Stamp (Command-J)
  /// targets the app, so it is enabled in the background too.
  func installMenu() {
    let bar = NSMenu()
    let appMenu = NSMenu(title: "SignInForm")
    appMenu.addItem(withTitle: "Quit SignInForm", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
    let appItem = NSMenuItem()
    appItem.submenu = appMenu
    bar.addItem(appItem)
    let format = NSMenu(title: "Format")
    format.addItem(withTitle: "Mark", action: #selector(SignInWindow.mark(_:)), keyEquivalent: "b")
    format.addItem(withTitle: "Stamp", action: #selector(stamp(_:)), keyEquivalent: "j").target = self
    let formatItem = NSMenuItem(title: "Format", action: nil, keyEquivalent: "")
    formatItem.submenu = format
    bar.addItem(formatItem)
    NSApp.mainMenu = bar
  }

  @objc func stamp(_ sender: NSMenuItem) { status.stringValue = "Stamped" }

  @objc func signIn(_ sender: NSButton) {
    if password.stringValue.isEmpty {
      status.stringValue = "Password is required"
      return
    }
    // The password's length, never the password: a test proves the secret reached the field without the app showing it.
    let remembered = remember.state == .on ? ", remembered" : ""
    status.stringValue = "Signed in as \(username.stringValue) on \(plan.titleOfSelectedItem ?? "?")\(remembered) (password: \(password.stringValue.count) characters)"
  }

  let controls = ControlsWindow()

  @objc func openControls(_ sender: NSButton) {
    controls.show()
  }

  func applicationShouldTerminateAfterLastWindowClosed(_ app: NSApplication) -> Bool { true }
}

/// The sign-in window, which answers Format › Mark itself, so that item is enabled only while the window is key.
final class SignInWindow: NSWindow {
  var onMark: () -> Void = {}

  @objc func mark(_ sender: NSMenuItem) { onMark() }
}

/// A SwiftUI button whose alert holds two more: a press on either closes the alert, and SwiftUI then answers that
/// press with an error though it ran, unlike AppKit's alert.
struct DraftAlert: View {
  let report: (String) -> Void
  @State private var asking = false

  var body: some View {
    Button("Delete draft…") { asking = true }
      .alert("Delete draft?", isPresented: $asking) {
        Button("Cancel", role: .cancel) { report("Kept the draft") }
        Button("Delete", role: .destructive) { report("Deleted the draft") }
      }
  }
}

/// A view that reports the pointer entering it, for `hover`.
final class HoverTarget: NSView {
  var onHover: () -> Void = {}

  override func updateTrackingAreas() {
    super.updateTrackingAreas()
    for area in trackingAreas { removeTrackingArea(area) }
    addTrackingArea(NSTrackingArea(rect: bounds, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self))
  }

  override func mouseEntered(with event: NSEvent) { onHover() }

  override func draw(_ dirtyRect: NSRect) {
    NSColor.systemTeal.setFill()
    bounds.fill()
  }
}

/// A timeline scrubber that shows a live preview while the mouse button stays down and commits only on release.
final class TimelineScrubber: NSView {
  var onPreview: (Int) -> Void = { _ in }
  var onCommit: (Int) -> Void = { _ in }
  private var dragging = false

  private func percent(for event: NSEvent) -> Int {
    guard bounds.width > 0 else { return 0 }
    let local = convert(event.locationInWindow, from: nil)
    let ratio = min(max(local.x / bounds.width, 0), 1)
    return Int((ratio * 100).rounded())
  }

  override func mouseDown(with event: NSEvent) {
    dragging = true
    onPreview(percent(for: event))
  }

  override func mouseDragged(with event: NSEvent) {
    guard dragging else { return }
    onPreview(percent(for: event))
  }

  override func mouseUp(with event: NSEvent) {
    guard dragging else { return }
    dragging = false
    onCommit(percent(for: event))
  }

  override func draw(_ dirtyRect: NSRect) {
    NSColor.systemIndigo.setFill()
    bounds.fill()
  }
}

/// A button that reports a double click, which only the real pointer sends.
final class DoubleClickButton: NSButton {
  var onDoubleClick: () -> Void = {}

  override func mouseDown(with event: NSEvent) {
    if event.clickCount == 2 { onDoubleClick() }
    super.mouseDown(with: event)
  }
}

/// A field that grows as it takes the keyboard, as a search field does: its box when focused is not the one it was read with.
final class GrowingField: NSTextField {
  lazy var width = widthAnchor.constraint(equalToConstant: 80)

  override func becomeFirstResponder() -> Bool {
    width.constant = 160
    return super.becomeFirstResponder()
  }
}

/// A field that gives the keyboard to another control as soon as it takes it: a key meant for it must not follow.
final class HandoffField: NSTextField {
  weak var heir: NSView?

  override func becomeFirstResponder() -> Bool {
    DispatchQueue.main.async { [weak self] in self?.window?.makeFirstResponder(self?.heir) }
    return super.becomeFirstResponder()
  }
}

/// A custom menu button whose `AXPress` is a no-op and whose `AXShowMenu` opens a popup menu, matching toolbar menu
/// buttons that require the `AXShowMenu` fallback.
final class ShowMenuButton: NSView {
  let label: String
  var onPick: ((String) -> Void)?

  init(label: String) {
    self.label = label
    super.init(frame: NSRect(x: 0, y: 0, width: 96, height: 22))
  }

  required init?(coder: NSCoder) { fatalError() }

  override var intrinsicContentSize: NSSize { NSSize(width: 96, height: 22) }

  override func draw(_ dirtyRect: NSRect) {
    NSColor.controlColor.setFill()
    bounds.fill()
    (label as NSString).draw(at: NSPoint(x: 4, y: 3), withAttributes: nil)
  }

  override func isAccessibilityElement() -> Bool { true }
  override func accessibilityRole() -> NSAccessibility.Role? { .menuButton }
  override func accessibilityLabel() -> String? { label }
  override func accessibilityPerformPress() -> Bool { true }

  override func accessibilityPerformShowMenu() -> Bool {
    let menu = NSMenu(title: label)
    for title in ["Toolbar One", "Toolbar Two"] {
      let item = NSMenuItem(title: title, action: #selector(picked(_:)), keyEquivalent: "")
      item.target = self
      menu.addItem(item)
    }
    DispatchQueue.main.async {
      menu.popUp(positioning: nil, at: NSPoint(x: 0, y: self.bounds.height), in: self)
    }
    return true
  }

  @objc func picked(_ sender: NSMenuItem) { onPick?(sender.title) }
}

/// An `AXPopUpButton` whose menu opens as a detached standalone `NSMenu.popUp(in: nil)` rather than an `AXChildren`
/// child, exercising detached-menu discovery inside `selectOption`.
final class DetachedPopUpButton: NSView {
  let label: String
  var current = "Alpha"
  var onPick: ((String) -> Void)?

  init(label: String) {
    self.label = label
    super.init(frame: NSRect(x: 0, y: 0, width: 96, height: 22))
  }

  required init?(coder: NSCoder) { fatalError() }

  override var intrinsicContentSize: NSSize { NSSize(width: 96, height: 22) }

  override func draw(_ dirtyRect: NSRect) {
    NSColor.controlColor.setFill()
    bounds.fill()
    (current as NSString).draw(at: NSPoint(x: 4, y: 3), withAttributes: nil)
  }

  override func isAccessibilityElement() -> Bool { true }
  override func accessibilityRole() -> NSAccessibility.Role? { .popUpButton }
  override func accessibilityLabel() -> String? { label }
  override func accessibilityValue() -> Any? { current }

  override func accessibilityPerformPress() -> Bool {
    let menu = NSMenu(title: label)
    for title in ["Alpha", "Beta"] {
      let item = NSMenuItem(title: title, action: #selector(picked(_:)), keyEquivalent: "")
      item.target = self
      menu.addItem(item)
    }
    guard let win = window else { return false }
    let pt = win.convertPoint(toScreen: convert(NSPoint(x: 0, y: 0), to: nil))
    DispatchQueue.main.async {
      menu.popUp(positioning: nil, at: pt, in: nil)
    }
    return true
  }

  @objc func picked(_ sender: NSMenuItem) {
    current = sender.title
    needsDisplay = true
    onPick?(sender.title)
  }
}

/// The second window: one control per capability, and a status line.
final class ControlsWindow: NSObject, NSTableViewDataSource, NSTableViewDelegate, NSMenuDelegate, NSTextFieldDelegate, NSComboBoxDelegate {
  var window: NSWindow?
  var popup: NSWindow?
  let opener = NSTextField()
  let popupField = NSTextField()
  let status = NSTextField(labelWithString: "Nothing yet")
  // The hover target reports to a label of its own: a pointer left over it (by the physical-input suite) enters it again when a
  // menu closes, and must not overwrite what another test reads from the status line.
  let hoverStatus = NSTextField(labelWithString: "Not hovered")
  let timelinePreview = NSTextField(labelWithString: "Idle")
  let timelineCommitted = NSTextField(labelWithString: "Uncommitted")
  let items = (1...40).map { "Item \($0)" }
  let table = NSTableView()
  // A table whose rows show two cells each, two of them alike: a row is named by all its text.
  let accounts = [("Checking", "USD"), ("Savings", "EUR"), ("Savings", "EUR")]
  let accountTable = NSTableView()
  let note = NSTextField()
  let volume = NSSlider(value: 50, minValue: 0, maxValue: 100, target: nil, action: nil)
  let size = NSPopUpButton()
  let agree = NSButton(checkboxWithTitle: "Agree", target: nil, action: nil)
  let fontSize = NSComboBox()
  let scale = NSComboBox()
  var fontSizeCommits = 0

  func show() {
    if let window { window.makeKeyAndOrderFront(nil); return }
    let window = NSWindow(contentRect: NSRect(x: 660, y: 200, width: 360, height: 960),
                          styleMask: [.titled, .closable], backing: .buffered, defer: false)
    window.title = "Controls"
    window.isReleasedWhenClosed = false
    status.setAccessibilityIdentifier("controls-status")

    let column = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("item"))
    column.width = 280
    table.addTableColumn(column)
    table.headerView = nil
    table.dataSource = self
    table.delegate = self
    table.setAccessibilityLabel("Items")
    table.setAccessibilityIdentifier("items")
    for (name, width) in [("name", 140.0), ("currency", 80.0)] {
      let accountColumn = NSTableColumn(identifier: NSUserInterfaceItemIdentifier(name))
      accountColumn.width = width
      accountTable.addTableColumn(accountColumn)
    }
    accountTable.headerView = nil
    accountTable.dataSource = self
    accountTable.delegate = self
    accountTable.setAccessibilityLabel("Accounts")
    accountTable.setAccessibilityIdentifier("accounts")
    let accountScroll = NSScrollView()
    accountScroll.documentView = accountTable
    accountScroll.heightAnchor.constraint(equalToConstant: 70).isActive = true
    accountScroll.widthAnchor.constraint(equalToConstant: 260).isActive = true

    let scroll = NSScrollView()
    scroll.documentView = table
    scroll.hasVerticalScroller = true
    scroll.setAccessibilityIdentifier("items-scroll")
    scroll.heightAnchor.constraint(equalToConstant: 120).isActive = true
    scroll.widthAnchor.constraint(equalToConstant: 300).isActive = true

    note.placeholderString = "Note"
    note.setAccessibilityLabel("Note")
    note.setAccessibilityIdentifier("note")
    note.target = self
    note.action = #selector(submit(_:))
    note.widthAnchor.constraint(equalToConstant: 260).isActive = true

    // Its first character opens another window and moves the keyboard there: the rest of a typed text must not follow.
    opener.placeholderString = "Opens a window"
    opener.setAccessibilityLabel("Opener")
    opener.setAccessibilityIdentifier("opener")
    opener.delegate = self
    opener.widthAnchor.constraint(equalToConstant: 260).isActive = true

    // Two fields no name or identifier tells apart, each growing as it takes the keyboard: a key for one must reach it.
    let tags = NSStackView(views: (1...2).map { _ in
      let tag = GrowingField()
      tag.setAccessibilityLabel("Tag")
      tag.target = self
      tag.action = #selector(submit(_:))
      tag.width.isActive = true
      return tag
    })

    let handoff = HandoffField()
    handoff.setAccessibilityLabel("Hands off")
    handoff.heir = note
    handoff.widthAnchor.constraint(equalToConstant: 260).isActive = true

    // An NSTabView's items are AXRadioButtons with the AXTabButton subrole: they read as tabs, the active one selected.
    let tabs = NSTabView()
    for title in ["First", "Second"] {
      let item = NSTabViewItem(identifier: title)
      item.label = title
      item.view = NSView()
      tabs.addTabViewItem(item)
    }
    // The first tab's page holds a radio button and a text that names the other tab: they are not options of the tabs.
    let third = NSButton(radioButtonWithTitle: "Third", target: nil, action: nil)
    third.frame = NSRect(x: 4, y: 2, width: 80, height: 18)
    let echo = NSTextField(labelWithString: "Second")
    echo.frame = NSRect(x: 100, y: 2, width: 80, height: 18)
    tabs.tabViewItems[0].view?.addSubview(third)
    tabs.tabViewItems[0].view?.addSubview(echo)
    tabs.setAccessibilityIdentifier("tabs")
    tabs.widthAnchor.constraint(equalToConstant: 260).isActive = true
    tabs.heightAnchor.constraint(equalToConstant: 60).isActive = true

    let options = NSButton(title: "Options", target: nil, action: nil)
    options.setAccessibilityIdentifier("options")
    let menu = NSMenu(title: "Options")
    menu.delegate = self
    menu.addItem(withTitle: "Copy", action: #selector(chose(_:)), keyEquivalent: "").target = self
    menu.addItem(withTitle: "Delete", action: #selector(chose(_:)), keyEquivalent: "").target = self
    options.menu = menu

    volume.setAccessibilityLabel("Volume")
    volume.setAccessibilityIdentifier("volume")
    volume.target = self
    volume.action = #selector(slid(_:))
    volume.widthAnchor.constraint(equalToConstant: 200).isActive = true

    let disabled = NSButton(title: "Disabled", target: nil, action: nil)
    disabled.isEnabled = false
    disabled.setAccessibilityIdentifier("disabled")

    // A list and a box that start disabled, and a button that enables them a moment later: a select or a check must
    // wait for them.
    size.addItems(withTitles: ["Small", "Large"])
    size.isEnabled = false
    size.setAccessibilityLabel("Size")
    size.setAccessibilityIdentifier("size")
    agree.isEnabled = false
    agree.setAccessibilityIdentifier("agree")
    let enableLater = NSButton(title: "Enable later", target: self, action: #selector(enableLater(_:)))
    enableLater.setAccessibilityIdentifier("enable-later")

    // A button of the app's content with the close-button subrole, as a tab's close button has: it is the app's, not
    // window chrome, and must stay in the tree.
    let closeTab = NSButton(title: "Close tab", target: nil, action: nil)
    closeTab.setAccessibilitySubrole(.closeButton)
    closeTab.setAccessibilityIdentifier("close-tab")

    let double = DoubleClickButton(title: "Double-click me", target: nil, action: nil)
    double.setAccessibilityIdentifier("double")
    double.onDoubleClick = { [weak self] in self?.status.stringValue = "Double-clicked" }

    let hover = HoverTarget()
    hover.setAccessibilityElement(true)
    hover.setAccessibilityRole(.group)
    hover.setAccessibilityLabel("Hover target")
    hover.setAccessibilityIdentifier("hover")
    hover.onHover = { [weak self] in self?.hoverStatus.stringValue = "Hovered" }
    hoverStatus.setAccessibilityIdentifier("hover-status")
    hover.widthAnchor.constraint(equalToConstant: 120).isActive = true
    hover.heightAnchor.constraint(equalToConstant: 30).isActive = true

    let timeline = TimelineScrubber()
    timeline.setAccessibilityElement(true)
    timeline.setAccessibilityRole(.group)
    timeline.setAccessibilityLabel("Timeline")
    timeline.setAccessibilityIdentifier("timeline")
    timeline.onPreview = { [weak self] pct in self?.timelinePreview.stringValue = "Preview \(pct)%" }
    timeline.onCommit = { [weak self] pct in
      self?.timelinePreview.stringValue = "Idle"
      self?.timelineCommitted.stringValue = "Committed \(pct)%"
    }
    timelinePreview.setAccessibilityIdentifier("timeline-preview")
    timelineCommitted.setAccessibilityIdentifier("timeline-committed")
    timeline.widthAnchor.constraint(equalToConstant: 200).isActive = true
    timeline.heightAnchor.constraint(equalToConstant: 24).isActive = true
    let pointerTargets = NSStackView(views: [hover, timeline])
    let timelineRow = NSStackView(views: [timelinePreview, timelineCommitted])

    let draft = NSHostingView(rootView: DraftAlert { [weak self] text in self?.status.stringValue = text })

    // A value named by the label beside it, as a status bar's "Words: 5": a text query for the label must find the label alone.
    let wordsLabel = NSTextField(labelWithString: "Words")
    let wordCount = NSTextField(labelWithString: "5")
    wordCount.setAccessibilityLabel("Words")
    let words = NSStackView(views: [wordsLabel, wordCount])

    fontSize.addItems(withObjectValues: ["9", "12", "18", "24"])
    fontSize.stringValue = "12"
    fontSize.isEditable = true
    fontSize.target = self
    fontSize.action = #selector(choseFontSize(_:))
    fontSize.setAccessibilityLabel("Font size")
    fontSize.setAccessibilityIdentifier("font-size")
    fontSize.widthAnchor.constraint(equalToConstant: 100).isActive = true

    scale.addItems(withObjectValues: ["1x", "2x", "3x"])
    scale.stringValue = "1x"
    scale.isEditable = false
    scale.isSelectable = false
    scale.delegate = self
    scale.setAccessibilityLabel("Scale")
    scale.setAccessibilityIdentifier("scale")
    scale.widthAnchor.constraint(equalToConstant: 100).isActive = true

    let placeholderScale = NSComboBox()
    placeholderScale.addItems(withObjectValues: ["1x", "2x", "3x"])
    placeholderScale.stringValue = "Select…"
    placeholderScale.isEditable = false
    placeholderScale.isSelectable = false
    placeholderScale.setAccessibilityLabel("Placeholder scale")
    placeholderScale.setAccessibilityIdentifier("placeholder-scale")
    placeholderScale.widthAnchor.constraint(equalToConstant: 96).isActive = true

    let toolbarMenu = ShowMenuButton(label: "Toolbar menu")
    toolbarMenu.setAccessibilityIdentifier("toolbar-menu")
    toolbarMenu.onPick = { [weak self] title in self?.status.stringValue = "Toolbar \(title)" }

    let detachedPopUp = DetachedPopUpButton(label: "Detached popup")
    detachedPopUp.setAccessibilityIdentifier("detached-popup")
    detachedPopUp.onPick = { [weak self] title in self?.status.stringValue = "Detached \(title)" }

    let mode = NSPopUpButton(frame: .zero, pullsDown: true)
    mode.addItems(withTitles: ["Mode", "Basic", "Scientific"])
    mode.target = self
    mode.action = #selector(choseMode(_:))
    mode.setAccessibilityIdentifier("mode")

    let quickActions = NSButton(title: "Quick actions", target: self, action: #selector(openQuickActions(_:)))
    quickActions.setAccessibilityIdentifier("quick-actions")

    let comboRow = NSStackView(views: [fontSize, scale, placeholderScale])
    let menuRow = NSStackView(views: [options, mode, quickActions])
    let customMenuRow = NSStackView(views: [toolbarMenu, detachedPopUp])
    let enableRow = NSStackView(views: [disabled, enableLater, size, agree])

    let stack = NSStackView(views: [scroll, accountScroll, note, opener, tags, handoff, tabs, menuRow, customMenuRow, comboRow, volume, enableRow, closeTab, draft, double, pointerTargets, timelineRow, words, hoverStatus, status])
    stack.orientation = .vertical
    stack.alignment = .leading
    stack.edgeInsets = NSEdgeInsets(top: 20, left: 20, bottom: 20, right: 20)
    status.widthAnchor.constraint(equalToConstant: 320).isActive = true
    window.contentView = stack
    self.window = window
    window.makeKeyAndOrderFront(nil)
  }

  @objc func enableLater(_ sender: NSButton) {
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [weak self] in
      self?.size.isEnabled = true
      self?.agree.isEnabled = true
    }
  }

  func numberOfRows(in tableView: NSTableView) -> Int { tableView === accountTable ? accounts.count : items.count }

  func tableView(_ tableView: NSTableView, viewFor tableColumn: NSTableColumn?, row: Int) -> NSView? {
    if tableView === accountTable {
      let account = accounts[row]
      return NSTextField(labelWithString: tableColumn?.identifier.rawValue == "currency" ? account.1 : account.0)
    }
    let cell = NSTextField(labelWithString: items[row])
    cell.identifier = NSUserInterfaceItemIdentifier("cell")
    return cell
  }

  func tableViewSelectionDidChange(_ notification: Notification) {
    if (notification.object as? NSTableView) === accountTable {
      guard accountTable.selectedRow >= 0 else { return }
      let account = accounts[accountTable.selectedRow]
      status.stringValue = "Selected account \(accountTable.selectedRow + 1): \(account.0) \(account.1)"
      return
    }
    guard table.selectedRow >= 0 else { return }
    status.stringValue = "Selected \(items[table.selectedRow])"
  }

  func menuWillOpen(_ menu: NSMenu) { status.stringValue = "Context menu opened" }

  @objc func chose(_ sender: NSMenuItem) { status.stringValue = "Chose \(sender.title)" }

  @objc func submit(_ sender: NSTextField) { status.stringValue = "Submitted: \(sender.stringValue)" }

  func controlTextDidChange(_ notification: Notification) {
    guard (notification.object as? NSTextField) === opener, popup == nil else { return }
    let popup = NSWindow(contentRect: NSRect(x: 1040, y: 200, width: 300, height: 100),
                         styleMask: [.titled, .closable], backing: .buffered, defer: false)
    popup.title = "Popup"
    popup.isReleasedWhenClosed = false
    popupField.setAccessibilityLabel("Popup field")
    popupField.setAccessibilityIdentifier("popup-field")
    popupField.frame = NSRect(x: 20, y: 40, width: 260, height: 24)
    let content = NSView()
    content.addSubview(popupField)
    popup.contentView = content
    self.popup = popup
    popup.makeKeyAndOrderFront(nil)
    popup.makeFirstResponder(popupField)
  }

  @objc func slid(_ sender: NSSlider) { status.stringValue = "Volume \(Int(sender.doubleValue))" }

  @objc func choseFontSize(_ sender: NSComboBox) {
    fontSizeCommits += 1
    status.stringValue = "Font size \(sender.stringValue) (#\(fontSizeCommits), idx \(sender.indexOfSelectedItem))"
  }

  func comboBoxSelectionDidChange(_ notification: Notification) {
    guard (notification.object as? NSComboBox) === scale else { return }
    let idx = scale.indexOfSelectedItem
    if idx >= 0, let value = scale.itemObjectValue(at: idx) as? String {
      status.stringValue = "Scale \(value)"
    }
  }

  @objc func choseMode(_ sender: NSPopUpButton) {
    if let title = sender.selectedItem?.title {
      status.stringValue = "Mode \(title)"
    }
  }

  @objc func openQuickActions(_ sender: NSButton) {
    let menu = NSMenu(title: "Quick actions")
    menu.addItem(withTitle: "Pin", action: #selector(choseQuick(_:)), keyEquivalent: "").target = self
    menu.addItem(withTitle: "Archive", action: #selector(choseQuick(_:)), keyEquivalent: "").target = self
    guard let win = sender.window else { return }
    let pt = win.convertPoint(toScreen: sender.convert(NSPoint(x: 0, y: 0), to: nil))
    DispatchQueue.main.async {
      menu.popUp(positioning: nil, at: pt, in: nil)
    }
  }

  @objc func choseQuick(_ sender: NSMenuItem) { status.stringValue = "Quick \(sender.title)" }

}

let app = NSApplication.shared
let controller = Controller()
app.delegate = controller
app.setActivationPolicy(.regular)
app.run()
