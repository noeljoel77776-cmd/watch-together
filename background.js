// Router between popup, the watch tab and the offscreen peer connection.
const DEFAULT = { role: null, code: null, tabId: null, state: 'idle', note: '', partner: '', route: '', ice: null };
const BASE_STUN = { urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] };

async function getState() {
  const { wt } = await chrome.storage.session.get('wt');
  return { ...DEFAULT, ...(wt || {}) };
}
async function setState(patch) {
  const s = { ...(await getState()), ...patch };
  await chrome.storage.session.set({ wt: s });
  if (s.tabId != null) chrome.tabs.sendMessage(s.tabId, { kind: 'status', state: s }).catch(() => {});
  chrome.runtime.sendMessage({ kind: 'popup-status', state: s }).catch(() => {});
  const on = s.state === 'connected';
  chrome.action.setBadgeText({ text: on ? '●' : s.state === 'idle' ? '' : s.state === 'error' ? '!' : '…' });
  chrome.action.setBadgeBackgroundColor({ color: on ? '#22c55e' : s.state === 'error' ? '#ef4444' : '#71717a' });
  return s;
}

// ---------------------------------------------------------------- relay (TURN) config
// relay = { urls, username, credential }  or  { apiUrl }  (Metered-style credentials link)
async function getRelay() {
  const { relay } = await chrome.storage.local.get('relay');
  return relay && (relay.urls || relay.apiUrl) ? relay : null;
}

async function resolveIce(relay) {
  const list = [BASE_STUN];
  if (!relay) return list;
  if (relay.apiUrl) {
    try {
      const r = await fetch(relay.apiUrl, { cache: 'no-store' });
      const data = await r.json();
      const servers = Array.isArray(data) ? data : data.iceServers;
      if (Array.isArray(servers)) list.push(...servers);
    } catch (e) { console.warn('[WatchTogether] relay link failed', e); }
  } else {
    list.push({
      urls: relay.urls.split(/[\s,]+/).filter(Boolean),
      username: relay.username || undefined,
      credential: relay.credential || undefined,
    });
  }
  return list;
}

// ---------------------------------------------------------------- helpers
async function ensureOffscreen() {
  const ctx = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (ctx.length) return;
  await chrome.offscreen.createDocument({
    url: 'offscreen.html',
    reasons: ['WEB_RTC'],
    justification: 'Peer-to-peer connection for synced watching and chat',
  });
}

// Tabs opened before the extension was installed/updated have no content script yet.
async function ensureContent(tabId) {
  try {
    const r = await chrome.tabs.sendMessage(tabId, { kind: 'ping' });
    if (r && r.ok) return;
  } catch {}
  try {
    await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ['fs-main.js'], world: 'MAIN' });
    await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ['content.js', 'call.js'] });
  } catch (e) { console.warn('[WatchTogether] inject failed', e); }
}

function makeCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return [...crypto.getRandomValues(new Uint8Array(6))].map((b) => chars[b % chars.length]).join('');
}

async function myName() {
  const { name } = await chrome.storage.local.get('name');
  return name || 'Me';
}

const isWebUrl = (u) => /^https?:/i.test(u || '');

async function startRoom(role, code, tabId) {
  await ensureOffscreen();
  const ice = await resolveIce(await getRelay());
  await setState({ role, code, tabId, state: 'connecting', note: '', partner: '', route: '', ice });
  await ensureContent(tabId);
  chrome.runtime.sendMessage({ to: 'offscreen', kind: 'start', role, code, name: await myName(), ice });
}

const b64 = (o) => btoa(unescape(encodeURIComponent(JSON.stringify(o)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function inviteLink(url, code) {
  const u = new URL(url);
  const relay = await getRelay();
  u.hash = 'wt=' + code + (relay ? '&wr=' + b64(relay) : '');
  return u.toString();
}

async function leave() {
  chrome.runtime.sendMessage({ to: 'offscreen', kind: 'leave' }).catch(() => {});
  const s = await getState();
  if (s.tabId != null) chrome.tabs.sendMessage(s.tabId, { kind: 'status', state: DEFAULT }).catch(() => {});
  await chrome.storage.session.set({ wt: DEFAULT });
  await setState({});
}

// ---------------------------------------------------------------- messages
chrome.runtime.onMessage.addListener((m, sender, reply) => {
  (async () => {
    // ---- from offscreen ----
    if (m.to === 'bg' && m.kind === 'status') {
      const s = await getState();
      if (s.role == null && m.state !== 'idle') return; // stale
      const patch = { state: m.state, note: m.note || '' };
      if (m.route !== undefined) patch.route = m.route;
      if (m.state !== 'connected') patch.route = '';
      await setState(patch);
      return;
    }
    if (m.to === 'bg' && m.kind === 'remote') {
      const s = await getState();
      if (m.msg && m.msg.type === 'hello') await setState({ partner: m.msg.name || 'Partner' });
      if (s.tabId != null) chrome.tabs.sendMessage(s.tabId, { kind: 'remote', msg: m.msg }).catch(() => {});
      return;
    }

    // ---- from popup ----
    if (m.kind === 'create') {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab || !isWebUrl(tab.url)) {
        reply({ error: 'Open the movie page first, then create the room on that tab.' });
        return;
      }
      const code = makeCode();
      await startRoom('host', code, tab.id);
      reply({ code, link: await inviteLink(tab.url, code) });
      return;
    }
    if (m.kind === 'join') {
      const tab = sender.tab || (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
      if (!tab || (!sender.tab && !isWebUrl(tab.url))) {
        reply({ error: 'Open the movie page first, then join from that tab.' });
        return;
      }
      // An invite link can carry the host's relay settings; keep them if we have none.
      if (m.relay && !(await getRelay())) await chrome.storage.local.set({ relay: m.relay });
      await startRoom('guest', String(m.code).toUpperCase().trim(), tab.id);
      reply({ ok: true });
      return;
    }
    if (m.kind === 'leave') { await leave(); reply({ ok: true }); return; }
    if (m.kind === 'get-state') {
      const s = await getState();
      const out = { state: s };
      if (s.role === 'host' && s.tabId != null) {
        try { out.link = await inviteLink((await chrome.tabs.get(s.tabId)).url, s.code); } catch {}
      }
      reply(out);
      return;
    }
    if (m.kind === 'resolve-ice') { reply({ ice: await resolveIce(m.relay || (await getRelay())) }); return; }

    // ---- from content scripts ----
    if (m.kind === 'content-hello') {
      const s = await getState();
      reply({ state: sender.tab && sender.tab.id === s.tabId ? s : DEFAULT });
      return;
    }
    if (m.kind === 'local') {
      const s = await getState();
      if (!sender.tab || sender.tab.id !== s.tabId) return;
      chrome.runtime.sendMessage({ to: 'offscreen', kind: 'send', msg: m.msg }).catch(() => {});
      return;
    }
  })();
  return true;
});

// If the watch tab is closed, leave the room.
chrome.tabs.onRemoved.addListener(async (tabId) => {
  const s = await getState();
  if (s.tabId === tabId) await leave();
});
