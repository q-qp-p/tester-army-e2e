import SwiftUI

private enum Glide {
  static let travel = 250.0
  static let speed = 160.0
  static let buttonWidth = 72.0

  static func offset(after elapsed: TimeInterval) -> Double {
    let distance = (elapsed * speed).truncatingRemainder(dividingBy: travel * 2)
    return distance < travel ? distance : travel * 2 - distance
  }
}

private struct PulsingDot: View {
  let moving: Bool
  @State private var away = false

  var body: some View {
    Circle()
      .fill(.tint)
      .frame(width: 20, height: 20)
      .offset(x: away ? 24 : -24)
      .frame(width: 72)
      .onAppear {
        guard moving else { return }
        withAnimation(.linear(duration: 0.6).repeatForever(autoreverses: true)) {
          away = true
        }
      }
      .accessibilityElement()
      .accessibilityLabel("Pulse")
      .accessibilityIdentifier("pulse-dot")
  }
}

private struct SignalSymbol: View {
  let moving: Bool

  var body: some View {
    if #available(iOS 17.0, *) {
      Image(systemName: "wifi")
        .symbolEffect(.variableColor.iterative, options: .repeating, isActive: moving)
    } else {
      Image(systemName: "wifi")
    }
  }
}

struct MotionCase: View {
  @State private var motion = true
  @State private var presses = 0
  @State private var gliderPresses = 0
  @State private var trackPresses = 0
  @State private var started = Date()
  @State private var frozen: TimeInterval = 0

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 20) {
        HStack(spacing: 20) {
          if motion {
            ProgressView()
              .accessibilityIdentifier("spinner")
          } else {
            Image(systemName: "pause.circle")
              .accessibilityIdentifier("spinner")
          }
          PulsingDot(moving: motion)
            .id(motion)
          SignalSymbol(moving: motion)
            .accessibilityIdentifier("signal-symbol")
          TimelineView(.animation(paused: !motion)) { context in
            Text("frame: \(Int(elapsed(at: context.date) * 1000))")
              .font(.footnote.monospacedDigit())
              .accessibilityIdentifier("frame")
          }
        }
        .frame(height: 32)
        Button("Count a press") { presses += 1 }
          .buttonStyle(.bordered)
          .accessibilityIdentifier("motion-button")
        Button(motion ? "Stop the animations" : "Start the animations") { toggle() }
          .buttonStyle(.bordered)
          .accessibilityIdentifier("motion-toggle")
        TimelineView(.animation(paused: !motion)) { context in
          ZStack(alignment: .leading) {
            RoundedRectangle(cornerRadius: 12)
              .fill(.quaternary)
              .onTapGesture { trackPresses += 1 }
              .accessibilityIdentifier("glider-track")
            Button("Glide") { gliderPresses += 1 }
              .buttonStyle(.borderedProminent)
              .frame(width: Glide.buttonWidth)
              .offset(x: Glide.offset(after: elapsed(at: context.date)))
              .accessibilityIdentifier("glider")
          }
          .frame(width: Glide.travel + Glide.buttonWidth, height: 56)
        }
      }
      .padding(16)
      .frame(maxWidth: .infinity, alignment: .leading)
    }
    .navigationTitle("Motion")
    .statusPanel([
      "motion": motion ? "on" : "off",
      "motion-presses": String(presses),
      "glider-presses": String(gliderPresses),
      "track-presses": String(trackPresses),
    ])
  }

  private func elapsed(at date: Date) -> TimeInterval {
    motion ? frozen + date.timeIntervalSince(started) : frozen
  }

  private func toggle() {
    let now = Date()
    if motion {
      frozen += now.timeIntervalSince(started)
    } else {
      started = now
    }
    motion.toggle()
  }
}
