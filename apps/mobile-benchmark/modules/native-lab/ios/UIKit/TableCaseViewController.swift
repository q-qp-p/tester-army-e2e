import UIKit

final class TableCaseViewController: LabCaseViewController, UITableViewDataSource, UITableViewDelegate, UISearchResultsUpdating {
  private let tableView = UITableView(frame: .zero, style: .plain)
  private var rows = Array(1...300)
  private var shown = Array(1...300)
  private var query = ""
  private var rowTaps = 0
  private var detailTaps = 0
  private var refreshes = 0

  init(session: LabSession) {
    super.init(
      title: "Table",
      session: session,
      status: [
        "selected", "row-taps", "detail", "detail-taps", "swipe-action", "rows-left", "matches", "refreshes",
        "top-rows",
      ]
    )
  }

  override func viewDidLoad() {
    super.viewDidLoad()
    tableView.dataSource = self
    tableView.delegate = self
    tableView.register(UITableViewCell.self, forCellReuseIdentifier: "row")
    tableView.accessibilityIdentifier = "rows-table"
    let refreshControl = UIRefreshControl()
    refreshControl.addAction(UIAction { [weak self] _ in self?.refresh() }, for: .valueChanged)
    tableView.refreshControl = refreshControl
    embed(tableView)

    let search = UISearchController(searchResultsController: nil)
    search.searchResultsUpdater = self
    search.obscuresBackgroundDuringPresentation = false
    search.searchBar.placeholder = "Search rows"
    navigationItem.searchController = search
    navigationItem.preferredSearchBarPlacement = .stacked
    navigationItem.hidesSearchBarWhenScrolling = false
    navigationItem.rightBarButtonItem = editButtonItem
    definesPresentationContext = true

    status.set("selected", "none")
    status.set("detail", "none")
    status.set("swipe-action", "none")
    render()
  }

  override func setEditing(_ editing: Bool, animated: Bool) {
    super.setEditing(editing, animated: animated)
    tableView.setEditing(editing, animated: animated)
  }

  private func render() {
    status.set("row-taps", String(rowTaps))
    status.set("detail-taps", String(detailTaps))
    status.set("rows-left", String(rows.count))
    status.set("matches", String(shown.count))
    status.set("refreshes", String(refreshes))
    status.set("top-rows", rows.prefix(3).map(String.init).joined(separator: ","))
  }

  private func refresh() {
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) { [weak self] in
      guard let self else { return }
      self.refreshes += 1
      self.tableView.refreshControl?.endRefreshing()
      self.render()
    }
  }

  private func remove(at indexPath: IndexPath) {
    let row = shown.remove(at: indexPath.row)
    rows.removeAll { $0 == row }
    status.set("swipe-action", "delete row-\(row)")
    tableView.deleteRows(at: [indexPath], with: .automatic)
    render()
  }

  func updateSearchResults(for searchController: UISearchController) {
    query = searchController.searchBar.text ?? ""
    shown = query.isEmpty ? rows : rows.filter { "Row \($0)".localizedCaseInsensitiveContains(query) }
    tableView.reloadData()
    render()
  }

  func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
    shown.count
  }

  func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
    let row = shown[indexPath.row]
    let cell = tableView.dequeueReusableCell(withIdentifier: "row", for: indexPath)
    var content = cell.defaultContentConfiguration()
    content.text = "Row \(row)"
    cell.contentConfiguration = content
    cell.accessoryType = .detailButton
    cell.accessibilityIdentifier = "row-\(row)"
    return cell
  }

  func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
    tableView.deselectRow(at: indexPath, animated: true)
    rowTaps += 1
    status.set("selected", "row-\(shown[indexPath.row])")
    render()
  }

  func tableView(_ tableView: UITableView, accessoryButtonTappedForRowWith indexPath: IndexPath) {
    detailTaps += 1
    status.set("detail", "row-\(shown[indexPath.row])")
    render()
  }

  func tableView(
    _ tableView: UITableView,
    leadingSwipeActionsConfigurationForRowAt indexPath: IndexPath
  ) -> UISwipeActionsConfiguration? {
    let row = shown[indexPath.row]
    let pin = UIContextualAction(style: .normal, title: "Pin") { [weak self] _, _, done in
      self?.status.set("swipe-action", "pin row-\(row)")
      done(true)
    }
    pin.backgroundColor = .systemTeal
    let configuration = UISwipeActionsConfiguration(actions: [pin])
    configuration.performsFirstActionWithFullSwipe = false
    return configuration
  }

  func tableView(
    _ tableView: UITableView,
    trailingSwipeActionsConfigurationForRowAt indexPath: IndexPath
  ) -> UISwipeActionsConfiguration? {
    let row = shown[indexPath.row]
    let delete = UIContextualAction(style: .destructive, title: "Delete") { [weak self] _, _, done in
      guard let self, let index = self.shown.firstIndex(of: row) else {
        done(false)
        return
      }
      self.remove(at: IndexPath(row: index, section: 0))
      done(true)
    }
    let flag = UIContextualAction(style: .normal, title: "Flag") { [weak self] _, _, done in
      self?.status.set("swipe-action", "flag row-\(row)")
      done(true)
    }
    flag.backgroundColor = .systemIndigo
    return UISwipeActionsConfiguration(actions: [delete, flag])
  }

  func tableView(_ tableView: UITableView, canMoveRowAt indexPath: IndexPath) -> Bool {
    query.isEmpty
  }

  func tableView(_ tableView: UITableView, moveRowAt source: IndexPath, to destination: IndexPath) {
    let row = rows.remove(at: source.row)
    rows.insert(row, at: destination.row)
    shown = rows
    render()
  }

  func tableView(
    _ tableView: UITableView,
    commit editingStyle: UITableViewCell.EditingStyle,
    forRowAt indexPath: IndexPath
  ) {
    if editingStyle == .delete {
      remove(at: indexPath)
    }
  }
}
