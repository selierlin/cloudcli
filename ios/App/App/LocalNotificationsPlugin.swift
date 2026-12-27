import Capacitor
import UIKit
import UserNotifications

@objc(CloudLocalNotificationsPlugin)
final class CloudLocalNotificationsPlugin: CAPPlugin, CAPBridgedPlugin {
    let identifier = "CloudLocalNotificationsPlugin"
    let jsName = "CloudLocalNotifications"
    let pluginMethods: [CAPPluginMethod] = [
        "requestPermission", "checkPermission", "show", "setBadge", "clearBadge", "getBadge"
    ].map { CAPPluginMethod(name: $0, returnType: CAPPluginReturnPromise) }

    private let center = UNUserNotificationCenter.current()

    @objc func requestPermission(_ call: CAPPluginCall) {
        center.requestAuthorization(options: [.alert, .sound, .badge]) { granted, error in
            if let error = error { call.reject(error.localizedDescription); return }
            call.resolve(["granted": granted])
        }
    }

    @objc func checkPermission(_ call: CAPPluginCall) {
        center.getNotificationSettings { settings in
            call.resolve(["granted": settings.authorizationStatus == .authorized])
        }
    }

    @objc func show(_ call: CAPPluginCall) {
        center.getNotificationSettings { settings in
            guard settings.authorizationStatus == .authorized else {
                call.reject("Notifications disabled")
                return
            }
            let content = UNMutableNotificationContent()
            content.title = call.getString("title") ?? "CloudCLI"
            content.body = call.getString("body") ?? ""
            content.sound = .default
            if let sid = call.getString("sessionId") { content.userInfo["sessionId"] = sid }
            if let url = call.getString("url") { content.userInfo["url"] = url }
            if call.getString("interruptionLevel") == "timeSensitive",
               settings.timeSensitiveSetting == .enabled {
                content.interruptionLevel = .timeSensitive
            }
            let request = UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil)
            self.center.add(request) { error in
                if let error = error { call.reject(error.localizedDescription); return }
                // Serialize increments across cached WebViews, including foreground delivery.
                DispatchQueue.main.async {
                    let app = UIApplication.shared
                    if settings.badgeSetting == .enabled {
                        if let badge = call.getInt("badge") {
                            app.applicationIconBadgeNumber = max(0, badge)
                        } else if call.getBool("incrementBadge") == true {
                            app.applicationIconBadgeNumber += 1
                        }
                    }
                    call.resolve()
                }
            }
        }
    }

    @objc func setBadge(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            UIApplication.shared.applicationIconBadgeNumber = max(0, call.getInt("badge") ?? 0)
            call.resolve()
        }
    }

    @objc func clearBadge(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            UIApplication.shared.applicationIconBadgeNumber = 0
            call.resolve()
        }
    }

    @objc func getBadge(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            call.resolve(["badge": UIApplication.shared.applicationIconBadgeNumber])
        }
    }
}
