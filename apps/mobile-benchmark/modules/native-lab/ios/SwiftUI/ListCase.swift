import SwiftUI

private let rowsPerSection = 50

struct ListCase: View {
  @State private var sections: [[Int]] = (0..<4).map { section in
    Array((section * rowsPerSection + 1)...((section + 1) * rowsPerSection))
  }
  @State private var presses: [Int: Int] = [:]
  @State private var lastPressed = "none"
  @State private var totalPresses = 0
  @State private var swipeAction = "none"
  @State private var query = ""
  @State private var refreshes = 0

  private var searching: Bool { !query.isEmpty }

  private func rows(in section: Int) -> [Int] {
    guard searching else { return sections[section] }
    return sections[section].filter { "Row \($0)".localizedCaseInsensitiveContains(query) }
  }

  private func press(_ row: Int) {
    presses[row, default: 0] += 1
    lastPressed = "row-\(row)"
    totalPresses += 1
  }

  private func delete(_ row: Int) {
    for section in sections.indices {
      sections[section].removeAll { $0 == row }
    }
  }

  var body: some View {
    List {
      ForEach(sections.indices, id: \.self) { section in
        let visible = rows(in: section)
        if !visible.isEmpty {
          Section("Section \(section + 1)") {
            ForEach(visible, id: \.self) { row in
              HStack {
                VStack(alignment: .leading, spacing: 2) {
                  Text("Row \(row)")
                    .accessibilityIdentifier("row-\(row)")
                  Text("presses: \(presses[row, default: 0])")
                    .font(.footnote.monospacedDigit())
                    .foregroundStyle(.secondary)
                    .accessibilityIdentifier("presses-\(row)")
                }
                Spacer()
                Button("Press") { press(row) }
                  .buttonStyle(.bordered)
                  .accessibilityIdentifier("press-\(row)")
              }
              .swipeActions(edge: .trailing, allowsFullSwipe: true) {
                Button(role: .destructive) {
                  swipeAction = "delete row-\(row)"
                  delete(row)
                } label: {
                  Label("Delete", systemImage: "trash")
                }
                Button {
                  swipeAction = "flag row-\(row)"
                } label: {
                  Label("Flag", systemImage: "flag")
                }
                .tint(.indigo)
              }
              .swipeActions(edge: .leading, allowsFullSwipe: false) {
                Button {
                  swipeAction = "pin row-\(row)"
                } label: {
                  Label("Pin", systemImage: "pin")
                }
                .tint(.teal)
              }
            }
            .onMove(perform: searching ? nil : { source, destination in
              sections[section].move(fromOffsets: source, toOffset: destination)
            })
            .onDelete { offsets in
              for row in offsets.map({ visible[$0] }) {
                swipeAction = "delete row-\(row)"
                delete(row)
              }
            }
          }
        }
      }
    }
    .navigationTitle("List")
    .searchable(text: $query, prompt: "Search rows")
    .refreshable {
      try? await Task.sleep(nanoseconds: 600_000_000)
      refreshes += 1
    }
    .toolbar {
      EditButton()
    }
    .statusPanel([
      "last-pressed": lastPressed,
      "total-presses": String(totalPresses),
      "swipe-action": swipeAction,
      "rows-left": String(sections.reduce(0) { $0 + $1.count }),
      "matches": String(sections.indices.reduce(0) { $0 + rows(in: $1).count }),
      "refreshes": String(refreshes),
      "top-rows": sections[0].prefix(3).map(String.init).joined(separator: ","),
    ])
  }
}
