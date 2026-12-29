import ExpoModulesCore
import SwiftUI
import UIKit

public final class NativeLabModule: Module {
  public func definition() -> ModuleDefinition {
    Name("NativeLab")

    AsyncFunction("presentAsync") { (screen: String, promise: Promise) in
      MainActor.assumeIsolated {
        NativeLabPresenter.shared.present(
          screen: screen,
          from: self.appContext?.utilities?.currentViewController(),
          promise: promise
        )
      }
    }.runOnQueue(.main)
  }
}

@MainActor
private final class NativeLabPresenter {
  static let shared = NativeLabPresenter()

  private var promise: Promise?
  private weak var presented: UIViewController?

  func present(screen: String, from presenter: UIViewController?, promise: Promise) {
    guard self.promise == nil else {
      promise.reject(
        Exception(
          name: "NativeScreenAlreadyPresented",
          description: "A native screen is already presented."
        )
      )
      return
    }
    guard let presenter else {
      promise.reject(
        Exception(
          name: "NoPresentingViewController",
          description: "The app has no view controller to present from."
        )
      )
      return
    }
    let session = LabSession { [weak self] closedBy, values in
      self?.finish(closedBy: closedBy, values: values)
    }
    guard let controller = makeController(for: screen, session: session) else {
      promise.reject(
        Exception(
          name: "UnknownNativeScreen",
          description: "No native screen named \(screen)."
        )
      )
      return
    }
    controller.modalPresentationStyle = .fullScreen
    self.promise = promise
    presented = controller
    presenter.present(controller, animated: true)
  }

  private func makeController(for screen: String, session: LabSession) -> UIViewController? {
    switch screen {
    case "swiftui":
      return UIHostingController(rootView: SwiftUILab(session: session))
    case "uikit":
      return UINavigationController(rootViewController: UIKitLabViewController(session: session))
    default:
      return nil
    }
  }

  private func finish(closedBy: String, values: [String: String]) {
    guard let promise else { return }
    let resolve = {
      promise.resolve(["closedBy": closedBy, "values": values] as [String: Any])
      self.promise = nil
    }
    guard let host = presented?.presentingViewController else {
      resolve()
      return
    }
    presented = nil
    host.dismiss(animated: true, completion: resolve)
  }
}
