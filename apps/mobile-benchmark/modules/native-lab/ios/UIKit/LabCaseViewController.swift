import UIKit

final class StatusView: UIView {
  private var labels: [String: UILabel] = [:]

  init(keys: [String]) {
    super.init(frame: .zero)
    backgroundColor = .secondarySystemBackground
    let column = UIStackView()
    column.axis = .vertical
    column.spacing = 2
    column.translatesAutoresizingMaskIntoConstraints = false
    for start in stride(from: 0, to: keys.count, by: 2) {
      let row = UIStackView()
      row.axis = .horizontal
      row.distribution = .fillEqually
      row.spacing = 8
      for key in keys[start..<min(start + 2, keys.count)] {
        let label = UILabel()
        label.font = .monospacedDigitSystemFont(ofSize: 13, weight: .regular)
        label.text = "\(key): -"
        label.accessibilityIdentifier = key
        labels[key] = label
        row.addArrangedSubview(label)
      }
      if row.arrangedSubviews.count == 1 {
        row.addArrangedSubview(UIView())
      }
      column.addArrangedSubview(row)
    }
    addSubview(column)
    NSLayoutConstraint.activate([
      column.topAnchor.constraint(equalTo: topAnchor, constant: 8),
      column.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -8),
      column.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 16),
      column.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -16),
    ])
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) is not supported")
  }

  func set(_ key: String, _ value: String) {
    labels[key]?.text = "\(key): \(value)"
  }
}

class LabCaseViewController: UIViewController {
  let session: LabSession
  let status: StatusView

  init(title: String, session: LabSession, status keys: [String]) {
    self.session = session
    status = StatusView(keys: keys)
    super.init(nibName: nil, bundle: nil)
    self.title = title
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) is not supported")
  }

  func embed(_ content: UIView) {
    view.backgroundColor = .systemBackground
    content.translatesAutoresizingMaskIntoConstraints = false
    status.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(content)
    view.addSubview(status)
    NSLayoutConstraint.activate([
      content.topAnchor.constraint(equalTo: view.topAnchor),
      content.leadingAnchor.constraint(equalTo: view.leadingAnchor),
      content.trailingAnchor.constraint(equalTo: view.trailingAnchor),
      content.bottomAnchor.constraint(equalTo: status.topAnchor),
      status.leadingAnchor.constraint(equalTo: view.leadingAnchor),
      status.trailingAnchor.constraint(equalTo: view.trailingAnchor),
      status.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor),
    ])
  }

  func embedScrolling(_ rows: [UIView]) {
    let stack = UIStackView(arrangedSubviews: rows)
    stack.axis = .vertical
    stack.spacing = 16
    stack.translatesAutoresizingMaskIntoConstraints = false
    let scroll = UIScrollView()
    scroll.alwaysBounceVertical = true
    scroll.keyboardDismissMode = .interactive
    scroll.addSubview(stack)
    NSLayoutConstraint.activate([
      stack.topAnchor.constraint(equalTo: scroll.contentLayoutGuide.topAnchor, constant: 16),
      stack.bottomAnchor.constraint(equalTo: scroll.contentLayoutGuide.bottomAnchor, constant: -16),
      stack.leadingAnchor.constraint(equalTo: scroll.frameLayoutGuide.leadingAnchor, constant: 16),
      stack.trailingAnchor.constraint(equalTo: scroll.frameLayoutGuide.trailingAnchor, constant: -16),
    ])
    embed(scroll)
  }
}

func labButton(_ title: String, id: String, destructive: Bool = false, action: @escaping () -> Void) -> UIButton {
  var configuration = UIButton.Configuration.bordered()
  configuration.title = title
  if destructive {
    configuration.baseForegroundColor = .systemRed
  }
  let button = UIButton(configuration: configuration, primaryAction: UIAction { _ in action() })
  button.accessibilityIdentifier = id
  return button
}

func labeledRow(_ title: String, _ control: UIView, stretches: Bool = false) -> UIStackView {
  let label = UILabel()
  label.text = title
  label.setContentHuggingPriority(.required, for: .horizontal)
  if !stretches {
    control.setContentHuggingPriority(.required, for: .horizontal)
  }
  let row = UIStackView(arrangedSubviews: stretches ? [label, control] : [label, UIView(), control])
  row.axis = .horizontal
  row.alignment = .center
  row.spacing = 12
  return row
}
