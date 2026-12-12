// Holds the peer-to-peer connection (WebRTC can't live in a service worker).
const PREFIX = 'watchtogether-v1-';
const OPEN_TIMEOUT = 25000;
const RELAY_HINT = 'Couldn’t get through between your two networks. Add a relay server in WatchTogether → Settings, then create a new room.';

let peer = null;
let conn = null;
let role = null; // 'host' | 'guest'
let code = null;
let name = 'Me';
let ice = null;
let retryTimer = null;
let lastSeen = 0;

// Heartbeat: tells us quickly when the partner vanishes (closed laptop, lost wifi).
setInterval(() => {
  if (!conn || !conn.open) return;
  conn.send({ type: '_ping' });
  if (Date.now() - lastSeen > 12000) {
    const c = conn;
    conn = null;
    try { c.close(); } catch {}
    status('waiting', { note: 'Partner lost connection — waiting for them to come back…' });
    if (role === 'guest') scheduleRetry();
  }
}, 4000);

function status(state, extra = {}) {
  chrome.runtime.sendMessage({ to: 'bg', kind: 'status', state, role, code, ...extra }).catch(() => {});
}
function toBg(msg) {
  chrome.runtime.sendMessage({ to: 'bg', kind: 'remote', msg }).catch(() => {});
}

// Direct peer-to-peer, or going through the relay server?
async function detectRoute(c) {
  try {
    const stats = await c.peerConnection.getStats();
    let pair = null;
    stats.forEach((s) => {
      if (s.type === 'transport' && s.selectedCandidatePairId) pair = stats.get(s.selectedCandidatePairId);
    });
    if (!pair) stats.forEach((s) => { if (s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded') pair = s; });
    const local = pair && stats.get(pair.localCandidateId);
    const remote = pair && stats.get(pair.remoteCandidateId);
    const relayed = [local, remote].some((x) => x && x.candidateType === 'relay');
    return pair ? (relayed ? 'relay' : 'direct') : '';
  } catch { return ''; }
}

function wire(c) {
  if (conn && conn !== c) { try { conn.close(); } catch {} }
  conn = c;
  const openTimer = setTimeout(() => {
    if (c.open || conn !== c) return;
    try { c.close(); } catch {}
    conn = null;
    status(role === 'guest' ? 'error' : 'waiting', { note: RELAY_HINT });
    if (role === 'guest') scheduleRetry(8000);
  }, OPEN_TIMEOUT);

  c.on('open', () => {
    clearTimeout(openTimer);
    lastSeen = Date.now();
    status('connected');
    c.send({ type: 'hello', name });
    setTimeout(async () => { if (conn === c) status('connected', { route: await detectRoute(c) }); }, 1500);
  });
  c.on('data', (msg) => {
    lastSeen = Date.now();
    if (msg && msg.type === '_ping') return;
    if (msg && msg.type === '_bye') {
      if (conn === c) conn = null;
      try { c.close(); } catch {}
      status('waiting', { note: 'Partner left the room' });
      return;
    }
    toBg(msg);
  });
  c.on('close', () => {
    clearTimeout(openTimer);
    if (conn !== c) return; // already handled
    conn = null;
    status('waiting', { note: 'Partner disconnected' });
    if (role === 'guest') scheduleRetry();
  });
  c.on('error', () => {});
}

function scheduleRetry(ms = 3000) {
  clearTimeout(retryTimer);
  retryTimer = setTimeout(() => {
    if (role === 'guest' && peer && !peer.destroyed && !conn) {
      if (peer.disconnected) { try { peer.reconnect(); } catch {} }
      wire(peer.connect(PREFIX + code, { reliable: true }));
    }
  }, ms);
}

function leave(silent) {
  clearTimeout(retryTimer);
  try { conn && conn.open && conn.send({ type: '_bye' }); } catch {}
  try { conn && conn.close(); } catch {}
  try { peer && peer.destroy(); } catch {}
  peer = conn = role = code = null;
  if (!silent) status('idle');
}

const FRIENDLY = {
  'network': 'Can’t reach the connection service. Check your internet.',
  'server-error': 'The connection service is having trouble. Try again in a minute.',
  'socket-error': 'Can’t reach the connection service. Check your internet.',
  'socket-closed': 'Lost contact with the connection service. Reconnecting…',
  'browser-incompatible': 'This browser can’t do peer-to-peer connections.',
  'webrtc': RELAY_HINT,
};

function start(r, c, n, iceServers) {
  leave(true);
  role = r; code = c; name = n || 'Me'; ice = iceServers;
  status('connecting');
  const opts = { config: { iceServers: ice || [{ urls: 'stun:stun.l.google.com:19302' }] } };
  peer = role === 'host' ? new Peer(PREFIX + code, opts) : new Peer(opts);
  peer.on('open', () => {
    if (role === 'host') status('waiting');
    else wire(peer.connect(PREFIX + code, { reliable: true }));
  });
  peer.on('connection', (c) => { if (role === 'host') wire(c); });
  peer.on('disconnected', () => { setTimeout(() => { try { peer && !peer.destroyed && peer.reconnect(); } catch {} }, 2000); });
  peer.on('error', (err) => {
    const t = err.type;
    if (t === 'unavailable-id') {
      status('error', { note: 'That room code is already in use. Create a new room.' });
    } else if (t === 'peer-unavailable') {
      status('connecting', { note: 'Room not open yet — check the code. Retrying…' });
      scheduleRetry(4000);
    } else {
      status(t === 'socket-closed' ? 'connecting' : 'error', { note: FRIENDLY[t] || String(t || err.message || err) });
      if (role === 'guest' && t !== 'browser-incompatible') scheduleRetry(5000);
    }
  });
}

chrome.runtime.onMessage.addListener((m) => {
  if (m.to !== 'offscreen') return;
  if (m.kind === 'start') start(m.role, m.code, m.name, m.ice);
  else if (m.kind === 'leave') leave();
  else if (m.kind === 'send') { if (conn && conn.open) conn.send(m.msg); }
});
