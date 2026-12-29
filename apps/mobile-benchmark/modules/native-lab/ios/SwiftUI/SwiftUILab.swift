import SwiftUI

enum SwiftUICase: String, CaseIterable, Hashable {
  case form, pickers, sheets, menus, list, semantics, motion

  var title: String { rawValue.capitalized }

  var summary: String {
    switch self {
    case .form: return "Fields, toggles, pickers, and a save button"
    case .pickers: return "A wheel, a calendar, and a pushed list of options"
    case .sheets: return "A sheet with detents, a dialog, an alert, and a cover"
    case .menus: return "A menu button, a context menu, and a toolbar menu"
    case .list: return "200 rows with swipe actions, search, refresh, and edit mode"
    case .semantics: return "Combined, hidden, selected, and valued elements"
    case .motion: return "Animations that never end, and a button that never stops moving"
    }
  }
}

struct SwiftUILab: View {
  @ObservedObject var session: LabSession

  var body: some View {
    NavigationStack {
      List(SwiftUICase.allCases, id: \.self) { labCase in
        NavigationLink(value: labCase) {
          VStack(alignment: .leading, spacing: 2) {
            Text(labCase.title)
            Text(labCase.summary)
              .font(.footnote)
              .foregroundStyle(.secondary)
          }
        }
        .accessibilityIdentifier("case-\(labCase.rawValue)")
      }
      .navigationTitle("SwiftUI Lab")
      .navigationBarTitleDisplayMode(.inline)
      .navigationDestination(for: SwiftUICase.self) { labCase in
        switch labCase {
        case .form: FormCase()
        case .pickers: PickersCase()
        case .sheets: SheetsCase()
        case .menus: MenusCase()
        case .list: ListCase()
        case .semantics: SemanticsCase()
        case .motion: MotionCase()
        }
      }
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("Cancel") { session.close(by: "cancel") }
            .accessibilityIdentifier("native-cancel")
        }
        ToolbarItem(placement: .confirmationAction) {
          Button("Done") { session.close(by: "done") }
            .accessibilityIdentifier("native-done")
        }
      }
    }
    .environmentObject(session)
  }
}
