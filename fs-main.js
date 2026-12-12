// Runs in the page's own JS world, in every frame. While a WatchTogether room is active,
// a player asking for fullscreen on a bare <video> or from inside an embedded player
// (iframe) would hide the chat. Instead we ask the top page to do a "fullscreen with chat":
// the whole page goes fullscreen and the player is stretched to fill it.
(() => {
  if (window.__wtFsPatched) return;
  window.__wtFsPatched = true;

  const TOP = window === window.top;
  const active = () => document.documentElement.hasAttribute('data-wt-room');
  const ask = (what) => window.top.postMessage({ __wt: what }, '*');

  function redirect(el) {
    if (!active()) return false;
    if (!TOP) { ask('fs-toggle'); return true; }            // embedded player
    if (el && el.tagName === 'VIDEO') { ask('fs-video'); return true; } // bare video in the page
    return false;                                            // a container: chat can live inside it
  }

  // The extension's own fullscreen requests are made from here, in the page's world:
  // Chrome may refuse them from the extension's isolated script.
  const origRequest = Element.prototype.requestFullscreen;
  if (TOP) {
    window.addEventListener('message', (e) => {
      if (e.source !== window || !e.data || e.data.__wt !== 'fs-do') return;
      const done = (ok, error) => window.postMessage({ __wt: 'fs-result', id: e.data.id, ok, error }, '*');
      origRequest.call(document.documentElement).then(() => done(true), (err) => done(false, String(err)));
    });
  }

  const P = Element.prototype;
  for (const name of ['requestFullscreen', 'webkitRequestFullscreen', 'webkitRequestFullScreen']) {
    const orig = P[name];
    if (typeof orig !== 'function') continue;
    P[name] = function (...args) {
      if (redirect(this)) return name === 'requestFullscreen' ? Promise.resolve() : undefined;
      return orig.apply(this, args);
    };
  }
  const D = Document.prototype;
  for (const name of ['exitFullscreen', 'webkitExitFullscreen', 'webkitCancelFullScreen']) {
    const orig = D[name];
    if (typeof orig !== 'function') continue;
    D[name] = function (...args) {
      if (!TOP && active() && !document.fullscreenElement) { ask('fs-exit'); return name === 'exitFullscreen' ? Promise.resolve() : undefined; }
      return orig.apply(this, args);
    };
  }
})();
