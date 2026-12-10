import { chromium } from "playwright";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { chromePath } from "../scripts/chrome.mjs";
import { SERVICES } from "../src/services.js";
import { buildRules } from "../src/state.js";

export const step = (name) => console.log(`\n▶ ${name}`);
export const ok = (msg) => console.log(`  ✔ ${msg}`);

/** Starts headless Chromium with the unpacked extension and returns its service worker. */
export async function launchExtension({ deviceScaleFactor = 1, args = [] } = {}) {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const context = await chromium.launchPersistentContext(await mkdtemp(join(tmpdir(), "fr-e2e-")), {
    executablePath: chromePath(),
    headless: true,
    args: [`--disable-extensions-except=${root}`, `--load-extension=${root}`, ...args],
    viewport: { width: 360, height: 640 },
    deviceScaleFactor,
  });
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
  return { context, worker, id: new URL(worker.url()).host };
}

/**
 * Asks Chrome to compile every rule regex. Chrome rejects regexes that compile past 2 KB, and
 * one rejected rule makes the whole rule update fail, which turns off every redirect.
 */
export async function checkRulesCompile(worker) {
  step("Every rule regex compiles in Chrome");
  const rules = buildRules(Object.fromEntries(SERVICES.map((s) => [s.id, "https://instance.example"])));
  for (const { condition } of rules) {
    const result = await worker.evaluate(
      (regex) => chrome.declarativeNetRequest.isRegexSupported({ regex }),
      condition.regexFilter,
    );
    assert.ok(result.isSupported, `${condition.regexFilter}: ${result.reason}`);
  }
  ok(`${rules.length} rules`);
}

/**
 * Serves a Nitter instance that acts like one behind Cloudflare with a password on it: a probe
 * gets the bot check, a browser gets past it to a password prompt. Under Auto it starts as the
 * fastest instance; one visit to x.com must mark it down and move redirects to the other.
 */
export async function checkLoginWall(context, worker, id) {
  step("A password prompt on a page load marks the instance down");
  let probes = 0;
  const wall = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      if (req.headers.get("sec-fetch-mode") === "navigate") {
        return new Response("Authorization required", {
          status: 401,
          headers: { "WWW-Authenticate": 'Basic realm="Authorization required"' },
        });
      }
      probes++;
      return new Response("<title>Just a moment...</title>", {
        status: 403,
        headers: { "content-type": "text/html", "cf-mitigated": "challenge" },
      });
    },
  });
  const open = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("<title>Nitter</title>") });
  const [walled, other] = [wall.url.origin, open.url.origin];
  const page = await context.newPage();
  const popup = await context.newPage();
  try {
    await waitFor("the first instance check", () => worker.evaluate(async () => (await chrome.storage.local.get("checkedAt")).checkedAt));
    await worker.evaluate(
      async ([walled, other]) => {
        const now = Date.now();
        await chrome.storage.local.set({
          health: { [walled]: { state: "up", ms: 1, checkedAt: now }, [other]: { state: "up", ms: 50, checkedAt: now } },
        });
        await chrome.storage.sync.set({ settings: { nitter: { enabled: true, choice: "auto", custom: [walled, other] } } });
      },
      [walled, other],
    );
    await waitFor(`x.com to redirect to ${walled}`, async () => (await redirectTarget(worker, "twitter")) === walled);

    // Playwright cancels the password prompt, which fails goto, so read the response it answered.
    const prompted = page.waitForResponse((r) => r.url().startsWith(walled), { timeout: 20_000 });
    await page.goto("https://x.com/jack", { waitUntil: "commit", timeout: 20_000 }).catch(() => {});
    const response = await prompted;
    assert.equal(response.url(), `${walled}/jack`);
    assert.equal(response.status(), 401);
    ok(`x.com/jack → ${walled}/jack answers 401 with WWW-Authenticate: Basic`);

    const health = () => worker.evaluate(async (url) => (await chrome.storage.local.get("health")).health[url], walled);
    await waitFor("the instance to be marked down", async () => (await health())?.reason === "login required");
    await page.waitForURL(`${other}/jack`, { waitUntil: "commit", timeout: 15_000 });
    ok(`marked down (login required); the tab moved on to ${other}/jack`);
    await waitFor(`x.com to redirect to ${other}`, async () => (await redirectTarget(worker, "twitter")) === other);
    const next = await page.goto("https://x.com/jack", { waitUntil: "commit", timeout: 20_000 });
    assert.equal(next?.url(), `${other}/jack`);
    ok(`the next x.com/jack → ${other}/jack`);

    await popup.goto(`chrome-extension://${id}/popup/popup.html`);
    const before = probes;
    await popup.evaluate(() => chrome.runtime.sendMessage({ type: "check" }));
    assert.ok(probes > before, "the check probed the instance");
    assert.deepEqual(await health().then((h) => [h.state, h.reason]), ["down", "login required"]);
    ok("a later probe that sees only the bot check leaves it down");

    // In Safari, Open on x.com closes a sign-in sheet, and only then does the wall arrive.
    const [{ id: tabId }] = await worker.evaluate((url) => chrome.tabs.query({ url }), `${other}/jack`);
    const marked = (await health()).checkedAt;
    const walledAgain = page.waitForResponse((r) => r.url() === `${walled}/jack`, { timeout: 20_000 });
    await popup.evaluate(([tabId, url]) => chrome.runtime.sendMessage({ type: "bypass", tabId, url }), [tabId, `${walled}/jack`]);
    await walledAgain;
    await waitFor("the instance to be marked again", async () => (await health()).checkedAt > marked);
    await new Promise((r) => setTimeout(r, 1000));
    // Playwright cancels the password prompt, which leaves Chrome's error page in the tab.
    assert.ok(!page.url().startsWith(other), `a bypassed tab was moved to ${page.url()}`);
    ok("a tab taken off the frontends stays where it was sent");
  } finally {
    await Promise.all([page.close(), popup.close()]);
    wall.stop(true);
    open.stop(true);
  }
}

/** The instance the redirect rule for `host` points at. */
export async function redirectTarget(worker, host) {
  const rules = await worker.evaluate(() => chrome.declarativeNetRequest.getDynamicRules());
  const rule = rules.find((r) => r.action.type === "redirect" && r.condition.regexFilter.includes(host));
  return rule && new URL(rule.action.redirect.regexSubstitution.replace(/\\\d/g, "")).origin;
}

async function waitFor(what, condition, timeoutMs = 15_000) {
  const started = Date.now();
  while (!(await condition())) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}
