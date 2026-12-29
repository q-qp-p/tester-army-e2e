import UIKit

final class AlertsViewController: LabCaseViewController, UIContextMenuInteractionDelegate {
  private var behindPresses = 0
  private var cardTaps = 0

  init(session: LabSession) {
    super.init(
      title: "Alerts",
      session: session,
      status: ["renamed-to", "sheet-choice", "context-choice", "card-taps", "behind-presses"]
    )
  }

  override func viewDidLoad() {
    super.viewDidLoad()

    let card = UILabel()
    card.text = "Invoice 88"
    card.textAlignment = .center
    card.backgroundColor = .secondarySystemBackground
    card.layer.cornerRadius = 12
    card.layer.masksToBounds = true
    card.isUserInteractionEnabled = true
    card.accessibilityIdentifier = "context-card"
    card.heightAnchor.constraint(equalToConstant: 72).isActive = true
    card.addInteraction(UIContextMenuInteraction(delegate: self))
    card.addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(cardTapped)))

    embedScrolling([
      labButton("Rename file", id: "open-rename") { [weak self] in self?.showRename() },
      labButton("Delete draft", id: "open-action-sheet", destructive: true) { [weak self] in self?.showActionSheet() },
      labButton("Count a press", id: "behind-button") { [weak self] in
        guard let self else { return }
        self.behindPresses += 1
        self.status.set("behind-presses", String(self.behindPresses))
      },
      card,
    ])
    status.set("renamed-to", "none")
    status.set("sheet-choice", "none")
    status.set("context-choice", "none")
    status.set("card-taps", "0")
    status.set("behind-presses", "0")
  }

  @objc private func cardTapped() {
    cardTaps += 1
    status.set("card-taps", String(cardTaps))
  }

  private func showRename() {
    let alert = UIAlertController(title: "Rename file", message: "Enter a new name.", preferredStyle: .alert)
    alert.addTextField { field in
      field.placeholder = "New name"
      field.accessibilityIdentifier = "rename-field"
    }
    alert.addAction(UIAlertAction(title: "Cancel", style: .cancel))
    alert.addAction(UIAlertAction(title: "Rename", style: .default) { [weak self, weak alert] _ in
      self?.status.set("renamed-to", alert?.textFields?.first?.text ?? "")
    })
    present(alert, animated: true)
  }

  private func showActionSheet() {
    let sheet = UIAlertController(title: "Delete this draft?", message: nil, preferredStyle: .actionSheet)
    sheet.addAction(UIAlertAction(title: "Delete draft", style: .destructive) { [weak self] _ in
      self?.status.set("sheet-choice", "delete")
    })
    sheet.addAction(UIAlertAction(title: "Archive", style: .default) { [weak self] _ in
      self?.status.set("sheet-choice", "archive")
    })
    sheet.addAction(UIAlertAction(title: "Cancel", style: .cancel) { [weak self] _ in
      self?.status.set("sheet-choice", "cancel")
    })
    sheet.popoverPresentationController?.sourceView = view
    present(sheet, animated: true)
  }

  func contextMenuInteraction(
    _ interaction: UIContextMenuInteraction,
    configurationForMenuAtLocation location: CGPoint
  ) -> UIContextMenuConfiguration? {
    UIContextMenuConfiguration(identifier: nil, previewProvider: nil) { [weak self] _ in
      let choose: (String) -> UIActionHandler = { choice in
        { _ in self?.status.set("context-choice", choice) }
      }
      return UIMenu(children: [
        UIAction(title: "Copy", image: UIImage(systemName: "doc.on.doc"), handler: choose("copy")),
        UIAction(title: "Share", image: UIImage(systemName: "square.and.arrow.up"), handler: choose("share")),
        UIAction(
          title: "Remove",
          image: UIImage(systemName: "trash"),
          attributes: .destructive,
          handler: choose("remove")
        ),
      ])
    }
  }
}
