/* Keep Tabs Alive - content script.
   Injected into every http and https page in your profile, but inert unless the
   page belongs to a site you have added. It checks your list once when the page
   loads and again whenever the list changes. On a watched page it:

   - asks patch-main.js to report the page as visible and focused
   - plays a silent looping audio track, which marks the tab as audible. Chrome
     does not throttle timers in audible tabs and does not discard them, which is
     what makes 24/7 possible. It is muted by gain, so you hear nothing.

   and each time the background worker sends a "ktap-ping" it:

   - fetches your ping URL (or the page itself) from inside the page, so the real
     session cookie goes with it
   - wakes the page's own idle timer with synthetic mouse and key events. This is
     skipped while you are actually looking at the tab, and it never clicks
     anything: a blind click on a page you cannot see is how things get deleted.

   Visibility has to be changed in the page's own JavaScript world, which is why
   patch-main.js exists. The two scripts talk over window messages.
*/

(() => {
  "use strict";

  /* When the extension is reloaded or updated, the copy of this script already
     in the page is cut off from it for good. So a new copy always takes over
     from an old one, rather than deferring to it. */
  if (typeof window.__ktapDispose === "function") {
    try {
      window.__ktapDispose();
    } catch (e) {
      /* ignore */
    }
  }

  const FETCH_TIMEOUT = 15000;

  let active = false;
  let wantAudio = false;
  let visibleFlag = false;
  let audioCtx = null;

  /* ------------------------------------------------------------ helpers */

  function post(type, payload) {
    const origin = window.location.origin;
    try {
      window.postMessage(
        Object.assign({ __ktap: true, type: type }, payload || {}),
        origin && origin !== "null" ? origin : "*"
      );
    } catch (e) {
      /* ignore */
    }
  }

  function matches(site, href) {
    let page;
    let base;
    try {
      page = new URL(href);
      base = new URL(site.url);
    } catch (e) {
      return false;
    }
    if (page.origin !== base.origin) return false;
    if (site.mode === "exact") return page.pathname + page.search === base.pathname + base.search;
    if (site.mode === "prefix") {
      const prefix = base.pathname.replace(/\/+$/, "");
      return prefix === "" || page.pathname === prefix || page.pathname.startsWith(prefix + "/");
    }
    return true;
  }

  function rank(site) {
    if (site.mode === "exact") return 1e6;
    if (site.mode !== "prefix") return 0;
    try {
      return 1 + new URL(site.url).pathname.replace(/\/+$/, "").length;
    } catch (e) {
      return 0;
    }
  }

  /* The isolated world sees the real values, whatever patch-main.js reports. */
  function userIsHere() {
    return document.visibilityState === "visible" && document.hasFocus();
  }

  /* ------------------------------------------------------ synthetic input */

  function fireMouseMove(x, y) {
    const target = document.elementFromPoint(x, y) || document.body || document.documentElement;
    if (!target) return;
    const init = {
      bubbles: true,
      cancelable: true,
      view: window,
      clientX: x,
      clientY: y,
      screenX: x,
      screenY: y,
      pointerType: "mouse",
      isPrimary: true,
      button: -1,
      buttons: 0
    };
    try {
      target.dispatchEvent(new PointerEvent("pointermove", init));
      target.dispatchEvent(new MouseEvent("mousemove", init));
    } catch (e) {
      /* ignore */
    }
  }

  function fireKey(key, code, keyCode) {
    const init = { bubbles: true, cancelable: true, key: key, code: code, keyCode: keyCode, which: keyCode, view: window };
    const target = document.body || document.documentElement;
    if (!target) return;
    for (const name of ["keydown", "keyup"]) {
      try {
        target.dispatchEvent(new KeyboardEvent(name, init));
      } catch (e) {
        /* ignore */
      }
    }
  }

  function simulateActivity() {
    const x = 20 + Math.round(Math.random() * Math.max(1, window.innerWidth - 40));
    const y = 20 + Math.round(Math.random() * Math.max(1, window.innerHeight - 40));
    fireMouseMove(x, y);
    fireMouseMove(x + 3, y + 2);
    /* Shift on its own does nothing in any app, but counts as a key press */
    fireKey("Shift", "ShiftLeft", 16);
  }

  /* One pixel down and straight back, so your place on the page is kept. */
  function nudgeScroll() {
    try {
      const x = window.scrollX;
      const y = window.scrollY;
      window.scrollTo(x, y + 1);
      window.scrollTo(x, y);
    } catch (e) {
      /* ignore */
    }
  }

  /* ------------------------------------------------------------ audio */

  function startAudio() {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    try {
      if (!audioCtx) {
        audioCtx = new Ctx();
        const gain = audioCtx.createGain();
        gain.gain.value = 0.0001;
        gain.connect(audioCtx.destination);
        const oscillator = audioCtx.createOscillator();
        oscillator.connect(gain);
        oscillator.start(0);
      }
      if (audioCtx.state === "suspended") audioCtx.resume().catch(() => {});
    } catch (e) {
      audioCtx = null;
    }
  }

  function stopAudio() {
    if (!audioCtx) return;
    try {
      audioCtx.close();
    } catch (e) {
      /* ignore */
    }
    audioCtx = null;
  }

  /* ------------------------------------------------------------- lock */

  /* Chrome does not freeze a page that is holding a Web Lock, so a watched page
     holds one for as long as it is watched. The name is unique to this page, so
     nothing ever waits on it. Only available on https pages. */
  let releaseLock = null;

  function holdLock() {
    if (releaseLock) return;
    try {
      if (!navigator.locks || typeof navigator.locks.request !== "function") return;
      let release;
      const held = new Promise((resolve) => {
        release = resolve;
      });
      releaseLock = release;
      const name = "ktap-keep-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
      navigator.locks.request(name, () => held).catch(() => {});
    } catch (e) {
      releaseLock = null;
    }
  }

  function dropLock() {
    if (!releaseLock) return;
    releaseLock();
    releaseLock = null;
  }

  /* ------------------------------------------------------- on and off */

  function apply(site, silentAudio) {
    active = !!site;
    wantAudio = active && silentAudio !== false;

    if (active) holdLock();
    else dropLock();

    const visible = active && site.visibility !== false;
    if (visible !== visibleFlag) {
      visibleFlag = visible;
      post("ktap-visibility", { enabled: visible });
    }

    if (wantAudio) startAudio();
    else stopAudio();
  }

  function evaluate() {
    try {
      chrome.storage.local.get("ktap", (bag) => {
        if (chrome.runtime.lastError) return;
        const settings = (bag && bag.ktap) || {};
        const sites = Array.isArray(settings.sites) ? settings.sites : [];
        /* when two entries on one host both match, the page belongs to the more
           specific one: an exact page, then the longest section, then the site */
        let owner = null;
        for (const s of sites) {
          if (!s || !matches(s, window.location.href)) continue;
          if (!owner || rank(s) > rank(owner)) owner = s;
        }
        const on = settings.enabled !== false && owner && owner.enabled !== false;
        apply(on ? owner : null, settings.silentAudio);
      });
    } catch (e) {
      /* the extension was reloaded and this copy is orphaned */
    }
  }

  /* --------------------------------------------------------- keep-alive */

  async function keepAlive(site) {
    const target = site.pingUrl || window.location.href;
    let sameOrigin = true;
    try {
      sameOrigin = new URL(target, window.location.href).origin === window.location.origin;
    } catch (e) {
      /* fetch will report it */
    }

    const started = performance.now();
    const result = { ok: false, status: 0, where: "tab", pageUrl: window.location.href };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT);

    try {
      const options = {
        method: site.pingMethod || "GET",
        credentials: "include",
        cache: "no-store",
        signal: controller.signal
      };
      if (sameOrigin) {
        options.headers = { Accept: "*/*", "X-KTap-Keepalive": "1" };
      } else {
        /* another origin will not let us read the reply, and custom headers
           would trigger a preflight it does not answer. The request and its
           cookies still go, which is all a keep-alive needs. */
        options.mode = "no-cors";
      }
      const response = await fetch(target, options);
      result.status = response.status;
      result.opaque = response.type === "opaque";
      result.redirected = !!response.redirected;
      result.finalUrl = response.url || "";
      result.ok = result.opaque || (response.status > 0 && response.status < 500);
      try {
        /* read the body so the request is properly completed */
        await response.arrayBuffer();
      } catch (e) {
        /* ignore body errors */
      }
    } catch (error) {
      result.error =
        error && error.name === "AbortError"
          ? "timed out after " + FETCH_TIMEOUT / 1000 + "s"
          : String((error && error.message) || error);
    } finally {
      clearTimeout(timer);
    }

    result.ms = Math.round(performance.now() - started);

    /* wake the page's own idle timer, but leave the page alone while it is in use */
    if (!userIsHere()) {
      if (site.simulate !== false) simulateActivity();
      if (site.scroll) nudgeScroll();
      post("ktap-poke", {});
    }

    return result;
  }

  /* --------------------------------------------------------------- wiring */

  function onMessage(message, sender, sendResponse) {
    if (!message || message.type !== "ktap-ping") return false;
    /* only the extension itself may ask for a ping */
    if (sender && sender.id && sender.id !== chrome.runtime.id) return false;
    const site = message.site && typeof message.site === "object" ? message.site : {};
    apply(site, site.silentAudio);
    keepAlive(site).then(sendResponse, (error) =>
      sendResponse({ ok: false, where: "tab", error: String((error && error.message) || error) })
    );
    return true;
  }

  function onStorage(changes, area) {
    if (area === "local" && changes.ktap) evaluate();
  }

  /* Chrome will not start an audio context until the page has had a real user
     gesture. Start-Chrome.ps1 passes --autoplay-policy=no-user-gesture-required
     to avoid that; without the flag, the first click or keypress on a watched
     page unlocks it. */
  function onGesture() {
    if (wantAudio) startAudio();
  }

  const gestureOptions = { capture: true, passive: true };
  const gestures = ["pointerdown", "keydown"];

  window.__ktapDispose = () => {
    apply(null, false);
    for (const eventName of gestures) window.removeEventListener(eventName, onGesture, gestureOptions);
    try {
      chrome.runtime.onMessage.removeListener(onMessage);
      chrome.storage.onChanged.removeListener(onStorage);
    } catch (e) {
      /* already cut off from the extension */
    }
  };

  try {
    chrome.runtime.onMessage.addListener(onMessage);
    chrome.storage.onChanged.addListener(onStorage);
  } catch (e) {
    /* no extension to talk to: stay inert */
    return;
  }
  for (const eventName of gestures) window.addEventListener(eventName, onGesture, gestureOptions);

  evaluate();
})();
