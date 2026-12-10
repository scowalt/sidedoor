import XCTest

/// x.com sends the tab to an instance that asks for a username and password. Safari tells the extension only once
/// its sign-in sheet closes, so after Cancel the tab must move to another instance, and Sidedoor must skip that
/// instance from then on.
/// scripts/safari-test starts the instance (test/sign-in-wall.mjs) and passes its address in SIDEDOOR_WALL.
/// XCTest runs test classes in name order, so this runs after RedirectTests, which needs a new simulator.
@MainActor
final class SignInSheetTests: SafariTestCase {
    func testCancelOnSignInSheetMovesTheTab() throws {
        guard let wall = ProcessInfo.processInfo.environment["SIDEDOOR_WALL"] else {
            throw XCTSkip("Run with scripts/safari-test, which starts the walled instance")
        }
        allowExtension()
        safari.launch()
        safari.open(URL(string: "https://example.com/")!)
        sleep(3)
        allowAllWebsites()
        safari.activate()
        sleep(10)
        addUnderAuto(wall)

        // The walled instance answers the health check in milliseconds, so Auto picks it.
        safari.open(URL(string: "https://x.com/jack")!)
        let cancel = safari.buttons["Cancel"].firstMatch
        XCTAssertTrue(cancel.waitForExistence(timeout: 20), "Safari showed no sign-in sheet; x.com/jack went to \(currentHost())")
        attachScreenshot("Sign-in sheet")
        cancel.tap()
        var host = ""
        for _ in 0..<10 {
            sleep(2)
            host = currentHost()
            if !host.isEmpty && !isWall(host) && !isX(host) { break }
        }
        attachScreenshot("After Cancel")
        XCTAssertFalse(isWall(host), "The tab stayed on the walled instance after Cancel")
        XCTAssertFalse(isX(host), "The tab went to \(host) after Cancel")

        safari.open(URL(string: "https://x.com/jack")!)
        sleep(8)
        attachScreenshot("x.com again")
        XCTAssertFalse(safari.buttons["Cancel"].exists, "x.com/jack went to the walled instance again")
        XCTAssertFalse(isWall(currentHost()), "x.com/jack went to the walled instance again")

        openPopup()
        let reason = safari.staticTexts["login required"]
        for _ in 0..<4 where !(reason.exists && reason.isHittable) { safari.swipeUp() }
        attachScreenshot("Popup")
        XCTAssertTrue(reason.exists, "The popup doesn't show the walled instance as login required")
    }

    /// Safari's address bar shows the host without the port.
    private func isWall(_ host: String) -> Bool { host == "127.0.0.1" }

    private func openPopup() {
        safari.buttons["MoreMenuButton"].tap()
        safari.buttons["Sidedoor"].tap()
        sleep(3)
    }

    private func addUnderAuto(_ instance: String) {
        openPopup()
        let field = safari.textFields.matching(NSPredicate(format: "placeholderValue == 'Add a Nitter instance URL'")).firstMatch
        if !field.exists { safari.buttons.matching(NSPredicate(format: "label CONTAINS 'Nitter'")).firstMatch.tap() }
        XCTAssertTrue(field.waitForExistence(timeout: 10), "The popup has no field to add a Nitter instance")
        field.tap()
        field.typeText(instance + "\n")
        sleep(2)
        // Adding an instance picks it, and Sidedoor never moves a tab off a picked instance, so switch to Auto.
        // A tap can go to closing the keyboard, so tap until X's header reads "127.0.0.1:<port> · auto".
        let auto = safari.staticTexts["Auto"].firstMatch
        XCTAssertTrue(auto.waitForExistence(timeout: 5), "The popup has no Auto row")
        let onAuto = safari.descendants(matching: .any)
            .matching(NSPredicate(format: "label CONTAINS '127.0.0.1' AND label CONTAINS '· auto'")).firstMatch
        for _ in 0..<3 where !onAuto.exists {
            auto.tap()
            sleep(3)
        }
        attachScreenshot("Added under Auto")
        XCTAssertTrue(onAuto.exists, "Tapping Auto didn't switch X to Auto")
    }
}
