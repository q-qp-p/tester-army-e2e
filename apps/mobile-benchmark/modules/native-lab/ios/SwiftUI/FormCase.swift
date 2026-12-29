import SwiftUI

private enum Plan: String, CaseIterable, Identifiable {
  case free, team, business

  var id: String { rawValue }
  var title: String { rawValue.capitalized }
}

private enum ShirtSize: String, CaseIterable, Identifiable {
  case small, medium, large

  var id: String { rawValue }
  var title: String { rawValue.capitalized }
}

struct FormCase: View {
  @EnvironmentObject private var session: LabSession

  @State private var name = ""
  @State private var password = ""
  @State private var newsletter = false
  @State private var guests = 1
  @State private var volume = 50.0
  @State private var plan = Plan.free
  @State private var size = ShirtSize.medium
  @State private var date = LabDate.start
  @State private var saves = 0

  private var values: [String: String] {
    [
      "name": name,
      "password-length": String(password.count),
      "newsletter": newsletter ? "on" : "off",
      "guests": String(guests),
      "volume": String(Int(volume)),
      "plan": plan.rawValue,
      "size": size.rawValue,
      "date": LabDate.string(date),
    ]
  }

  var body: some View {
    Form {
      Section("Account") {
        TextField("Name", text: $name)
          .textContentType(.name)
          .textInputAutocapitalization(.words)
          .autocorrectionDisabled()
          .accessibilityIdentifier("name-field")
        SecureField("Password", text: $password)
          .textContentType(.password)
          .accessibilityIdentifier("password-field")
      }
      Section("Preferences") {
        Toggle("Newsletter", isOn: $newsletter)
          .accessibilityIdentifier("newsletter-toggle")
        Stepper("Guests: \(guests)", value: $guests, in: 1...8)
          .accessibilityIdentifier("guests-stepper")
        Slider(value: $volume, in: 0...100, step: 5) {
          Text("Volume")
        }
        .accessibilityIdentifier("volume-slider")
        Picker("Plan", selection: $plan) {
          ForEach(Plan.allCases) { plan in
            Text(plan.title).tag(plan)
          }
        }
        .pickerStyle(.menu)
        .accessibilityIdentifier("plan-picker")
        Picker("Size", selection: $size) {
          ForEach(ShirtSize.allCases) { size in
            Text(size.title).tag(size)
          }
        }
        .pickerStyle(.segmented)
        .accessibilityIdentifier("size-picker")
        DatePicker("Start date", selection: $date, displayedComponents: .date)
          .datePickerStyle(.compact)
          .accessibilityIdentifier("start-date")
      }
      Section {
        Button("Save") {
          session.values = values
          saves += 1
        }
        .disabled(name.trimmingCharacters(in: .whitespaces).isEmpty)
        .accessibilityIdentifier("save-form")
      }
    }
    .navigationTitle("Form")
    .statusPanel([
      "name": name,
      "password-length": String(password.count),
      "newsletter": newsletter ? "on" : "off",
      "guests": String(guests),
      "volume": String(Int(volume)),
      "plan": plan.rawValue,
      "size": size.rawValue,
      "date": LabDate.string(date),
      "saves": String(saves),
    ])
  }
}
