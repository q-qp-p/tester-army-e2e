import UIKit

final class MotionViewController: LabCaseViewController {
  private static let travel: CGFloat = 250
  private static let speed: CGFloat = 160
  private static let gliderSize = CGSize(width: 72, height: 40)
  private static let trackSize = CGSize(width: travel + gliderSize.width, height: 56)

  private let spinner = UIActivityIndicatorView(style: .medium)
  private let spinSquare = UIView()
  private let slideDot = UIView()
  private let frameLabel = UILabel()
  private let track = UIView()
  private lazy var press = labButton("Count a press", id: "motion-button") { [weak self] in
    self?.count("motion-presses")
  }
  private lazy var toggle = labButton("Stop the animations", id: "motion-toggle") { [weak self] in
    guard let self else { return }
    self.setMotion(!self.motion)
  }
  private lazy var glider = labButton("Glide", id: "glider") { [weak self] in
    self?.count("glider-presses")
  }
  private var displayLink: CADisplayLink?
  private var lastFrame: CFTimeInterval?
  private var elapsed: CFTimeInterval = 0
  private var motion = true
  private var counts: [String: Int] = [:]

  init(session: LabSession) {
    super.init(
      title: "Motion",
      session: session,
      status: ["motion", "motion-presses", "glider-presses", "track-presses"]
    )
  }

  override func viewDidLoad() {
    super.viewDidLoad()
    spinner.hidesWhenStopped = false
    spinner.accessibilityIdentifier = "spinner"
    spinSquare.backgroundColor = .tintColor
    spinSquare.accessibilityIdentifier = "spin-square"
    slideDot.backgroundColor = .tintColor
    slideDot.layer.cornerRadius = 10
    slideDot.isAccessibilityElement = true
    slideDot.accessibilityLabel = "Slide"
    slideDot.accessibilityIdentifier = "slide-dot"
    frameLabel.font = .monospacedDigitSystemFont(ofSize: 13, weight: .regular)
    frameLabel.text = "frame: 0"
    frameLabel.accessibilityIdentifier = "frame"
    let slideLane = UIView()
    slideLane.addSubview(slideDot)
    slideDot.frame = CGRect(x: 0, y: 6, width: 20, height: 20)
    let loops = UIStackView(arrangedSubviews: [spinner, spinSquare, slideLane, frameLabel])
    loops.axis = .horizontal
    loops.alignment = .center
    loops.spacing = 20
    NSLayoutConstraint.activate([
      spinSquare.widthAnchor.constraint(equalToConstant: 20),
      spinSquare.heightAnchor.constraint(equalToConstant: 20),
      slideLane.widthAnchor.constraint(equalToConstant: 68),
      slideLane.heightAnchor.constraint(equalToConstant: 32),
    ])

    embedScrolling([
      loops,
      press,
      toggle,
      trackRow(),
    ])
    for key in ["motion-presses", "glider-presses", "track-presses"] {
      status.set(key, "0")
    }
    status.set("motion", "on")
  }

  override func viewDidAppear(_ animated: Bool) {
    super.viewDidAppear(animated)
    let link = CADisplayLink(target: self, selector: #selector(advanceFrame))
    link.add(to: .main, forMode: .common)
    displayLink = link
    setMotion(motion)
  }

  override func viewDidDisappear(_ animated: Bool) {
    super.viewDidDisappear(animated)
    displayLink?.invalidate()
    displayLink = nil
    lastFrame = nil
  }

  private func trackRow() -> UIView {
    track.backgroundColor = .quaternarySystemFill
    track.layer.cornerRadius = 12
    track.accessibilityIdentifier = "glider-track"
    track.addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(trackTapped)))
    track.translatesAutoresizingMaskIntoConstraints = false
    glider.frame = CGRect(
      origin: CGPoint(x: 0, y: (Self.trackSize.height - Self.gliderSize.height) / 2),
      size: Self.gliderSize
    )
    track.addSubview(glider)
    let row = UIView()
    row.addSubview(track)
    NSLayoutConstraint.activate([
      track.widthAnchor.constraint(equalToConstant: Self.trackSize.width),
      track.heightAnchor.constraint(equalToConstant: Self.trackSize.height),
      track.leadingAnchor.constraint(equalTo: row.leadingAnchor),
      track.topAnchor.constraint(equalTo: row.topAnchor),
      track.bottomAnchor.constraint(equalTo: row.bottomAnchor),
    ])
    return row
  }

  private func count(_ key: String) {
    counts[key, default: 0] += 1
    status.set(key, String(counts[key, default: 0]))
  }

  private func setMotion(_ on: Bool) {
    motion = on
    status.set("motion", on ? "on" : "off")
    toggle.configuration?.title = on ? "Stop the animations" : "Start the animations"
    displayLink?.isPaused = !on
    lastFrame = nil
    spinSquare.layer.removeAnimation(forKey: "spin")
    slideDot.layer.removeAllAnimations()
    slideDot.transform = .identity
    guard on else {
      spinner.stopAnimating()
      return
    }
    spinner.startAnimating()
    let spin = CABasicAnimation(keyPath: "transform.rotation.z")
    spin.fromValue = 0
    spin.toValue = 2 * Double.pi
    spin.duration = 1.2
    spin.repeatCount = .infinity
    spinSquare.layer.add(spin, forKey: "spin")
    UIView.animate(
      withDuration: 0.6,
      delay: 0,
      options: [.repeat, .autoreverse, .curveLinear, .allowUserInteraction]
    ) {
      self.slideDot.transform = CGAffineTransform(translationX: 48, y: 0)
    }
  }

  @objc private func advanceFrame(_ link: CADisplayLink) {
    if let lastFrame {
      elapsed += link.timestamp - lastFrame
    }
    lastFrame = link.timestamp
    frameLabel.text = "frame: \(Int(elapsed * 1000))"
    let distance = (CGFloat(elapsed) * Self.speed).truncatingRemainder(dividingBy: Self.travel * 2)
    glider.frame.origin.x = distance < Self.travel ? distance : Self.travel * 2 - distance
  }

  @objc private func trackTapped() {
    count("track-presses")
  }
}
