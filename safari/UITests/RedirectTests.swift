import XCTest

/// Turns Sidedoor on in Settings, grants it website access later, then checks that Safari sends x.com to a
/// Nitter instance without anyone tapping the popup's refresh button.
/// Run it with scripts/safari-test: it needs a simulator that has never run Sidedoor, because Safari
/// keeps an extension's storage and website access in the simulator.
@MainActor
final class RedirectTests: XCTestCase {
    let settings = XCUIApplication(bundleIdentifier: "com.apple.Preferences")
    let safari = XCUIApplication(bundleIdentifier: "com.apple.mobilesafari")

    func testXRedirectsToNitterAndBack() throws {
        allowExtension()
        // Someone who turns the extension on grants website access afterwards, while Safari is open. By then the
        // extension has started and, without access, found every instance unreachable. Redirects must start once
        // access arrives, with Safari left running.
        safari.launch()
        safari.open(URL(string: "https://example.com/")!)
        sleep(30)
        allowAllWebsites()
        safari.activate()
        // Granting access starts an instance check that takes a few seconds, so the first visits may load x.com.
        var host = ""
        for _ in 0..<6 {
            safari.open(URL(string: "https://x.com/jack")!)
            sleep(10)
            host = currentHost()
            if !host.isEmpty && !isX(host) { break }
        }
        attachScreenshot("Redirected")
        XCTAssertFalse(isX(host), "Safari stayed on \(host) after access was granted, instead of going to a Nitter instance")

        // "Open on x.com" turns redirects off for this tab only.
        safari.buttons["MoreMenuButton"].tap()
        safari.buttons["Sidedoor"].tap()
        let openOriginal = safari.buttons["Open on x.com"]
        XCTAssertTrue(openOriginal.waitForExistence(timeout: 10), "The popup has no Open on x.com button")
        openOriginal.tap()
        sleep(10)
        attachScreenshot("Bypassed")
        XCTAssertTrue(isX(currentHost()), "Open on x.com landed on \(currentHost())")
    }

    private func currentHost() -> String {
        let value = safari.textFields["TabBarItemTitle"].value as? String ?? ""
        return value.trimmingCharacters(in: .whitespaces.union(.init(charactersIn: "\u{200E}")))
    }

    private func isX(_ host: String) -> Bool { host.hasSuffix("x.com") || host.hasSuffix("twitter.com") }

    private func allowExtension() {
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

    private func allowAllWebsites() {
        openExtensionSettings()
        tap(settings, "All Websites")
        settings.cells["Allow"].tap()
    }

    private func openExtensionSettings() {
        settings.launch()
        tap(settings, "Apps")
        tap(settings, "Safari")
        tap(settings, "Extensions")
        let sidedoor = settings.buttons["com.scowalt.sidedoor.extension"]
        XCTAssertTrue(sidedoor.waitForExistence(timeout: 10), "Safari doesn't list Sidedoor")
        sidedoor.tap()
    }

    private func tap(_ app: XCUIApplication, _ label: String) {
        let rows = NSPredicate(
            format: "(label == %@ OR identifier == %@) AND elementType IN %@",
            label, label, [XCUIElement.ElementType.button, .staticText, .cell].map(\.rawValue)
        )
        let target = app.descendants(matching: .any).matching(rows).firstMatch
        _ = target.waitForExistence(timeout: 10)
        // Settings lists are lazy: rows below the fold don't exist until scrolled to.
        for _ in 0..<10 where !(target.exists && target.isHittable) { app.swipeUp() }
        target.tap()
    }

    private func attachScreenshot(_ name: String) {
        let shot = XCTAttachment(screenshot: safari.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }
}
