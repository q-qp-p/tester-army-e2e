import UIKit

final class ControlsViewController: LabCaseViewController, UITextFieldDelegate, UIPickerViewDataSource, UIPickerViewDelegate {
  private let ranges = ["Day", "Week", "Month"]
  private let priorities = ["Low", "Normal", "High"]
  private let sizes = ["XS", "S", "M", "L", "XL", "XXL"]

  private let nameField = UITextField()
  private let wifiSwitch = UISwitch()
  private lazy var rangeControl = UISegmentedControl(items: ranges)
  private let copiesStepper = UIStepper()
  private let brightnessSlider = UISlider()
  private let priorityButton = UIButton(configuration: .bordered())
  private let dueDatePicker = UIDatePicker()
  private let sizeWheel = UIPickerView()
  private var priority = "normal"

  init(session: LabSession) {
    super.init(
      title: "Controls",
      session: session,
      status: ["name", "wifi", "range", "copies", "brightness", "priority", "due", "size"]
    )
  }

  override func viewDidLoad() {
    super.viewDidLoad()

    nameField.placeholder = "Name"
    nameField.borderStyle = .roundedRect
    nameField.autocorrectionType = .no
    nameField.returnKeyType = .done
    nameField.delegate = self
    nameField.accessibilityIdentifier = "name-field"
    nameField.addAction(UIAction { [weak self] _ in self?.report() }, for: .editingChanged)

    wifiSwitch.accessibilityLabel = "Wi-Fi"
    wifiSwitch.accessibilityIdentifier = "wifi-switch"
    wifiSwitch.addAction(UIAction { [weak self] _ in self?.report() }, for: .valueChanged)

    rangeControl.selectedSegmentIndex = 0
    rangeControl.accessibilityIdentifier = "range-control"
    rangeControl.addAction(UIAction { [weak self] _ in self?.report() }, for: .valueChanged)

    copiesStepper.minimumValue = 1
    copiesStepper.maximumValue = 9
    copiesStepper.value = 1
    copiesStepper.accessibilityLabel = "Copies"
    copiesStepper.accessibilityIdentifier = "copies-stepper"
    copiesStepper.addAction(UIAction { [weak self] _ in self?.report() }, for: .valueChanged)

    brightnessSlider.minimumValue = 0
    brightnessSlider.maximumValue = 100
    brightnessSlider.value = 50
    brightnessSlider.accessibilityLabel = "Brightness"
    brightnessSlider.accessibilityIdentifier = "brightness-slider"
    brightnessSlider.addAction(UIAction { [weak self] _ in self?.report() }, for: .valueChanged)

    priorityButton.menu = UIMenu(children: priorities.map { priority in
      UIAction(title: priority, state: priority == "Normal" ? .on : .off) { [weak self] _ in
        self?.priority = priority.lowercased()
        self?.report()
      }
    })
    priorityButton.showsMenuAsPrimaryAction = true
    priorityButton.changesSelectionAsPrimaryAction = true
    priorityButton.accessibilityIdentifier = "priority-button"

    dueDatePicker.datePickerMode = .date
    dueDatePicker.preferredDatePickerStyle = .compact
    dueDatePicker.date = LabDate.start
    dueDatePicker.accessibilityIdentifier = "due-date"
    dueDatePicker.addAction(UIAction { [weak self] _ in self?.report() }, for: .valueChanged)

    sizeWheel.dataSource = self
    sizeWheel.delegate = self
    sizeWheel.selectRow(2, inComponent: 0, animated: false)
    sizeWheel.accessibilityIdentifier = "size-wheel"
    sizeWheel.heightAnchor.constraint(equalToConstant: 132).isActive = true

    embedScrolling([
      nameField,
      labeledRow("Wi-Fi", wifiSwitch),
      rangeControl,
      labeledRow("Copies", copiesStepper),
      labeledRow("Brightness", brightnessSlider, stretches: true),
      labeledRow("Priority", priorityButton),
      labeledRow("Due", dueDatePicker),
      labeledRow("Size", sizeWheel, stretches: true),
    ])
    report()
  }

  private func report() {
    let values = [
      "name": nameField.text ?? "",
      "wifi": wifiSwitch.isOn ? "on" : "off",
      "range": ranges[rangeControl.selectedSegmentIndex].lowercased(),
      "copies": String(Int(copiesStepper.value)),
      "brightness": String(Int(brightnessSlider.value.rounded())),
      "priority": priority,
      "due": LabDate.string(dueDatePicker.date),
      "size": sizes[sizeWheel.selectedRow(inComponent: 0)].lowercased(),
    ]
    for (key, value) in values {
      status.set(key, value)
    }
    session.values = values
  }

  func textFieldShouldReturn(_ textField: UITextField) -> Bool {
    textField.resignFirstResponder()
    return true
  }

  func numberOfComponents(in pickerView: UIPickerView) -> Int {
    1
  }

  func pickerView(_ pickerView: UIPickerView, numberOfRowsInComponent component: Int) -> Int {
    sizes.count
  }

  func pickerView(_ pickerView: UIPickerView, titleForRow row: Int, forComponent component: Int) -> String? {
    sizes[row]
  }

  func pickerView(_ pickerView: UIPickerView, didSelectRow row: Int, inComponent component: Int) {
    report()
  }
}
