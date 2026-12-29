import SwiftUI

struct SheetsCase: View {
  @State private var showsSheet = false
  @State private var detent = PresentationDetent.medium
  @State private var note = ""
  @State private var label = "none"
  @State private var closedByButton = false
  @State private var sheetClosedBy = "none"
  @State private var behindPresses = 0
  @State private var showsDialog = false
  @State private var dialogChoice = "none"
  @State private var showsRename = false
  @State private var renameDraft = ""
  @State private var renamedTo = "none"
  @State private var showsCover = false
  @State private var coverOpens = 0
  @State private var coverTaps = 0

  var body: some View {
    List {
      Section("Sheet") {
        Button("Open sheet") {
          detent = .medium
          closedByButton = false
          showsSheet = true
        }
        .accessibilityIdentifier("open-sheet")
        Button("Count a press") { behindPresses += 1 }
          .accessibilityIdentifier("behind-button")
      }
      Section("Dialogs") {
        Button("Delete draft", role: .destructive) { showsDialog = true }
          .accessibilityIdentifier("open-dialog")
          .confirmationDialog("Delete this draft?", isPresented: $showsDialog, titleVisibility: .visible) {
            Button("Delete draft", role: .destructive) { dialogChoice = "delete" }
            Button("Keep editing", role: .cancel) { dialogChoice = "keep" }
          }
        Button("Rename file") {
          renameDraft = ""
          showsRename = true
        }
        .accessibilityIdentifier("open-rename")
        .alert("Rename file", isPresented: $showsRename) {
          TextField("New name", text: $renameDraft)
          Button("Rename") { renamedTo = renameDraft }
          Button("Cancel", role: .cancel) {}
        }
      }
      Section("Cover") {
        Button("Open cover") {
          coverOpens += 1
          showsCover = true
        }
        .accessibilityIdentifier("open-cover")
      }
    }
    .navigationTitle("Sheets")
    .sheet(isPresented: $showsSheet) {
      sheetClosedBy = closedByButton ? "button" : "outside"
    } content: {
      NoteSheet(detent: $detent, note: $note, label: $label) {
        closedByButton = true
        showsSheet = false
      }
    }
    .fullScreenCover(isPresented: $showsCover) {
      CoverScreen(taps: $coverTaps) { showsCover = false }
    }
    .statusPanel([
      "behind-presses": String(behindPresses),
      "sheet-closed-by": sheetClosedBy,
      "sheet-label": label,
      "dialog-choice": dialogChoice,
      "renamed-to": renamedTo,
      "cover-opens": String(coverOpens),
      "cover-taps": String(coverTaps),
    ])
  }
}

private struct NoteSheet: View {
  @Binding var detent: PresentationDetent
  @Binding var note: String
  @Binding var label: String
  let close: () -> Void

  var body: some View {
    NavigationStack {
      List {
        Section {
          TextField("Note", text: $note)
            .accessibilityIdentifier("sheet-note-field")
        }
        Section("Label") {
          ForEach(["Red", "Green", "Blue"], id: \.self) { colour in
            Button(colour) { label = colour.lowercased() }
              .accessibilityIdentifier("sheet-row-\(colour.lowercased())")
          }
        }
      }
      .navigationTitle("Note")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .confirmationAction) {
          Button("Close", action: close)
            .accessibilityIdentifier("close-sheet")
        }
      }
      .statusPanel([
        "sheet-detent": detent == .large ? "large" : "medium",
        "sheet-choice": label,
        "sheet-note": note,
      ])
    }
    .presentationDetents([.medium, .large], selection: $detent)
    .presentationDragIndicator(.visible)
  }
}

private struct CoverScreen: View {
  @Binding var taps: Int
  let close: () -> Void

  var body: some View {
    NavigationStack {
      VStack(spacing: 16) {
        Text("This screen covers the lab until it is closed.")
          .multilineTextAlignment(.center)
        Button("Count a tap") { taps += 1 }
          .buttonStyle(.borderedProminent)
          .accessibilityIdentifier("cover-button")
        Text("cover-screen-taps: \(taps)")
          .font(.footnote.monospacedDigit())
          .accessibilityIdentifier("cover-screen-taps")
      }
      .padding()
      .navigationTitle("Cover")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("Close", action: close)
            .accessibilityIdentifier("close-cover")
        }
      }
    }
  }
}
