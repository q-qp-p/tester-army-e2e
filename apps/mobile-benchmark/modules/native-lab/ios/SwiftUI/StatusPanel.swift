import SwiftUI

struct StatusPanel: View {
  let lines: KeyValuePairs<String, String>
  var countsPresses = false
  @State private var presses = 0

  private let columns = [
    GridItem(.flexible(), alignment: .leading),
    GridItem(.flexible(), alignment: .leading),
  ]

  var body: some View {
    if countsPresses {
      panel.onTapGesture { presses += 1 }
    } else {
      panel
    }
  }

  private var panel: some View {
    LazyVGrid(columns: columns, alignment: .leading, spacing: 2) {
      ForEach(lines.map { $0 }, id: \.key) { line in
        Text("\(line.key): \(line.value)")
          .font(.footnote.monospacedDigit())
          .lineLimit(1)
          .accessibilityIdentifier(line.key)
      }
      if countsPresses {
        Text("bar-presses: \(presses)")
          .font(.footnote.monospacedDigit())
          .lineLimit(1)
          .accessibilityIdentifier("bar-presses")
      }
    }
    .padding(.horizontal, 16)
    .padding(.vertical, 8)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(.bar)
  }
}

extension View {
  func statusPanel(_ lines: KeyValuePairs<String, String>, countsPresses: Bool = false) -> some View {
    safeAreaInset(edge: .bottom, spacing: 0) {
      StatusPanel(lines: lines, countsPresses: countsPresses)
    }
  }
}
