import ExpoModulesCore
import Foundation
import FirebaseCore
import FirebaseMessaging

public final class HubitIosPushModule: Module {
  public func definition() -> ModuleDefinition {
    Name("HubitIosPush")

    // Expo owns the notification delegate and obtains the APNs token. Firebase
    // swizzling is disabled so registration and notification actions stay separate.
    AsyncFunction("getFcmTokenAsync") { (hex: String, promise: Promise) in
      guard !hex.isEmpty, hex.count.isMultiple(of: 2), hex.allSatisfy({ $0.isHexDigit }) else {
        promise.reject("E_APNS_TOKEN", "Некорректный токен устройства Apple.")
        return
      }
      var apns = Data()
      var offset = hex.startIndex
      while offset < hex.endIndex {
        let next = hex.index(offset, offsetBy: 2)
        guard let byte = UInt8(hex[offset..<next], radix: 16) else {
          promise.reject("E_APNS_TOKEN", "Некорректный токен устройства Apple.")
          return
        }
        apns.append(byte)
        offset = next
      }
      if FirebaseApp.app() == nil {
        guard let path = Bundle.main.path(forResource: "GoogleService-Info", ofType: "plist"),
              let options = FirebaseOptions(contentsOfFile: path),
              options.bundleID == Bundle.main.bundleIdentifier else {
          promise.resolve(nil)
          return
        }
        FirebaseApp.configure(options: options)
      }
      let messaging = Messaging.messaging()
      messaging.apnsToken = apns
      messaging.token { token, error in
        if error != nil || token == nil {
          promise.reject("E_FCM_TOKEN", "Не удалось зарегистрировать устройство в Firebase.")
        } else {
          promise.resolve(token)
        }
      }
    }.runOnQueue(.main)
  }
}
