import Combine
import Foundation

@MainActor
final class LabSession: ObservableObject {
  @Published var values: [String: String] = [:]

  private let onClose: (String, [String: String]) -> Void
  private var closed = false

  init(onClose: @escaping (String, [String: String]) -> Void) {
    self.onClose = onClose
  }

  func close(by closedBy: String) {
    guard !closed else { return }
    closed = true
    onClose(closedBy, closedBy == "done" ? values : [:])
  }
}

enum LabDate {
  static let calendar = Calendar(identifier: .gregorian)

  static let start = day(15)

  static func day(_ day: Int) -> Date {
    calendar.date(from: DateComponents(year: 2026, month: 1, day: day, hour: 12)) ?? Date(timeIntervalSince1970: 0)
  }

  static func string(_ date: Date) -> String {
    let parts = calendar.dateComponents([.year, .month, .day], from: date)
    return String(format: "%04d-%02d-%02d", parts.year ?? 0, parts.month ?? 0, parts.day ?? 0)
  }
}
