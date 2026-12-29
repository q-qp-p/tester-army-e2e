import UIKit

final class PresentationViewController: LabCaseViewController, UIPopoverPresentationControllerDelegate {
  private var behindPresses = 0
  private var detailVisits = 0
  private var returns = 0
  private var showingDetail = false
  private var popoverButton: UIButton?

  init(session: LabSession) {
    super.init(
      title: "Sheets, popovers, and pushed screens",
      session: session,
      status: ["behind-presses", "sheet-closed-by", "popover-choice", "detail-visits", "returns", "reviewed"]
    )
  }

  override func viewDidLoad() {
    super.viewDidLoad()
    let popoverButton = labButton("Choose a size", id: "open-popover") { [weak self] in self?.showPopover() }
    self.popoverButton = popoverButton
    embedScrolling([
      labButton("Open sheet", id: "open-sheet") { [weak self] in self?.showSheet() },
      labButton("Count a press", id: "behind-button") { [weak self] in
        guard let self else { return }
        self.behindPresses += 1
        self.status.set("behind-presses", String(self.behindPresses))
      },
      popoverButton,
      labButton("Open shipment details", id: "open-detail") { [weak self] in self?.showDetail() },
    ])
    status.set("behind-presses", "0")
    status.set("sheet-closed-by", "none")
    status.set("popover-choice", "none")
    status.set("detail-visits", "0")
    status.set("returns", "0")
    status.set("reviewed", "no")
  }

  override func viewDidAppear(_ animated: Bool) {
    super.viewDidAppear(animated)
    if showingDetail {
      showingDetail = false
      returns += 1
      status.set("returns", String(returns))
    }
  }

  private func showSheet() {
    let sheet = DetentSheetViewController { [weak self] closedBy in
      self?.status.set("sheet-closed-by", closedBy)
    }
    sheet.modalPresentationStyle = .pageSheet
    if let presentation = sheet.sheetPresentationController {
      presentation.detents = [.medium(), .large()]
      presentation.prefersGrabberVisible = true
      presentation.delegate = sheet
    }
    present(sheet, animated: true)
  }

  private func showPopover() {
    let popover = PopoverChoiceViewController(choices: ["Small", "Medium", "Large"]) { [weak self] choice in
      self?.status.set("popover-choice", choice.lowercased())
    }
    popover.modalPresentationStyle = .popover
    popover.preferredContentSize = CGSize(width: 220, height: 156)
    popover.popoverPresentationController?.sourceItem = popoverButton
    popover.popoverPresentationController?.delegate = self
    present(popover, animated: true)
  }

  private func showDetail() {
    detailVisits += 1
    showingDetail = true
    status.set("detail-visits", String(detailVisits))
    let detail = ShipmentDetailViewController { [weak self] in
      self?.status.set("reviewed", "yes")
    }
    navigationController?.pushViewController(detail, animated: true)
  }

  func adaptivePresentationStyle(
    for controller: UIPresentationController,
    traitCollection: UITraitCollection
  ) -> UIModalPresentationStyle {
    .none
  }
}

private final class DetentSheetViewController: UIViewController, UISheetPresentationControllerDelegate {
  private let onClose: (String) -> Void
  private let detentLabel = UILabel()

  init(onClose: @escaping (String) -> Void) {
    self.onClose = onClose
    super.init(nibName: nil, bundle: nil)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) is not supported")
  }

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .systemBackground
    let title = UILabel()
    title.text = "Delivery options"
    title.font = .preferredFont(forTextStyle: .headline)
    detentLabel.font = .monospacedDigitSystemFont(ofSize: 13, weight: .regular)
    detentLabel.accessibilityIdentifier = "sheet-detent"
    let close = labButton("Close", id: "close-sheet") { [weak self] in
      self?.dismiss(animated: true)
      self?.onClose("button")
    }
    let stack = UIStackView(arrangedSubviews: [title, detentLabel, close])
    stack.axis = .vertical
    stack.alignment = .leading
    stack.spacing = 16
    stack.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(stack)
    NSLayoutConstraint.activate([
      stack.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 32),
      stack.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 20),
      stack.trailingAnchor.constraint(lessThanOrEqualTo: view.trailingAnchor, constant: -20),
    ])
    showDetent()
  }

  private func showDetent() {
    let large = sheetPresentationController?.selectedDetentIdentifier == .large
    detentLabel.text = "sheet-detent: \(large ? "large" : "medium")"
  }

  func sheetPresentationControllerDidChangeSelectedDetentIdentifier(
    _ sheetPresentationController: UISheetPresentationController
  ) {
    showDetent()
  }

  func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
    onClose("outside")
  }
}

private final class PopoverChoiceViewController: UIViewController {
  private let choices: [String]
  private let onChoose: (String) -> Void

  init(choices: [String], onChoose: @escaping (String) -> Void) {
    self.choices = choices
    self.onChoose = onChoose
    super.init(nibName: nil, bundle: nil)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) is not supported")
  }

  override func viewDidLoad() {
    super.viewDidLoad()
    let buttons = choices.map { choice in
      var configuration = UIButton.Configuration.plain()
      configuration.title = choice
      let button = UIButton(configuration: configuration, primaryAction: UIAction { [weak self] _ in
        self?.onChoose(choice)
        self?.dismiss(animated: true)
      })
      button.accessibilityIdentifier = "popover-\(choice.lowercased())"
      return button
    }
    let stack = UIStackView(arrangedSubviews: buttons)
    stack.axis = .vertical
    stack.distribution = .fillEqually
    stack.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(stack)
    NSLayoutConstraint.activate([
      stack.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 8),
      stack.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor, constant: -8),
      stack.leadingAnchor.constraint(equalTo: view.leadingAnchor),
      stack.trailingAnchor.constraint(equalTo: view.trailingAnchor),
    ])
  }
}

private final class ShipmentDetailViewController: UIViewController {
  private let onReview: () -> Void
  private let statusLabel = UILabel()

  init(onReview: @escaping () -> Void) {
    self.onReview = onReview
    super.init(nibName: nil, bundle: nil)
    title = "Shipment details"
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) is not supported")
  }

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .systemBackground
    statusLabel.font = .monospacedDigitSystemFont(ofSize: 13, weight: .regular)
    statusLabel.text = "detail-status: pending"
    statusLabel.accessibilityIdentifier = "detail-status"
    let review = labButton("Mark as reviewed", id: "mark-reviewed") { [weak self] in
      self?.statusLabel.text = "detail-status: reviewed"
      self?.onReview()
    }
    let stack = UIStackView(arrangedSubviews: [review, statusLabel])
    stack.axis = .vertical
    stack.alignment = .leading
    stack.spacing = 16
    stack.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(stack)
    NSLayoutConstraint.activate([
      stack.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 24),
      stack.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 20),
      stack.trailingAnchor.constraint(lessThanOrEqualTo: view.trailingAnchor, constant: -20),
    ])
  }
}
