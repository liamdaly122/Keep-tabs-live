/* Keep Tabs Alive - test suite. Runs in a browser: start dev\Serve-Preview.cmd and
   open http://localhost:8765/dev/tests.html

   Four groups:
   - shared   the pure helpers
   - worker   background.js, run for real against dev/chrome-mock.js
   - page     keeper.js and patch-main.js, run for real inside an iframe
   - panel    popup.js, driven through its DOM inside the preview
*/

import { createChrome } from "./chrome-mock.js";
import * as shared from "../KeepTabsAlive/shared.js";

const tests = [];
const test = (group, name, fn) => tests.push({ group, name, fn });

function fail(message) {
  throw new Error(message);
}
function ok(value, message) {
  if (!value) fail(message || "expected a truthy value, got " + JSON.stringify(value));
}
function eq(actual, expected, message) {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) fail((message ? message + ": " : "") + "expected " + b + ", got " + a);
}

const realFetch = window.fetch.bind(window);
const realSetTimeout = window.setTimeout.bind(window);
const sleep = (ms) => new Promise((resolve) => realSetTimeout(resolve, ms));
async function until(check, ms, what) {
  const end = Date.now() + (ms || 4000);
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > end) fail("timed out waiting for " + (what || "a condition"));
    await sleep(25);
  }
}
let seq = 0;

/* ================================================================== shared */

const { normaliseSite, normaliseSettings, siteMatchesUrl, signedOutReason, strayReason } = shared;

test("shared", "a bare host becomes an https site with sensible defaults", () => {
  const site = normaliseSite("intranet.leeds.ac.uk");
  eq(site.url, "https://intranet.leeds.ac.uk/");
  eq(site.origin, "https://intranet.leeds.ac.uk");
  eq(site.name, "intranet.leeds.ac.uk");
  eq([site.mode, site.interval, site.pingMethod, site.enabled, site.keepOpen, site.reload], ["origin", 120, "GET", true, true, 0]);
});

test("shared", "things that are not web addresses are refused", () => {
  for (const bad of ["", "   ", "not a url", "javascript:alert(1)", "ftp://files.example.com", "file:///C:/x", "chrome://extensions", "data:text/html,x", "https://", null, undefined, 42, {}, []]) {
    eq(normaliseSite(bad), null, "input " + JSON.stringify(bad));
  }
});

test("shared", "a password in an address is never kept", () => {
  const site = normaliseSite({ url: "https://lee:hunter2@app.example.com/x", pingUrl: "https://lee:hunter2@app.example.com/ping" });
  ok(!site.url.includes("hunter2") && !site.url.includes("lee"), site.url);
  ok(!site.pingUrl.includes("hunter2"), site.pingUrl);
});

test("shared", "intervals are held between 30 seconds and 24 hours", () => {
  eq(normaliseSite({ url: "a.com", interval: 1 }).interval, 30);
  eq(normaliseSite({ url: "a.com", interval: 9e9 }).interval, 86400);
  eq(normaliseSite({ url: "a.com", interval: "abc" }).interval, 120);
  eq(normaliseSite({ url: "a.com", interval: -5 }).interval, 120, "nonsense falls back to the default");
  eq(normaliseSite({ url: "a.com", interval: 45.4 }).interval, 45);
  eq(normaliseSite({ url: "a.com", interval: Infinity }).interval, 120);
  eq(shared.clampInterval(10, 1), 30, "a stored minimum below the floor is ignored");
});

test("shared", "ping URL, method and reload are cleaned", () => {
  const site = normaliseSite({ url: "https://app.example.com/a", pingUrl: "/heartbeat", pingMethod: "delete", reload: 2 });
  eq(site.pingUrl, "https://app.example.com/heartbeat");
  eq(site.pingMethod, "GET");
  eq(site.reload, 5);
  eq(normaliseSite({ url: "a.com", pingUrl: "javascript:alert(1)" }).pingUrl, "");
  eq(normaliseSite({ url: "a.com", pingUrl: "has space" }).pingUrl, "");
  eq(normaliseSite({ url: "a.com", pingUrl: "//evil.example/x" }).pingUrl, "https://evil.example/x");
  eq(normaliseSite({ url: "a.com", reload: 99999 }).reload, 1440);
  eq(normaliseSite({ url: "a.com", reload: -3 }).reload, 0);
  eq(normaliseSite({ url: "a.com", pingMethod: "post" }).pingMethod, "POST");
});

test("shared", "ids are stable for the same address and safe to put in HTML", () => {
  eq(normaliseSite("a.com/x").id, normaliseSite("a.com/x").id);
  ok(normaliseSite("a.com/x").id !== normaliseSite("a.com/y").id);
  eq(normaliseSite({ url: "a.com", id: '"><img src=x>' }).id, "imgsrcx");
  ok(normaliseSite({ url: "a.com", id: "x".repeat(500) }).id.length <= 40);
});

test("shared", "settings survive anything that might be in storage", () => {
  for (const junk of [null, undefined, "garbage", 7, [], { sites: "no" }, { sites: [null, 5, "x y", { url: "" }, []] }]) {
    const s = normaliseSettings(junk);
    eq(s.sites, [], JSON.stringify(junk));
    eq([s.enabled, s.autoOpen, s.minInterval, s.maxInterval, s.defaultInterval], [true, true, 30, 86400, 120]);
  }
  const s = normaliseSettings({ enabled: "yes", minInterval: 1, defaultInterval: 2, groupName: "   ", sites: [{ url: "a.com", interval: 3 }] });
  eq([s.enabled, s.minInterval, s.defaultInterval, s.groupName, s.sites[0].interval], [true, 30, 30, "Keep Alive", 30]);
});

test("shared", "duplicate ids are separated and the list is capped", () => {
  const s = normaliseSettings({ sites: [{ id: "x", url: "a.com" }, { id: "x", url: "b.com" }, { id: "x", url: "c.com" }] });
  eq(s.sites.map((site) => site.id), ["x", "x-2", "x-3"]);
  const many = Array.from({ length: 500 }, (_, i) => ({ url: "site" + i + ".example.com" }));
  eq(normaliseSettings({ sites: many }).sites.length, shared.MAX_SITES);
});

test("shared", "matching: whole site, section, exact page", () => {
  const origin = normaliseSite("https://app.example.com/dash");
  ok(siteMatchesUrl(origin, "https://app.example.com/anything?x=1"));
  ok(!siteMatchesUrl(origin, "http://app.example.com/"), "different scheme");
  ok(!siteMatchesUrl(origin, "https://app.example.com.evil.net/"), "lookalike host");
  ok(!siteMatchesUrl(origin, "https://other.example.com/"));
  ok(!siteMatchesUrl(origin, "not a url"));
  ok(!siteMatchesUrl(null, "https://app.example.com/"));

  const prefix = normaliseSite({ url: "https://app.example.com/courses/", mode: "prefix" });
  ok(siteMatchesUrl(prefix, "https://app.example.com/courses"));
  ok(siteMatchesUrl(prefix, "https://app.example.com/courses/maths"));
  ok(!siteMatchesUrl(prefix, "https://app.example.com/coursesX"));
  ok(!siteMatchesUrl(prefix, "https://app.example.com/"));

  const exact = normaliseSite({ url: "https://app.example.com/a?b=1", mode: "exact" });
  ok(siteMatchesUrl(exact, "https://app.example.com/a?b=1"));
  ok(siteMatchesUrl(exact, "https://app.example.com/a?b=1#section"), "a #fragment is the same page");
  ok(!siteMatchesUrl(exact, "https://app.example.com/a?b=2"));
  ok(!siteMatchesUrl(exact, "https://app.example.com/a/more?b=1"));
});

test("shared", "ports: the tab pattern drops them, the match keeps them", () => {
  const site = normaliseSite("http://localhost:3000/app");
  eq(shared.queryPattern(site), "http://localhost/*");
  ok(siteMatchesUrl(site, "http://localhost:3000/x"));
  ok(!siteMatchesUrl(site, "http://localhost:4000/x"));
  eq(shared.queryPattern(null), "*://*/*");
});

test("shared", "sections on one host: each tab belongs to exactly one entry", () => {
  const corp = normaliseSite({ id: "c", url: "https://cms.example.com/corporate/jadu/", mode: "prefix" });
  const stud = normaliseSite({ id: "s", url: "https://cms.example.com/students/jadu/", mode: "prefix" });
  const whole = normaliseSite({ id: "w", url: "https://cms.example.com/" });
  const page = normaliseSite({ id: "p", url: "https://cms.example.com/students/jadu/index.php", mode: "exact" });
  const owner = (sites, url) => (shared.bestSite(sites, url) || {}).id;
  eq(owner([corp, stud], "https://cms.example.com/corporate/jadu/"), "c");
  eq(owner([corp, stud], "https://cms.example.com/students/jadu/index.php"), "s");
  eq(owner([corp, stud], "https://cms.example.com/students/jadu/login.php?x=1"), "s");
  eq(owner([corp, stud], "https://cms.example.com/other/"), undefined, "nobody claims the rest");
  eq(owner([whole, corp, stud], "https://cms.example.com/other/"), "w", "unless a whole-site entry is there");
  eq(owner([whole, corp, stud], "https://cms.example.com/corporate/jadu/x"), "c", "the section beats the whole site");
  eq(owner([stud, whole, page, corp], "https://cms.example.com/students/jadu/index.php#top"), "p", "the exact page beats the section");
  eq(owner([corp, stud], "https://cms2.example.com/corporate/jadu/"), undefined);
  eq(owner(null, "https://x.example/"), undefined);
  const deep = normaliseSite({ id: "d", url: "https://cms.example.com/students/jadu/admin", mode: "prefix" });
  eq(owner([stud, deep], "https://cms.example.com/students/jadu/admin/users"), "d", "the longer section wins");
});

test("shared", "section address, scope key and label", () => {
  eq(shared.sectionUrl("https://cms.example.com/corporate/jadu/"), "https://cms.example.com/corporate/jadu/");
  eq(shared.sectionUrl("https://cms.example.com/students/jadu/index.php"), "https://cms.example.com/students/jadu/");
  eq(shared.sectionUrl("https://cms.example.com/students/jadu/index.php?a=1#x"), "https://cms.example.com/students/jadu/");
  eq(shared.sectionUrl("https://a.example/courses/maths"), "https://a.example/courses/maths/");
  eq(shared.sectionUrl("https://a.example/"), "");
  eq(shared.sectionUrl("https://a.example/index.html"), "");
  eq(shared.sectionUrl("nonsense"), "");
  const a = normaliseSite({ url: "https://a.example/x/", mode: "prefix" });
  const b = normaliseSite({ url: "https://a.example/x", mode: "prefix" });
  const c = normaliseSite({ url: "https://a.example/y/", mode: "prefix" });
  const all = normaliseSite("https://a.example/x/");
  const rootPrefix = normaliseSite({ url: "https://a.example/", mode: "prefix" });
  eq(shared.scopeKey(a), shared.scopeKey(b), "a trailing slash makes no difference");
  ok(shared.scopeKey(a) !== shared.scopeKey(c));
  ok(shared.scopeKey(a) !== shared.scopeKey(all));
  eq(shared.scopeKey(rootPrefix), shared.scopeKey(all), "a section at the top of a site is the whole site");
  eq([shared.scopeLabel(a), shared.scopeLabel(all), shared.scopeLabel(null)], ["a.example/x", "a.example", ""]);
});

test("shared", "signed-out detection", () => {
  const site = normaliseSite("https://app.example.com/home");
  eq(signedOutReason(site, { ok: true, status: 200 }), "");
  eq(signedOutReason(site, { ok: true, status: 204 }), "");
  eq(signedOutReason(site, { ok: true, status: 404 }), "");
  eq(signedOutReason(site, { ok: true, status: 0, opaque: true }), "");
  eq(signedOutReason(site, { ok: true, status: 401 }), "the site answered HTTP 401");
  eq(signedOutReason(site, { ok: true, status: 403 }), "the site answered HTTP 403");
  eq(signedOutReason(site, { ok: true, status: 200, redirected: true, finalUrl: "https://login.microsoftonline.com/x" }), "redirected to login.microsoftonline.com");
  eq(signedOutReason(site, { ok: true, status: 200, redirected: true, finalUrl: "https://app.example.com/login?next=/home" }), "redirected to a sign-in page");
  eq(signedOutReason(site, { ok: true, status: 200, redirected: true, finalUrl: "https://app.example.com/home/" }), "", "an ordinary redirect is fine");
  eq(signedOutReason(site, { ok: true, status: 200, redirected: true, finalUrl: "https://app.example.com/catalogue" }), "", "'catalogue' contains 'cas' but is not a sign-in page");
  eq(signedOutReason(site, { ok: true, status: 200, pageUrl: "https://app.example.com/sso/start" }), "the tab is on a sign-in page");
  eq(signedOutReason(site, null), "");
  eq(signedOutReason(null, { status: 401 }), "");
  const loginSite = normaliseSite("https://app.example.com/login");
  eq(signedOutReason(loginSite, { ok: true, status: 200, pageUrl: "https://app.example.com/login" }), "", "a site that IS a login page is not flagged for it");
});

test("shared", "stray tab detection", () => {
  const site = normaliseSite("https://app.example.com/home");
  eq(strayReason(site, "https://idp.example.org/saml"), "its tab is now on idp.example.org");
  eq(strayReason(site, "https://app.example.com/signin"), "its tab is on a sign-in page");
  eq(strayReason(site, "https://app.example.com/other"), "");
  eq(strayReason(site, "chrome://newtab/"), "");
  eq(strayReason(site, "about:blank"), "");
  eq(strayReason(site, ""), "");
});

test("shared", "labels and escaping", () => {
  eq([0, 30, 90, 120, 3600, 5400, 21600, 86400, 3661].map(shared.secondsLabel), ["0s", "30s", "1m 30s", "2m", "1h", "1h 30m", "6h", "24h", "1h 1m"]);
  eq(shared.escapeHtml(`<a href="x" onclick='y'>&</a>`), "&lt;a href=&quot;x&quot; onclick=&#39;y&#39;&gt;&amp;&lt;/a&gt;");
  eq(shared.escapeHtml(null), "");
  eq(shared.ago(0), "never");
  eq(shared.ago(Date.now() + 60000), "just now", "a time in the future does not go negative");
  eq(shared.hostOf("https://www.example.com/x"), "example.com");
});

/* ================================================================== worker */

const APP = "https://app.example.com/";
const siteA = (extra) => Object.assign({ id: "a", url: APP, name: "App", interval: 120 }, extra);
const stored = (sites, extra) => ({
  ktap: Object.assign({ enabled: true, autoOpen: true, groupTabs: true, pinTabs: false, silentAudio: true, notify: true, defaultInterval: 120, sites: sites }, extra)
});
const goodReply = () => ({ ok: true, status: 200, ms: 7, where: "tab", pageUrl: APP });
const okFetch = async () => ({ status: 200, redirected: false, url: APP });

const drain = (mock) => mock.send({ type: "ktap-ping-site", siteId: "__drain__" });
async function bootWorker(options, fetchImpl) {
  const mock = createChrome(options);
  mock.fetches = [];
  window.chrome = mock.chrome;
  window.fetch = async (url, init) => {
    mock.fetches.push([String(url), init]);
    return (fetchImpl || okFetch)(url, init);
  };
  await import("../KeepTabsAlive/background.js?run=" + seq++);
  await drain(mock);
  return mock;
}
async function tick(mock) {
  await mock.send({ type: "ktap-now" });
  await drain(mock);
}
const rec = (mock, key) => (mock.store.session.ktapTimes || {})[key || "a"];
const age = (mock, key, ms) => {
  mock.store.session.ktapTimes[key].at -= ms;
};
const pingsLogged = (mock) => (mock.store.session.ktapLog || []).filter((e) => e.type === "ping");

test("worker", "first run: creates one 30s alarm and writes clean settings", async () => {
  const mock = await bootWorker({});
  eq(mock.alarms["ktap-heartbeat"].periodInMinutes, 0.5);
  await Promise.all(mock.chrome.runtime.onInstalled.fire({ reason: "update" }));
  await drain(mock);
  eq(mock.count("alarms.create"), 1, "an alarm that exists is not re-created");
  eq(mock.store.local.ktap.sites, []);
  eq(mock.store.local.ktap.minInterval, 30);
  eq(mock.count("tabs.create"), 0, "no welcome tab on an update");
});

test("worker", "a healthy tab is pinged from the tab, recorded once, badge shows 1", async () => {
  const mock = await bootWorker({ local: stored([siteA()]), tabs: [{ url: APP + "inbox" }], onTabMessage: goodReply });
  const r = rec(mock);
  eq([r.status, r.where, r.pings, r.fails, r.http], ["ok", "tab", 1, 0, 200]);
  eq(pingsLogged(mock).length, 1, "exactly one log line per ping");
  eq(mock.badge.text, "1");
  eq(mock.count("tabs.create"), 0);
  eq(mock.fetches.length, 0, "no worker fetch when the tab answered");
  const sent = mock.last("tabs.sendMessage")[2];
  eq(sent.type, "ktap-ping");
  eq(sent.site.silentAudio, true, "the audio setting reaches the page");
});

test("worker", "nothing is pinged again until its interval has passed", async () => {
  const mock = await bootWorker({ local: stored([siteA()]), tabs: [{ url: APP }], onTabMessage: goodReply });
  await tick(mock);
  await tick(mock);
  eq(rec(mock).pings, 1);
  age(mock, "a", 121000);
  await tick(mock);
  eq(rec(mock).pings, 2);
});

test("worker", "a clock that was put back does not stall a site", async () => {
  const mock = await bootWorker({ local: stored([siteA()]), tabs: [{ url: APP }], onTabMessage: goodReply });
  mock.store.session.ktapTimes.a.at = Date.now() + 6 * 3600 * 1000;
  await tick(mock);
  eq(rec(mock).pings, 2);
  ok(rec(mock).at <= Date.now() + 1000);
});

test("worker", "a redirect to another host is a warning, notified once", async () => {
  const reply = () => ({ ok: true, status: 200, where: "tab", redirected: true, finalUrl: "https://login.microsoftonline.com/x" });
  const mock = await bootWorker({ local: stored([siteA()]), tabs: [{ url: APP }], onTabMessage: reply });
  eq([rec(mock).status, rec(mock).error], ["warn", "redirected to login.microsoftonline.com"]);
  eq(mock.badge.text, "!");
  eq(mock.count("notifications.create"), 1);
  age(mock, "a", 121000);
  await tick(mock);
  eq(rec(mock).pings, 2);
  eq(mock.count("notifications.create"), 1, "still signed out: no second notification");
});

test("worker", "notifications can be switched off", async () => {
  const reply = () => ({ ok: true, status: 401, where: "tab" });
  const mock = await bootWorker({ local: stored([siteA()], { notify: false }), tabs: [{ url: APP }], onTabMessage: reply });
  eq(rec(mock).status, "warn");
  eq(mock.count("notifications.create"), 0);
});

test("worker", "recovery clears the warning and its notification", async () => {
  let reply = { ok: true, status: 401, where: "tab" };
  const mock = await bootWorker({ local: stored([siteA()]), tabs: [{ url: APP }], onTabMessage: () => reply });
  eq(rec(mock).status, "warn");
  reply = goodReply();
  age(mock, "a", 121000);
  await tick(mock);
  eq(rec(mock).status, "ok");
  eq(mock.count("notifications.clear"), 1);
  eq(mock.badge.text, "1");
});

test("worker", "no tab: one is opened in the group and the worker pings meanwhile", async () => {
  const mock = await bootWorker({ local: stored([siteA()]) });
  eq(mock.count("tabs.create"), 1);
  eq(mock.last("tabs.create")[1], { url: APP, active: false, pinned: false });
  eq(mock.count("tabs.group"), 1);
  eq(mock.groups[0].title, "Keep Alive");
  ok(rec(mock, "open:a").tabId >= 1000);
  ok(mock.count("tabs.sendMessage") >= 1, "the new tab is asked first");
  eq([rec(mock).status, rec(mock).where], ["ok", "service worker"], "it is still loading, so the worker covers this ping");
  eq(mock.fetches.length, 1);
});

test("worker", "the same record comes out of storage every time (no redraw churn)", async () => {
  const raw = { sites: [{ url: "a.com" }, { url: "b.com/x", mode: "prefix" }] };
  eq(JSON.stringify(normaliseSettings(raw)), JSON.stringify(normaliseSettings(raw)));
  await sleep(5);
  eq(JSON.stringify(normaliseSettings(raw)), JSON.stringify(normaliseSettings(JSON.parse(JSON.stringify(raw)))));
});

test("worker", "kept tabs reuse the existing group instead of making new ones", async () => {
  const sites = [siteA(), siteA({ id: "b", url: "https://b.example.com/" }), siteA({ id: "c", url: "https://c.example.com/" })];
  const mock = await bootWorker({ local: stored(sites) });
  eq(mock.count("tabs.create"), 3);
  eq(mock.groups.length, 1);
});

const JADU = "https://cms.example.com/";
const corpSite = (extra) => Object.assign({ id: "corp", url: JADU + "corporate/jadu/", mode: "prefix", name: "Corporate", interval: 120 }, extra);
const studSite = (extra) => Object.assign({ id: "stud", url: JADU + "students/jadu/", mode: "prefix", name: "Students", interval: 120 }, extra);

test("worker", "two sections on one host each get their own tab", async () => {
  const mock = await bootWorker({ local: stored([corpSite(), studSite()]) });
  eq(mock.calls.filter((c) => c[0] === "tabs.create").map((c) => c[1].url), [JADU + "corporate/jadu/", JADU + "students/jadu/"]);
  await tick(mock);
  eq(mock.count("tabs.create"), 2, "and no more after that");
});

test("worker", "each section is pinged in its own tab and judged on its own", async () => {
  const mock = await bootWorker({
    local: stored([corpSite(), studSite()]),
    tabs: [{ url: JADU + "corporate/jadu/" }, { url: JADU + "students/jadu/index.php" }],
    onTabMessage: (tabId) => (tabId === 1 ? { ok: true, status: 200, where: "tab" } : { ok: true, status: 401, where: "tab" })
  });
  const sent = mock.calls.filter((c) => c[0] === "tabs.sendMessage").map((c) => [c[1], c[2].site.id]);
  eq(sent.sort(), [[1, "corp"], [2, "stud"]], "no tab is pinged on behalf of the other section");
  eq([rec(mock, "corp").status, rec(mock, "stud").status], ["ok", "warn"]);
  eq(mock.count("tabs.create"), 0);
  eq(mock.badge.text, "!");
});

test("worker", "one section's tab does not stand in for the other", async () => {
  const mock = await bootWorker({ local: stored([corpSite(), studSite()]), tabs: [{ url: JADU + "corporate/jadu/" }], onTabMessage: goodReply });
  eq(mock.calls.filter((c) => c[0] === "tabs.create").map((c) => c[1].url), [JADU + "students/jadu/"], "only the missing one is opened");
});

test("worker", "a whole-site entry beside a section takes only what is left", async () => {
  const whole = { id: "whole", url: JADU, name: "Rest", interval: 120 };
  const mock = await bootWorker({
    local: stored([whole, studSite()]),
    tabs: [{ url: JADU + "students/jadu/x" }, { url: JADU + "news" }],
    onTabMessage: goodReply
  });
  const sent = mock.calls.filter((c) => c[0] === "tabs.sendMessage").map((c) => [c[1], c[2].site.id]);
  eq(sent.sort(), [[1, "stud"], [2, "whole"]]);
});

test("worker", "no more than three tabs are opened in one tick", async () => {
  const sites = Array.from({ length: 8 }, (_, i) => siteA({ id: "s" + i, url: "https://s" + i + ".example.com/" }));
  const mock = await bootWorker({ local: stored(sites) });
  eq(mock.count("tabs.create"), 3);
});

test("worker", "pinned style: pinned and not grouped; plain style: neither", async () => {
  let mock = await bootWorker({ local: stored([siteA()], { groupTabs: false, pinTabs: true }) });
  eq(mock.last("tabs.create")[1].pinned, true);
  eq(mock.count("tabs.group"), 0);
  mock = await bootWorker({ local: stored([siteA()], { groupTabs: false, pinTabs: false }) });
  eq(mock.last("tabs.create")[1].pinned, false);
  eq(mock.count("tabs.group"), 0);
});

test("worker", "a tab bounced to a sign-in host is flagged, not multiplied", async () => {
  const mock = await bootWorker(
    { local: stored([siteA()]), onCreate: (tab) => (tab.url = "https://idp.example.org/saml/login") },
    async () => ({ status: 200, redirected: true, url: "https://idp.example.org/saml/login" })
  );
  eq(mock.count("tabs.create"), 1);
  for (let i = 0; i < 6; i += 1) {
    age(mock, "open:a", 10 * 60 * 1000);
    age(mock, "a", 121000);
    await tick(mock);
  }
  eq(mock.count("tabs.create"), 1, "six more ticks, still one tab");
  eq(rec(mock).status, "warn");
  eq(rec(mock).stray, "its tab is now on idp.example.org");
  eq(mock.count("notifications.create"), 1);
});

test("worker", "when that tab comes back to the site the flag is dropped", async () => {
  const mock = await bootWorker({ local: stored([siteA()]), onCreate: (tab) => (tab.url = "https://idp.example.org/x"), onTabMessage: goodReply });
  await tick(mock);
  ok(rec(mock).stray);
  mock.tabs[0].url = APP;
  age(mock, "a", 121000);
  await tick(mock);
  eq(rec(mock).stray, undefined);
  eq(rec(mock).status, "ok");
});

test("worker", "a closed tab is reopened, but only after the cooldown", async () => {
  const mock = await bootWorker({ local: stored([siteA()]), onTabMessage: goodReply });
  mock.tabs.length = 0;
  await tick(mock);
  eq(mock.count("tabs.create"), 1, "inside the cooldown");
  age(mock, "open:a", 3 * 60 * 1000);
  await tick(mock);
  eq(mock.count("tabs.create"), 2);
});

test("worker", "auto-open off, keep-open off and paused sites never open tabs", async () => {
  let mock = await bootWorker({ local: stored([siteA()], { autoOpen: false }) });
  eq(mock.count("tabs.create"), 0);
  eq(rec(mock).where, "service worker");
  mock = await bootWorker({ local: stored([siteA({ keepOpen: false })]) });
  eq(mock.count("tabs.create"), 0);
  mock = await bootWorker({ local: stored([siteA({ enabled: false })]) });
  eq(mock.count("tabs.create"), 0);
  eq(rec(mock), undefined, "a paused site is not pinged");
  eq(mock.fetches.length, 0);
});

test("worker", "switched off: nothing happens and the badge says off", async () => {
  const mock = await bootWorker({ local: stored([siteA()], { enabled: false }), tabs: [{ url: APP }], onTabMessage: goodReply });
  eq(mock.count("tabs.sendMessage"), 0);
  eq(mock.count("tabs.create"), 0);
  eq(mock.fetches.length, 0);
  eq(mock.badge.text, "off");
});

test("worker", "a discarded tab is revived, not duplicated", async () => {
  const mock = await bootWorker({ local: stored([siteA()]), tabs: [{ url: APP, discarded: true }], onTabMessage: goodReply });
  eq(mock.count("tabs.reload"), 1);
  eq(mock.count("tabs.create"), 0);
  mock.tabs[0].discarded = true;
  await tick(mock);
  eq(mock.count("tabs.reload"), 1, "not reloaded again inside the cooldown");
});

test("worker", "a tab with no page script gets one injected, then answers", async () => {
  let injected = false;
  const mock = await bootWorker({
    local: stored([siteA()]),
    tabs: [{ url: APP }],
    onInject: () => {
      injected = true;
      return [];
    },
    onTabMessage: () => {
      if (!injected) throw new Error("Could not establish connection. Receiving end does not exist.");
      return goodReply();
    }
  });
  eq(mock.count("scripting.executeScript"), 2);
  eq(mock.calls.filter((c) => c[0] === "scripting.executeScript").map((c) => [c[1].files[0], c[1].world || "ISOLATED"]), [["patch-main.js", "MAIN"], ["keeper.js", "ISOLATED"]]);
  eq([rec(mock).status, rec(mock).where], ["ok", "tab"]);
});

test("worker", "injection refused (a protected page): falls back to the worker", async () => {
  const mock = await bootWorker({
    local: stored([siteA()]),
    tabs: [{ url: APP }],
    onInject: () => {
      throw new Error("Cannot access contents of the page");
    }
  });
  eq([rec(mock).status, rec(mock).where], ["ok", "service worker"]);
});

test("worker", "the Keep Alive group is never made collapsed", async () => {
  const mock = await bootWorker({ local: stored([siteA()]) });
  eq(mock.groups.length, 1);
  eq(mock.groups[0].collapsed, false, "a collapsed group freezes its tabs");
});

test("worker", "a frozen tab in a collapsed group: group opened, worker pings, no waiting", async () => {
  const mock = await bootWorker({
    local: stored([siteA()]),
    tabs: [{ url: APP, groupId: 7, frozen: true }],
    groups: [{ id: 7, title: "Keep Alive", collapsed: true }],
    onTabMessage: () => new Promise(() => {})
  });
  eq(mock.groups[0].collapsed, false, "the group was expanded");
  eq(mock.count("tabs.sendMessage"), 0, "the frozen tab was not asked");
  eq([rec(mock).status, rec(mock).where], ["ok", "service worker"]);
  eq(mock.count("tabs.create"), 0, "and no second tab was opened");
  ok(mock.store.session.ktapLog.some((e) => /expanded its tab group/.test(e.detail || "")), "it is in the activity log");
  mock.tabs[0].frozen = false;
  mock.opts.onTabMessage = goodReply;
  age(mock, "a", 121000);
  await tick(mock);
  eq(rec(mock).where, "tab", "once thawed it is pinged in the tab again");
});

test("worker", "collapsed group, Chrome too old to report frozen: opened anyway", async () => {
  const mock = await bootWorker({
    local: stored([siteA()]),
    tabs: [{ url: APP, groupId: 7 }],
    groups: [{ id: 7, title: "Mine", collapsed: true }],
    onTabMessage: goodReply
  });
  eq(mock.groups[0].collapsed, false);
});

test("worker", "a tab that is not frozen keeps its collapsed group; other groups untouched", async () => {
  const mock = await bootWorker({
    local: stored([siteA()]),
    tabs: [{ url: APP, groupId: 7, frozen: false }, { url: "https://other.example.net/", groupId: 8, frozen: true }],
    groups: [{ id: 7, title: "Mine", collapsed: true }, { id: 8, title: "Theirs", collapsed: true }],
    onTabMessage: goodReply
  });
  eq(mock.groups.map((g) => g.collapsed), [true, true]);
  eq(mock.count("tabGroups.update"), 0);
  eq(rec(mock).where, "tab");
});

test("worker", "a frozen tab that never answers cannot stall the worker", async () => {
  window.setTimeout = (fn, ms, ...rest) => realSetTimeout(fn, ms > 1000 ? ms / 200 : ms, ...rest);
  try {
    const mock = await bootWorker({ local: stored([siteA()]), tabs: [{ url: APP }], onTabMessage: () => new Promise(() => {}) });
    eq([rec(mock).status, rec(mock).where], ["ok", "service worker"], "gave up on the tab and used the worker");
    age(mock, "a", 121000);
    await tick(mock);
    eq(rec(mock).pings, 2, "and the next tick still runs");
  } finally {
    window.setTimeout = realSetTimeout;
  }
});

test("worker", "page and worker both failing is an error; third failure notifies", async () => {
  const mock = await bootWorker({ local: stored([siteA()]), tabs: [{ url: APP }], onTabMessage: () => ({ ok: false, status: 0, error: "Failed to fetch" }) }, async () => {
    throw new TypeError("Failed to fetch");
  });
  eq([rec(mock).status, rec(mock).fails, rec(mock).error], ["error", 1, "Failed to fetch"]);
  eq(mock.badge.text, "!");
  eq(mock.count("notifications.create"), 0);
  for (let i = 0; i < 2; i += 1) {
    age(mock, "a", 121000);
    await tick(mock);
  }
  eq(rec(mock).fails, 3);
  eq(mock.count("notifications.create"), 1);
});

test("worker", "a 5xx answer is a failure, a 404 is still an answer", async () => {
  let mock = await bootWorker({ local: stored([siteA()], { autoOpen: false }) }, async () => ({ status: 503, redirected: false, url: APP }));
  eq(rec(mock).status, "error");
  mock = await bootWorker({ local: stored([siteA()], { autoOpen: false }) }, async () => ({ status: 404, redirected: false, url: APP }));
  eq(rec(mock).status, "ok");
});

test("worker", "the worker ping uses the ping URL and method, with cookies", async () => {
  const mock = await bootWorker({ local: stored([siteA({ pingUrl: "/heartbeat", pingMethod: "POST" })], { autoOpen: false }) });
  eq(mock.fetches[0][0], "https://app.example.com/heartbeat");
  eq([mock.fetches[0][1].method, mock.fetches[0][1].credentials, mock.fetches[0][1].cache], ["POST", "include", "no-store"]);
});

test("worker", "commands from a web page's tab are ignored", async () => {
  const mock = await bootWorker({ local: stored([siteA()]), tabs: [{ url: APP }], onTabMessage: goodReply });
  const before = mock.count("tabs.sendMessage");
  const fromPage = { id: mock.chrome.runtime.id, url: "https://evil.example/", tab: { id: 1 } };
  eq(await mock.send({ type: "ktap-ping-site", siteId: "a" }, fromPage), undefined);
  eq(await mock.send({ type: "ktap-focus-site", siteId: "a" }, fromPage), undefined);
  eq(await mock.send({ type: "ktap-ping-site", siteId: "a" }, { id: "someotherextension", url: mock.chrome.runtime.getURL("popup.html") }), undefined);
  eq(await mock.send(null), undefined);
  eq(await mock.send({ type: 5 }), undefined);
  await drain(mock);
  eq(mock.count("tabs.sendMessage"), before);
  eq(mock.count("tabs.update"), 0);
});

test("worker", "Ping now returns the verdict and counts every ping when hammered", async () => {
  const mock = await bootWorker({ local: stored([siteA()]), tabs: [{ url: APP }], onTabMessage: goodReply });
  const one = await mock.send({ type: "ktap-ping-site", siteId: "a" });
  eq([one.ok, one.verdict, one.status], [true, "ok", 200]);
  const many = await Promise.all(Array.from({ length: 8 }, () => mock.send({ type: "ktap-ping-site", siteId: "a" })));
  ok(many.every((r) => r && r.ok));
  eq(rec(mock).pings, 10, "1 at start + 1 + 8, none lost to a race");
  eq((await mock.send({ type: "ktap-ping-site", siteId: "nope" })).ok, false);
});

test("worker", "removing a site clears its bookkeeping", async () => {
  const mock = await bootWorker({ local: stored([siteA()]) });
  ok(rec(mock) && rec(mock, "open:a"));
  await mock.chrome.storage.local.set(stored([]));
  await drain(mock);
  await tick(mock);
  eq(Object.keys(mock.store.session.ktapTimes), []);
});

test("worker", "a change to the list is picked up without waiting for the alarm", async () => {
  const mock = await bootWorker({ local: stored([]), tabs: [{ url: APP }], onTabMessage: goodReply });
  eq(rec(mock), undefined);
  await mock.chrome.storage.local.set(stored([siteA()]));
  await drain(mock);
  eq(rec(mock).status, "ok");
});

test("worker", "the alarm drives a tick", async () => {
  const mock = await bootWorker({ local: stored([siteA()]), tabs: [{ url: APP }], onTabMessage: goodReply });
  age(mock, "a", 121000);
  mock.chrome.alarms.onAlarm.fire({ name: "something-else" });
  await drain(mock);
  eq(rec(mock).pings, 1);
  mock.chrome.alarms.onAlarm.fire({ name: "ktap-heartbeat" });
  await drain(mock);
  eq(rec(mock).pings, 2);
});

test("worker", "timed reload: background tabs only, and not straight away", async () => {
  const mock = await bootWorker({
    local: stored([siteA({ reload: 15 })]),
    tabs: [{ url: APP, active: true }, { url: APP + "two", active: false }],
    onTabMessage: goodReply
  });
  eq(mock.count("tabs.reload"), 0, "the first sighting only starts the clock");
  age(mock, "a", 121000);
  age(mock, "reload:a", 16 * 60 * 1000);
  await tick(mock);
  eq(mock.calls.filter((c) => c[0] === "tabs.reload").map((c) => c[1]), [2], "the active tab is left alone");
});

test("worker", "corrupt storage does not break the tick", async () => {
  const mock = await bootWorker({
    local: { ktap: { enabled: true, sites: [null, 7, "x y", { url: "" }, siteA()] } },
    session: { ktapTimes: "nonsense", ktapLog: { not: "an array" } },
    tabs: [{ url: APP }],
    onTabMessage: goodReply
  });
  eq(rec(mock).status, "ok");
  ok(Array.isArray(mock.store.session.ktapLog));
});

test("worker", "a host Chrome rejects as a pattern still finds its tab", async () => {
  const mock = await bootWorker({ local: stored([siteA()]), tabs: [{ url: APP }], onTabMessage: goodReply, failPatternQuery: true });
  eq([rec(mock).status, rec(mock).where], ["ok", "tab"]);
  eq(mock.count("tabs.create"), 0);
});

test("worker", "tab creation failing is logged and survived", async () => {
  const mock = await bootWorker({ local: stored([siteA()]), failCreate: true });
  eq(rec(mock).status, "ok", "the worker ping still ran");
  ok(mock.store.session.ktapLog.some((e) => e.type === "open" && e.ok === false));
});

test("worker", "the log never grows past 80 entries", async () => {
  const mock = await bootWorker({ local: stored([siteA()]), tabs: [{ url: APP }], onTabMessage: goodReply });
  mock.store.session.ktapLog = Array.from({ length: 200 }, (_, i) => ({ t: i, type: "ping", host: "x", ok: true }));
  await mock.send({ type: "ktap-ping-site", siteId: "a" });
  eq(mock.store.session.ktapLog.length, 80);
});

test("worker", "Go to tab focuses the tab, or opens one if there is none", async () => {
  let mock = await bootWorker({ local: stored([siteA()]), tabs: [{ url: APP, windowId: 4 }], onTabMessage: goodReply });
  eq((await mock.send({ type: "ktap-focus-site", siteId: "a" })).ok, true);
  eq(mock.last("tabs.update"), ["tabs.update", 1, { active: true }]);
  eq(mock.last("windows.update"), ["windows.update", 4, { focused: true }]);
  mock = await bootWorker({ local: stored([siteA()], { autoOpen: false }) });
  await mock.send({ type: "ktap-focus-site", siteId: "a" });
  eq(mock.last("tabs.create")[1], { url: APP, active: true });
});

test("worker", "clicking a notification goes to the site and clears it", async () => {
  const mock = await bootWorker({ local: stored([siteA()]), tabs: [{ url: APP }], onTabMessage: () => ({ ok: true, status: 401, where: "tab" }) });
  mock.chrome.notifications.onClicked.fire("ktap:a");
  mock.chrome.notifications.onClicked.fire("someone-elses");
  await sleep(50);
  eq(mock.count("tabs.update"), 1);
  eq(mock.notifications["ktap:a"], undefined);
});

/* ==================================================================== page */

const HERE = location.origin + "/";
const pageSite = (extra) => Object.assign({ id: "k", url: HERE, mode: "origin", enabled: true, visibility: true, simulate: true, scroll: true }, extra);

async function bootPage(local, options) {
  const o = options || {};
  const frame = document.createElement("iframe");
  frame.src = new URL("blank.html" + (o.search || ""), location.href).href + (o.hash || "");
  frame.style.cssText = "position:absolute;left:-9999px;top:0;width:500px;height:300px";
  document.body.appendChild(frame);
  await new Promise((resolve) => frame.addEventListener("load", resolve, { once: true }));
  const win = frame.contentWindow;
  const mock = createChrome({ local: local });
  win.chrome = mock.chrome;

  const audio = { made: 0, closed: 0, resumed: 0 };
  win.AudioContext = class {
    constructor() {
      audio.made += 1;
      this.state = "suspended";
      this.destination = {};
    }
    createGain() {
      return { gain: { value: 1 }, connect() {} };
    }
    createOscillator() {
      return { connect() {}, start() {} };
    }
    resume() {
      audio.resumed += 1;
      this.state = "running";
      return Promise.resolve();
    }
    close() {
      audio.closed += 1;
      return Promise.resolve();
    }
  };

  const fetches = [];
  win.fetch = async (url, init) => {
    fetches.push([String(url), init || {}]);
    if (o.fetchImpl) return o.fetchImpl(url, init);
    return new win.Response("ok", { status: 200 });
  };

  const clicks = { n: 0 };
  win.document.addEventListener("click", () => (clicks.n += 1), true);
  const moves = { n: 0, keys: 0 };
  win.document.addEventListener("mousemove", () => (moves.n += 1), true);
  win.document.addEventListener("keydown", () => (moves.keys += 1), true);

  const inject = (file) =>
    new Promise((resolve, reject) => {
      const script = win.document.createElement("script");
      script.src = new URL("../KeepTabsAlive/" + file + "?run=" + seq++, location.href).href;
      script.onload = resolve;
      script.onerror = () => reject(new Error("could not load " + file));
      win.document.head.appendChild(script);
    });
  if (!o.skipPatch) await inject("patch-main.js");
  await inject("keeper.js");
  await sleep(60);

  const ping = (site) => mock.send({ type: "ktap-ping", site: Object.assign({ id: "k", pingMethod: "GET", silentAudio: true, simulate: true, scroll: true, visibility: true }, site) }, { id: mock.chrome.runtime.id });
  const patched = () => !!Object.getOwnPropertyDescriptor(win.document, "visibilityState");
  const realFocus = () => win.Document.prototype.hasFocus.call(win.document);
  return { frame, win, mock, audio, fetches, clicks, moves, inject, ping, patched, realFocus, done: () => frame.remove() };
}

test("page", "a site that is not on the list is left completely alone", async () => {
  const p = await bootPage(stored([siteA()]));
  eq(p.patched(), false, "visibility untouched");
  eq(p.audio.made, 0, "no audio");
  p.win.document.dispatchEvent(new p.win.Event("pointerdown"));
  eq(p.audio.made, 0, "a click does not start audio either");
  eq(p.fetches.length, 0);
  p.done();
});

test("page", "a watched site reports visible and focused, and starts silent audio", async () => {
  const p = await bootPage(stored([pageSite()]));
  eq(p.patched(), true);
  eq([p.win.document.visibilityState, p.win.document.hidden, p.win.document.hasFocus()], ["visible", false, true]);
  eq(p.audio.made, 1);
  eq(p.fetches.length, 0, "it does not ping on its own");
  p.done();
});

test("page", "taking the site off the list hands the real state back and stops audio", async () => {
  const p = await bootPage(stored([pageSite()]));
  eq(p.win.document.hasFocus(), true);
  await p.mock.chrome.storage.local.set(stored([]));
  await sleep(60);
  eq(p.win.document.hasFocus(), p.realFocus(), "hasFocus is the real answer again");
  eq(p.audio.closed, 1);
  await p.mock.chrome.storage.local.set(stored([pageSite()]));
  await sleep(60);
  eq(p.win.document.hasFocus(), true, "and back on when re-added");
  eq(p.audio.made, 2);
  p.done();
});

test("page", "paused site, master switch off, audio off, visibility off", async () => {
  let p = await bootPage(stored([pageSite({ enabled: false })]));
  eq([p.patched(), p.audio.made], [false, 0]);
  p.done();
  p = await bootPage(stored([pageSite()], { enabled: false }));
  eq([p.patched(), p.audio.made], [false, 0]);
  p.done();
  p = await bootPage(stored([pageSite()], { silentAudio: false }));
  eq([p.patched(), p.audio.made], [true, 0]);
  p.done();
  p = await bootPage(stored([pageSite({ visibility: false })]));
  eq([p.patched(), p.audio.made], [false, 1]);
  p.done();
});

test("page", "section and exact-page matching on the real address", async () => {
  let p = await bootPage(stored([pageSite({ url: HERE + "dev", mode: "prefix" })]));
  eq(p.patched(), true, "/dev/blank.html is under /dev");
  p.done();
  p = await bootPage(stored([pageSite({ url: HERE + "other", mode: "prefix" })]));
  eq(p.patched(), false);
  p.done();
  p = await bootPage(stored([pageSite({ url: HERE + "dev/blank.html?x=1", mode: "exact" })]), { search: "?x=1", hash: "#top" });
  eq(p.patched(), true, "exact match ignores the #fragment");
  p.done();
  p = await bootPage(stored([pageSite({ url: HERE + "dev/blank.html?x=2", mode: "exact" })]), { search: "?x=1" });
  eq(p.patched(), false);
  p.done();
});

test("page", "with two entries on one host the page follows the more specific one", async () => {
  /* the page is /dev/blank.html: the whole site says visibility on, the /dev section says off */
  let p = await bootPage(stored([pageSite({ id: "w" }), pageSite({ id: "d", url: HERE + "dev/", mode: "prefix", visibility: false })]));
  eq(p.patched(), false, "the section's setting wins, whatever the order");
  p.done();
  p = await bootPage(stored([pageSite({ id: "d", url: HERE + "dev/", mode: "prefix", visibility: false }), pageSite({ id: "w" })]));
  eq(p.patched(), false);
  p.done();
  p = await bootPage(stored([pageSite({ id: "w" }), pageSite({ id: "d", url: HERE + "dev/", mode: "prefix", enabled: false })]));
  eq([p.patched(), p.audio.made], [false, 0], "a paused section is not picked up by the whole-site entry");
  p.done();
  p = await bootPage(stored([pageSite({ id: "w" }), pageSite({ id: "o", url: HERE + "elsewhere/", mode: "prefix", visibility: false })]));
  eq(p.patched(), true, "a section that does not cover this page has no say");
  p.done();
});

test("page", "a ping fetches the page with cookies and reports what happened", async () => {
  const p = await bootPage(stored([pageSite()]));
  const reply = await p.ping({});
  eq([reply.ok, reply.status, reply.where, reply.redirected], [true, 200, "tab", false]);
  eq(reply.pageUrl, p.win.location.href);
  eq(p.fetches[0][0], p.win.location.href);
  eq([p.fetches[0][1].credentials, p.fetches[0][1].cache, p.fetches[0][1].method, p.fetches[0][1].mode], ["include", "no-store", "GET", undefined]);
  ok(p.fetches[0][1].headers["X-KTap-Keepalive"]);
  p.done();
});

test("page", "a ping URL on another origin goes no-cors with no custom headers", async () => {
  const opaque = { status: 0, type: "opaque", redirected: false, url: "", arrayBuffer: async () => new ArrayBuffer(0) };
  const p = await bootPage(stored([pageSite()]), { fetchImpl: async () => opaque });
  const reply = await p.ping({ pingUrl: "https://api.example.net/alive", pingMethod: "POST" });
  eq([reply.ok, reply.opaque, reply.status], [true, true, 0]);
  eq([p.fetches[0][0], p.fetches[0][1].mode, p.fetches[0][1].headers, p.fetches[0][1].method], ["https://api.example.net/alive", "no-cors", undefined, "POST"]);
  p.done();
});

test("page", "network failure, timeout and a 5xx are all reported as not ok", async () => {
  let p = await bootPage(stored([pageSite()]), {
    fetchImpl: async () => {
      throw new TypeError("Failed to fetch");
    }
  });
  let reply = await p.ping({});
  eq([reply.ok, reply.status, reply.error], [false, 0, "Failed to fetch"]);
  p.done();
  p = await bootPage(stored([pageSite()]), {
    fetchImpl: async () => {
      throw new DOMException("aborted", "AbortError");
    }
  });
  reply = await p.ping({});
  eq([reply.ok, reply.error], [false, "timed out after 15s"]);
  p.done();
  p = await bootPage(stored([pageSite()]), { fetchImpl: async (u, i) => new Response("", { status: 503 }) });
  reply = await p.ping({});
  eq([reply.ok, reply.status], [false, 503]);
  p.done();
});

test("page", "simulated activity moves the mouse and presses a key but never clicks", async () => {
  const p = await bootPage(stored([pageSite({ visibility: false })]));
  p.win.scrollTo(0, 400);
  const before = p.win.scrollY;
  const reply = await p.ping({ visibility: false });
  eq(reply.ok, true);
  if (!p.realFocus()) {
    ok(p.moves.n >= 1, "mousemove fired");
    ok(p.moves.keys >= 1, "keydown fired");
  }
  eq(p.clicks.n, 0, "nothing was clicked");
  eq(p.win.scrollY, before, "your scroll position is kept");
  p.done();
});

test("page", "simulate off sends no input events", async () => {
  const p = await bootPage(stored([pageSite({ visibility: false, simulate: false })]));
  await p.ping({ visibility: false, simulate: false, scroll: false });
  eq([p.moves.n, p.moves.keys, p.clicks.n], [0, 0, 0]);
  p.done();
});

test("page", "other messages, and pings from another extension, are ignored", async () => {
  const p = await bootPage(stored([pageSite()]));
  eq(await p.mock.send({ type: "something-else" }, { id: p.mock.chrome.runtime.id }), undefined);
  eq(await p.mock.send(null, { id: p.mock.chrome.runtime.id }), undefined);
  eq(await p.mock.send({ type: "ktap-ping", site: {} }, { id: "anotherextension" }), undefined);
  eq(p.fetches.length, 0);
  const reply = await p.mock.send({ type: "ktap-ping", site: "garbage" }, { id: p.mock.chrome.runtime.id });
  eq(reply.ok, true, "a malformed site still gets a plain ping of the page");
  p.done();
});

test("page", "a second copy takes over cleanly (extension reload)", async () => {
  const p = await bootPage(stored([pageSite()]));
  await p.inject("keeper.js");
  await sleep(60);
  eq(p.mock.chrome.runtime.onMessage.fns.length, 1, "one message listener, not two");
  eq(p.mock.chrome.storage.onChanged.fns.length, 1);
  eq(p.audio.made - p.audio.closed, 1, "one audio context alive");
  eq(p.win.document.hasFocus(), true);
  const reply = await p.ping({});
  eq(reply.ok, true);
  eq(p.fetches.length, 1, "one ping, answered once");
  await p.inject("patch-main.js");
  eq(p.win.document.visibilityState, "visible", "a second patch-main does no harm");
  p.done();
});

test("page", "corrupt storage and a missing patch script do not throw", async () => {
  const errors = [];
  let p = await bootPage({ ktap: { enabled: true, sites: [null, 5, { url: "::::" }, "x"] } });
  p.win.addEventListener("error", (e) => errors.push(e.message));
  await p.mock.chrome.storage.local.set({ ktap: "garbage" });
  await sleep(40);
  eq([p.patched(), p.audio.made], [false, 0]);
  p.done();
  p = await bootPage(stored([pageSite()]), { skipPatch: true });
  eq((await p.ping({})).ok, true);
  p.done();
  eq(errors, []);
});

/* =================================================================== panel */

async function bootPanel(query) {
  const frame = document.createElement("iframe");
  frame.src = new URL("preview.html" + (query || ""), location.href).href;
  frame.style.cssText = "position:absolute;left:-9999px;top:0;width:440px;height:900px";
  document.body.appendChild(frame);
  await new Promise((resolve) => frame.addEventListener("load", resolve, { once: true }));
  const win = frame.contentWindow;
  const doc = win.document;
  const $ = (id) => doc.getElementById(id);
  const errors = [];
  win.addEventListener("error", (e) => errors.push(e.message));
  win.addEventListener("unhandledrejection", (e) => errors.push(String(e.reason)));
  await until(() => $("summary") && $("summary").textContent !== "Loading…" && $("count"), 5000, "the panel to load");
  await sleep(80);
  const change = (el, value) => {
    if (el.type === "checkbox") el.checked = value;
    else el.value = value;
    el.dispatchEvent(new win.Event("change", { bubbles: true }));
  };
  const add = async (text) => {
    $("url").value = text;
    $("add").click();
    await sleep(150);
  };
  const saved = async () => (await win.chrome.storage.local.get("ktap")).ktap;
  const card = (id) => doc.querySelector('li[data-site="' + id + '"]');
  const field = (id, name) => doc.querySelector('[data-field="' + name + '"][data-id="' + id + '"]');
  const act = (id, name) => doc.querySelector('[data-act="' + name + '"][data-id="' + id + '"]');
  return { frame, win, doc, $, errors, change, add, saved, card, field, act, count: () => doc.querySelectorAll("#sites > li").length, summary: () => $("summary").textContent, done: () => frame.remove() };
}

test("panel", "renders the list, the overview and each status", async () => {
  const p = await bootPanel();
  eq(p.count(), 5);
  eq([p.$("count").textContent, p.$("stat-live").textContent, p.$("stat-trouble").textContent], ["5", "1", "2"]);
  eq(["a1", "a2", "a3", "a4", "a5"].map((id) => p.card(id).dataset.state), ["ok", "warn", "error", "off", "wait"]);
  eq(["a1", "a2", "a3", "a4", "a5"].map((id) => p.card(id).querySelector(".chip").textContent), ["Live", "Check sign-in", "Failing", "Paused", "Waiting"]);
  eq(p.summary(), "2 sites need attention");
  eq(p.$("empty").hidden, true);
  ok(p.card("a1").querySelector(".site__meta").textContent.includes("2 tabs open"));
  eq(p.errors, []);
  p.done();
});

test("panel", "first-run empty state", async () => {
  const p = await bootPanel("?empty");
  eq([p.count(), p.$("empty").hidden, p.$("ping-all").hidden, p.$("sites").hidden], [0, false, true, true]);
  eq(p.summary(), "No sites added yet");
  eq([p.$("stat-live").textContent, p.$("stat-next").textContent], ["0", "–"]);
  p.$("add").click();
  await sleep(50);
  ok(p.summary().startsWith("Type an address first"));
  eq(p.errors, []);
  p.done();
});

test("panel", "adding: good, bad and duplicate addresses", async () => {
  const p = await bootPanel();
  await p.add("timetable.leeds.ac.uk/week");
  eq([p.count(), p.summary(), p.$("url").value], [6, "Added timetable.leeds.ac.uk", ""]);
  for (const bad of ["not a url !!", "javascript:alert(1)", "ftp://x.example"]) {
    await p.add(bad);
    eq([p.count(), p.summary()], [6, "That does not look like a web address"], bad);
  }
  await p.add("https://intranet.leeds.ac.uk/");
  eq([p.count(), p.summary()], [6, "intranet.leeds.ac.uk is already on the list"]);
  await p.add("INTRANET.leeds.ac.uk");
  eq([p.count(), p.summary()], [6, "intranet.leeds.ac.uk is already on the list"]);
  eq((await p.saved()).sites.length, 6);
  p.$("url").value = "enter.example.org";
  p.$("url").dispatchEvent(new p.win.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await sleep(150);
  eq(p.count(), 7, "Enter adds too");
  eq(p.errors, []);
  p.done();
});

const CORP = "https://cms.example.com/corporate/jadu/";
const STUD = "https://cms.example.com/students/jadu/index.php";

test("panel", "two apps on one host are added as two separate sections", async () => {
  const p = await bootPanel("?empty");
  await p.add(CORP);
  eq(p.count(), 1);
  let sites = (await p.saved()).sites;
  eq([sites[0].mode, sites[0].url], ["origin", CORP], "the first is the whole site until there is a second");
  await p.add(STUD);
  eq(p.count(), 2, "the second is not refused as a duplicate");
  sites = (await p.saved()).sites;
  eq(sites.map((s) => [s.mode, s.url, s.name]), [
    ["prefix", "https://cms.example.com/corporate/jadu/", "cms.example.com/corporate/jadu"],
    ["prefix", "https://cms.example.com/students/jadu/", "cms.example.com/students/jadu"]
  ]);
  ok(sites[0].id !== sites[1].id);
  ok(p.summary().includes("as its own section"), p.summary());
  const labels = Array.from(p.doc.querySelectorAll(".site__meta")).map((el) => el.textContent.split(" · ")[0]);
  eq(labels, ["cms.example.com/corporate/jadu", "cms.example.com/students/jadu"], "you can tell them apart");
  await p.add(STUD);
  eq([p.count(), p.summary()], [2, "cms.example.com/students/jadu is already on the list"]);
  await p.add("https://cms.example.com/students/jadu/other.php?x=1");
  eq(p.count(), 2, "another page in the same section is the same section");
  await p.add("cms.example.com");
  eq(p.count(), 3, "the rest of the host can still be added as a whole site");
  eq((await p.saved()).sites[2].mode, "origin");
  eq(p.errors, []);
  p.done();
});

test("panel", "a custom name survives being narrowed to a section", async () => {
  const p = await bootPanel("?empty");
  await p.add(CORP);
  p.doc.querySelector('[data-act="options"]').click();
  await sleep(50);
  p.change(p.doc.querySelector('[data-field="name"]'), "Corporate CMS");
  await sleep(200);
  await p.add(STUD);
  eq((await p.saved()).sites.map((s) => [s.name, s.mode]), [["Corporate CMS", "prefix"], ["cms.example.com/students/jadu", "prefix"]]);
  p.done();
});

test("panel", "options cannot turn one section into a copy of another", async () => {
  const p = await bootPanel("?empty");
  await p.add(CORP);
  await p.add(STUD);
  const ids = (await p.saved()).sites.map((s) => s.id);
  p.act(ids[1], "options").click();
  await sleep(50);
  p.change(p.field(ids[1], "url"), CORP);
  await sleep(200);
  ok(p.summary().includes("already on the list"), p.summary());
  eq((await p.saved()).sites[1].url, "https://cms.example.com/students/jadu/");
  p.change(p.field(ids[1], "mode"), "origin");
  await sleep(200);
  eq((await p.saved()).sites[1].mode, "origin", "one whole-site entry beside a section is allowed");
  p.act(ids[0], "options").click();
  await sleep(50);
  p.change(p.field(ids[0], "mode"), "origin");
  await sleep(200);
  eq((await p.saved()).sites[0].mode, "prefix", "but not two whole-site entries for one host");
  p.done();
});

test("panel", "This tab and All tabs", async () => {
  const p = await bootPanel();
  eq([p.$("add-current").querySelector("strong").textContent, p.$("add-all").querySelector("strong").textContent], ["This tab", "All tabs"]);
  ok(p.$("add-current").getClientRects().length > 0 && p.$("add-all").getClientRects().length > 0);
  p.$("add-current").querySelector("svg").dispatchEvent(new p.win.MouseEvent("click", { bubbles: true }));
  await sleep(200);
  eq(p.count(), 6, "a click on the icon inside the button counts as a click on the button");
  p.done();
});

test("panel", "This tab and All tabs add what they say", async () => {
  const p = await bootPanel();
  p.$("add-current").click();
  await sleep(200);
  eq([p.count(), p.summary()], [6, "Added Library"]);
  p.$("add-all").click();
  await sleep(200);
  eq([p.count(), p.summary()], [6, "Nothing new to add from this window"]);
  p.done();
});

test("panel", "hostile text in a name, address or log is shown as text, never run", async () => {
  const p = await bootPanel();
  const evil = '"><img src=x onerror="window.__pwned=1"><script>window.__pwned=1</' + "script>";
  p.act("a1", "options").click();
  await sleep(50);
  p.change(p.field("a1", "name"), evil);
  await sleep(250);
  eq(p.card("a1").querySelector(".site__name").textContent, evil.slice(0, 120));
  eq(p.doc.querySelectorAll("#sites img, #sites script").length, 0);
  await p.win.chrome.storage.session.set({ ktapLog: [{ t: Date.now(), type: "ping", host: evil, ok: false, error: evil }] });
  await sleep(150);
  eq(p.doc.querySelectorAll("#log img, #log script").length, 0);
  ok(p.doc.querySelector("#log .log__host").textContent.includes("<img"));
  eq(p.win.__pwned, undefined);
  p.done();
});

test("panel", "options: every field saves, cleans its value and keeps the panel open", async () => {
  const p = await bootPanel();
  p.act("a1", "options").click();
  await sleep(50);
  eq(p.card("a1").querySelector(".site__options").hidden, false);
  p.change(p.field("a1", "pingUrl"), "/heartbeat");
  await sleep(200);
  p.change(p.field("a1", "pingMethod"), "POST");
  await sleep(200);
  p.change(p.field("a1", "mode"), "exact");
  await sleep(200);
  p.change(p.field("a1", "reload"), "30");
  await sleep(200);
  p.change(p.field("a1", "interval"), "600");
  await sleep(200);
  p.change(p.field("a1", "scroll"), true);
  await sleep(200);
  p.change(p.field("a1", "keepOpen"), false);
  await sleep(200);
  const s = (await p.saved()).sites.find((x) => x.id === "a1");
  eq([s.pingUrl, s.pingMethod, s.mode, s.reload, s.interval, s.scroll, s.keepOpen], ["https://intranet.leeds.ac.uk/heartbeat", "POST", "exact", 30, 600, true, false]);
  eq(p.field("a1", "pingUrl").value, "https://intranet.leeds.ac.uk/heartbeat");
  eq(p.card("a1").querySelector(".site__options").hidden, false, "still open after seven edits");
  p.change(p.field("a1", "pingUrl"), "java script:1");
  await sleep(200);
  eq((await p.saved()).sites.find((x) => x.id === "a1").pingUrl, "");
  eq(p.errors, []);
  p.done();
});

test("panel", "a bad or duplicate address in options is refused and put back", async () => {
  const p = await bootPanel();
  p.act("a1", "options").click();
  await sleep(50);
  p.change(p.field("a1", "url"), "not an address");
  await sleep(200);
  eq(p.field("a1", "url").value, "https://intranet.leeds.ac.uk/");
  ok(p.summary().includes("not changed"));
  p.change(p.field("a1", "url"), "https://europa.eu/page");
  await sleep(200);
  eq(p.field("a1", "url").value, "https://intranet.leeds.ac.uk/");
  ok(p.summary().includes("already on the list"));
  p.change(p.field("a1", "url"), "https://intranet.leeds.ac.uk/staff");
  await sleep(200);
  eq((await p.saved()).sites[0].url, "https://intranet.leeds.ac.uk/staff");
  p.done();
});

test("panel", "the 2-second refresh does not disturb what you are typing", async () => {
  const p = await bootPanel();
  p.act("a2", "options").click();
  await sleep(50);
  const box = p.field("a2", "name");
  box.focus();
  box.value = "half typed";
  await sleep(2400);
  ok(p.field("a2", "name") === box, "the same input element is still there");
  eq(box.value, "half typed");
  eq(p.card("a2").querySelector(".site__options").hidden, false);
  p.done();
});

test("panel", "editing a site at the bottom does not jump the list to the top", async () => {
  const p = await bootPanel();
  for (const id of ["a1", "a2", "a3", "a4", "a5"]) p.act(id, "options").click();
  await sleep(80);
  const list = p.$("sites");
  list.scrollTop = list.scrollHeight;
  const at = list.scrollTop;
  ok(at > 100, "the list scrolls");
  p.change(p.field("a5", "scroll"), true);
  await sleep(250);
  ok(Math.abs(list.scrollTop - at) < 4, "scroll kept: was " + at + ", now " + list.scrollTop);
  p.done();
});

test("panel", "remove, then undo puts it back where it was", async () => {
  const p = await bootPanel();
  p.act("a2", "options").click();
  await sleep(50);
  p.act("a2", "remove").click();
  await sleep(200);
  eq([p.count(), p.summary(), p.$("undo").hidden], [4, "Removed Minerva", false]);
  eq((await p.saved()).sites.map((s) => s.id), ["a1", "a3", "a4", "a5"]);
  p.$("undo").click();
  await sleep(250);
  eq((await p.saved()).sites.map((s) => s.id), ["a1", "a2", "a3", "a4", "a5"]);
  eq([p.count(), p.summary(), p.$("undo").hidden], [5, "Restored Minerva", true]);
  p.done();
});

test("panel", "pausing a site and the master switch", async () => {
  const p = await bootPanel();
  p.change(p.field("a1", "enabled"), false);
  await sleep(200);
  eq([p.card("a1").dataset.state, p.card("a1").querySelector(".chip").textContent, p.$("stat-live").textContent], ["off", "Paused", "0"]);
  eq((await p.saved()).sites[0].enabled, false);
  p.change(p.$("master"), false);
  await sleep(200);
  eq([p.$("master-label").textContent, p.card("a2").querySelector(".chip").textContent, p.$("stat-next").textContent, p.$("next").textContent], ["Off", "Off", "–", "Version preview · Paused"]);
  eq(p.$("activity-dot").hidden, true, "no attention dot while switched off");
  eq((await p.saved()).enabled, false);
  p.change(p.$("master"), true);
  await sleep(200);
  eq(p.card("a2").dataset.state, "warn");
  p.done();
});

test("panel", "Ping now and Ping all now", async () => {
  const p = await bootPanel();
  p.act("a3", "ping").click();
  await until(() => p.card("a3").dataset.state === "ok", 3000, "a3 to go live");
  eq(p.summary(), "Ping ok (HTTP 200) from the tab");
  p.$("ping-all").click();
  await until(() => p.summary().includes("answered"), 4000, "ping all to finish");
  eq(p.summary(), "4 of 4 answered with a live session");
  eq(p.$("ping-all").disabled, false);
  eq(p.errors, []);
  p.done();
});

test("panel", "settings save, and the interval beside Add only affects new sites", async () => {
  const p = await bootPanel();
  p.change(p.$("tab-style"), "pin");
  p.change(p.$("notify"), false);
  p.change(p.$("silent-audio"), false);
  p.change(p.$("auto-open"), false);
  await sleep(250);
  let s = await p.saved();
  eq([s.groupTabs, s.pinTabs, s.notify, s.silentAudio, s.autoOpen], [false, true, false, false, false]);
  p.change(p.$("interval"), "3600");
  await sleep(200);
  s = await p.saved();
  eq(s.defaultInterval, 3600);
  eq(s.sites.map((x) => x.interval), [120, 300, 600, 3600, 120], "existing sites untouched");
  await p.add("fresh.example.org");
  eq((await p.saved()).sites.pop().interval, 3600);
  p.done();
});

async function importInto(p, text) {
  const transfer = new p.win.DataTransfer();
  transfer.items.add(new p.win.File([text], "list.json", { type: "application/json" }));
  p.$("import-file").files = transfer.files;
  p.$("import-file").dispatchEvent(new p.win.Event("change", { bubbles: true }));
  await sleep(350);
}

test("panel", "import adds what is new and skips the rest", async () => {
  const p = await bootPanel();
  await importInto(p, JSON.stringify({ sites: [{ url: "new-one.example.org", id: "a1" }, "new-two.example.org", { url: "https://europa.eu/x" }, { url: "not a url" }, null, 7] }));
  eq([p.count(), p.summary()], [7, "Imported 2 sites, skipped 4 already here or unreadable"]);
  const ids = (await p.saved()).sites.map((s) => s.id);
  eq(new Set(ids).size, ids.length, "an imported id never collides with an existing one");
  p.done();
});

test("panel", "import refuses things that are not a list", async () => {
  const p = await bootPanel();
  for (const junk of ["not json at all", "{}", '"text"', "null", '{"sites":"x"}']) {
    await importInto(p, junk);
    eq([p.count(), p.summary()], [5, "That file could not be read as a Keep Tabs Alive list"], junk);
  }
  await importInto(p, "[]");
  eq([p.count(), p.summary()], [5, "Imported 0 sites"]);
  eq(p.errors, []);
  p.done();
});

test("panel", "top-bar icons open Recent activity and Settings as their own pages", async () => {
  const p = await bootPanel();
  const shown = () => ["main", "activity", "settings"].filter((v) => !p.$("view-" + v).hidden);
  const visible = (el) => el.getClientRects().length > 0;
  eq(shown(), ["main"], "your sites come first");
  ok(!visible(p.$("log")) && !visible(p.$("notify")), "the log and settings are not on the main page");
  ok(visible(p.$("sites")));

  p.$("nav-activity").click();
  eq(shown(), ["activity"]);
  ok(visible(p.$("log")) && !visible(p.$("sites")) && !visible(p.$("notify")));
  eq([p.$("nav-activity").getAttribute("aria-pressed"), p.$("nav-settings").getAttribute("aria-pressed")], ["true", "false"]);
  ok(p.doc.activeElement.matches('#view-activity button[data-view="main"]'), "focus moves to the back arrow");
  ok(visible(p.$("master")) || visible(p.$("master-label")), "the top bar stays");

  ok(!visible(p.$("export")) && !visible(p.$("import")), "Export and Import are not on the activity page");
  p.$("nav-settings").click();
  eq(shown(), ["settings"], "straight from one page to the other");
  ok(visible(p.$("export")) && visible(p.$("import")), "Export and Import live on the settings page");
  ok(p.$("view-settings").contains(p.$("export")) && p.$("view-settings").contains(p.$("import-file")));
  ok(!p.$("view-main").contains(p.$("export")) && !p.$("view-main").contains(p.$("import")), "and no longer on the main page");
  ok(visible(p.$("notify")) && visible(p.$("tab-style")) && visible(p.$("manage")) && !visible(p.$("log")));
  ok(p.$("next").textContent.includes("Checks every 30 seconds"));

  p.doc.querySelector('#view-settings button[data-view="main"]').click();
  eq(shown(), ["main"], "the back arrow returns");
  ok(p.doc.activeElement === p.$("nav-settings"), "focus goes back to the icon you came in by");
  eq(p.$("nav-settings").getAttribute("aria-pressed"), "false");

  p.$("nav-activity").click();
  p.$("nav-activity").click();
  eq(shown(), ["main"], "pressing the same icon again closes its page");

  p.$("nav-settings").click();
  await sleep(2400);
  eq(shown(), ["settings"], "the 2-second refresh does not throw you back to the main page");
  p.change(p.$("notify"), false);
  await sleep(200);
  eq([(await p.saved()).notify, shown()], [false, ["settings"]]);
  eq(p.errors, []);
  p.done();
});

test("panel", "the activity icon shows a dot only when a site needs attention", async () => {
  const p = await bootPanel();
  eq(p.$("activity-dot").hidden, false, "two sites are in trouble in the sample data");
  p.done();
  const empty = await bootPanel("?empty");
  eq(empty.$("activity-dot").hidden, true);
  empty.done();
});

test("panel", "the activity page shows the whole log, not just the newest few", async () => {
  const p = await bootPanel();
  const entries = Array.from({ length: 80 }, (_, i) => ({ t: Date.now() - i * 1000, type: "ping", host: "site " + i, ok: i % 3 !== 0, error: "x" }));
  await p.win.chrome.storage.session.set({ ktapLog: entries });
  await sleep(200);
  eq(p.doc.querySelectorAll("#log li").length, 80);
  p.done();
});

test("panel", "clearing the log", async () => {
  const p = await bootPanel();
  ok(p.doc.querySelectorAll("#log li").length >= 5);
  p.$("clear-log").click();
  await sleep(150);
  eq(p.doc.querySelectorAll("#log li").length, 1);
  ok(p.doc.querySelector("#log li").textContent.startsWith("Nothing yet"));
  p.done();
});

/* ================================================================== runner */

async function run() {
  const out = document.getElementById("out");
  const results = { passed: 0, failed: 0, failures: [], done: false };
  window.__results = results;
  let section = null;
  const savedChrome = window.chrome;
  for (const t of tests) {
    if (t.group !== section) {
      section = t.group;
      const h = document.createElement("h2");
      h.textContent = section;
      out.appendChild(h);
    }
    const row = document.createElement("div");
    row.className = "t";
    row.textContent = t.name;
    out.appendChild(row);
    try {
      await t.fn();
      results.passed += 1;
      row.classList.add("pass");
    } catch (error) {
      results.failed += 1;
      const message = String((error && error.message) || error);
      results.failures.push(t.group + " > " + t.name + ": " + message);
      row.classList.add("fail");
      const why = document.createElement("pre");
      why.textContent = message;
      row.appendChild(why);
    }
    window.fetch = realFetch;
    window.setTimeout = realSetTimeout;
    window.chrome = savedChrome;
    document.querySelectorAll("iframe").forEach((frame) => frame.remove());
  }
  results.done = true;
  const total = document.getElementById("total");
  total.textContent = results.failed ? `${results.failed} failed, ${results.passed} passed` : `All ${results.passed} tests passed`;
  total.className = results.failed ? "fail" : "pass";
}

run();
