/* Keep Tabs Alive - page world script.

   Runs in the website's own JavaScript world, so it can change things the
   isolated content script cannot: it makes document.visibilityState,
   document.hidden and document.hasFocus() report an active page, and it fires
   focus and visibilitychange events. Some web apps watch those and show a "still
   there?" prompt or drop the session the moment the tab is backgrounded.

   It does nothing at all until keeper.js says this page belongs to a site you
   are watching, and it hands the real values back the moment you stop.

   The content script (keeper.js) talks to this file with window.postMessage,
   which works across a world boundary because both are in the same page.
*/

(() => {
  "use strict";

  if (window.__ktapPatch) return;
  try {
    Object.defineProperty(window, "__ktapPatch", { value: true });
  } catch (e) {
    return;
  }

  let enabled = false;
  let patched = false;

  const proto = Document.prototype;
  const realState = Object.getOwnPropertyDescriptor(proto, "visibilityState");
  const realHidden = Object.getOwnPropertyDescriptor(proto, "hidden");
  const realHasFocus = proto.hasFocus;

  function patchDocumentState() {
    if (patched) return;
    patched = true;

    try {
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => (enabled || !realState ? "visible" : realState.get.call(document))
      });
    } catch (e) {
      /* some pages freeze document, nothing we can do */
    }

    try {
      Object.defineProperty(document, "hidden", {
        configurable: true,
        get: () => (enabled || !realHidden ? false : realHidden.get.call(document))
      });
    } catch (e) {
      /* ignore */
    }

    try {
      document.hasFocus = () => (enabled || !realHasFocus ? true : realHasFocus.call(document));
    } catch (e) {
      /* ignore */
    }
  }

  function broadcast() {
    const init = { bubbles: false, cancelable: false };
    try {
      window.dispatchEvent(new Event("focus", init));
      document.dispatchEvent(new Event("visibilitychange", init));
      window.dispatchEvent(new FocusEvent("focusin", init));
    } catch (e) {
      /* ignore */
    }
    /* many apps listen on window for any input event as an idle reset */
    try {
      window.dispatchEvent(new Event("scroll", { bubbles: false }));
    } catch (e) {
      /* ignore */
    }
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || typeof data !== "object" || !data.__ktap) return;

    if (data.type === "ktap-visibility") {
      const next = data.enabled === true;
      if (next) patchDocumentState();
      const changed = next !== enabled;
      enabled = next;
      if (enabled) broadcast();
      else if (changed) {
        /* let the page see the real state again */
        try {
          document.dispatchEvent(new Event("visibilitychange"));
        } catch (e) {
          /* ignore */
        }
      }
    }

    if (data.type === "ktap-poke" && enabled) broadcast();
  });
})();
