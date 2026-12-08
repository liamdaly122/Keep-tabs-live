/* Keep Tabs Alive - popup. Reads and writes the same chrome.storage keys the
   background worker uses, so both stay in step without any shared state. */

import {
  METHODS,
  MAX_SITES,
  normaliseSite,
  normaliseSettings,
  uniqueId,
  secondsLabel,
  ago,
  queryPattern,
  bestSite,
  scopeKey,
  scopeLabel,
  sectionUrl,
  hostOf,
  escapeHtml as esc
} from "./shared.js";

const $ = (id) => document.getElementById(id);

const PRESETS = [30, 60, 120, 300, 600, 1800, 3600, 21600, 86400];
const RELOADS = [0, 15, 30, 60, 240, 720];
const MODE_LABELS = { origin: "the whole site", prefix: "this section and below", exact: "this exact page only" };
const REFRESH_MS = 2000;
const FLASH_MS = 6000;
const MAX_IMPORT_BYTES = 1024 * 1024;

let settings = normaliseSettings(null);
let times = {};
let openCounts = {};
let renderedKey = "";
let flashText = "";
let flashUntil = 0;
let undoAction = null;
let version = "";
const expanded = new Set();

/* --------------------------------------------------------------- storage */

async function readLocal() {
  const bag = await chrome.storage.local.get("ktap");
  settings = normaliseSettings(bag.ktap);
}

async function writeLocal() {
  await chrome.storage.local.set({ ktap: settings });
}

async function readSession() {
  const bag = await chrome.storage.session.get(["ktapTimes", "ktapLog"]);
  times = bag.ktapTimes && typeof bag.ktapTimes === "object" ? bag.ktapTimes : {};
  renderLog(Array.isArray(bag.ktapLog) ? bag.ktapLog : []);
}

/* The worker may be asleep, restarting or mid-reload. Never let that throw. */
async function send(message) {
  try {
    return await chrome.runtime.sendMessage(message);
  } catch (e) {
    return null;
  }
}

function flash(text, undo) {
  flashText = text;
  flashUntil = Date.now() + FLASH_MS;
  undoAction = typeof undo === "function" ? undo : null;
  $("summary").textContent = text;
  $("undo").hidden = !undoAction;
}

/* ------------------------------------------------------------------ pages */

/* The popup is three pages: your sites, and Recent activity and Settings behind
   the icons in the top bar. One shows at a time; the top bar stays put. */
const VIEWS = ["main", "activity", "settings"];
let view = "main";

function showView(name) {
  view = VIEWS.includes(name) ? name : "main";
  for (const each of VIEWS) $("view-" + each).hidden = each !== view;
  for (const id of ["nav-activity", "nav-settings"]) {
    $(id).setAttribute("aria-pressed", String($(id).dataset.view === view));
  }
  document.body.dataset.view = view;
}

/* ----------------------------------------------------------------- render */

function optionList(values, selected, label) {
  return values
    .map((value) => `<option value="${esc(value)}"${value === selected ? " selected" : ""}>${esc(label(value))}</option>`)
    .join("");
}

function withCurrent(values, current) {
  return values.includes(current) || !Number.isFinite(current) ? values : values.concat(current).sort((a, b) => a - b);
}

function intervalOptions(selected) {
  const current = Number(selected);
  return optionList(withCurrent(PRESETS, current), current, (value) => "every " + secondsLabel(value));
}

/* A steady colour per host, so each site is recognisable at a glance. */
function hueFor(text) {
  let hash = 0;
  for (let i = 0; i < text.length; i += 1) hash = (hash * 31 + text.charCodeAt(i)) >>> 0;
  return hash % 360;
}

function initialFor(site) {
  const match = /[a-z0-9]/i.exec(site.name || "") || /[a-z0-9]/i.exec(hostOf(site.url));
  return match ? match[0].toUpperCase() : "?";
}

/* state drives the colour, label is the chip, text is the detail line */
function statusFor(site) {
  if (site.enabled === false) return { state: "off", label: "Paused", text: "paused" };
  if (settings.enabled === false) return { state: "off", label: "Off", text: "everything is switched off" };
  const record = times[site.id];
  if (!record || !record.at) {
    return record && record.stray
      ? { state: "warn", label: "Check sign-in", text: String(record.stray) }
      : { state: "wait", label: "Waiting", text: "waiting for first ping" };
  }
  if (record.status === "warn") {
    return { state: "warn", label: "Check sign-in", text: "may be signed out: " + (record.error || "check the tab") };
  }
  if (record.status !== "ok") {
    return { state: "error", label: "Failing", text: `failed ${ago(record.at)}: ${record.error || "no answer"}` };
  }
  if (Date.now() - record.at > site.interval * 3000) {
    return { state: "error", label: "Stalled", text: `no ping since ${ago(record.at)}` };
  }
  return { state: "ok", label: "Live", text: `pinged ${ago(record.at)}${record.ms ? " in " + record.ms + "ms" : ""}` };
}

function siteHtml(site) {
  const id = esc(site.id);
  const open = expanded.has(site.id);
  const check = (field, label, title) => `
        <label class="check" title="${esc(title)}">
          <input type="checkbox" data-field="${field}" data-id="${id}"${site[field] ? " checked" : ""} />
          <span>${label}</span>
        </label>`;

  return `
      <div class="site__top">
        <span class="avatar" aria-hidden="true">${esc(initialFor(site))}</span>
        <div class="site__title">
          <span class="site__name" title="${esc(site.url)}">${esc(site.name)}</span>
          <span class="site__meta" data-role="meta"></span>
        </div>
        <span class="chip" data-role="chip"></span>
        <label class="switch" title="Pause or resume this site">
          <input type="checkbox" data-field="enabled" data-id="${id}" aria-label="Keep ${esc(site.name)} alive"${site.enabled === false ? "" : " checked"} />
          <span class="switch__track"><span class="switch__thumb"></span></span>
        </label>
      </div>
      <div class="site__detail" data-role="detail"></div>
      <div class="meter" aria-hidden="true"><span class="meter__fill" data-role="meter"></span></div>
      <div class="site__controls">
        <div class="site__row">
          <select data-field="interval" data-id="${id}" title="How often to ping" aria-label="Ping interval">${intervalOptions(site.interval)}</select>
          <button class="btn" type="button" data-act="ping" data-id="${id}">Ping now</button>
          <button class="btn" type="button" data-act="open" data-id="${id}" title="Switch to this site's tab, or open one">Go to tab</button>
          <button class="btn" type="button" data-act="options" data-id="${id}" aria-expanded="${open}">Options</button>
        </div>
        <div class="site__options"${open ? "" : " hidden"}>
          <label class="field"><span>Name</span>
            <input type="text" data-field="name" data-id="${id}" value="${esc(site.name)}" maxlength="120" spellcheck="false" />
          </label>
          <label class="field"><span>Address</span>
            <input type="text" data-field="url" data-id="${id}" value="${esc(site.url)}" spellcheck="false" />
          </label>
          <label class="field"><span>Covers</span>
            <select data-field="mode" data-id="${id}">${optionList(Object.keys(MODE_LABELS), site.mode, (mode) => MODE_LABELS[mode])}</select>
          </label>
          <label class="field" title="Send the ping to a specific endpoint instead of the page. Blank uses the page itself."><span>Ping URL</span>
            <input type="text" data-field="pingUrl" data-id="${id}" value="${esc(site.pingUrl)}" placeholder="blank = the page, or /heartbeat" spellcheck="false" />
            <select data-field="pingMethod" data-id="${id}" aria-label="Ping method">${optionList(METHODS, site.pingMethod, (m) => m)}</select>
          </label>
          <label class="field" title="For sites that only renew the session on a full page load. The tab you are looking at is never reloaded."><span>Reload tab</span>
            <select data-field="reload" data-id="${id}">${optionList(withCurrent(RELOADS, site.reload), site.reload, (minutes) =>
              minutes ? "every " + secondsLabel(minutes * 60) : "never"
            )}</select>
          </label>
          <div class="checks">
            ${check("keepOpen", "Keep a tab open", "Reopen this site's tab if it is closed")}
            ${check("visibility", "Report as visible", "Tell the page it is visible and focused while it is in the background")}
            ${check("simulate", "Simulate activity", "Send mouse-move and key events to reset the page's idle timer. Never clicks anything.")}
            ${check("scroll", "Nudge scroll", "Scroll one pixel and back on each ping")}
          </div>
          <div class="site__row site__row--end">
            <button class="btn btn--danger" type="button" data-act="remove" data-id="${id}">Remove this site</button>
          </div>
        </div>
      </div>`;
}

/* Which control has focus, so a re-render can hand it back. */
function focusMark() {
  const el = document.activeElement;
  if (!el || !el.dataset || !el.dataset.id) return null;
  return { id: el.dataset.id, field: el.dataset.field || "", act: el.dataset.act || "" };
}

function restoreFocus(mark) {
  if (!mark) return;
  for (const el of $("sites").querySelectorAll("[data-id]")) {
    if (el.dataset.id === mark.id && (el.dataset.field || "") === mark.field && (el.dataset.act || "") === mark.act) {
      el.focus({ preventScroll: true });
      return;
    }
  }
}

function renderSites() {
  const mark = focusMark();
  const list = $("sites");
  const scroll = list.scrollTop;
  list.textContent = "";
  for (const site of settings.sites) {
    const li = document.createElement("li");
    li.className = "site" + (site.enabled === false ? " is-off" : "");
    li.dataset.site = site.id;
    li.style.setProperty("--hue", String(hueFor(scopeLabel(site))));
    li.innerHTML = siteHtml(site);
    list.appendChild(li);
  }
  /* rebuilding must not throw you back to the top of a long list */
  list.scrollTop = scroll;
  restoreFocus(mark);
}

/* The parts that change every couple of seconds. Touching only these leaves
   whatever you are typing or have open alone. */
function renderStatus() {
  let nextIn = null;
  let healthy = 0;
  let trouble = 0;
  const now = Date.now();

  for (const li of $("sites").children) {
    const site = settings.sites.find((s) => s.id === li.dataset.site);
    if (!site) continue;
    const status = statusFor(site);
    if (status.state === "ok") healthy += 1;
    if (status.state === "warn" || status.state === "error") trouble += 1;

    const record = times[site.id];
    const running = site.enabled !== false && settings.enabled !== false && record && record.at;
    let progress = 0;
    if (running) {
      const elapsed = Math.max(0, (now - record.at) / 1000);
      const remaining = Math.max(0, Math.round(site.interval - elapsed));
      progress = Math.max(0, Math.min(1, elapsed / site.interval));
      if (nextIn === null || remaining < nextIn) nextIn = remaining;
    }

    const count = openCounts[site.id] || 0;
    li.dataset.state = status.state;
    li.querySelector('[data-role="chip"]').textContent = status.label;
    const meta = li.querySelector('[data-role="meta"]');
    meta.textContent = `${scopeLabel(site)} · ${count} tab${count === 1 ? "" : "s"} open`;
    meta.title = site.url;
    const detail = li.querySelector('[data-role="detail"]');
    detail.textContent = status.text;
    detail.title = status.text;
    li.querySelector('[data-role="meter"]').style.width = (progress * 100).toFixed(1) + "%";
  }

  const off = settings.enabled === false;
  $("stat-live").textContent = String(healthy);
  $("stat-trouble").textContent = String(trouble);
  $("stat-trouble-box").classList.toggle("is-quiet", trouble === 0);
  /* a dot on the activity icon says there is something worth reading there */
  $("activity-dot").hidden = trouble === 0 || off;
  $("stat-next").textContent = off || nextIn === null ? "–" : nextIn <= 0 ? "now" : secondsLabel(nextIn);

  if (Date.now() < flashUntil) {
    $("summary").textContent = flashText;
    $("undo").hidden = !undoAction;
    return;
  }
  undoAction = null;
  $("undo").hidden = true;
  if (!settings.sites.length) $("summary").textContent = "No sites added yet";
  else if (off) $("summary").textContent = "Switched off. Nothing is being pinged";
  else if (trouble) $("summary").textContent = `${trouble} site${trouble === 1 ? " needs" : "s need"} attention`;
  else if (healthy === settings.sites.length) $("summary").textContent = "All sessions are live";
  else $("summary").textContent = `${healthy} of ${settings.sites.length} sessions live`;
}

function renderChrome() {
  $("count").textContent = String(settings.sites.length);
  $("master").checked = settings.enabled !== false;
  $("master-label").textContent = $("master").checked ? "On" : "Off";
  document.body.classList.toggle("is-off", settings.enabled === false);
  $("empty").hidden = settings.sites.length > 0;
  $("sites").hidden = settings.sites.length === 0;
  $("ping-all").hidden = settings.sites.length === 0;
  $("auto-open").checked = settings.autoOpen !== false;
  $("silent-audio").checked = settings.silentAudio !== false;
  $("notify").checked = settings.notify !== false;
  $("tab-style").value = settings.groupTabs ? "group" : settings.pinTabs ? "pin" : "plain";
  if (document.activeElement !== $("interval")) $("interval").innerHTML = intervalOptions(settings.defaultInterval);
  $("next").textContent = (version ? "Version " + version + " · " : "") + (settings.enabled === false ? "Paused" : "Checks every 30 seconds");
}

function render() {
  const key = JSON.stringify([settings.sites, Array.from(expanded)]);
  if (key !== renderedKey) {
    renderedKey = key;
    renderSites();
  }
  renderChrome();
  renderStatus();
}

function forceRender() {
  renderedKey = "";
  render();
}

function logDetail(entry) {
  if (entry.detail) return String(entry.detail);
  if (!entry.ok) return String(entry.error || "failed");
  return `${entry.ms ? entry.ms + "ms" : ""}${entry.http ? " HTTP " + entry.http : ""} ${entry.where || ""}`.trim();
}

function renderLog(entries) {
  const log = $("log");
  if (!log) return;
  log.textContent = "";
  const cell = (text, className) => {
    const span = document.createElement("span");
    if (className) span.className = className;
    span.textContent = text;
    return span;
  };
  for (const entry of entries.slice(0, 80)) {
    if (!entry || typeof entry !== "object") continue;
    const li = document.createElement("li");
    const kind = entry.ok ? "ok" : entry.warn ? "warn" : "error";
    const detail = logDetail(entry);
    li.title = detail;
    li.append(
      cell(String(entry.host || ""), "log__host"),
      cell(kind === "warn" ? "check" : kind, "log__verdict log__" + kind),
      cell(detail, "log__detail"),
      cell(ago(entry.t), "log__when")
    );
    log.appendChild(li);
  }
  if (!log.children.length) {
    const li = document.createElement("li");
    li.className = "log__empty";
    li.textContent = "Nothing yet. The first ping lands within 30 seconds of adding a site.";
    log.appendChild(li);
  }
}

/* ----------------------------------------------------------------- counts */

async function countOpenTabs() {
  const counts = {};
  for (const site of settings.sites) {
    try {
      const tabs = await chrome.tabs.query({ url: queryPattern(site) });
      /* a tab counts for the most specific entry that covers it, and no other */
      counts[site.id] = tabs.filter((tab) => {
        const owner = bestSite(settings.sites, tab.url || "");
        return !!owner && owner.id === site.id;
      }).length;
    } catch (e) {
      counts[site.id] = 0;
    }
  }
  openCounts = counts;
}

/* ----------------------------------------------------------------- events */

function takenIds() {
  return new Set(settings.sites.map((site) => site.id));
}

/* A whole-site entry cut down to the folder its address is in, or null when its
   address is the top of the site and there is no folder to cut down to. */
function asSection(site, keepName) {
  const section = sectionUrl(site.url);
  if (!section) return null;
  const next = normaliseSite(Object.assign({}, site, { url: section, mode: "prefix" }), settings);
  if (next && !keepName) next.name = scopeLabel(next);
  return next;
}

/* Builds a site and puts it on the list in memory. Returns the site, or a
   string saying why not.

   With sections on, a second address on a host that is already listed becomes
   its own section (/students/jadu beside /corporate/jadu), each with its own
   tab and status, and a whole-site entry that was really one section is
   narrowed to match. Without it, the entry is taken exactly as given. */
function stage(raw, options) {
  if (settings.sites.length >= MAX_SITES) return `The list is full (${MAX_SITES} sites)`;
  let site = normaliseSite(Object.assign({ interval: settings.defaultInterval, added: Date.now() }, raw), settings);
  if (!site) return "That does not look like a web address";

  const named = !!String((raw && raw.name) || "").trim();
  const narrowed = new Map();
  if (options && options.sections && settings.sites.some((s) => s.origin === site.origin)) {
    site = asSection(site, named) || site;
    for (const other of settings.sites) {
      if (other.origin !== site.origin || other.mode !== "origin") continue;
      const cut = asSection(other, other.name !== hostOf(other.url));
      if (cut) narrowed.set(other.id, cut);
    }
  }

  const after = settings.sites.map((s) => narrowed.get(s.id) || s);
  if (after.some((s) => scopeKey(s) === scopeKey(site))) return `${scopeLabel(site)} is already on the list`;
  site.id = uniqueId(site.id, takenIds());
  settings.sites = after;
  settings.sites.push(site);
  site.note = narrowed.size ? Array.from(narrowed.values()).map((s) => scopeLabel(s)).join(", ") : "";
  return site;
}

async function addSiteFrom(value, name) {
  const text = String(value || "").trim();
  if (!text) {
    flash("Type an address first, for example intranet.leeds.ac.uk");
    $("url").focus();
    return;
  }
  const outcome = stage({ url: text, name: name }, { sections: true });
  if (typeof outcome === "string") {
    flash(outcome);
    return;
  }
  const note = outcome.note;
  delete outcome.note;
  await writeLocal();
  $("url").value = "";
  flash(note ? `Added ${outcome.name} as its own section, alongside ${note}` : `Added ${outcome.name}`);
  await refresh();
  send({ type: "ktap-now" });
}

async function removeSite(id) {
  const index = settings.sites.findIndex((site) => site.id === id);
  if (index < 0) return;
  const [removed] = settings.sites.splice(index, 1);
  expanded.delete(id);
  await writeLocal();
  flash(`Removed ${removed.name}`, async () => {
    if (settings.sites.some((site) => site.id === removed.id || scopeKey(site) === scopeKey(removed))) return;
    settings.sites.splice(Math.min(index, settings.sites.length), 0, removed);
    await writeLocal();
    flash(`Restored ${removed.name}`);
    await refresh();
    send({ type: "ktap-now" });
  });
  await refresh();
}

/* Every per-site control lands here. The record goes back through
   normaliseSite, so a bad value is corrected or refused in one place. */
async function setField(id, field, value) {
  const index = settings.sites.findIndex((s) => s.id === id);
  if (index < 0) return;
  const next = normaliseSite(Object.assign({}, settings.sites[index], { [field]: value }), settings);
  if (!next) {
    flash("That does not look like a web address, so it was not changed");
    forceRender();
    return;
  }
  if ((field === "url" || field === "mode") && settings.sites.some((s, i) => i !== index && scopeKey(s) === scopeKey(next))) {
    flash(`${scopeLabel(next)} is already on the list, so it was not changed`);
    forceRender();
    return;
  }
  if (field === "pingUrl" && String(value).trim() && !next.pingUrl) flash("That ping URL could not be read, so it was cleared");
  settings.sites[index] = next;
  await writeLocal();
  renderedKey = "";
  await refresh();
  if (field === "enabled" || field === "url" || field === "mode") send({ type: "ktap-now" });
}

async function setGlobal(patch) {
  Object.assign(settings, patch);
  await writeLocal();
  render();
}

function describePing(result) {
  if (!result) return "The extension did not answer. Reload it at chrome://extensions";
  if (result.verdict === "warn") return `Answered, but you may be signed out: ${result.reason}`;
  if (!result.ok) return `Ping failed: ${result.error || result.status || "no answer"}`;
  return `Ping ok${result.status ? " (HTTP " + result.status + ")" : ""} from the ${result.where || "tab"}`;
}

async function importList(file) {
  if (file.size > MAX_IMPORT_BYTES) throw new Error("file too large");
  const incoming = JSON.parse(await file.text());
  const list = Array.isArray(incoming) ? incoming : incoming && Array.isArray(incoming.sites) ? incoming.sites : null;
  if (!list) throw new Error("no site list in the file");
  let added = 0;
  for (const raw of list) {
    if (!raw || (typeof raw !== "object" && typeof raw !== "string")) continue;
    const entry = typeof raw === "string" ? { url: raw } : raw;
    const outcome = stage(entry);
    if (typeof outcome === "string") continue;
    delete outcome.note;
    added += 1;
  }
  if (added) await writeLocal();
  return { added: added, skipped: list.length - added };
}

function bind() {
  /* top-bar icons and the back arrows. Pressing the icon of the page you are
     already on takes you back, so it works as a toggle too. */
  document.addEventListener("click", (event) => {
    const button = event.target.closest("button[data-view]");
    if (!button) return;
    const from = view;
    const target = button.dataset.view === view ? "main" : button.dataset.view;
    showView(target);
    /* keep the keyboard where the eye is: on the back arrow of the page that
       opened, or back on the icon you came in by */
    const next = view === "main" ? $("nav-" + from) : $("view-" + view).querySelector('button[data-view="main"]');
    if (next) next.focus({ preventScroll: true });
  });

  $("add").addEventListener("click", () => addSiteFrom($("url").value));
  $("url").addEventListener("keydown", (event) => {
    if (event.key === "Enter") addSiteFrom($("url").value);
  });

  $("undo").addEventListener("click", async () => {
    const action = undoAction;
    undoAction = null;
    $("undo").hidden = true;
    if (action) await action();
  });

  $("add-current").addEventListener("click", async () => {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const tab = tabs[0];
    if (!tab || !/^https?:\/\//i.test(tab.url || "")) {
      flash("This tab is not a web page, so there is nothing to keep alive");
      return;
    }
    await addSiteFrom(tab.url, tab.title);
  });

  $("add-all").addEventListener("click", async () => {
    const tabs = await chrome.tabs.query({ currentWindow: true });
    let added = 0;
    for (const tab of tabs) {
      if (!/^https?:\/\//i.test(tab.url || "")) continue;
      /* one entry per host here: sweeping up every folder you have open as its
         own section is not what "all tabs" should mean */
      const origin = new URL(tab.url).origin;
      if (settings.sites.some((site) => site.origin === origin)) continue;
      const outcome = stage({ url: tab.url, name: tab.title });
      if (typeof outcome === "string") continue;
      delete outcome.note;
      added += 1;
    }
    if (added) await writeLocal();
    flash(added ? `Added ${added} site${added === 1 ? "" : "s"} from this window` : "Nothing new to add from this window");
    await refresh();
    if (added) send({ type: "ktap-now" });
  });

  $("ping-all").addEventListener("click", async () => {
    const targets = settings.sites.filter((site) => site.enabled !== false);
    if (!targets.length) {
      flash("Every site is paused, so there is nothing to ping");
      return;
    }
    $("ping-all").disabled = true;
    flash(`Pinging ${targets.length} site${targets.length === 1 ? "" : "s"}…`);
    const results = await Promise.all(targets.map((site) => send({ type: "ktap-ping-site", siteId: site.id })));
    const good = results.filter((r) => r && r.ok && r.verdict !== "warn").length;
    $("ping-all").disabled = false;
    await refresh();
    flash(`${good} of ${targets.length} answered with a live session`);
  });

  $("master").addEventListener("change", async (event) => {
    await setGlobal({ enabled: event.target.checked });
    send({ type: "ktap-now" });
  });

  $("auto-open").addEventListener("change", (event) => setGlobal({ autoOpen: event.target.checked }));
  $("silent-audio").addEventListener("change", (event) => setGlobal({ silentAudio: event.target.checked }));
  $("notify").addEventListener("change", (event) => setGlobal({ notify: event.target.checked }));
  $("tab-style").addEventListener("change", (event) =>
    setGlobal({ groupTabs: event.target.value === "group", pinTabs: event.target.value === "pin" })
  );
  $("interval").addEventListener("change", (event) => {
    const seconds = Number(event.target.value);
    if (Number.isFinite(seconds) && seconds > 0) setGlobal({ defaultInterval: seconds });
  });

  $("sites").addEventListener("click", async (event) => {
    const button = event.target.closest("button[data-act]");
    if (!button || button.disabled) return;
    const id = button.dataset.id;
    const action = button.dataset.act;
    if (action === "remove") await removeSite(id);
    if (action === "options") {
      if (expanded.has(id)) expanded.delete(id);
      else expanded.add(id);
      render();
    }
    if (action === "ping") {
      button.disabled = true;
      const result = await send({ type: "ktap-ping-site", siteId: id });
      button.disabled = false;
      await refresh();
      flash(describePing(result));
    }
    if (action === "open") {
      const result = await send({ type: "ktap-focus-site", siteId: id });
      if (!result || !result.ok) flash("Could not switch to that tab. Reload the extension at chrome://extensions");
    }
  });

  $("sites").addEventListener("change", async (event) => {
    const field = event.target.closest("[data-field]");
    if (!field) return;
    const name = field.dataset.field;
    let value = field.type === "checkbox" ? field.checked : field.value;
    if (name === "interval" || name === "reload") value = Number(value);
    await setField(field.dataset.id, name, value);
  });

  /* Enter in an options box commits it, the same as clicking away */
  $("sites").addEventListener("keydown", (event) => {
    if (event.key === "Enter" && event.target.matches('input[type="text"]')) event.target.blur();
  });

  $("clear-log").addEventListener("click", async () => {
    await chrome.storage.session.set({ ktapLog: [] });
    renderLog([]);
  });

  $("export").addEventListener("click", () => {
    const blob = new Blob([JSON.stringify(settings, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "keep-tabs-alive-list.json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    flash(`Exported ${settings.sites.length} site${settings.sites.length === 1 ? "" : "s"}`);
  });

  $("import").addEventListener("click", () => $("import-file").click());
  $("import-file").addEventListener("change", async (event) => {
    const file = event.target.files && event.target.files[0];
    if (!file) return;
    try {
      const outcome = await importList(file);
      await refresh();
      flash(
        `Imported ${outcome.added} site${outcome.added === 1 ? "" : "s"}` +
          (outcome.skipped ? `, skipped ${outcome.skipped} already here or unreadable` : "")
      );
      if (outcome.added) send({ type: "ktap-now" });
    } catch (error) {
      await refresh();
      flash("That file could not be read as a Keep Tabs Alive list");
    }
    event.target.value = "";
  });

  $("manage").addEventListener("click", (event) => {
    event.preventDefault();
    chrome.tabs.create({ url: "chrome://extensions/?id=" + chrome.runtime.id });
  });
}

/* ------------------------------------------------------------------- boot */

/* Refreshes never overlap: a slow one is followed by exactly one more. */
let refreshing = null;
let refreshAgain = false;
function refresh() {
  if (refreshing) {
    refreshAgain = true;
    return refreshing;
  }
  refreshing = (async () => {
    try {
      do {
        refreshAgain = false;
        await readLocal();
        await countOpenTabs();
        await readSession();
        render();
      } while (refreshAgain);
    } catch (e) {
      /* the extension is being reloaded; the next refresh will sort it out */
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

const hasChrome = typeof chrome !== "undefined" && chrome.storage && chrome.runtime;

/* Opened as a full page (first install, or a pinned tab) rather than a popup */
if (window.innerWidth > 520) document.documentElement.classList.add("page");

if (hasChrome) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if ((area === "session" && (changes.ktapTimes || changes.ktapLog)) || (area === "local" && changes.ktap)) refresh();
  });

  try {
    version = String(chrome.runtime.getManifest().version || "");
  } catch (e) {
    /* ignore */
  }

  bind();
  showView("main");
  refresh();
  setInterval(refresh, REFRESH_MS);
} else {
  /* opened outside Chrome (from the file system, say). Say so, rather than throw */
  $("summary").textContent = "Open this from the extension icon in Chrome";
  $("empty").hidden = false;
  $("add").disabled = true;
}
