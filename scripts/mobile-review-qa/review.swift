import UIKit
import XCTest

final class ReviewScreens: XCTestCase {
    func testNativePairAndChat() throws {
        continueAfterFailure = false
        let app = XCUIApplication(bundleIdentifier: "com.cjhyy.codeshell.mobile")
        app.launchArguments = ["-AppleLanguages", "(zh-Hans)", "-AppleLocale", "zh_CN"]
        app.launch()

        func control(_ value: String) -> XCUIElement {
            app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", value)).firstMatch
        }
        func screenshot(_ name: String) throws {
            let dir = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
            try XCUIScreen.main.screenshot().pngRepresentation.write(to: dir.appendingPathComponent(name + ".png"))
        }

        XCTAssertTrue(control("连接自己的电脑").waitForExistence(timeout: 90))
        try screenshot("01-connect")
        guard let link = ProcessInfo.processInfo.environment["CODESHELL_REVIEW_PAIR"], !link.isEmpty else {
            return XCTFail("Private fixture URL missing from test runner")
        }
        let field = app.textFields["配对链接"]
        XCTAssertTrue(field.waitForExistence(timeout: 8))
        // This is the app's ordinary manual-pairing path. A URL must reach React
        // Native as a single edit, independent of keyboard layout and typing speed.
        UIPasteboard.general.setItems([["public.utf8-plain-text": link]], options: [
            .localOnly: true, .expirationDate: Date().addingTimeInterval(120)
        ])
        field.tap()
        field.press(forDuration: 1.2)
        let pasteLabel = NSPredicate(format: "label IN %@", ["Paste", "粘贴", "貼上"])
        let paste = app.descendants(matching: .any).matching(pasteLabel).firstMatch
        XCTAssertTrue(paste.waitForExistence(timeout: 8), "Paste action unavailable")
        paste.tap()
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let entered = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            if (field.value as? String) == link { return true }
            let allowPaste = springboard.alerts.buttons.matching(
                NSPredicate(format: "label IN %@", ["Allow Paste", "允许粘贴", "允許貼上"])
            ).firstMatch
            if allowPaste.exists && allowPaste.isHittable { allowPaste.tap() }
            return false
        }, object: nil)
        guard XCTWaiter.wait(for: [entered], timeout: 15) == .completed else {
            let actualLength = (field.value as? String)?.utf8.count ?? 0
            return XCTFail("Pairing field mismatch after paste (expected bytes \(link.utf8.count), observed bytes \(actualLength))")
        }
        let submit = app.buttons["连接"]
        if submit.isHittable {
            submit.tap()
        } else {
            field.typeText("\n")
        }

        let row = control("整理发布清单")
        let alert = springboard.alerts.firstMatch
        let ready = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            if row.exists { return true }
            if alert.exists {
                let known = NSPredicate(format: "label CONTAINS[c] %@ OR label CONTAINS %@", "local network", "本地网络")
                if alert.descendants(matching: .any).matching(known).firstMatch.exists {
                    let allow = alert.buttons.matching(NSPredicate(format: "label IN %@", ["Allow", "允许"])).firstMatch
                    if allow.isHittable { allow.tap() }
                }
            }
            return false
        }, object: nil)
        guard XCTWaiter.wait(for: [ready], timeout: 60) == .completed else {
            let phases = ["连接自己的电脑", "这台手机还没有和电脑配对", "重新扫码", "正在载入会话", "无法连接"]
            return XCTFail("Session list unavailable; visible states: " + phases.filter { control($0).exists }.joined(separator: ", "))
        }
        try screenshot("02-sessions")
        row.tap()
        XCTAssertTrue(control("列一下这次发版要做的事").waitForExistence(timeout: 30))
        try screenshot("03-chat")
    }
}
