// Loads the unpacked extension in Chromium, waits for the first real instance check, then
// drives redirects, the skip list, a manual pick in the popup, and the per-tab bypass.
// Run: bun run e2e   (SHOTS=dir saves popup screenshots there)
import { join } from "node:path";
import assert from "node:assert/strict";
import { checkRulesCompile, launchExtension, ok, step } from "./browser.mjs";

const shots = process.env.SHOTS;
const { context, worker, id } = await launchExtension();

  try {
  const storage = () => worker.evaluate(() => chrome.storage.local.get(null));
  const instanceFor = async (host) => {
    const rules = await worker.evaluate(() => chrome.declarativeNetRequest.getDynamicRules());
    const rule = rules.find((r) => r.action.type === "redirect" && r.condition.regexFilter.includes(host));
    return rule && new URL(rule.action.redirect.regexSubstitution.replace(/\\\d/g, "")).origin;
  };
  /**
   * Navigates and returns the URL the main frame ended up requesting. Read from requests, not
   * page.url(): sites that refuse headless Chrome leave page.url() on the previous page.
   */
  const go = async (page, url) => {
    let last = null;
    const onRequest = (r) => {
      if (r.isNavigationRequest() && r.frame() === page.mainFrame()) last = r.url();
    };
    page.on("request", onRequest);
    await page.goto(url, { waitUntil: "commit", timeout: 20_000 }).catch(() => {});
    page.off("request", onRequest);
    return last;
  };

  await checkRulesCompile(worker);

  step("First instance check");
  const started = Date.now();
  while (!(await storage()).checkedAt) {
    if (Date.now() - started > 120_000) throw new Error("check did not finish in 2 min");
    await new Promise((r) => setTimeout(r, 1000));
  }
  const local = await storage();
  for (const [service, list] of Object.entries(local.lists)) {
    const states = list.map((u) => local.health[u]?.state ?? "unchecked");
    const count = (s) => states.filter((x) => x === s).length;
    console.log(`  ${service}: ${list.length} listed, up ${count("up")}, bot check ${count("challenge")}, down ${count("down")}, unchecked ${count("unchecked")}`);
  }
  ok(`checked in ${Math.round((Date.now() - started) / 1000)} s`);

  const page = await context.newPage();

  step("Login wall");
  // Like nuku.trabun.org on 2026-12-10: a probe gets only the bot check, and a browser that passes it gets a 401.
  const wallServer = Bun.serve({
    port: 0,
    fetch: (req) =>
      req.headers.get("sec-fetch-mode") === "navigate"
        ? new Response("401 Authorization Required", { status: 401, headers: { "WWW-Authenticate": 'Basic realm="Authorization required"' } })
        : new Response("<title>Just a moment...</title>", { status: 403, headers: { "Content-Type": "text/html" } }),
  });
  const openServer = Bun.serve({ port: 0, fetch: () => new Response("<title>Nitter</title>", { headers: { "Content-Type": "text/html" } }) });
  const setNitter = (nitter) =>
    worker.evaluate(async (nitter) => {
      const { settings = {} } = await chrome.storage.sync.get("settings");
      await chrome.storage.sync.set({ settings: { ...settings, nitter } });
    }, nitter);
  const until = async (what, check, ms = 15_000) => {
    const since = Date.now();
    while (!(await check())) {
      if (Date.now() - since > ms) throw new Error(`timed out waiting until ${what}`);
      await new Promise((r) => setTimeout(r, 250));
    }
  };
  try {
    const wall = `http://127.0.0.1:${wallServer.port}`;
    const open = `http://127.0.0.1:${openServer.port}`;
    await setNitter({ enabled: true, choice: "auto", custom: [wall, open] });
    await until("both instances are probed", async () => (await storage()).health[wall] && (await storage()).health[open]);
    // Auto falls back to an amber instance when none is green; here the wall is simply the fastest.
    await worker.evaluate(
      async ([wall, open]) => {
        const { health } = await chrome.storage.local.get("health");
        health[wall] = { state: "up", ms: 1, checkedAt: Date.now() };
        health[open] = { state: "up", ms: 2, checkedAt: Date.now() };
        await chrome.storage.local.set({ health });
      },
      [wall, open],
    );
    await until("Auto picks the wall", async () => (await instanceFor("twitter")) === wall);
    assert.equal(await go(page, "https://x.com/jack"), `${wall}/jack`);
    ok(`x.com/jack → ${wall}/jack, which answers 401 with WWW-Authenticate`);

    await until("the wall is marked down", async () => (await storage()).health[wall]?.reason === "login required")
      .catch(async (error) => assert.fail(`${error.message}; its health is ${JSON.stringify((await storage()).health[wall])}`));
    assert.equal((await storage()).health[wall].state, "down");
    ok("the instance is marked down: login required");
    await until("the redirect moves", async () => (await instanceFor("twitter")) === open);
    ok(`the redirect moved to ${open}`);
    await page.waitForURL(`${open}/jack`, { timeout: 15_000 });
    ok(`the tab moved to ${open}/jack`);

    const checker = await context.newPage();
    await checker.goto(`chrome-extension://${id}/popup/popup.html`);
    await checker.evaluate(() => chrome.runtime.sendMessage({ type: "check" }));
    await checker.close();
    assert.equal((await storage()).health[open].state, "up");
    assert.equal((await storage()).health[wall].reason, "login required");
    assert.equal(await instanceFor("twitter"), open);
    ok("a full check, which sees only the bot check, leaves it down");
  } finally {
    await setNitter({ enabled: true, choice: "auto", custom: [] });
    wallServer.stop(true);
    openServer.stop(true);
  }

  step("Redirects");
  const nitter = await instanceFor("twitter");
  const redlib = await instanceFor("reddit");
  assert.ok(nitter, "a nitter instance is active");
  assert.ok(redlib, "a redlib instance is active");
  assert.equal(await go(page, "https://x.com/jack/status/20"), `${nitter}/jack/status/20`);
  ok(`x.com/jack/status/20 → ${nitter}/jack/status/20`);
  assert.equal(await go(page, "https://old.reddit.com/r/linux/top?t=week"), `${redlib}/r/linux/top?t=week`);
  ok(`old.reddit.com/r/linux/top?t=week → ${redlib}/r/linux/top?t=week`);
  const kittygram = await instanceFor("instagram");
  assert.ok(kittygram, "a kittygram instance is active");
  assert.equal(await go(page, "https://www.instagram.com/instagram/"), `${kittygram}/instagram/`);
  ok(`instagram.com/instagram/ → ${kittygram}/instagram/`);
  assert.ok(!(await instanceFor("youtube")), "YouTube is off by default");
  ok("YouTube is off by default (no rule)");

  step("Skip list");
  assert.match(await go(page, "https://www.reddit.com/login/"), /^https:\/\/www\.reddit\.com\/login/);
  ok("reddit.com/login stays on reddit.com");

  step("Popup: pick an instance");
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${id}/popup/popup.html`);
  await popup.getByRole("button", { name: /Reddit/ }).click();
  if (shots) await popup.screenshot({ path: join(shots, "popup-reddit.png"), fullPage: true });
  const ranked = local.lists.redlib.filter((u) => u !== redlib && local.health[u]?.state !== "down");
  const pick = ranked[0] ?? local.lists.redlib.find((u) => u !== redlib);
  await popup.locator(".choice", { hasText: new URL(pick).host }).click();
  await popup.locator(".choice.selected", { hasText: new URL(pick).host }).waitFor();
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(await instanceFor("reddit"), pick);
  assert.equal(await go(page, "https://www.reddit.com/r/linux"), `${pick}/r/linux`);
  ok(`picked ${new URL(pick).host}; reddit.com/r/linux → ${pick}/r/linux`);
  if (shots) await popup.screenshot({ path: join(shots, "popup-picked.png"), fullPage: true });

  step("Popup: add a custom instance");
  await popup.getByPlaceholder("Add a Redlib instance URL").fill("redlib.mine.example/");
  await popup.getByRole("button", { name: "Add" }).click();
  await popup.locator(".choice.selected", { hasText: "redlib.mine.example" }).waitFor();
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(await instanceFor("reddit"), "https://redlib.mine.example");
  ok("custom instance added, selected, and used for redirects");
  await popup.getByRole("button", { name: "Remove redlib.mine.example" }).click();
  await popup.locator(".choice.selected", { hasText: "Auto" }).waitFor();
  ok("removing it falls back to Auto");

  step("Per-tab bypass");
  const tabId = await worker.evaluate(
    async (url) => (await chrome.tabs.query({})).find((t) => t.url?.startsWith(url))?.id,
    pick,
  );
  await popup.evaluate(
    ([tabId]) => chrome.runtime.sendMessage({ type: "bypass", tabId, url: "https://www.reddit.com/r/linux" }),
    [tabId],
  );
  await page.waitForURL(/^https:\/\/www\.reddit\.com\/r\/linux/, { waitUntil: "commit", timeout: 20_000 });
  assert.match(await go(page, "https://x.com/jack"), /^https:\/\/x\.com\/jack/);
  ok("after Open original, the tab stays on reddit.com and x.com links aren't redirected");
  const other = await context.newPage();
  assert.equal(await go(other, "https://x.com/jack"), `${await instanceFor("twitter")}/jack`);
  ok("other tabs still redirect");
  await popup.evaluate(([tabId]) => chrome.runtime.sendMessage({ type: "resume", tabId }), [tabId]);
  assert.equal(await go(page, "https://x.com/jack"), `${await instanceFor("twitter")}/jack`);
  ok("Resume turns redirects back on for the tab");

  step("Popup over a frontend tab");
  // The popup reads the active tab, so load it in a background tab while the instance tab is active.
  const nitterTab = await context.newPage();
  const nitterPopup = await context.newPage();
  const before = await instanceFor("twitter");
  await go(nitterTab, "https://x.com/jack");
  await nitterTab.bringToFront();
  await nitterPopup.goto(`chrome-extension://${id}/popup/popup.html`);
  await nitterPopup.locator("#tab", { hasText: `This tab is on ${new URL(before).host}` }).waitFor();
  if (shots) await nitterPopup.screenshot({ path: join(shots, "popup-on-instance.png"), fullPage: true });
  ok("shows which instance the tab is on, and opens that service's list");
  const switchTo = (await storage()).lists.nitter.find((u) => u !== before);
  await nitterPopup.locator(".choice").filter({ has: nitterPopup.locator(".host", { hasText: new URL(switchTo).host }) }).click();
  await nitterTab.waitForURL(`${switchTo}/jack`, { waitUntil: "commit", timeout: 20_000 }).catch(() => {});
  const moved = await worker.evaluate(async () => (await chrome.tabs.query({})).map((t) => t.pendingUrl || t.url));
  assert.ok(moved.some((u) => u?.startsWith(`${switchTo}/jack`)), `tab moved to ${switchTo}/jack (tabs: ${moved})`);
  ok(`picking ${new URL(switchTo).host} moves the open tab to ${switchTo}/jack`);
  await nitterPopup.getByRole("button", { name: "Open on x.com" }).click();
  await new Promise((r) => setTimeout(r, 1500));
  const after = await worker.evaluate(async () => (await chrome.tabs.query({})).map((t) => t.pendingUrl || t.url));
  assert.ok(after.some((u) => u?.startsWith("https://x.com/jack")), `a tab is on x.com/jack (tabs: ${after})`);
  ok("Open on x.com takes the tab to x.com/jack");

  console.log("\nAll end-to-end checks passed.");
} finally {
  await context.close();
}
