(() => {
  // After an extension update, the old copy of this script may still be on the page but dead.
  // Only skip loading if a *living* copy is already here.
  if (window.__wtAlive && window.__wtAlive()) return;
  const alive = () => { try { return !!chrome.runtime.id; } catch { return false; } };
  window.__wtAlive = alive;

  const TOP = window === window.top;
  const IS_NETFLIX = location.hostname.endsWith('netflix.com');
  const EVENTS = ['play', 'pause', 'seeked', 'ratechange'];

  let room = { state: 'idle' };
  let myName = 'Me';
  let video = null;
  let lastApplied = null; // {time, paused, at} — used to ignore echoes of remote commands
  let pendingRemote = null;
  const timers = [];

  chrome.storage.local.get('name').then(({ name }) => { if (name) myName = name; });
  chrome.storage.onChanged.addListener((c) => { if (c.name) myName = c.name.newValue || 'Me'; });

  function setRoom(s) {
    room = s || { state: 'idle' };
    document.documentElement.toggleAttribute('data-wt-room', inRoom());
    if (TOP && !inRoom()) theater.exit();
  }

  const send = (msg) => { if (alive()) chrome.runtime.sendMessage({ kind: 'local', msg }).catch(() => {}); };
  const inRoom = () => !!(room && room.role && room.state !== 'idle');
  const connected = () => inRoom() && room.state === 'connected';
  const fmt = (t) => {
    t = Math.max(0, Math.floor(t || 0));
    const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
    return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s).padStart(2, '0');
  };

  // ---------------------------------------------------------------- video sync
  function pickVideo() {
    let best = null, area = 0;
    for (const v of document.querySelectorAll('video')) {
      if (v.closest && v.closest('#watchtogether-root')) continue;
      const r = v.getBoundingClientRect();
      const a = r.width * r.height;
      if (r.width >= 200 && a > area) { best = v; area = a; }
    }
    return best;
  }

  function bind() {
    if (!alive()) return shutdown();
    const v = pickVideo();
    if (v === video) return;
    if (video) EVENTS.forEach((ev) => video.removeEventListener(ev, onLocal));
    video = v;
    if (video) {
      EVENTS.forEach((ev) => video.addEventListener(ev, onLocal));
      if (pendingRemote) { const p = pendingRemote; pendingRemote = null; apply(p); }
    }
  }
  timers.push(setInterval(bind, 1500));
  bind();

  function shutdown() {
    timers.forEach(clearInterval);
    if (video) EVENTS.forEach((ev) => video.removeEventListener(ev, onLocal));
    video = null;
  }

  function snapshot(event) {
    return { type: 'sync', event, time: video.currentTime, paused: video.paused, rate: video.playbackRate };
  }

  function isEcho() {
    if (!lastApplied) return false;
    const age = (Date.now() - lastApplied.at) / 1000;
    if (age > 3) return false;
    const expected = lastApplied.time + (lastApplied.paused ? 0 : age);
    return video.paused === lastApplied.paused && Math.abs(video.currentTime - expected) < 1.2;
  }

  function onLocal(e) {
    if (!connected() || !video) return;
    if (isEcho()) return;
    send(snapshot(e.type));
  }

  function seek(t) {
    if (IS_NETFLIX) window.postMessage({ __wt: 'seek', time: t }, '*');
    else video.currentTime = t;
  }

  async function apply(m) {
    if (!video) { pendingRemote = m; return; }
    const target = m.time + (m.paused ? 0 : 0.25); // small allowance for network delay
    const threshold = m.type === 'tick' ? 2.0 : 0.7;
    lastApplied = { time: target, paused: m.paused, at: Date.now() };
    if (Math.abs(video.currentTime - target) > threshold) seek(target);
    if (m.rate && video.playbackRate !== m.rate) video.playbackRate = m.rate;
    if (m.paused && !video.paused) video.pause();
    if (!m.paused && video.paused) {
      try { await video.play(); hideTapPrompt(); }
      catch { showTapPrompt(); } // browser blocked autoplay until the user clicks
    }
  }

  // The host sends a heartbeat so small drifts get corrected.
  timers.push(setInterval(() => {
    if (connected() && room.role === 'host' && video) send({ ...snapshot('tick'), type: 'tick' });
  }, 4000));

  // "Click to sync" prompt, shown in the frame that owns the video.
  let tapEl = null;
  function showTapPrompt() {
    if (tapEl) return;
    tapEl = document.createElement('button');
    tapEl.innerHTML = '<span style="display:inline-grid;place-items:center;width:28px;height:28px;border-radius:50%;background:rgba(255,255,255,.2);margin-right:10px">▶</span>Join playback';
    Object.assign(tapEl.style, {
      position: 'fixed', left: '50%', top: '50%', transform: 'translate(-50%,-50%)', zIndex: 2147483647,
      display: 'flex', alignItems: 'center', padding: '12px 22px 12px 12px', fontSize: '15px', fontWeight: '600',
      borderRadius: '999px', border: '1px solid rgba(255,255,255,.15)', cursor: 'pointer', color: '#fff',
      background: 'linear-gradient(135deg,#f43f5e,#8b5cf6)', boxShadow: '0 12px 40px rgba(0,0,0,.5)',
      fontFamily: '-apple-system,BlinkMacSystemFont,Inter,system-ui,sans-serif',
    });
    tapEl.onclick = async () => {
      hideTapPrompt();
      lastApplied = { time: video.currentTime, paused: false, at: Date.now() };
      try { await video.play(); } catch {}
    };
    (document.fullscreenElement || document.body).appendChild(tapEl);
  }
  function hideTapPrompt() { if (tapEl) { tapEl.remove(); tapEl = null; } }

  // ---------------------------------------------------------------- messages
  chrome.runtime.onMessage.addListener((m, _sender, reply) => {
    if (m.kind === 'ping') { reply({ ok: true }); return; }
    if (m.kind === 'status') {
      const wasConnected = connected();
      setRoom(m.state);
      if (TOP) ui.update(wasConnected);
      return;
    }
    if (m.kind !== 'remote') return;
    const msg = m.msg || {};
    const who = room.partner || 'Partner';
    switch (msg.type) {
      case 'hello':
        if (video && room.role === 'host') send({ ...snapshot('state'), type: 'state' });
        if (TOP) ui.system(`${msg.name || 'Partner'} joined`, 'heart');
        break;
      case 'state':
      case 'tick':
        apply(msg);
        break;
      case 'sync':
        apply(msg);
        if (TOP) {
          const map = {
            play: ['play', `${who} pressed play · ${fmt(msg.time)}`],
            pause: ['pause', `${who} paused · ${fmt(msg.time)}`],
            seeked: ['seek', `${who} jumped to ${fmt(msg.time)}`],
            ratechange: ['speed', `${who} set speed to ${msg.rate}×`],
          }[msg.event];
          if (map) { ui.system(map[1], map[0]); ui.toast(map[1], map[0]); }
        }
        break;
      case 'chat':
        if (TOP) ui.chat(msg.name || who, msg.text);
        break;
      case 'typing':
        if (TOP) ui.typing(msg.name || who);
        break;
      case 'reaction':
        if (TOP) ui.float(msg.emoji);
        break;
    }
  });

  // ---------------------------------------------------------------- fullscreen with chat (top frame)
  // The player (a <video> or the iframe holding it) is stretched over the page, everything
  // else is hidden, and the whole page goes fullscreen, so the chat stays on top.
  const theater = (() => {
    let target = null, anc = [], styleEl = null, switching = false;
    const CSS = `
      html[data-wt-theater] body * { visibility: hidden !important; }
      html[data-wt-theater] [data-wt-target], html[data-wt-theater] [data-wt-target] * { visibility: visible !important; }
      html[data-wt-theater] [data-wt-target] { position: fixed !important; inset: 0 !important; width: 100vw !important; height: 100vh !important;
        max-width: none !important; max-height: none !important; margin: 0 !important; border: 0 !important; border-radius: 0 !important;
        transform: none !important; z-index: 2147483646 !important; background: #000 !important; object-fit: contain !important; }
      html[data-wt-theater] [data-wt-anc] { transform: none !important; filter: none !important; perspective: none !important;
        contain: none !important; will-change: auto !important; clip-path: none !important; backdrop-filter: none !important; }
      html[data-wt-theater], html[data-wt-theater] body { overflow: hidden !important; background: #000 !important; }`;

    function mainPlayer() {
      let best = null, area = 0;
      for (const el of document.querySelectorAll('video, iframe')) {
        if (el.closest('#watchtogether-root')) continue;
        const r = el.getBoundingClientRect();
        const a = r.width * r.height * (el.tagName === 'VIDEO' ? 1.2 : 1);
        if (r.width >= 200 && a > area) { best = el; area = a; }
      }
      return best;
    }
    // Ask fs-main.js (page world) to make <html> fullscreen; resolves true/false.
    function pageFullscreen() {
      return new Promise((resolve) => {
        const id = Math.random().toString(36).slice(2);
        const onMsg = (e) => {
          if (e.source !== window || !e.data || e.data.__wt !== 'fs-result' || e.data.id !== id) return;
          window.removeEventListener('message', onMsg);
          clearTimeout(t);
          resolve(e.data.ok);
        };
        // If the page-world helper isn't there, try directly.
        const t = setTimeout(() => {
          window.removeEventListener('message', onMsg);
          document.documentElement.requestFullscreen().then(() => resolve(true), () => resolve(false));
        }, 400);
        window.addEventListener('message', onMsg);
        window.postMessage({ __wt: 'fs-do', id }, '*');
      });
    }
    function frameOf(source) {
      const frames = [...document.querySelectorAll('iframe')];
      let w = source;
      for (let i = 0; w && i < 10; i++) {
        const f = frames.find((x) => x.contentWindow === w);
        if (f) return f;
        try { if (w.parent === w) break; w = w.parent; } catch { break; }
      }
      return null;
    }
    function enter(el, wantFullscreen = true) {
      el = el || mainPlayer();
      if (!el) { ui && ui.toast('No video found on this page', 'info'); return; }
      if (target && target !== el) exit(true);
      target = el;
      if (!styleEl) { styleEl = document.createElement('style'); styleEl.textContent = CSS; }
      (document.head || document.documentElement).appendChild(styleEl);
      el.setAttribute('data-wt-target', '');
      for (let p = el.parentElement; p && p !== document.documentElement; p = p.parentElement) { p.setAttribute('data-wt-anc', ''); anc.push(p); }
      document.documentElement.setAttribute('data-wt-theater', '');
      if (wantFullscreen && document.fullscreenElement !== document.documentElement) {
        const go = () => pageFullscreen().then((ok) => {
          if (!ok) document.documentElement.setAttribute('data-wt-fs-denied', '');
          // Not allowed without a fresh click (e.g. the video's own controls): fill the window instead.
          if (!ok) ui && ui.toast('Press ⌃⌘F (Mac) or F11 (Windows) for full screen', 'info');
        }).finally(() => { switching = false; });
        switching = true;
        if (document.fullscreenElement) document.exitFullscreen().then(go, go); else go();
      }
      ui && ui.setFsButton(true);
    }
    function exit(keepFullscreen) {
      if (!target) return;
      target.removeAttribute('data-wt-target');
      anc.forEach((a) => a.removeAttribute('data-wt-anc'));
      anc = []; target = null;
      document.documentElement.removeAttribute('data-wt-theater');
      if (styleEl) styleEl.remove();
      if (!keepFullscreen && document.fullscreenElement === document.documentElement) document.exitFullscreen().catch(() => {});
      ui && ui.setFsButton(false);
    }
    const isOn = () => !!target;
    return { enter, exit, isOn, isSwitching: () => switching, frameOf, toggle: (el) => (target ? exit() : enter(el)) };
  })();

  if (TOP) {
    // Requests forwarded by fs-main.js (the page's own player code).
    window.addEventListener('message', (e) => {
      const what = e.data && e.data.__wt;
      if (!inRoom() || !what || !String(what).startsWith('fs-')) return;
      if (what === 'fs-toggle') theater.isOn() ? theater.exit() : theater.enter(theater.frameOf(e.source));
      else if (what === 'fs-video') theater.isOn() ? theater.exit() : theater.enter(pickVideo());
      else if (what === 'fs-exit') theater.exit();
    });
    document.addEventListener('fullscreenchange', () => {
      const fs = document.fullscreenElement;
      if (theater.isSwitching()) return;
      if (!fs && theater.isOn()) { theater.exit(true); return; }
      // Something went fullscreen in a way that would hide the chat (the video's own
      // fullscreen button, or a player inside an iframe): switch to fullscreen with chat.
      if (inRoom() && fs && (fs.tagName === 'VIDEO' || fs.tagName === 'IFRAME')) theater.enter(fs);
    });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && theater.isOn() && !document.fullscreenElement) theater.exit(); }, true);
  }

  // ---------------------------------------------------------------- overlay UI (top frame only)
  const ui = TOP ? buildUI() : null;

  // Every frame asks for the room state: an embedded player that loads after you
  // connected must know it's in a room, or its play/pause would never be sent.
  chrome.runtime.sendMessage({ kind: 'content-hello' }).then((r) => {
    if (r && r.state) { setRoom(r.state); if (TOP) ui.update(false); }
  }).catch(() => {});

  if (TOP) {
    // Invite links look like  https://site/movie#wt=ABC123&wr=<relay settings>
    const match = location.hash.match(/[#&]wt=([A-Z0-9]{6})(?:&wr=([A-Za-z0-9_-]+))?/i);
    if (match) {
      let relay = null;
      if (match[2]) {
        try {
          const b = match[2].replace(/-/g, '+').replace(/_/g, '/');
          relay = JSON.parse(decodeURIComponent(escape(atob(b))));
        } catch {}
      }
      history.replaceState(null, '', location.href.replace(/[#&]wt=[A-Z0-9]{6}(&wr=[A-Za-z0-9_-]+)?/i, ''));
      chrome.runtime.sendMessage({ kind: 'join', code: match[1], relay }).catch(() => {});
    }
  }

  function buildUI() {
    document.querySelectorAll('#watchtogether-root').forEach((n) => n.remove()); // leftovers from an old version
    const host = document.createElement('div');
    host.id = 'watchtogether-root';
    host.style.cssText = 'all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
    const root = host.attachShadow({ mode: 'open' });
    const I = {
      video: '<path d="m22 8-6 4 6 4V8z"/><rect x="2" y="6" width="14" height="12" rx="2"/>',
      min: '<path d="m6 9 6 6 6-6"/>',
      send: '<path d="m22 2-7 20-4-9-9-4z"/><path d="M22 2 11 13"/>',
      chat: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
      play: '<path d="m6 4 14 8-14 8z"/>',
      pause: '<rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/>',
      seek: '<path d="M5 4v16M19 12 8 4v16z"/>',
      speed: '<path d="M12 12 16 8"/><path d="M3.3 17a9 9 0 1 1 17.4 0"/>',
      heart: '<path d="M12 21s-7-4.5-9.5-9A5.5 5.5 0 0 1 12 6a5.5 5.5 0 0 1 9.5 6c-2.5 4.5-9.5 9-9.5 9z"/>',
      expand: '<path d="M8 3H5a2 2 0 0 0-2 2v3M21 8V5a2 2 0 0 0-2-2h-3M3 16v3a2 2 0 0 0 2 2h3M16 21h3a2 2 0 0 0 2-2v-3"/>',
      shrink: '<path d="M8 3v3a2 2 0 0 1-2 2H3M21 8h-3a2 2 0 0 1-2-2V3M3 16h3a2 2 0 0 1 2 2v3M16 21v-3a2 2 0 0 1 2-2h3"/>',
      info: '<circle cx="12" cy="12" r="9"/><path d="M12 16v-4M12 8h.01"/>',
    };
    const svg = (k) => `<svg viewBox="0 0 24 24">${I[k] || I.info}</svg>`;
    root.innerHTML = `
<style>
  :host { all: initial; }
  * { box-sizing: border-box; margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", system-ui, sans-serif; -webkit-font-smoothing: antialiased; }
  .hidden { display: none !important; }
  svg { width: 16px; height: 16px; stroke: currentColor; fill: none; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; flex: none; }

  .panel { position: absolute; right: 20px; bottom: 88px; width: 320px; height: 470px; max-height: calc(100vh - 120px); pointer-events: auto;
    display: flex; flex-direction: column; border-radius: 16px; overflow: hidden; color: #f4f4f5;
    background: rgba(14,14,20,.86); backdrop-filter: blur(20px) saturate(1.4); -webkit-backdrop-filter: blur(20px) saturate(1.4);
    border: 1px solid rgba(255,255,255,.09); box-shadow: 0 24px 60px rgba(0,0,0,.55), 0 0 0 1px rgba(0,0,0,.3);
    animation: in .22s cubic-bezier(.2,.8,.2,1); }
  @keyframes in { from { opacity: 0; transform: translateY(8px) scale(.98); } }

  .head { display: flex; align-items: center; gap: 10px; padding: 12px 12px 12px 14px; border-bottom: 1px solid rgba(255,255,255,.07); cursor: grab; user-select: none; }
  .panel.dragging, .panel.dragging .head { cursor: grabbing; transition: none; }
  .hav { position: relative; width: 34px; height: 34px; border-radius: 50%; display: grid; place-items: center; flex: none;
    font-weight: 700; font-size: 14px; color: #fff; background: linear-gradient(135deg,#f43f5e,#8b5cf6); }
  .hav .pres { position: absolute; right: -1px; bottom: -1px; width: 11px; height: 11px; border-radius: 50%;
    background: #71717a; border: 2px solid #0e0e14; }
  .hav .pres.on { background: #22c55e; } .hav .pres.wait { background: #f59e0b; } .hav .pres.err { background: #ef4444; }
  .hinfo { flex: 1; min-width: 0; }
  .title { font-size: 13.5px; font-weight: 650; letter-spacing: -.01em; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .substatus { font-size: 11.5px; color: #a1a1aa; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .ib { width: 32px; height: 32px; border-radius: 9px; border: none; background: none; color: #a1a1aa; cursor: pointer;
    display: grid; place-items: center; transition: background .15s, color .15s; }
  .ib:hover { background: rgba(255,255,255,.08); color: #fff; }
  .cambtn.on { color: #22c55e; background: rgba(34,197,94,.12); }

  .msgs { flex: 1; overflow-y: auto; padding: 14px 12px 6px; display: flex; flex-direction: column; gap: 3px; scrollbar-width: thin; scrollbar-color: rgba(255,255,255,.15) transparent; }
  .empty { margin: auto; text-align: center; color: #71717a; font-size: 12px; line-height: 1.5; padding: 20px; }
  .empty b { display: block; color: #d4d4d8; font-size: 13px; margin-bottom: 2px; }
  .m { max-width: 82%; padding: 7px 11px; border-radius: 16px; font-size: 13.5px; line-height: 1.38; word-wrap: break-word; white-space: pre-wrap; }
  .m .n { display: block; font-size: 10.5px; font-weight: 600; color: #a1a1aa; margin-bottom: 1px; }
  .them { align-self: flex-start; background: rgba(255,255,255,.09); border-bottom-left-radius: 5px; margin-top: 5px; }
  .them + .them { margin-top: 0; border-top-left-radius: 5px; }
  .them + .them .n { display: none; }
  .me { align-self: flex-end; background: linear-gradient(135deg,#f43f5e,#a855f7); color: #fff; border-bottom-right-radius: 5px; margin-top: 5px; }
  .me + .me { margin-top: 0; border-top-right-radius: 5px; }
  .sys { align-self: center; display: flex; align-items: center; gap: 5px; font-size: 11px; color: #a1a1aa; margin: 6px 0;
    padding: 3px 9px; border-radius: 999px; background: rgba(255,255,255,.04); }
  .sys svg { width: 11px; height: 11px; }
  .typing { display: flex; align-items: center; gap: 6px; padding: 0 14px 6px; font-size: 11px; color: #a1a1aa; height: 20px; }
  .typing i { width: 4px; height: 4px; border-radius: 50%; background: #a1a1aa; display: inline-block; animation: b 1.2s infinite; }
  .typing i:nth-child(2) { animation-delay: .15s; } .typing i:nth-child(3) { animation-delay: .3s; }
  @keyframes b { 0%,60%,100% { transform: none; opacity: .4; } 30% { transform: translateY(-3px); opacity: 1; } }

  .reacts { display: flex; justify-content: space-between; padding: 6px 10px; border-top: 1px solid rgba(255,255,255,.07); }
  .reacts button { width: 38px; height: 34px; border-radius: 9px; border: none; background: none; font-size: 19px; cursor: pointer;
    transition: transform .12s, background .12s; }
  .reacts button:hover { background: rgba(255,255,255,.08); transform: translateY(-2px) scale(1.12); }
  form { display: flex; align-items: center; gap: 8px; padding: 4px 10px 12px; }
  input { flex: 1; min-width: 0; border: 1px solid rgba(255,255,255,.1); outline: none; border-radius: 12px; padding: 10px 12px;
    font-size: 13.5px; background: rgba(255,255,255,.05); color: #fff; transition: border-color .15s, box-shadow .15s; }
  input:focus { border-color: rgba(168,85,247,.6); box-shadow: 0 0 0 3px rgba(168,85,247,.18); }
  input::placeholder { color: #71717a; }
  .send { width: 38px; height: 38px; flex: none; border: none; border-radius: 12px; cursor: pointer; color: #fff; display: grid; place-items: center;
    background: linear-gradient(135deg,#f43f5e,#8b5cf6); transition: filter .15s, opacity .15s; }
  .send:hover { filter: brightness(1.1); }
  .send:disabled { opacity: .35; cursor: default; filter: none; }

  .bubble { position: absolute; right: 20px; bottom: 88px; height: 46px; padding: 0 16px 0 14px; border-radius: 999px; pointer-events: auto;
    display: flex; align-items: center; gap: 8px; cursor: pointer; border: 1px solid rgba(255,255,255,.12); color: #fff; font-size: 13px; font-weight: 600;
    background: rgba(14,14,20,.88); backdrop-filter: blur(16px); box-shadow: 0 12px 32px rgba(0,0,0,.5); animation: in .2s; }
  .bubble .pres { width: 8px; height: 8px; border-radius: 50%; background: #71717a; }
  .bubble .pres.on { background: #22c55e; }
  .badge { min-width: 20px; height: 20px; border-radius: 10px; background: #f43f5e; color: #fff; font-size: 11px; font-weight: 700;
    display: flex; align-items: center; justify-content: center; padding: 0 6px; }

  .toasts { position: absolute; top: 18px; left: 20px; display: flex; flex-direction: column; gap: 8px; pointer-events: none; }
  .toast { display: flex; align-items: center; gap: 8px; padding: 8px 13px 8px 10px; border-radius: 999px; font-size: 12.5px; font-weight: 500; color: #fff;
    background: rgba(14,14,20,.85); backdrop-filter: blur(14px); border: 1px solid rgba(255,255,255,.1); box-shadow: 0 8px 24px rgba(0,0,0,.4);
    animation: tin .25s cubic-bezier(.2,.8,.2,1), tout .3s 3.2s forwards; max-width: 360px; }
  .toast .ic { width: 22px; height: 22px; border-radius: 50%; display: grid; place-items: center; background: linear-gradient(135deg,#f43f5e,#8b5cf6); }
  .toast .ic svg { width: 11px; height: 11px; }
  @keyframes tin { from { opacity: 0; transform: translateX(-10px); } }
  @keyframes tout { to { opacity: 0; transform: translateY(-6px); } }

  .float { position: absolute; bottom: 90px; font-size: 40px; pointer-events: none; animation: up 3s ease-out forwards; filter: drop-shadow(0 4px 10px rgba(0,0,0,.4)); }
  @keyframes up { 0% { transform: translateY(0) scale(.5); opacity: 0; } 12% { opacity: 1; transform: translateY(-30px) scale(1.15); }
    100% { transform: translateY(-55vh) translateX(var(--dx)) scale(1); opacity: 0; } }
</style>
<div class="layer"></div>
<div class="toasts"></div>
<div class="panel hidden">
  <div class="head">
    <div class="hav"><span class="havl">?</span><span class="pres"></span></div>
    <div class="hinfo" title="Drag to move · double-click to reset"><div class="title">WatchTogether</div><div class="substatus">Connecting…</div></div>
    <button class="ib cambtn" title="Turn on camera">${svg('video')}</button>
    <button class="ib fsbtn" title="Full screen with chat">${svg('expand')}</button>
    <button class="ib min" title="Minimize">${svg('min')}</button>
  </div>
  <div class="msgs"><div class="empty"><b>You’re in sync</b>Play, pause or skip and it happens on both screens. Say hi 👋</div></div>
  <div class="typing hidden"><span><i></i> <i></i> <i></i></span><span class="tt"></span></div>
  <div class="reacts">${['❤️', '😂', '😮', '😢', '🔥', '😘', '👏'].map((e) => `<button data-e="${e}" title="Send ${e}">${e}</button>`).join('')}</div>
  <form><input placeholder="Message…" maxlength="500" autocomplete="off"><button class="send" type="submit" title="Send" disabled>${svg('send')}</button></form>
</div>
<button class="bubble hidden"><span class="pres"></span>${svg('chat')}<span class="blabel">Chat</span><span class="badge hidden">0</span></button>`;

    const $ = (s) => root.querySelector(s);
    const panel = $('.panel'), bubble = $('.bubble'), badge = $('.badge'), msgs = $('.msgs');
    const title = $('.title'), sub = $('.substatus'), pres = $('.hav .pres'), input = $('input'), layer = $('.layer');
    const sendBtn = $('.send'), typingRow = $('.typing'), toasts = $('.toasts');
    let minimized = false, unread = 0, typingTimer = null, lastTypingSent = 0;

    // Keep the site's keyboard shortcuts (space, f, arrows) from firing while typing.
    ['keydown', 'keyup', 'keypress'].forEach((t) => host.addEventListener(t, (e) => e.stopPropagation()));

    function mount() {
      const fs = document.fullscreenElement;
      const parent = fs && fs.tagName !== 'VIDEO' && fs.tagName !== 'IFRAME' ? fs : document.documentElement;
      if (host.parentNode !== parent) parent.appendChild(host);
    }
    document.addEventListener('fullscreenchange', mount);

    function setMin(v) {
      minimized = v;
      panel.classList.toggle('hidden', v);
      bubble.classList.toggle('hidden', !v);
      if (!v) { unread = 0; badge.classList.add('hidden'); msgs.scrollTop = msgs.scrollHeight; }
    }
    $('.min').onclick = () => setMin(true);

    // Drag the panel by its header (so it never sits on the player's own controls).
    const POS_KEY = 'wtPanelPos';
    function placePanel(pos) {
      if (!pos) return;
      const w = panel.offsetWidth || 320, h = panel.offsetHeight || 470;
      const x = Math.min(Math.max(8, pos.x), innerWidth - w - 8);
      const y = Math.min(Math.max(8, pos.y), innerHeight - h - 8);
      Object.assign(panel.style, { left: x + 'px', top: y + 'px', right: 'auto', bottom: 'auto' });
    }
    let panelPos = null;
    chrome.storage.local.get(POS_KEY).then((r) => { panelPos = r[POS_KEY] || null; placePanel(panelPos); });
    addEventListener('resize', () => placePanel(panelPos));
    let drag = null;
    $('.head').addEventListener('pointerdown', (e) => {
      if (e.target.closest('button')) return;
      const r = panel.getBoundingClientRect();
      drag = { dx: e.clientX - r.left, dy: e.clientY - r.top };
      $('.head').setPointerCapture(e.pointerId);
      panel.classList.add('dragging');
    });
    $('.head').addEventListener('pointermove', (e) => {
      if (!drag) return;
      panelPos = { x: e.clientX - drag.dx, y: e.clientY - drag.dy };
      placePanel(panelPos);
    });
    $('.head').addEventListener('pointerup', () => {
      if (!drag) return;
      drag = null;
      panel.classList.remove('dragging');
      chrome.storage.local.set({ [POS_KEY]: panelPos });
    });
    $('.head').addEventListener('dblclick', (e) => {
      if (e.target.closest('button')) return;
      panelPos = null; chrome.storage.local.remove(POS_KEY);
      Object.assign(panel.style, { left: '', top: '', right: '', bottom: '' });
    });
    bubble.onclick = () => setMin(false);
    $('.cambtn').onclick = () => window.__wtCall && window.__wtCall.toggle();
    $('.fsbtn').onclick = () => theater.toggle();

    function add(cls, text, name, icon) {
      const empty = msgs.querySelector('.empty');
      if (empty) empty.remove();
      const el = document.createElement('div');
      el.className = (cls === 'sys' ? '' : 'm ') + cls;
      el.title = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      if (icon) el.insertAdjacentHTML('beforeend', svg(icon));
      if (name) { const n = document.createElement('span'); n.className = 'n'; n.textContent = name; el.appendChild(n); }
      el.appendChild(document.createTextNode(text));
      const nearBottom = msgs.scrollHeight - msgs.scrollTop - msgs.clientHeight < 80;
      msgs.appendChild(el);
      while (msgs.children.length > 300) msgs.firstChild.remove();
      if (nearBottom || cls === 'me') msgs.scrollTop = msgs.scrollHeight;
    }

    function hideTyping() { typingRow.classList.add('hidden'); clearTimeout(typingTimer); }

    input.addEventListener('input', () => {
      sendBtn.disabled = !input.value.trim();
      if (input.value && Date.now() - lastTypingSent > 2000) { lastTypingSent = Date.now(); send({ type: 'typing', name: myName }); }
    });
    $('form').onsubmit = (e) => {
      e.preventDefault();
      const text = input.value.trim();
      if (!text) return;
      input.value = '';
      sendBtn.disabled = true;
      lastTypingSent = 0;
      add('me', text);
      send({ type: 'chat', name: myName, text });
    };
    root.querySelectorAll('.reacts button').forEach((b) => {
      b.onclick = () => { api.float(b.dataset.e); send({ type: 'reaction', emoji: b.dataset.e }); };
    });

    const initial = (n) => ((n || '').trim().charAt(0) || '?').toUpperCase();

    const api = {
      root,
      setFsButton(on) {
        const b = $('.fsbtn');
        b.innerHTML = svg(on ? 'shrink' : 'expand');
        b.title = on ? 'Exit full screen' : 'Full screen with chat';
      },
      setCamButton(on) {
        const b = $('.cambtn');
        b.classList.toggle('on', on);
        b.title = on ? 'Turn off camera' : 'Turn on camera';
      },
      update(wasConnected) {
        if (!inRoom()) { host.remove(); return; }
        mount();
        if (panel.classList.contains('hidden') && bubble.classList.contains('hidden')) setMin(false);
        const st = room.state;
        const p = room.partner || 'your partner';
        $('.havl').textContent = st === 'connected' ? initial(room.partner) : '♥';
        pres.className = 'pres ' + (st === 'connected' ? 'on' : st === 'error' ? 'err' : 'wait');
        $('.bubble .pres').className = 'pres' + (st === 'connected' ? ' on' : '');
        title.textContent = st === 'connected' ? (room.partner || 'Partner') : room.role === 'host' ? 'Waiting for your partner' : 'Joining…';
        sub.textContent = st === 'connected'
          ? `In sync${room.route === 'relay' ? ' · via relay' : room.route === 'direct' ? ' · direct' : ''}`
          : room.note || (room.role === 'host' ? `Room ${room.code} · send the invite` : 'Connecting…');
        sub.title = sub.textContent;
        $('.blabel').textContent = st === 'connected' ? p : 'Chat';
        if (wasConnected && st !== 'connected') api.system(room.note || 'Partner disconnected', 'info');
      },
      system(text, icon) { add('sys', text, null, icon || 'info'); },
      toast(text, icon) {
        const t = document.createElement('div');
        t.className = 'toast';
        t.innerHTML = `<span class="ic">${svg(icon)}</span><span></span>`;
        t.lastChild.textContent = text;
        toasts.appendChild(t);
        while (toasts.children.length > 3) toasts.firstChild.remove();
        setTimeout(() => t.remove(), 3600);
      },
      typing(name) {
        $('.tt').textContent = `${name} is typing…`;
        typingRow.classList.remove('hidden');
        clearTimeout(typingTimer);
        typingTimer = setTimeout(hideTyping, 3500);
      },
      chat(name, text) {
        hideTyping();
        add('them', text, name);
        if (minimized) {
          unread++; badge.textContent = unread; badge.classList.remove('hidden');
          api.toast(`${name}: ${text.length > 60 ? text.slice(0, 60) + '…' : text}`, 'chat');
        }
      },
      float(emoji) {
        const f = document.createElement('div');
        f.className = 'float';
        f.textContent = emoji;
        f.style.right = 40 + Math.random() * 260 + 'px';
        f.style.setProperty('--dx', (Math.random() * 60 - 30) + 'px');
        layer.appendChild(f);
        setTimeout(() => f.remove(), 3000);
      },
    };
    window.__wtUI = api;
    return api;
  }
})();
