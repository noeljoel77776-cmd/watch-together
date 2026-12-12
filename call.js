// Live video circles: a WebRTC call between the two watch tabs. Signalling rides on the
// existing WatchTogether data channel; media goes peer-to-peer (TURN relay as fallback).
(() => {
  if (window !== window.top) return;
  if (window.__wtCallAlive && window.__wtCallAlive()) return; // a living copy is already here
  window.__wtCallAlive = () => { try { return !!chrome.runtime.id; } catch { return false; } };

  const ICE = [
    { urls: 'stun:stun.l.google.com:19302' },
  ];

  let room = { state: 'idle' };
  let pc = null;
  let local = null;          // my MediaStream
  let micOn = true, camOn = true;
  let partnerCam = { video: false, audio: false };
  let el = null;             // UI elements

  const send = (msg) => chrome.runtime.sendMessage({ kind: 'local', msg }).catch(() => {});
  const connected = () => room && room.role && room.state === 'connected';
  const ui = () => window.__wtUI;

  // ------------------------------------------------------------------ peer connection
  // The host always makes the offer, with one audio + one video transceiver. Turning the
  // camera on/off just swaps tracks (replaceTrack), so no renegotiation is ever needed.
  let sid = null;           // call session id; messages from older sessions are ignored
  let remote = null;        // her MediaStream

  function attachLocal() {
    if (!pc) return;
    for (const tr of pc.getTransceivers()) {
      const kind = tr.receiver.track && tr.receiver.track.kind;
      const track = local ? (kind === 'audio' ? local.getAudioTracks()[0] : local.getVideoTracks()[0]) : null;
      try { tr.direction = 'sendrecv'; } catch {}
      tr.sender.replaceTrack(track || null).catch(() => {});
    }
  }

  function newPC(newSid) {
    if (pc) { try { pc.close(); } catch {} }
    sid = newSid;
    remote = new MediaStream();
    pc = new RTCPeerConnection({ iceServers: (room.ice && room.ice.length) ? room.ice : ICE }); // includes your relay, if set
    pc.onicecandidate = ({ candidate }) => { if (candidate) send({ type: 'rtc', sid, candidate: candidate.toJSON() }); };
    pc.ontrack = ({ track }) => { remote.addTrack(track); showRemote(remote); };
    pc.onconnectionstatechange = () => {
      if (pc && pc.connectionState === 'failed' && room.role === 'host') restart();
    };
  }

  // Host: start a fresh call session.
  async function restart() {
    if (!connected() || room.role !== 'host') return;
    const mySid = Math.random().toString(36).slice(2);
    newPC(mySid);
    send({ type: 'rtc-reset', sid: mySid });
    pc.addTransceiver('audio', { direction: 'sendrecv' });
    pc.addTransceiver('video', { direction: 'sendrecv' });
    attachLocal();
    try {
      await pc.setLocalDescription(await pc.createOffer());
      if (sid === mySid) send({ type: 'rtc', sid, description: pc.localDescription.toJSON() });
    } catch (e) { console.warn('[WatchTogether] offer', e); }
  }

  async function onSignal(msg) {
    if (!pc || msg.sid !== sid) return;
    const thisPc = pc;
    try {
      if (msg.description) {
        await thisPc.setRemoteDescription(msg.description);
        if (msg.description.type === 'offer') {
          attachLocal();
          await thisPc.setLocalDescription(await thisPc.createAnswer());
          if (thisPc === pc) send({ type: 'rtc', sid, description: thisPc.localDescription.toJSON() });
        }
      } else if (msg.candidate) {
        await thisPc.addIceCandidate(msg.candidate);
      }
    } catch (e) { if (thisPc === pc) console.warn('[WatchTogether] signal', e); }
  }

  // Ask the host for a fresh call (guest after reload / reconnect).
  function requestCall() {
    if (room.role === 'host') restart(); else send({ type: 'rtc-request' });
  }

  // ------------------------------------------------------------------ camera
  async function startCam() {
    if (local) return true;
    try {
      local = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 320 }, height: { ideal: 320 }, facingMode: 'user' },
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch (e) {
      const blocked = e && e.name === 'NotAllowedError';
      ui() && ui().system(blocked
        ? 'Camera/mic blocked. Click the 🔒 icon in the address bar and allow Camera + Microphone, then try again.'
        : 'Could not start camera: ' + (e && e.message || e));
      return false;
    }
    micOn = camOn = true;
    chrome.storage.local.set({ camWanted: true });
    render();
    el.me.srcObject = local;
    el.me.play().catch(() => {});
    if (pc) attachLocal(); else requestCall();
    sendCamState();
    return true;
  }

  function stopCam() {
    chrome.storage.local.set({ camWanted: false });
    if (local) local.getTracks().forEach((t) => t.stop());
    local = null;
    if (el) el.me.srcObject = null;
    attachLocal();
    sendCamState();
    render();
  }

  function sendCamState() {
    send({ type: 'cam', video: !!local && camOn, audio: !!local && micOn });
  }

  function toggleMic() {
    if (!local) return;
    micOn = !micOn;
    local.getAudioTracks().forEach((t) => (t.enabled = micOn));
    sendCamState(); render();
  }
  function toggleVideo() {
    if (!local) return;
    camOn = !camOn;
    local.getVideoTracks().forEach((t) => (t.enabled = camOn));
    sendCamState(); render();
  }

  function showRemote(stream) {
    build();
    el.them.srcObject = stream;
    el.them.muted = false;
    el.them.play().catch(() => {
      // Sound needs one click on this page before Chrome allows it.
      el.them.muted = true;
      el.them.play().catch(() => {});
      el.tapSound.classList.remove('hidden');
    });
    render();
  }

  function clearRemote() {
    if (el) { el.them.srcObject = null; }
    partnerCam = { video: false, audio: false };
    render();
  }

  // ------------------------------------------------------------------ UI (circles at the top)
  function build() {
    if (el || !ui()) return;
    const root = ui().root;
    const style = document.createElement('style');
    style.textContent = `
      .cams { position: absolute; top: 14px; left: 50%; transform: translateX(-50%); display: flex; gap: 14px;
        align-items: flex-start; pointer-events: auto; cursor: grab; user-select: none; }
      .cams.dragging { cursor: grabbing; }
      .cam { position: relative; display: flex; flex-direction: column; align-items: center; gap: 4px; }
      .circle { position: relative; border-radius: 50%; overflow: hidden; background: #18181f;
        border: 3px solid transparent; background-clip: padding-box;
        box-shadow: 0 0 0 3px #f43f5e, 0 8px 24px rgba(0,0,0,.5); }
      .cam.cthem .circle { width: 124px; height: 124px; }
      .cam.cme .circle { width: 84px; height: 84px; box-shadow: 0 0 0 3px #8b5cf6, 0 8px 24px rgba(0,0,0,.5); }
      .circle video { width: 100%; height: 100%; object-fit: cover; display: block; clip-path: circle(50%); }
      .avatar, .tapsound { border-radius: 50%; clip-path: circle(50%); }
      .cam.cme video { transform: scaleX(-1); }
      .avatar { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center;
        font-size: 38px; font-weight: 700; color: #fff; background: linear-gradient(135deg,#f43f5e,#8b5cf6); }
      .cam.cme .avatar { font-size: 26px; }
      .label { font-size: 11px; font-weight: 600; color: #fff; background: rgba(14,14,20,.8); backdrop-filter: blur(10px); padding: 3px 10px; border-radius: 999px; border: 1px solid rgba(255,255,255,.1); }
      .muted-ic { position: absolute; bottom: 6px; right: 6px; font-size: 13px; color: #fff; background: #ef4444;
        border-radius: 50%; width: 22px; height: 22px; display: flex; align-items: center; justify-content: center; }
      .ctrls { display: flex; gap: 6px; opacity: 0; transition: opacity .15s; }
      .cams:hover .ctrls { opacity: 1; }
      .ctrls button { width: 30px; height: 30px; border-radius: 50%; border: 1px solid rgba(255,255,255,.12); cursor: pointer; font-size: 14px; display: grid; place-items: center; backdrop-filter: blur(10px);
        background: rgba(20,16,28,.85); color: #fff; }
      .ctrls button.off { background: #ef4444; border-color: #ef4444; }
      .ctrls button:hover { filter: brightness(1.3); }
      .tapsound { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 4px; }
      .tapsound { position: absolute; inset: 0; border: none; border-radius: 50%; cursor: pointer; font-size: 12px;
        font-weight: 600; color: #fff; background: rgba(0,0,0,.55); }
    `;
    const wrap = document.createElement('div');
    wrap.className = 'cams hidden';
    wrap.innerHTML = `
      <div class="cam cthem"><div class="circle"><video playsinline autoplay></video>
        <div class="avatar"></div><span class="muted-ic hidden"><svg viewBox="0 0 24 24" style="width:11px;height:11px;stroke:currentColor;fill:none;stroke-width:2;stroke-linecap:round;stroke-linejoin:round"><path d="m2 2 20 20M9 9v3a3 3 0 0 0 5 2.2M15 9.3V5a3 3 0 0 0-5.7-1.3M19 10a7 7 0 0 1-1 3.6M5 10a7 7 0 0 0 11 5.7M12 17v4"/></svg></span>
        <button class="tapsound hidden"><svg viewBox="0 0 24 24" style="width:13px;height:13px;stroke:currentColor;fill:none;stroke-width:2;stroke-linecap:round;stroke-linejoin:round"><path d="M11 5 6 9H2v6h4l5 4zM15.5 8.5a5 5 0 0 1 0 7M19 5a10 10 0 0 1 0 14"/></svg><span>Tap to hear</span></button></div>
        <span class="label lt"></span></div>
      <div class="cam cme"><div class="circle"><video playsinline autoplay muted></video>
        <div class="avatar"></div><span class="muted-ic hidden"><svg viewBox="0 0 24 24" style="width:11px;height:11px;stroke:currentColor;fill:none;stroke-width:2;stroke-linecap:round;stroke-linejoin:round"><path d="m2 2 20 20M9 9v3a3 3 0 0 0 5 2.2M15 9.3V5a3 3 0 0 0-5.7-1.3M19 10a7 7 0 0 1-1 3.6M5 10a7 7 0 0 0 11 5.7M12 17v4"/></svg></span></div>
        <div class="ctrls"><button class="b-mic" title="Mute / unmute mic"><svg viewBox="0 0 24 24" style="width:15px;height:15px;stroke:currentColor;fill:none;stroke-width:2;stroke-linecap:round;stroke-linejoin:round"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10a7 7 0 0 0 14 0M12 17v4"/></svg></button>
          <button class="b-cam" title="Camera on / off"><svg viewBox="0 0 24 24" style="width:15px;height:15px;stroke:currentColor;fill:none;stroke-width:2;stroke-linecap:round;stroke-linejoin:round"><path d="m22 8-6 4 6 4V8z"/><rect x="2" y="6" width="14" height="12" rx="2"/></svg></button>
          <button class="b-end" title="End video"><svg viewBox="0 0 24 24" style="width:15px;height:15px;stroke:currentColor;fill:none;stroke-width:2;stroke-linecap:round;stroke-linejoin:round"><path d="M18 6 6 18M6 6l12 12"/></svg></button></div></div>`;
    root.appendChild(style);
    root.appendChild(wrap);
    const q = (s) => wrap.querySelector(s);
    el = {
      wrap, them: q('.cthem video'), me: q('.cme video'),
      themAv: q('.cthem .avatar'), meAv: q('.cme .avatar'),
      themMute: q('.cthem .muted-ic'), meMute: q('.cme .muted-ic'),
      label: q('.lt'), tapSound: q('.tapsound'),
      bMic: q('.b-mic'), bCam: q('.b-cam'), meBox: q('.cam.cme'),
    };
    el.bMic.onclick = toggleMic;
    el.bCam.onclick = toggleVideo;
    q('.b-end').onclick = stopCam;
    el.tapSound.onclick = (e) => {
      e.stopPropagation();
      el.them.muted = false; el.them.play().catch(() => {});
      el.tapSound.classList.add('hidden');
    };
    // Drag the circles anywhere.
    let drag = null;
    wrap.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button')) return;
      const r = wrap.getBoundingClientRect();
      drag = { dx: e.clientX - r.left, dy: e.clientY - r.top };
      wrap.setPointerCapture(e.pointerId);
      wrap.classList.add('dragging');
    });
    wrap.addEventListener('pointermove', (e) => {
      if (!drag) return;
      Object.assign(wrap.style, { left: e.clientX - drag.dx + 'px', top: e.clientY - drag.dy + 'px', transform: 'none' });
    });
    wrap.addEventListener('pointerup', () => { drag = null; wrap.classList.remove('dragging'); });
  }

  function render() {
    build();
    if (!el) return;
    const partnerHas = !!el.them.srcObject && (partnerCam.video || partnerCam.audio);
    const show = connected() && (!!local || partnerHas);
    el.wrap.classList.toggle('hidden', !show);
    const initial = (n) => (n || '?').trim().charAt(0).toUpperCase();
    el.label.textContent = room.partner || 'Partner';
    el.themAv.textContent = initial(room.partner);
    el.themAv.classList.toggle('hidden', partnerHas && partnerCam.video);
    el.themMute.classList.toggle('hidden', partnerCam.audio || !partnerHas);
    el.meBox.classList.toggle('hidden', !local);
    chrome.storage.local.get('name').then(({ name }) => { if (el) el.meAv.textContent = initial(name || 'Me'); });
    el.meAv.classList.toggle('hidden', !!local && camOn);
    el.meMute.classList.toggle('hidden', micOn);
    el.bMic.classList.toggle('off', !micOn);
    el.bCam.classList.toggle('off', !camOn);
    ui() && ui().setCamButton(!!local);
  }

  // ------------------------------------------------------------------ wiring
  window.__wtCall = { toggle: () => (local ? stopCam() : startCam()), isOn: () => !!local };

  function onStatus(s) {
    const was = connected();
    room = s || { state: 'idle' };
    const now = connected();
    if (now && !was) {
      // (Re)connected: bring back the camera if it was on before (e.g. after a page reload).
      chrome.storage.local.get('camWanted').then(({ camWanted }) => {
        requestCall();
        if (camWanted && !local) startCam();
      });
    }
    if (!now && was) {
      if (pc) { try { pc.close(); } catch {} pc = null; }
      clearRemote();
    }
    if (!room.role || room.state === 'idle') {
      if (local) { local.getTracks().forEach((t) => t.stop()); local = null; }
    }
    render();
  }

  chrome.runtime.onMessage.addListener((m) => {
    if (m.kind === 'status') onStatus(m.state);
    if (m.kind !== 'remote' || !m.msg) return;
    const msg = m.msg;
    if (msg.type === 'rtc') onSignal(msg);
    else if (msg.type === 'rtc-reset') { if (room.role !== 'host') newPC(msg.sid); sendCamState(); }
    else if (msg.type === 'rtc-request') { if (room.role === 'host') restart(); sendCamState(); }
    else if (msg.type === 'cam') { partnerCam = { video: msg.video, audio: msg.audio }; render(); }
    else if (msg.type === 'hello' && local) sendCamState();
  });

  chrome.runtime.sendMessage({ kind: 'content-hello' }).then((r) => { if (r && r.state) onStatus(r.state); }).catch(() => {});
})();
