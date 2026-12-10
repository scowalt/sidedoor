import { SERVICES } from "./services.js";
import { LOGIN_REQUIRED, afterProbe, classify, forEachLimited, probe } from "./health.js";
import {
  INSTANCE_LIST_URL,
  activeInstances,
  buildRules,
  bypassRule,
  instancesFor,
  loadLocal,
  loadSettings,
} from "./state.js";

const CHECK_EVERY_MINUTES = 360;
const PROBES_IN_FLIGHT = 6;

chrome.runtime.onInstalled.addListener(start);
chrome.runtime.onStartup.addListener(start);

async function start() {
  await chrome.alarms.create("check", { periodInMinutes: CHECK_EVERY_MINUTES });
  await applyRules();
  const { checkedAt } = await loadLocal();
  if (!checkedAt || Date.now() - checkedAt > CHECK_EVERY_MINUTES * 60_000) await checkInstances();
}

// Safari reports a grant of All Websites as permissions.onRemoved, Chrome as onAdded. Either way, look again.
chrome.permissions.onAdded.addListener(() => checkInstances());
chrome.permissions.onRemoved.addListener(() => checkInstances());

// Safari never calls a webRequest listener registered with a `types` filter, so there the listener checks the
// type itself. Safari also holds back a 401 until its sign-in sheet closes, so on iPhone this runs on Cancel.
const safari = location.protocol === "safari-web-extension:";
chrome.webRequest.onHeadersReceived.addListener(
  ({ type, statusCode, responseHeaders, tabId, url }) => {
    if (type !== "main_frame") return;
    const auth = responseHeaders?.find((h) => h.name.toLowerCase() === "www-authenticate")?.value ?? null;
    if (classify(statusCode, "", auth).reason === LOGIN_REQUIRED) leaveLoginWall(tabId, url);
  },
  safari ? { urls: ["<all_urls>"] } : { urls: ["<all_urls>"], types: ["main_frame"] },
  ["responseHeaders"],
);

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "check") checkInstances();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "sync" && changes.settings) {
    applyRules();
    probeUnchecked();
  }
  if (area === "local" && changes.health) applyRules();
});

/** Probes instances of enabled services that have never been checked (a service just turned on, a custom instance just added). */
async function probeUnchecked() {
  if (!(await hasHostAccess())) return;
  const [settings, local] = await Promise.all([loadSettings(), loadLocal()]);
  const unchecked = SERVICES.filter((s) => settings[s.id].enabled)
    .flatMap((s) => probeTargets(s, instancesFor(s.id, settings, local)))
    .filter(([url]) => !local.health[url]);
  await probeAll(unchecked);
}

chrome.runtime.onMessage.addListener((message, _sender, reply) => {
  const handlers = {
    check: () => checkInstances(),
    bypass: () => bypassTab(message.tabId, message.url),
    resume: () => resumeTab(message.tabId),
  };
  handlers[message.type]().then(() => reply({ ok: true }), (error) => reply({ ok: false, error: String(error) }));
  return true;
});

chrome.tabs.onRemoved.addListener((tabId) => {
  chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [tabId] });
});

let rulesQueue = Promise.resolve();

/** Rebuilds the redirect rules from current settings and health. Calls run one at a time. */
function applyRules() {
  rulesQueue = rulesQueue.then(async () => {
    const [settings, local, current] = await Promise.all([
      loadSettings(),
      loadLocal(),
      chrome.declarativeNetRequest.getDynamicRules(),
    ]);
    const rules = buildRules(activeInstances(settings, local));
    if (JSON.stringify(stripIds(current)) === JSON.stringify(stripIds(rules))) return;
    await chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds: current.map((r) => r.id),
      addRules: rules,
    });
  });
  return rulesQueue.catch((error) => console.error("Updating redirect rules failed", error));
}

const stripIds = (rules) => rules.map(({ id, ...rest }) => sortKeys(rest));
const sortKeys = (value) =>
  value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map((k) => [k, sortKeys(value[k])]))
    : Array.isArray(value)
      ? value.map(sortKeys)
      : value;

/**
 * Safari asks for website access after the extension starts. Until it's granted, every probe fails,
 * and storing those failures would mark every instance down and drop every redirect until the next check.
 */
const hasHostAccess = () => chrome.permissions.contains({ origins: ["*://*/*"] });

let checking = null;

/** Refreshes the public instance list, then probes every instance of the enabled services. */
function checkInstances() {
  checking ??= busy(async () => {
    if (!(await hasHostAccess())) return;
    const lists = await refreshLists();
    const [settings, local] = await Promise.all([loadSettings(), loadLocal()]);
    const enabled = SERVICES.filter((s) => settings[s.id].enabled);
    await probeAll(enabled.flatMap((s) => probeTargets(s, instancesFor(s.id, settings, { ...local, lists }))));
    await chrome.storage.local.set({ checkedAt: Date.now() });
  }).finally(() => {
    checking = null;
  });
  return checking;
}

let busyCount = 0;

/** Runs `work` while storage shows a check in progress, so the popup can show a spinner. */
async function busy(work) {
  if (busyCount++ === 0) await chrome.storage.local.set({ checkingSince: Date.now() });
  try {
    return await work();
  } finally {
    if (--busyCount === 0) await chrome.storage.local.set({ checkingSince: null });
  }
}

async function refreshLists() {
  const { lists: previous = {} } = await chrome.storage.local.get("lists");
  try {
    const res = await fetch(INSTANCE_LIST_URL, { cache: "no-store", signal: AbortSignal.timeout(15_000) });
    const data = await res.json();
    const lists = Object.fromEntries(
      SERVICES.map((s) => [s.id, (data[s.listKey]?.clearnet ?? []).map((url) => new URL(url).origin)]),
    );
    await chrome.storage.local.set({ lists });
    return lists;
  } catch (error) {
    console.warn("Could not refresh the instance list; keeping the last one", error);
    return previous;
  }
}

let healthWrites = Promise.resolve();

/** @returns {[instance: string, path: string][]} */
const probeTargets = (service, instances) => instances.map((instance) => [instance, service.probePath]);

/** @param {[instance: string, path: string][]} targets */
function probeAll(targets) {
  if (targets.length === 0) return Promise.resolve();
  const unique = [...new Map(targets).entries()];
  return busy(() =>
    forEachLimited(unique, PROBES_IN_FLIGHT, async ([instance, path]) => {
      const result = await probe(instance, path);
      await storeHealth(instance, (stored) => afterProbe(stored, result, CHECK_EVERY_MINUTES * 60_000));
    }),
  );
}

/** Updates one instance's health. Writes run one at a time, so none overwrites another. */
function storeHealth(instance, update) {
  healthWrites = healthWrites.then(async () => {
    const { health = {} } = await chrome.storage.local.get("health");
    await chrome.storage.local.set({ health: { ...health, [instance]: update(health[instance]) } });
  });
  return healthWrites;
}

/**
 * A tab hit an instance's login wall. Probes often see only the bot check in front of the wall, so
 * this marks the instance down, which moves the redirect, and sends the tab to the next instance.
 * A tab that Open on x.com took off the frontends stays put: in Safari, leaving the sign-in sheet that
 * way is what delivers the wall.
 */
async function leaveLoginWall(tabId, url) {
  const { origin, pathname, search, hash } = new URL(url);
  const [settings, local] = await Promise.all([loadSettings(), loadLocal()]);
  const service = SERVICES.find((s) => settings[s.id].enabled && instancesFor(s.id, settings, local).includes(origin));
  if (!service) return;
  await storeHealth(origin, () => ({ state: "down", reason: LOGIN_REQUIRED, ms: null, checkedAt: Date.now() }));
  const next = activeInstances(settings, await loadLocal())[service.id];
  const bypassed = (await chrome.declarativeNetRequest.getSessionRules()).some((r) => r.id === tabId);
  if (tabId < 0 || !next || next === origin || bypassed) return;
  await chrome.tabs.update(tabId, { url: next + pathname + search + hash });
}

async function bypassTab(tabId, url) {
  await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [tabId], addRules: [bypassRule(tabId)] });
  if (url) await chrome.tabs.update(tabId, { url });
}

async function resumeTab(tabId) {
  await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [tabId] });
  const tab = await chrome.tabs.get(tabId);
  if (tab.url) await chrome.tabs.update(tabId, { url: tab.url });
}
