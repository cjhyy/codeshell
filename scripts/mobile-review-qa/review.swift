import XCTest
final class ReviewScreens: XCTestCase {
    func testNativePairAndChat() throws {
        let app = XCUIApplication(bundleIdentifier: "com.cjhyy.codeshell.mobile")
        app.launchArguments = ["-AppleLanguages", "(zh-Hans)", "-AppleLocale", "zh_CN"]
        app.launch()
        func control(_ value: String) -> XCUIElement {
            app.descendants(matching: .any).matching(NSPredicate(format:"label CONTAINS %@",value)).firstMatch
        }
        func screenshot(_ name: String) throws {
            let dir = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
            try XCUIScreen.main.screenshot().pngRepresentation.write(to:dir.appendingPathComponent(name+".png"))
        }
        XCTAssertTrue(control("连接自己的电脑").waitForExistence(timeout: 90))
        try screenshot("01-connect")
        let field=app.textFields.firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 8))
        field.tap()
        // A loopback-only disposable fixture supplies this one-use grant inside the test bundle.
        guard let url=Bundle(for:Self.self).url(forResource:"pair",withExtension:"txt") else {return XCTFail("Fixture missing")}
        let link=try String(contentsOf:url, encoding:.utf8).trimmingCharacters(in:.whitespacesAndNewlines)
        field.typeText(link+"\n")
        let row=control("整理发布清单")
        XCTAssertTrue(row.waitForExistence(timeout: 60))
        try screenshot("02-sessions")
        row.tap()
        XCTAssertTrue(control("列一下这次发版要做的事").waitForExistence(timeout: 30))
        try screenshot("03-chat")
    }
}
