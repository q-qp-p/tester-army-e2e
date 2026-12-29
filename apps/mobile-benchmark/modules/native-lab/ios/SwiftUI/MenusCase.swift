import SwiftUI

struct MenusCase: View {
  @State private var choice = "none"
  @State private var choices = 0
  @State private var rowPresses = 0

  private func choose(_ item: String) {
    choice = item
    choices += 1
  }

  var body: some View {
    List {
      Section("Menu button") {
        Menu("Actions") {
          Button("Duplicate") { choose("duplicate") }
            .accessibilityIdentifier("menu-duplicate")
          Button("Rename") { choose("rename") }
            .accessibilityIdentifier("menu-rename")
          Menu("Move to") {
            Button("Inbox") { choose("move-inbox") }
              .accessibilityIdentifier("menu-move-inbox")
            Button("Archive") { choose("move-archive") }
              .accessibilityIdentifier("menu-move-archive")
          }
          .accessibilityIdentifier("menu-move")
          Divider()
          Button("Delete", role: .destructive) { choose("delete") }
            .accessibilityIdentifier("menu-delete")
        }
        .accessibilityIdentifier("actions-menu")
      }
      Section("Context menu") {
        Button {
          rowPresses += 1
        } label: {
          Label("Quarterly report", systemImage: "doc.text")
        }
        .contextMenu {
          Button {
            choose("pin")
          } label: {
            Label("Pin", systemImage: "pin")
          }
          .accessibilityIdentifier("context-pin")
          Button {
            choose("share")
          } label: {
            Label("Share", systemImage: "square.and.arrow.up")
          }
          .accessibilityIdentifier("context-share")
          Button(role: .destructive) {
            choose("remove")
          } label: {
            Label("Remove", systemImage: "trash")
          }
          .accessibilityIdentifier("context-remove")
        }
        .accessibilityIdentifier("context-row")
      }
    }
    .navigationTitle("Menus")
    .toolbar {
      ToolbarItem(placement: .primaryAction) {
        Menu {
          Button("Select all") { choose("select-all") }
            .accessibilityIdentifier("toolbar-select-all")
          Menu("Sort by") {
            Button("Name") { choose("sort-name") }
              .accessibilityIdentifier("toolbar-sort-name")
            Button("Date") { choose("sort-date") }
              .accessibilityIdentifier("toolbar-sort-date")
          }
          .accessibilityIdentifier("toolbar-sort")
          Divider()
          Button("Delete all", role: .destructive) { choose("delete-all") }
            .accessibilityIdentifier("toolbar-delete-all")
        } label: {
          Label("More", systemImage: "ellipsis.circle")
        }
        .accessibilityIdentifier("toolbar-menu")
      }
    }
    .statusPanel([
      "menu-choice": choice,
      "menu-choices": String(choices),
      "row-presses": String(rowPresses),
    ])
  }
}
