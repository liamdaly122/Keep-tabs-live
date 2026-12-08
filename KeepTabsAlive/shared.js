/* Keep Tabs Alive - shared helpers.
   Used by the background service worker and the popup. Everything in here is
   pure: no chrome.* calls, so it can be tested in any browser (dev/tests.html). */

export const DEFAULTS = {
  version: 2,
  enabled: true,
  defaultInterval: 120,
  minInterval: 30,
  maxInterval: 86400,
  autoOpen: true,
  /* a pinned tab cannot sit in a group, so grouping wins when both are set */
  groupTabs: true,
  pinTabs: false,
  groupName: "Keep Alive",
  silentAudio: true,
  notify: true,
  sites: []
};

export const METHODS = ["GET", "HEAD", "POST"];
export const MODES = ["origin", "prefix", "exact"];
export const MAX_SITES = 200;

export function safeUrl(value) {
  try {
    return new URL(value);
  } catch (e) {
    return null;
  }
}

function isWeb(u) {
  return !!u && (u.protocol === "http:" || u.protocol === "https:");
}

export function originOf(url) {
  const u = safeUrl(url);
  return u ? u.origin : "";
}

export function hostOf(url) {
  const u = safeUrl(url);
  return u ? u.hostname.replace(/^www\./, "") : String(url || "");
}

export function escapeHtml(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/* Seconds, held between the hard floor and ceiling whatever is stored or typed.
   The floor is the heartbeat length: nothing can run more often than that. */
export function clampInterval(seconds, min) {
  const floor = Math.max(DEFAULTS.minInterval, Math.round(Number(min) || 0));
  const n = Math.round(Number(seconds) || 0);
  if (!Number.isFinite(n) || n <= 0) return Math.max(floor, DEFAULTS.defaultInterval);
  return Math.max(floor, Math.min(DEFAULTS.maxInterval, n));
}

/* A short id that is the same every time for the same address, so a list that
   was written by hand without ids still keeps its status between reads. */
function stableId(text) {
  let hash = 5381;
  for (let i = 0; i < text.length; i += 1) hash = ((hash << 5) + hash + text.charCodeAt(i)) >>> 0;
  return "s" + hash.toString(36);
}

/* A ping URL may be typed as "/heartbeat", "host/path" or a full address. */
function normalisePingUrl(value, origin) {
  let text = String(value || "").trim();
  if (!text || /\s/.test(text)) return "";
  if (text.startsWith("/") && !text.startsWith("//")) text = origin + text;
  else if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = "https://" + text.replace(/^\/+/, "");
  const u = safeUrl(text);
  if (!isWeb(u) || !u.hostname) return "";
  u.username = "";
  u.password = "";
  return u.href;
}

/* Turns whatever the user typed (a string or an object) into a site record, or
   null when it is not a web address. */
export function normaliseSite(raw, defaults) {
  const base = defaults || {};
  const src = typeof raw === "string" ? { url: raw } : raw && typeof raw === "object" ? raw : {};
  let text = String(src.url || "").trim();
  /* an address has no spaces in it; "my bank" is a search, not a site */
  if (!text || /\s/.test(text)) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = "https://" + text;
  const u = safeUrl(text);
  if (!isWeb(u) || !u.hostname) return null;
  /* never keep a password that was pasted in as part of an address */
  u.username = "";
  u.password = "";

  const bool = (value, fallback) => (value === undefined || value === null ? fallback : !!value);
  const id = String(src.id || "").replace(/[^\w-]/g, "").slice(0, 40) || stableId(u.href);
  const name = String(src.name || "").trim().slice(0, 120) || u.hostname.replace(/^www\./, "");
  const method = String(src.pingMethod || "GET").toUpperCase();
  let reload = Math.round(Number(src.reload) || 0);
  reload = Number.isFinite(reload) && reload > 0 ? Math.max(5, Math.min(1440, reload)) : 0;

  return {
    id: id,
    url: u.href,
    origin: u.origin,
    name: name,
    mode: MODES.includes(src.mode) ? src.mode : "origin",
    interval: clampInterval(src.interval || base.defaultInterval),
    pingUrl: normalisePingUrl(src.pingUrl, u.origin),
    pingMethod: METHODS.includes(method) ? method : "GET",
    visibility: bool(src.visibility, true),
    simulate: bool(src.simulate, true),
    scroll: bool(src.scroll, false),
    /* minutes between reloads of the kept tab, 0 for never */
    reload: reload,
    keepOpen: bool(src.keepOpen, true),
    enabled: bool(src.enabled, true),
    /* set by whoever adds the site. Never invented here: the same input must
       always give the same record, or the popup would redraw on every read */
    added: Number(src.added) > 0 ? Number(src.added) : 0
  };
}

/* Gives a site an id nobody else in the list has. */
export function uniqueId(id, taken) {
  let candidate = id;
  let n = 2;
  while (taken.has(candidate)) {
    candidate = id + "-" + n;
    n += 1;
  }
  return candidate;
}

/* Whatever is in storage (older version, hand-edited, half-written), this turns
   it into a complete settings object with every value the right type and in
   range. The worker and the popup both read through it. */
export function normaliseSettings(stored) {
  const src = stored && typeof stored === "object" && !Array.isArray(stored) ? stored : {};
  const bool = (value, fallback) => (typeof value === "boolean" ? value : fallback);
  const settings = {
    version: DEFAULTS.version,
    enabled: bool(src.enabled, DEFAULTS.enabled),
    defaultInterval: clampInterval(src.defaultInterval),
    minInterval: DEFAULTS.minInterval,
    maxInterval: DEFAULTS.maxInterval,
    autoOpen: bool(src.autoOpen, DEFAULTS.autoOpen),
    groupTabs: bool(src.groupTabs, DEFAULTS.groupTabs),
    pinTabs: bool(src.pinTabs, DEFAULTS.pinTabs),
    groupName: String(src.groupName || "").trim().slice(0, 40) || DEFAULTS.groupName,
    silentAudio: bool(src.silentAudio, DEFAULTS.silentAudio),
    notify: bool(src.notify, DEFAULTS.notify),
    sites: []
  };
  const taken = new Set();
  for (const raw of Array.isArray(src.sites) ? src.sites : []) {
    if (settings.sites.length >= MAX_SITES) break;
    const site = normaliseSite(raw, settings);
    if (!site) continue;
    site.id = uniqueId(site.id, taken);
    taken.add(site.id);
    settings.sites.push(site);
  }
  return settings;
}

/* A chrome.tabs.query url pattern. We query by host and then filter in code, so
   this only needs to be a valid match pattern. Match patterns carry no port. */
export function queryPattern(site) {
  const u = safeUrl(site && site.url);
  if (!isWeb(u)) return "*://*/*";
  return u.protocol + "//" + u.hostname + "/*";
}

function withoutHash(u) {
  return u.origin + u.pathname + u.search;
}

/* Does this url belong to the site? */
export function siteMatchesUrl(site, url) {
  const u = safeUrl(url);
  const base = safeUrl(site && site.url);
  if (!u || !base) return false;
  if (u.origin !== base.origin) return false;
  /* "#section" is the same page as far as a session goes */
  if (site.mode === "exact") return withoutHash(u) === withoutHash(base);
  if (site.mode === "prefix") {
    const prefix = base.pathname.replace(/\/+$/, "");
    return prefix === "" || u.pathname === prefix || u.pathname.startsWith(prefix + "/");
  }
  return true;
}

/* ---- several sites on one host ------------------------------------------
   Two apps can live on one host, each with its own session, for example
   /corporate/jadu and /students/jadu. Each is listed as its own section. A tab
   belongs to the most specific entry that matches it, so a whole-site entry on
   the same host only gets what the sections do not claim. */

function prefixOf(site) {
  const base = safeUrl(site && site.url);
  return base ? base.pathname.replace(/\/+$/, "") : "";
}

/* What a site covers, as a string. Two entries with the same key are duplicates. */
export function scopeKey(site) {
  const base = safeUrl(site && site.url);
  if (!base) return "";
  if (site.mode === "exact") return base.origin + "|exact|" + base.pathname + base.search;
  if (site.mode === "prefix" && prefixOf(site)) return base.origin + "|under|" + prefixOf(site);
  return base.origin + "|all";
}

function specificity(site) {
  if (site.mode === "exact") return 1e6;
  if (site.mode === "prefix") return 1 + prefixOf(site).length;
  return 0;
}

/* The one site a url belongs to, or null. */
export function bestSite(sites, url) {
  let best = null;
  for (const site of Array.isArray(sites) ? sites : []) {
    if (!siteMatchesUrl(site, url)) continue;
    if (!best || specificity(site) > specificity(best)) best = site;
  }
  return best;
}

/* The folder an address sits in: /students/jadu/index.php -> /students/jadu/ .
   Returns "" for the top of a site, which has no section to speak of. */
export function sectionUrl(url) {
  const u = safeUrl(url);
  if (!u) return "";
  const parts = u.pathname.split("/").filter(Boolean);
  /* a last part with a dot in it is a file, not a folder */
  if (parts.length && /\.[a-z0-9]{1,8}$/i.test(parts[parts.length - 1])) parts.pop();
  if (!parts.length) return "";
  return u.origin + "/" + parts.join("/") + "/";
}

/* "host" for a whole site, "host/section" for part of one. */
export function scopeLabel(site) {
  const base = safeUrl(site && site.url);
  if (!base) return "";
  const host = base.hostname.replace(/^www\./, "");
  if (site.mode === "exact") return host + base.pathname.replace(/\/+$/, "");
  if (site.mode === "prefix") return host + prefixOf(site);
  return host;
}

const LOGIN_HINT =/(^|[\/._-])(login|log-in|logon|signin|sign-in|sso|saml2?|adfs|oauth2?|authorize|authenticate|cas)([\/._-]|$)/i;

export function looksLikeSignIn(pathname) {
  return LOGIN_HINT.test(String(pathname || ""));
}

/* A ping can "succeed" and still mean you have been signed out: the site answers
   200 with its sign-in page, or bounces you to an identity provider. Returns a
   short reason when the result looks like that, otherwise "". */
export function signedOutReason(site, result) {
  if (!result || !site) return "";
  if (result.status === 401 || result.status === 403) return "the site answered HTTP " + result.status;

  const asked = safeUrl(site.pingUrl || site.url);
  const askedLogin = asked ? looksLikeSignIn(asked.pathname) : false;

  if (result.redirected && result.finalUrl && asked) {
    const target = safeUrl(result.finalUrl);
    if (target && target.origin !== asked.origin) return "redirected to " + target.hostname;
    if (target && !askedLogin && looksLikeSignIn(target.pathname)) return "redirected to a sign-in page";
  }

  if (result.pageUrl && !askedLogin) {
    const page = safeUrl(result.pageUrl);
    const home = safeUrl(site.url);
    if (page && home && !looksLikeSignIn(home.pathname) && looksLikeSignIn(page.pathname)) {
      return "the tab is on a sign-in page";
    }
  }
  return "";
}

/* The tab we opened for a site is still there but no longer matches it. Says why
   that is worth flagging, or "" when it is not (it moved within the site, or it
   is on a blank or browser page). */
export function strayReason(site, tabUrl) {
  const tab = safeUrl(tabUrl);
  const home = safeUrl(site && site.url);
  if (!isWeb(tab) || !home) return "";
  if (tab.origin !== home.origin) return "its tab is now on " + tab.hostname;
  if (!looksLikeSignIn(home.pathname) && looksLikeSignIn(tab.pathname)) return "its tab is on a sign-in page";
  return "";
}

/* Human friendly "12s ago". */
export function ago(timestamp) {
  if (!timestamp) return "never";
  const seconds = Math.round((Date.now() - timestamp) / 1000);
  if (seconds < 5) return "just now";
  if (seconds < 60) return seconds + "s ago";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return minutes + "m ago";
  const hours = Math.round(minutes / 60);
  if (hours < 24) return hours + "h ago";
  return Math.round(hours / 24) + "d ago";
}

export function secondsLabel(seconds) {
  const n = Math.max(0, Math.round(Number(seconds) || 0));
  if (n < 60) return n + "s";
  if (n % 3600 === 0) return n / 3600 + "h";
  if (n > 3600) {
    const minutes = Math.round(n / 60);
    return Math.floor(minutes / 60) + "h" + (minutes % 60 ? " " + (minutes % 60) + "m" : "");
  }
  if (n % 60 === 0) return n / 60 + "m";
  return Math.floor(n / 60) + "m " + (n % 60) + "s";
}
