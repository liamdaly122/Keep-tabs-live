/* A stand-in for the chrome.* extension APIs, for dev/tests.js.
   It keeps tabs, storage, alarms and notifications in memory, records every call
   that matters, and lets a test decide how a tab answers a ping. */

function event() {
  const fns = [];
  return {
    fns: fns,
    addListener: (fn) => {
      if (!fns.includes(fn)) fns.push(fn);
    },
    removeListener: (fn) => {
      const i = fns.indexOf(fn);
      if (i >= 0) fns.splice(i, 1);
    },
    hasListener: (fn) => fns.includes(fn),
    fire: (...args) => fns.slice().map((fn) => fn(...args))
  };
}

const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

/* "https://host/*" style patterns, which is all the extension ever asks for */
function patternMatches(pattern, url) {
  if (pattern === "*://*/*") return /^https?:\/\//.test(url);
  const m = /^(\*|https?):\/\/([^/]+)\/\*$/.exec(pattern);
  if (!m) throw new Error("Invalid url pattern '" + pattern + "'");
  let u;
  try {
    u = new URL(url);
  } catch (e) {
    return false;
  }
  if (m[1] !== "*" && u.protocol !== m[1] + ":") return false;
  return u.hostname === m[2];
}

export function createChrome(options) {
  const opts = options || {};
  const id = opts.id || "testextensionid";
  const calls = [];
  const note = (name, ...args) => calls.push([name, ...clone(args)]);
  const store = { local: clone(opts.local) || {}, session: clone(opts.session) || {} };
  const tabs = (opts.tabs || []).map((tab, i) =>
    Object.assign({ id: i + 1, windowId: 1, active: false, discarded: false, status: "complete", title: "" }, tab)
  );
  let nextTabId = 1000;
  let nextGroupId = 100;
  const groups = (opts.groups || []).map((group) => Object.assign({ title: "", windowId: 1, collapsed: false }, group));
  const alarms = {};
  const notifications = {};
  const badge = { text: "", color: "", title: "" };
  const onChanged = event();

  const area = (name) => ({
    get(keys, callback) {
      const out = {};
      const list = keys == null ? Object.keys(store[name]) : [].concat(keys);
      for (const key of list) if (key in store[name]) out[key] = clone(store[name][key]);
      if (typeof callback === "function") {
        Promise.resolve().then(() => callback(out));
        return undefined;
      }
      return Promise.resolve(out);
    },
    async set(obj) {
      const changes = {};
      for (const key of Object.keys(obj)) {
        changes[key] = { oldValue: clone(store[name][key]), newValue: clone(obj[key]) };
        store[name][key] = clone(obj[key]);
      }
      onChanged.fire(changes, name);
    }
  });

  const chrome = {
    storage: { local: area("local"), session: area("session"), onChanged: onChanged },
    runtime: {
      id: id,
      lastError: undefined,
      getURL: (path) => "chrome-extension://" + id + "/" + (path || ""),
      getManifest: () => ({ version: "test" }),
      onInstalled: event(),
      onStartup: event(),
      onMessage: event(),
      sendMessage: async () => undefined
    },
    alarms: {
      onAlarm: event(),
      get: async (name) => alarms[name],
      create: async (name, info) => {
        note("alarms.create", name, info);
        alarms[name] = Object.assign({ name: name }, info);
      }
    },
    action: {
      setBadgeText: async (d) => {
        badge.text = d.text;
      },
      setBadgeBackgroundColor: async (d) => {
        badge.color = d.color;
      },
      setTitle: async (d) => {
        badge.title = d.title;
      }
    },
    notifications: {
      onClicked: event(),
      create: async (noteId, info) => {
        note("notifications.create", noteId, info);
        notifications[noteId] = info;
        return noteId;
      },
      clear: async (noteId) => {
        note("notifications.clear", noteId);
        delete notifications[noteId];
        return true;
      }
    },
    windows: {
      update: async (windowId, info) => {
        note("windows.update", windowId, info);
      }
    },
    tabGroups: {
      query: async (q) => groups.filter((g) => (!q.title || g.title === q.title) && (q.windowId == null || g.windowId === q.windowId)),
      get: async (groupId) => {
        const group = groups.find((g) => g.id === groupId);
        if (!group) throw new Error("No group with id: " + groupId);
        return Object.assign({}, group);
      },
      update: async (groupId, info) => {
        note("tabGroups.update", groupId, info);
        const group = groups.find((g) => g.id === groupId);
        if (group) Object.assign(group, info);
        return group;
      }
    },
    scripting: {
      executeScript: async (details) => {
        note("scripting.executeScript", details);
        if (opts.onInject) return opts.onInject(details);
        return [];
      }
    },
    tabs: {
      async query(q) {
        note("tabs.query", q);
        if (opts.failPatternQuery && q && q.url) throw new Error("Invalid url pattern");
        return tabs
          .filter((tab) => {
            if (q && q.url && !patternMatches(q.url, tab.url || "")) return false;
            if (q && q.active !== undefined && tab.active !== q.active) return false;
            return true;
          })
          .map((tab) => Object.assign({}, tab));
      },
      async get(tabId) {
        const tab = tabs.find((t) => t.id === tabId);
        if (!tab) throw new Error("No tab with id: " + tabId);
        return Object.assign({}, tab);
      },
      async create(info) {
        note("tabs.create", info);
        if (opts.failCreate) throw new Error("Tabs cannot be created right now");
        const tab = {
          id: nextTabId++,
          windowId: 1,
          url: info.url,
          active: !!info.active,
          pinned: !!info.pinned,
          discarded: false,
          status: "complete",
          title: ""
        };
        if (opts.onCreate) opts.onCreate(tab);
        tabs.push(tab);
        return Object.assign({}, tab);
      },
      async reload(tabId) {
        note("tabs.reload", tabId);
        const tab = tabs.find((t) => t.id === tabId);
        if (!tab) throw new Error("No tab with id: " + tabId);
        tab.discarded = false;
      },
      async update(tabId, info) {
        note("tabs.update", tabId, info);
        const tab = tabs.find((t) => t.id === tabId);
        if (!tab) throw new Error("No tab with id: " + tabId);
        Object.assign(tab, info);
        return Object.assign({}, tab);
      },
      async group(info) {
        note("tabs.group", info);
        let groupId = info.groupId;
        if (groupId == null) {
          groupId = nextGroupId++;
          const first = tabs.find((t) => t.id === info.tabIds[0]);
          groups.push({ id: groupId, title: "", windowId: first ? first.windowId : 1 });
        }
        for (const tabId of info.tabIds) {
          const tab = tabs.find((t) => t.id === tabId);
          if (tab) {
            tab.groupId = groupId;
            tab.pinned = false;
          }
        }
        return groupId;
      },
      async sendMessage(tabId, message) {
        note("tabs.sendMessage", tabId, message);
        if (!tabs.some((t) => t.id === tabId)) throw new Error("No tab with id: " + tabId);
        if (!opts.onTabMessage) throw new Error("Could not establish connection. Receiving end does not exist.");
        return opts.onTabMessage(tabId, message);
      }
    }
  };

  /* test-side handles */
  const sender = { id: id, url: chrome.runtime.getURL("popup.html") };
  return {
    chrome: chrome,
    calls: calls,
    store: store,
    tabs: tabs,
    groups: groups,
    alarms: alarms,
    notifications: notifications,
    badge: badge,
    opts: opts,
    count: (name) => calls.filter((c) => c[0] === name).length,
    last: (name) => calls.filter((c) => c[0] === name).pop(),
    /* delivers a message the way Chrome would, resolving with the reply */
    send(message, from) {
      return new Promise((resolve) => {
        let async = false;
        for (const fn of chrome.runtime.onMessage.fns.slice()) {
          if (fn(message, from || sender, resolve) === true) async = true;
        }
        if (!async) resolve(undefined);
      });
    }
  };
}
