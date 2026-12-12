const $ = (id) => document.getElementById(id);
const initial = (n) => ((n || '').trim().charAt(0) || '?').toUpperCase();
const ICON_OK = '<svg viewBox="0 0 24 24"><path d="M20 6 9 17l-5-5"/></svg>';
const ICON_X = '<svg viewBox="0 0 24 24"><path d="M18 6 6 18M6 6l12 12"/></svg>';
let inviteLink = '';
let myName = '';

// ---------------------------------------------------------------- tabs
function showTab(t) {
  document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === t));
  $('room').classList.toggle('hidden', t !== 'room');
  $('settings').classList.toggle('hidden', t !== 'settings');
}
document.querySelectorAll('.tab').forEach((b) => (b.onclick = () => showTab(b.dataset.tab)));
document.querySelectorAll('[data-goto]').forEach((a) => (a.onclick = (e) => { e.preventDefault(); showTab(a.dataset.goto); }));

function showError(msg) {
  $('err').textContent = msg || '';
  $('err').classList.toggle('hidden', !msg);
}

// ---------------------------------------------------------------- name
function setName(v) {
  myName = v.trim();
  chrome.storage.local.set({ name: myName });
  if ($('name').value !== v) $('name').value = v;
  if ($('name1').value !== v) $('name1').value = v;
  $('avMe').textContent = initial(myName);
}
$('name').addEventListener('input', () => setName($('name').value));
$('name1').addEventListener('input', () => setName($('name1').value));

// ---------------------------------------------------------------- room view
function render(s, link) {
  const active = s && s.role && s.state !== 'idle';
  $('idle').classList.toggle('hidden', !!active);
  $('active').classList.toggle('hidden', !active);
  if (!active) return;
  showError('');
  const st = s.state;
  const partner = s.partner;
  $('avThem').textContent = st === 'connected' ? initial(partner) : '?';
  $('avThem').classList.toggle('empty', st !== 'connected');
  $('title').textContent = st === 'connected' ? `Watching with ${partner || 'your partner'}`
    : s.role === 'host' ? 'Waiting for your partner' : 'Joining room…';
  $('dot').className = 'dot' + (st === 'connected' ? ' ok' : st === 'error' ? ' err' : ' pulse');
  $('stext').textContent = st === 'connected' ? 'Connected and in sync'
    : st === 'error' ? 'Connection problem'
    : st === 'waiting' ? (s.role === 'host' ? 'Room open' : 'Waiting…') : 'Connecting…';
  const route = $('route');
  route.classList.toggle('hidden', !(st === 'connected' && s.route));
  route.innerHTML = s.route === 'relay'
    ? '<svg viewBox="0 0 24 24"><path d="M4 12h16M14 6l6 6-6 6"/></svg>Relay'
    : '<svg viewBox="0 0 24 24"><path d="M13 2 3 14h9l-1 8 10-12h-9z"/></svg>Direct';
  route.title = s.route === 'relay' ? 'Connected through your relay server' : 'Connected directly, peer to peer';
  $('note').textContent = s.note || '';
  $('note').classList.toggle('hidden', !s.note || st === 'connected');
  $('hostbox').classList.toggle('hidden', s.role !== 'host');
  $('roomcode').textContent = s.code || '';
  if (link) inviteLink = link;
}

async function refresh() {
  const r = await chrome.runtime.sendMessage({ kind: 'get-state' });
  render(r.state, r.link);
}
chrome.runtime.onMessage.addListener((m) => { if (m.kind === 'popup-status') render(m.state); });

$('create').onclick = async () => {
  if (!myName) { $('nameAsk').classList.remove('hidden'); $('name1').focus(); return; }
  const r = await chrome.runtime.sendMessage({ kind: 'create' });
  if (r && r.error) return showError(r.error);
  inviteLink = r.link;
  await refresh();
};

$('join').onclick = async () => {
  const code = $('code').value.trim().toUpperCase();
  if (!/^[A-Z0-9]{6}$/.test(code)) { showError('Room codes are 6 letters/numbers.'); $('code').focus(); return; }
  if (!myName) { $('nameAsk').classList.remove('hidden'); $('name1').focus(); return; }
  const r = await chrome.runtime.sendMessage({ kind: 'join', code });
  if (r && r.error) return showError(r.error);
  await refresh();
};
$('code').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('join').click(); });
$('code').addEventListener('input', () => { $('code').value = $('code').value.toUpperCase().replace(/[^A-Z0-9]/g, ''); showError(''); });

function flash(btn, html, ms = 1800) {
  const old = btn.innerHTML;
  btn.innerHTML = html;
  setTimeout(() => (btn.innerHTML = old), ms);
}
$('copy').onclick = async () => {
  const code = $('roomcode').textContent;
  const text = `${myName ? myName + ' invited you' : "You're invited"} to watch together 💞\n${inviteLink}\n\nOr open the same movie, click WatchTogether and enter code ${code}`;
  await navigator.clipboard.writeText(text);
  flash($('copy'), ICON_OK + '<span>Copied — send it to her</span>');
};
$('copyCode').onclick = async () => {
  await navigator.clipboard.writeText($('roomcode').textContent);
  flash($('copyCode'), ICON_OK);
};
$('leave').onclick = async () => { await chrome.runtime.sendMessage({ kind: 'leave' }); await refresh(); };

// ---------------------------------------------------------------- relay settings
function relayFromForm() {
  const mode = $('relayMode').value;
  if (mode === 'turn' && $('turnUrl').value.trim()) {
    return { urls: $('turnUrl').value.trim(), username: $('turnUser').value.trim(), credential: $('turnPass').value };
  }
  if (mode === 'api' && $('apiUrl').value.trim()) return { apiUrl: $('apiUrl').value.trim() };
  return null;
}
function syncRelayFields() {
  const mode = $('relayMode').value;
  $('turnFields').classList.toggle('hidden', mode !== 'turn');
  $('apiFields').classList.toggle('hidden', mode !== 'api');
}
$('relayMode').onchange = syncRelayFields;

function testResult(ok, text) {
  const el = $('testResult');
  el.classList.remove('hidden');
  el.className = 'test-result ' + (ok === true ? 'ok-text' : ok === false ? 'err-text' : '');
  el.innerHTML = (ok === true ? ICON_OK : ok === false ? ICON_X : '') + '<span></span>';
  el.querySelector('span').textContent = text;
}

$('saveRelay').onclick = async () => {
  const relay = relayFromForm();
  if (relay) await chrome.storage.local.set({ relay });
  else await chrome.storage.local.remove('relay');
  $('relayTip').classList.toggle('hidden', !!relay);
  flash($('saveRelay'), ICON_OK + 'Saved');
};

// Asks the relay for an allocation: success means the address and password work.
$('testRelay').onclick = async () => {
  const relay = relayFromForm();
  if (!relay) return testResult(false, 'Fill in the relay details first.');
  testResult(null, 'Testing…');
  const { ice } = await chrome.runtime.sendMessage({ kind: 'resolve-ice', relay });
  const relays = ice.slice(1);
  if (!relays.length) return testResult(false, 'Could not load credentials from that link.');
  const pc = new RTCPeerConnection({ iceServers: relays, iceTransportPolicy: 'relay' });
  pc.createDataChannel('t');
  let found = false;
  pc.onicecandidate = (e) => { if (e.candidate && / relay /.test(e.candidate.candidate)) found = true; };
  await pc.setLocalDescription(await pc.createOffer());
  const end = Date.now() + 8000;
  while (!found && Date.now() < end) await new Promise((r) => setTimeout(r, 250));
  pc.close();
  testResult(found, found ? 'Relay works — you can connect from any network.' : 'No answer from the relay. Check the URL, username and password.');
};

// ---------------------------------------------------------------- init
(async () => {
  const { name, relay } = await chrome.storage.local.get(['name', 'relay']);
  setName(name || '');
  if (relay && relay.apiUrl) { $('relayMode').value = 'api'; $('apiUrl').value = relay.apiUrl; }
  else if (relay && relay.urls) {
    $('relayMode').value = 'turn';
    $('turnUrl').value = relay.urls; $('turnUser').value = relay.username || ''; $('turnPass').value = relay.credential || '';
  }
  syncRelayFields();
  $('relayTip').classList.toggle('hidden', !!relay);
  refresh();
})();
