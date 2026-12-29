import SwiftUI

private let flavors = ["Vanilla", "Chocolate", "Strawberry", "Pistachio", "Mango", "Coffee", "Lemon", "Hazelnut"]
private let countries = ["Canada", "Denmark", "Japan", "Kenya", "Peru", "Poland"]

struct PickersCase: View {
  @State private var country = "Canada"
  @State private var flavor = "Vanilla"
  @State private var day = LabDate.start

  var body: some View {
    Form {
      Section("Region") {
        Picker("Country", selection: $country) {
          ForEach(countries, id: \.self) { country in
            Text(country)
          }
        }
        .pickerStyle(.navigationLink)
        .accessibilityIdentifier("country-picker")
      }
      Section("Flavor") {
        Picker("Flavor", selection: $flavor) {
          ForEach(flavors, id: \.self) { flavor in
            Text(flavor)
          }
        }
        .pickerStyle(.wheel)
        .accessibilityIdentifier("flavor-wheel")
      }
      Section("Delivery") {
        DatePicker("Delivery day", selection: $day, displayedComponents: .date)
          .datePickerStyle(.graphical)
          .accessibilityIdentifier("delivery-calendar")
      }
    }
    .navigationTitle("Pickers")
    .statusPanel([
      "country": country.lowercased(),
      "flavor": flavor.lowercased(),
      "delivery-day": LabDate.string(day),
    ], countsPresses: true)
  }
}
