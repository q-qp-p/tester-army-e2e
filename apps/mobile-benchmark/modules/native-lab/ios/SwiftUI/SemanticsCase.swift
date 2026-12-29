import SwiftUI

private let frequencies = ["daily", "weekly", "monthly"]

struct SemanticsCase: View {
  @State private var trackPresses = 0
  @State private var favorite = false
  @State private var linkOpened = "none"
  @State private var frequency = "daily"
  @State private var rating = 3
  @State private var progress = 0.4
  @State private var expanded = false
  @State private var beta = false

  var body: some View {
    List {
      Section("Order") {
        HStack {
          VStack(alignment: .leading, spacing: 2) {
            Text("Order 1042")
              .font(.headline)
            Text("Arrives Tuesday")
              .foregroundStyle(.secondary)
          }
          Spacer()
          Button("Track") { trackPresses += 1 }
            .buttonStyle(.bordered)
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("order-card")
      }
      Section("Names") {
        HStack {
          Label("Downloads", systemImage: "arrow.down.circle")
            .accessibilityIdentifier("downloads-label")
          Spacer()
          Button {
            favorite.toggle()
          } label: {
            Image(systemName: favorite ? "star.fill" : "star")
          }
          .buttonStyle(.borderless)
          .accessibilityIdentifier("favorite-button")
        }
        Link("Open the docs", destination: URL(string: "https://example.com/docs")!)
          .accessibilityIdentifier("docs-link")
        Text("Internal build 4512")
          .font(.footnote)
          .foregroundStyle(.secondary)
          .accessibilityHidden(true)
      }
      Section("States") {
        HStack {
          ForEach(frequencies, id: \.self) { option in
            Button(option.capitalized) { frequency = option }
              .buttonStyle(.bordered)
              .accessibilityAddTraits(frequency == option ? .isSelected : [])
              .accessibilityIdentifier("chip-\(option)")
          }
        }
        HStack {
          Text("Rating")
          Spacer()
          ForEach(1...5, id: \.self) { star in
            Image(systemName: star <= rating ? "star.fill" : "star")
              .onTapGesture { rating = star }
          }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Rating")
        .accessibilityValue("\(rating) of 5")
        .accessibilityAdjustableAction { direction in
          switch direction {
          case .increment: rating = min(5, rating + 1)
          case .decrement: rating = max(1, rating - 1)
          @unknown default: break
          }
        }
        .accessibilityIdentifier("rating")
        ProgressView("Upload", value: progress)
          .accessibilityIdentifier("upload-progress")
        Button("Advance upload") { progress = min(1, progress + 0.2) }
          .accessibilityIdentifier("advance-upload")
        DisclosureGroup(isExpanded: $expanded) {
          Toggle("Beta features", isOn: $beta)
            .accessibilityIdentifier("beta-toggle")
        } label: {
          Text("Advanced")
            .accessibilityIdentifier("advanced-group")
        }
      }
    }
    .navigationTitle("Semantics")
    .environment(\.openURL, OpenURLAction { url in
      linkOpened = url.path
      return .handled
    })
    .statusPanel([
      "track-presses": String(trackPresses),
      "favorite": favorite ? "yes" : "no",
      "link-opened": linkOpened,
      "frequency": frequency,
      "rating-value": String(rating),
      "upload": "\(Int((progress * 100).rounded()))%",
      "advanced": expanded ? "expanded" : "collapsed",
      "beta": beta ? "on" : "off",
    ])
  }
}
