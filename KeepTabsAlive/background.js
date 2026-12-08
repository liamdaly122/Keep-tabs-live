/* Keep Tabs Alive - background service worker.

   One alarm drives everything. Every 30 seconds it:
   1. makes sure a tab exists for each site you are watching, and revives any
      tab Chrome has discarded to save memory
   2. pings every site whose interval has elapsed, from inside the tab so the
      real session cookie goes with the request
   3. works out whether the answer looks like a live session or a sign-in page
   4. writes status back to chrome.storage.session, which the popup reads

   Timing lives here rather than in the pages, because Chrome throttles timers in
   hidden tabs. Alarms keep firing whether the tab is visible or not.
*/

import {
  DEFAULTS,
  queryPattern,
  bestSite,
  clampInterval,
  normaliseSettings,
  signedOutReason,
  strayReason
} from "./shared.js";

const HEARTBEAT = "ktap-heartbeat";
const HEARTBEAT_MINUTES = 0.5;
const MAX_LOG = 80;
const MAX_OPEN_PER_TICK = 3;
const MAX_TABS_PER_PING = 3;
const REOPEN_COOLDOWN = 2 * 60 * 1000;
const UNDISCARD_COOLDOWN = 10 * 60 * 1000;
const FETCH_TIMEOUT = 15000;
/* a tab gets a little longer than its own fetch, then we stop waiting for it */
const TAB_TIMEOUT = FETCH_TIMEOUT + 5000;
const FAILS_BEFORE_NOTIFY = 3;
const NOTIFY_COOLDOWN = 15 * 60 * 1000;
const NOTE_PREFIX = "ktap:";

/* ---------------------------------------------------------------- storage */

async function getSettings() {
  const bag = await chrome.storage.local.get("ktap");
  /* normalise on the way in, so a hand-edited or older list still works */
  const settings = normaliseSettings(bag.ktap);
  knownSites = settings.sites;
  return settings;
}

/* The list as last read. Tabs are shared out between sites with it: when two
   entries are on one host, a tab goes to the more specific one only. */
let knownSites = [];

/* Resolves with the fallback if the work has not finished in time. A frozen or
   crashed tab never answers a message; without this one such tab would stall
   every later tick. */
function withTimeout(work, ms, fallback) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    Promise.resolve(work).then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(fallback);
      }
    );
  });
}

async function putSettings(settings) {
  await chrome.storage.local.set({ ktap: settings });
}

async function getState() {
  const bag = await chrome.storage.session.get(["ktapTimes", "ktapLog"]);
  return {
    times: bag.ktapTimes && typeof bag.ktapTimes === "object" ? bag.ktapTimes : {},
    log: Array.isArray(bag.ktapLog) ? bag.ktapLog : []
  };
}

async function saveState(state) {
  await chrome.storage.session.set({ ktapTimes: state.times, ktapLog: state.log.slice(0, MAX_LOG) });
}

function logEvent(state, entry) {
  state.log.unshift(Object.assign({ t: Date.now() }, entry));
  if (state.log.length > MAX_LOG) state.log.length = MAX_LOG;
}

function stampOf(state, key) {
  const record = state.times[key];
  return record ? record.at || 0 : 0;
}

/* Drops bookkeeping for sites that have been removed and tabs that are gone. */
function prune(state, settings, now) {
  const ids = new Set(settings.sites.map((site) => site.id));
  for (const key of Object.keys(state.times)) {
    const cut = key.indexOf(":");
    if (cut < 0) {
      if (!ids.has(key)) delete state.times[key];
    } else if (key.slice(0, cut) === "undiscard") {
      if (now - stampOf(state, key) > UNDISCARD_COOLDOWN) delete state.times[key];
    } else if (!ids.has(key.slice(cut + 1))) {
      delete state.times[key];
    }
  }
}

/* Everything that reads state, changes it and writes it back goes through here,
   one at a time, so a manual ping cannot overwrite a tick that is in flight. */
let chain = Promise.resolve();
function exclusive(task) {
  const run = chain.then(task, task);
  chain = run.catch(() => {});
  return run;
}

/* ------------------------------------------------------------- tab helpers */

async function queryTabs(site) {
  let tabs;
  try {
    tabs = await chrome.tabs.query({ url: queryPattern(site) });
  } catch (e) {
    /* a host Chrome will not take as a pattern: look through every tab instead */
    try {
      tabs = await chrome.tabs.query({});
    } catch (e2) {
      return [];
    }
  }
  return tabs.filter((tab) => {
    const owner = bestSite(knownSites, tab.url || "");
    return !!owner && owner.id === site.id;
  });
}

async function getTab(tabId) {
  if (tabId == null) return null;
  try {
    return await chrome.tabs.get(tabId);
  } catch (e) {
    return null;
  }
}

async function groupKeptTab(tab, settings) {
  const title = settings.groupName || DEFAULTS.groupName;
  try {
    const existing = await chrome.tabGroups.query({ title: title, windowId: tab.windowId });
    if (existing.length) {
      await chrome.tabs.group({ tabIds: [tab.id], groupId: existing[0].id });
      return;
    }
    const groupId = await chrome.tabs.group({ tabIds: [tab.id] });
    /* Never collapsed: Chrome freezes the pages of a collapsed group, and a
       frozen page cannot load, run a ping or answer a message. */
    await chrome.tabGroups.update(groupId, { title: title, color: "red", collapsed: false });
  } catch (e) {
    /* grouping is a nicety, never fatal */
  }
}

/* A kept tab sitting in a collapsed group gets frozen by Chrome. Open the group
   back up so the page can run. A tab Chrome reports as not frozen (it is
   audible, or holds a lock) is fine where it is, and its group is left alone.
   Chrome before 132 does not say either way, so there the group is opened. */
async function expandGroups(tabs, site, state) {
  if (!chrome.tabGroups || typeof chrome.tabGroups.get !== "function") return;
  const seen = new Set();
  for (const tab of tabs) {
    if (tab.groupId == null || tab.groupId < 0 || tab.frozen === false || seen.has(tab.groupId)) continue;
    seen.add(tab.groupId);
    try {
      const group = await chrome.tabGroups.get(tab.groupId);
      if (!group || !group.collapsed) continue;
      await chrome.tabGroups.update(tab.groupId, { collapsed: false });
      logEvent(state, {
        type: "memory",
        host: site.name,
        ok: true,
        detail: "expanded its tab group (Chrome freezes tabs in a collapsed group)"
      });
    } catch (e) {
      /* the group went away, or cannot be changed right now */
    }
  }
}

async function openKeptTab(site, settings, state) {
  try {
    const tab = await chrome.tabs.create({
      url: site.url,
      active: false,
      pinned: !!settings.pinTabs && !settings.groupTabs
    });
    logEvent(state, { type: "open", host: site.name, ok: true, detail: "reopened its tab" });
    if (settings.groupTabs && tab && tab.id != null) await groupKeptTab(tab, settings);
    return tab;
  } catch (e) {
    logEvent(state, { type: "open", host: site.name, ok: false, error: String((e && e.message) || e) });
    return null;
  }
}

async function ensureTabs(settings, state, now) {
  if (!settings.autoOpen) return;
  let opened = 0;

  for (const site of settings.sites) {
    if (site.enabled === false || site.keepOpen === false) continue;
    const tabs = await queryTabs(site);
    await expandGroups(tabs, site, state);

    for (const tab of tabs.filter((t) => t.discarded)) {
      const key = "undiscard:" + tab.id;
      if (now - stampOf(state, key) > UNDISCARD_COOLDOWN) {
        state.times[key] = { at: now };
        try {
          await chrome.tabs.reload(tab.id);
          logEvent(state, { type: "memory", host: site.name, ok: true, detail: "revived a discarded tab" });
        } catch (e) {
          /* ignore */
        }
      }
    }

    const record = state.times[site.id];
    if (tabs.length) {
      if (record && record.stray) delete record.stray;
      continue;
    }

    /* No tab matches. Before opening another, look at the one we opened last
       time: if it is still there but on a different address, the site sent it
       somewhere else, which nearly always means a sign-in page. Opening more
       tabs would only stack up copies of that page. */
    const openKey = "open:" + site.id;
    const previous = await getTab(state.times[openKey] ? state.times[openKey].tabId : null);
    if (previous) {
      if (previous.status !== "loading") {
        const reason = strayReason(site, previous.url || previous.pendingUrl || "");
        if (reason) state.times[site.id] = Object.assign({}, record, { stray: reason });
        else if (record && record.stray) delete record.stray;
      }
      continue;
    }
    if (record && record.stray) delete record.stray;

    if (now - stampOf(state, openKey) < REOPEN_COOLDOWN) continue;
    if (opened >= MAX_OPEN_PER_TICK) continue;
    opened += 1;
    const tab = await openKeptTab(site, settings, state);
    state.times[openKey] = { at: now, tabId: tab && tab.id != null ? tab.id : null };
  }
}

/* ------------------------------------------------------------- keep-alive */

/* A tab that was open before the extension was installed or reloaded has no
   content script in it. Put one in rather than give up on the tab. */
async function injectKeeper(tabId) {
  try {
    await chrome.scripting.executeScript({ target: { tabId: tabId }, files: ["patch-main.js"], world: "MAIN" });
    await chrome.scripting.executeScript({ target: { tabId: tabId }, files: ["keeper.js"] });
    return true;
  } catch (e) {
    return false;
  }
}

async function pingTab(tabId, site, settings) {
  const message = {
    type: "ktap-ping",
    site: {
      id: site.id,
      pingUrl: site.pingUrl,
      pingMethod: site.pingMethod,
      silentAudio: settings.silentAudio !== false,
      simulate: site.simulate,
      scroll: site.scroll,
      visibility: site.visibility
    }
  };
  const send = async () => {
    const reply = await chrome.tabs.sendMessage(tabId, message);
    return Object.assign({ where: "tab" }, reply || { ok: false, error: "no reply from the page" });
  };
  const attempt = async () => {
    try {
      return await send();
    } catch (first) {
      const text = String((first && first.message) || first);
      if (/Receiving end does not exist|Could not establish connection/i.test(text) && (await injectKeeper(tabId))) {
        try {
          return await send();
        } catch (second) {
          return { ok: false, where: "tab", error: String((second && second.message) || second) };
        }
      }
      return { ok: false, where: "tab", error: text };
    }
  };
  return withTimeout(attempt(), TAB_TIMEOUT, {
    ok: false,
    where: "tab",
    error: "the tab did not answer (it may be frozen)"
  });
}

/* Fallback for when no tab is open. Note: a request from the extension origin is
   cross-site, so SameSite=Lax and Strict cookies may not travel with it. The tab
   ping is the reliable route, which is why keeping a tab open is the default. */
async function pingFromServiceWorker(site) {
  const url = site.pingUrl || site.url;
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT);
  try {
    const response = await fetch(url, {
      method: site.pingMethod || "GET",
      credentials: "include",
      cache: "no-store",
      signal: controller.signal
    });
    return {
      ok: response.status < 500,
      status: response.status,
      redirected: !!response.redirected,
      finalUrl: response.url || "",
      ms: Date.now() - started,
      where: "service worker"
    };
  } catch (e) {
    const error =
      e && e.name === "AbortError" ? "timed out after " + FETCH_TIMEOUT / 1000 + "s" : String((e && e.message) || e);
    return { ok: false, error: error, ms: Date.now() - started, where: "service worker" };
  } finally {
    clearTimeout(timer);
  }
}

async function pingSite(site, settings) {
  const tabs = await queryTabs(site);
  /* a frozen tab cannot answer: do not wait 20 seconds to find that out */
  const live = tabs.filter((tab) => !tab.discarded && tab.frozen !== true && tab.id != null);
  if (!live.length) return pingFromServiceWorker(site);

  const results = await Promise.all(live.slice(0, MAX_TABS_PER_PING).map((tab) => pingTab(tab.id, site, settings)));
  const good = results.find((r) => r && r.ok);
  if (good) return Object.assign({}, good, { tabs: live.length });

  /* the page ping failed. Try from the worker as well before giving up, so a
     broken content script does not blind you to the real status. */
  const fallback = await pingFromServiceWorker(site);
  if (fallback.ok) return Object.assign({}, fallback, { tabs: live.length });
  const last = results[results.length - 1] || {};
  return Object.assign({}, last, { tabs: live.length, error: last.error || fallback.error || "ping failed" });
}

function intervalMs(site, settings) {
  return clampInterval(site.interval || settings.defaultInterval, settings.minInterval) * 1000;
}

function isDue(site, settings, state, now) {
  const last = stampOf(state, site.id);
  /* a stamp from the future means the clock was put back: do not wait it out */
  return last > now || now - last >= intervalMs(site, settings);
}

/* "ok" is a live session, "warn" is an answer that looks signed out, "error" is
   no usable answer at all. */
function judge(site, result, record) {
  if (!result || !result.ok) {
    return { status: "error", reason: String((result && (result.error || result.status)) || "failed") };
  }
  const reason = signedOutReason(site, result) || record.stray || "";
  return reason ? { status: "warn", reason: reason } : { status: "ok", reason: "" };
}

async function recordPing(site, result, state, now, settings) {
  const record = Object.assign({}, state.times[site.id] || {});
  const before = record.status || "";
  const verdict = judge(site, result, record);

  record.at = now;
  record.status = verdict.status;
  record.error = verdict.reason;
  record.ms = result && result.ms ? result.ms : 0;
  record.http = result && result.status ? result.status : 0;
  record.where = result && result.where ? result.where : "";
  record.fails = verdict.status === "error" ? (record.fails || 0) + 1 : 0;
  record.pings = (record.pings || 0) + 1;
  if (verdict.status === "ok") record.lastOk = now;
  state.times[site.id] = record;

  logEvent(state, {
    type: "ping",
    host: site.name,
    ok: verdict.status === "ok",
    warn: verdict.status === "warn",
    ms: record.ms,
    http: record.http,
    where: record.where,
    error: record.error
  });

  await announce(site, record, before, settings);
}

/* Reloads the kept tab every so often, for sites that only renew a session on a
   full page load. Never touches the tab you are looking at. */
async function maybeReload(site, state, now) {
  if (!site.reload) return;
  const key = "reload:" + site.id;
  const last = stampOf(state, key);
  if (!last) {
    state.times[key] = { at: now };
    return;
  }
  if (now - last < site.reload * 60 * 1000) return;
  state.times[key] = { at: now };

  const tabs = (await queryTabs(site)).filter((tab) => !tab.discarded && !tab.active && tab.id != null);
  let done = 0;
  for (const tab of tabs) {
    try {
      await chrome.tabs.reload(tab.id);
      done += 1;
    } catch (e) {
      /* ignore */
    }
  }
  if (done) logEvent(state, { type: "reload", host: site.name, ok: true, detail: "reloaded its tab" });
}

/* ---------------------------------------------------------- notifications */

async function announce(site, record, before, settings) {
  if (!chrome.notifications) return;
  const id = NOTE_PREFIX + site.id;
  try {
    if (record.status === "ok") {
      if (before && before !== "ok") await chrome.notifications.clear(id);
      return;
    }
    if (settings.notify === false) return;

    let message = "";
    if (record.status === "warn" && before !== "warn") {
      message = "You may have been signed out: " + record.error + ". Click to open the site and sign in again.";
    } else if (record.status === "error" && record.fails === FAILS_BEFORE_NOTIFY) {
      message = "No answer for " + FAILS_BEFORE_NOTIFY + " pings in a row (" + record.error + ").";
    }
    if (!message) return;
    /* a site that flaps between states should not fill the screen */
    const now = Date.now();
    if (record.notedAt && now >= record.notedAt && now - record.notedAt < NOTIFY_COOLDOWN) return;
    record.notedAt = now;

    await chrome.notifications.create(id, {
      type: "basic",
      iconUrl: chrome.runtime.getURL("icons/icon128.png"),
      title: site.name,
      message: message.slice(0, 240),
      priority: 1
    });
  } catch (e) {
    /* a notification is a courtesy */
  }
}

async function focusSite(siteId) {
  const settings = await getSettings();
  const site = settings.sites.find((s) => s.id === siteId);
  if (!site) return;
  const state = await getState();
  const tabs = await queryTabs(site);
  const openRecord = state.times["open:" + site.id];
  const tab = tabs[0] || (await getTab(openRecord ? openRecord.tabId : null));
  if (tab && tab.id != null) {
    await chrome.tabs.update(tab.id, { active: true });
    if (tab.windowId != null) await chrome.windows.update(tab.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url: site.url, active: true });
  }
}

/* ------------------------------------------------------------------- clock */

async function runTick() {
  const now = Date.now();
  const settings = await getSettings();
  const state = await getState();
  prune(state, settings, now);

  if (settings.enabled) {
    await ensureTabs(settings, state, now);
    const due = settings.sites.filter((site) => site.enabled !== false && isDue(site, settings, state, now));
    if (due.length) {
      const results = await Promise.all(due.map((site) => pingSite(site, settings)));
      const stamp = Date.now();
      for (let i = 0; i < due.length; i += 1) {
        await recordPing(due[i], results[i], state, stamp, settings);
        await maybeReload(due[i], state, stamp);
      }
    }
  }

  await saveState(state);
  await paintBadge(settings, state);
}

/* Ticks asked for while one is already waiting are folded into it. */
let waitingTick = null;
function tick() {
  if (waitingTick) return waitingTick;
  waitingTick = exclusive(async () => {
    waitingTick = null;
    try {
      await runTick();
    } catch (e) {
      console.error("Keep Tabs Alive: tick failed", e);
    }
  });
  return waitingTick;
}

async function paintBadge(settings, state) {
  const now = Date.now();
  let alive = 0;
  let trouble = 0;
  for (const site of settings.sites) {
    if (site.enabled === false) continue;
    const record = state.times[site.id];
    if (!record || !record.at) continue;
    if (record.status === "ok" && now - record.at < intervalMs(site, settings) * 3) alive += 1;
    else if (record.status !== "ok") trouble += 1;
  }
  const text = !settings.enabled ? "off" : trouble ? "!" : alive ? String(alive) : "";
  const colour = !settings.enabled ? "#636363" : trouble ? "#C70000" : "#00A881";
  try {
    await chrome.action.setBadgeText({ text: text });
    await chrome.action.setBadgeBackgroundColor({ color: colour });
    await chrome.action.setTitle({
      title: !settings.enabled
        ? "Keep Tabs Alive (off)"
        : trouble
          ? "Keep Tabs Alive: " + trouble + " site" + (trouble === 1 ? " needs" : "s need") + " attention"
          : "Keep Tabs Alive"
    });
  } catch (e) {
    /* badge is cosmetic */
  }
}

/* Re-creating an alarm restarts its countdown, so only create it when missing. */
async function ensureAlarms() {
  const existing = await chrome.alarms.get(HEARTBEAT);
  if (!existing || existing.periodInMinutes !== HEARTBEAT_MINUTES) {
    await chrome.alarms.create(HEARTBEAT, { periodInMinutes: HEARTBEAT_MINUTES });
  }
}

/* -------------------------------------------------------------- listeners */

chrome.runtime.onInstalled.addListener(async (details) => {
  await ensureAlarms();
  const bag = await chrome.storage.local.get("ktap");
  if (!bag.ktap) await putSettings(normaliseSettings(null));
  if (details.reason === "install") {
    chrome.tabs.create({ url: chrome.runtime.getURL("popup.html") });
  }
  tick();
});

chrome.runtime.onStartup.addListener(() => {
  ensureAlarms().then(tick);
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === HEARTBEAT) tick();
});

if (chrome.notifications) {
  chrome.notifications.onClicked.addListener((id) => {
    if (!id.startsWith(NOTE_PREFIX)) return;
    chrome.notifications.clear(id);
    focusSite(id.slice(NOTE_PREFIX.length)).catch(() => {});
  });
}

/* Commands are only taken from this extension's own pages (the popup). The page
   scripts never send any, so a message from a web page's tab is not ours. */
function fromOwnPage(sender) {
  if (!sender || sender.id !== chrome.runtime.id) return false;
  const home = chrome.runtime.getURL("");
  return typeof sender.url === "string" ? sender.url.startsWith(home) : !sender.tab;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== "string" || !fromOwnPage(sender)) return false;

  if (message.type === "ktap-now") {
    tick().then(() => sendResponse({ ok: true }));
    return true;
  }

  if (message.type === "ktap-ping-site") {
    exclusive(async () => {
      const settings = await getSettings();
      const site = settings.sites.find((s) => s.id === message.siteId);
      if (!site) return { ok: false, error: "site not found" };
      const result = await pingSite(site, settings);
      const state = await getState();
      await recordPing(site, result, state, Date.now(), settings);
      await saveState(state);
      await paintBadge(settings, state);
      const record = state.times[site.id];
      return Object.assign({}, result, { verdict: record.status, reason: record.error });
    }).then(sendResponse, (e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
    return true;
  }

  if (message.type === "ktap-focus-site") {
    focusSite(message.siteId).then(
      () => sendResponse({ ok: true }),
      (e) => sendResponse({ ok: false, error: String((e && e.message) || e) })
    );
    return true;
  }

  return false;
});

/* A change to the list should show up straight away, not at the next heartbeat. */
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.ktap) tick();
});

ensureAlarms();
tick();
