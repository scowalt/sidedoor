import XCTest

/// Steps the UI tests share: turning Sidedoor on in Settings and reading Safari's address bar.
@MainActor
class SafariTestCase: XCTestCase {
    let settings = XCUIApplication(bundleIdentifier: "com.apple.Preferences")
    let safari = XCUIApplication(bundleIdentifier: "com.apple.mobilesafari")

    func currentHost() -> String {
        let value = safari.textFields["TabBarItemTitle"].value as? String ?? ""
        return value.trimmingCharacters(in: .whitespaces.union(.init(charactersIn: "\u{200E}")))
    }

    func isX(_ host: String) -> Bool { host.hasSuffix("x.com") || host.hasSuffix("twitter.com") }

    func allowExtension() {
        // Safari lists the extension once its app has run, as it does after an install from TestFlight.
        XCUIApplication().launch()
        openExtensionSettings()
        let allow = settings.switches["Allow Extension"].firstMatch
        XCTAssertTrue(allow.waitForExistence(timeout: 5))
        // The labelled switch spans the row; its toggle sits at the trailing edge.
        // Under load a tap can miss, so check the toggle after each one.
        for _ in 0..<3 where allow.value as? String != "1" {
            allow.coordinate(withNormalizedOffset: CGVector(dx: 0.93, dy: 0.5)).tap()
            sleep(2)
        }
        XCTAssertEqual(allow.value as? String, "1", "Allow Extension is still off after tapping it")
    }

    func allowAllWebsites() {
        openExtensionSettings()
        tap(settings, "All Websites")
        settings.cells["Allow"].tap()
    }

    func openExtensionSettings() {
        settings.launch()
        let sidedoor = settings.buttons["com.scowalt.sidedoor.extension"]
        // Settings may reopen on the screen it was left on, and under load a tap can land on the wrong row.
        // So each pass looks at where Settings is and takes one step toward Sidedoor's page.
        for _ in 0..<12 where !sidedoor.waitForExistence(timeout: 2) {
            if settings.navigationBars["Extensions"].exists {
                continue
            } else if settings.navigationBars["Safari"].exists {
                tap(settings, "Extensions")
            } else if settings.navigationBars["Apps"].exists {
                tap(settings, "Safari")
            } else if settings.navigationBars.buttons["BackButton"].exists {
                settings.navigationBars.buttons["BackButton"].tap()
            } else {
                tap(settings, "Apps")
            }
        }
        XCTAssertTrue(sidedoor.exists, "Safari doesn't list Sidedoor")
        sidedoor.tap()
    }

    func row(_ app: XCUIApplication, _ label: String) -> XCUIElement {
        let rows = NSPredicate(
            format: "(label == %@ OR identifier == %@) AND elementType IN %@",
            label, label, [XCUIElement.ElementType.button, .staticText, .cell].map(\.rawValue)
        )
        return app.descendants(matching: .any).matching(rows).firstMatch
    }

    func tap(_ app: XCUIApplication, _ label: String) {
        let target = row(app, label)
        _ = target.waitForExistence(timeout: 10)
        // Settings lists are lazy: rows below the fold don't exist until scrolled to. Settings' search bar covers
        // the bottom of the screen and takes taps meant for a row under it, so scroll a row clear of it too.
        let clear = { target.exists && target.isHittable && target.frame.maxY < app.frame.maxY - 100 }
        for _ in 0..<10 where !clear() { app.swipeUp() }
        target.tap()
    }

    func attachScreenshot(_ name: String) {
        let shot = XCTAttachment(screenshot: safari.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }
}
