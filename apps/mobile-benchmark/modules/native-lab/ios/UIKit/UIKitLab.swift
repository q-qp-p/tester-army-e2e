import UIKit

private enum UIKitCase: String, CaseIterable {
  case controls, table, collection, alerts, presentation, motion

  var title: String { rawValue.capitalized }

  var summary: String {
    switch self {
    case .controls: return "A field, a switch, segments, a stepper, a slider, and wheels"
    case .table: return "300 rows with swipe actions, search, refresh, and edit mode"
    case .collection: return "Shelves that scroll sideways inside a page that scrolls down"
    case .alerts: return "An alert with a field, an action sheet, and a context menu"
    case .presentation: return "A sheet with detents, a popover, and a pushed screen"
    case .motion: return "Animations that never end, and a button that never stops moving"
    }
  }
}

final class UIKitLabViewController: UITableViewController {
  private let session: LabSession

  init(session: LabSession) {
    self.session = session
    super.init(style: .insetGrouped)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) is not supported")
  }

  override func viewDidLoad() {
    super.viewDidLoad()
    title = "UIKit Lab"
    tableView.register(UITableViewCell.self, forCellReuseIdentifier: "case")
    let cancel = UIBarButtonItem(systemItem: .cancel, primaryAction: UIAction { [session] _ in
      session.close(by: "cancel")
    })
    cancel.accessibilityIdentifier = "native-cancel"
    let done = UIBarButtonItem(systemItem: .done, primaryAction: UIAction { [session] _ in
      session.close(by: "done")
    })
    done.accessibilityIdentifier = "native-done"
    navigationItem.leftBarButtonItem = cancel
    navigationItem.rightBarButtonItem = done
  }

  override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
    UIKitCase.allCases.count
  }

  override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
    let labCase = UIKitCase.allCases[indexPath.row]
    let cell = tableView.dequeueReusableCell(withIdentifier: "case", for: indexPath)
    var content = cell.defaultContentConfiguration()
    content.text = labCase.title
    content.secondaryText = labCase.summary
    cell.contentConfiguration = content
    cell.accessoryType = .disclosureIndicator
    cell.accessibilityIdentifier = "case-\(labCase.rawValue)"
    return cell
  }

  override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
    tableView.deselectRow(at: indexPath, animated: true)
    let controller: UIViewController
    switch UIKitCase.allCases[indexPath.row] {
    case .controls: controller = ControlsViewController(session: session)
    case .table: controller = TableCaseViewController(session: session)
    case .collection: controller = CollectionCaseViewController(session: session)
    case .alerts: controller = AlertsViewController(session: session)
    case .presentation: controller = PresentationViewController(session: session)
    case .motion: controller = MotionViewController(session: session)
    }
    navigationController?.pushViewController(controller, animated: true)
  }
}
