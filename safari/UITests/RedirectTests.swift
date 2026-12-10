import XCTest

/// Turns Sidedoor on in Settings, grants it website access later, then checks that Safari sends x.com to a
/// Nitter instance without anyone tapping the popup's refresh button.
/// Run it with scripts/safari-test: it needs a simulator that has never run Sidedoor, because Safari
/// keeps an extension's storage and website access in the simulator.
@MainActor
final class RedirectTests: SafariTestCase {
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
}
