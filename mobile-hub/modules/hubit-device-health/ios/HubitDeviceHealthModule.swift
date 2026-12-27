import ExpoModulesCore
import Network

public final class HubitDeviceHealthModule: Module {
  private let monitor = NWPathMonitor()
  private let queue = DispatchQueue(label: "ru.zsgp.hubit.reachability")
  private var last: [String: Any]?

  public func definition() -> ModuleDefinition {
    Name("HubitDeviceHealth")
    Events("onConnectivityChanged")

    OnCreate {
      self.monitor.pathUpdateHandler = { [weak self] path in
        guard let self else { return }
        let transport: String
        if path.status != .satisfied { transport = "none" }
        else if path.usesInterfaceType(.wifi) { transport = "wifi" }
        else if path.usesInterfaceType(.cellular) { transport = "cellular" }
        else if path.usesInterfaceType(.wiredEthernet) { transport = "ethernet" }
        else { transport = "other" }
        let snapshot: [String: Any] = [
          "online": path.status == .satisfied,
          "connected": path.status == .satisfied,
          "transport": transport,
          "metered": path.isExpensive || path.isConstrained,
          "changedAtMs": Date().timeIntervalSince1970 * 1000
        ]
        self.last = snapshot
        self.sendEvent("onConnectivityChanged", snapshot)
      }
      self.monitor.start(queue: self.queue)
    }

    AsyncFunction("getConnectivityAsync") { () -> [String: Any] in
      // An unknown path must not force offline mode at launch.
      self.queue.sync { self.last ?? [:] }
    }

    OnDestroy {
      self.monitor.cancel()
    }
  }
}
