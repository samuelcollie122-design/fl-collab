// Go Live / Watch: WebRTC streaming of the FL Studio window + FL's audio, with chat.
// The server only relays signaling and chat. Audio and video go directly between PCs
// (one connection per viewer, which is fine for a group of friends).
const live = (() => {
  const ICE = [{ urls: 'stun:stun.l.google.com:19302' }];
  const AUDIO_KBPS = 256;
  const VIDEO_KBPS = 2500;
  const REACTIONS = ['🔥', '👀', '😂', '❤️', '👏', '🤯'];

  let mode = null; // 'host' | 'viewer' | null
  let host = null; // whose stream we're in (me when hosting)
  let projectId = null;
  let stream = null; // host: captured video (+ system audio)
  let audioTrack = null;
  let systemAudio = false;
  let actx = null;
  let workletNode = null;
  let analyser = null;
  let meterRaf = 0;
  const peers = new Map(); // remote name -> RTCPeerConnection
  const pendingIce = new Map(); // remote name -> candidates that arrived before the description
  let chosenSource = null;

  // ---- SDP: ask Opus for stereo at a music-friendly bitrate ----
  function tuneOpus(sdp) {
    const m = sdp.match(/a=rtpmap:(\d+) opus\/48000\/2/i);
    if (!m) return sdp;
    const pt = m[1];
    const want = { stereo: '1', 'sprop-stereo': '1', maxaveragebitrate: String(AUDIO_KBPS * 1000), useinbandfec: '1', usedtx: '0' };
    const re = new RegExp(`a=fmtp:${pt} ([^\\r\\n]*)`);
    if (re.test(sdp)) {
      return sdp.replace(re, (line, params) => {
        const kv = Object.fromEntries(params.split(';').filter(Boolean).map((p) => p.split('=')));
        Object.assign(kv, want);
        return `a=fmtp:${pt} ` + Object.entries(kv).map(([k, v]) => `${k}=${v}`).join(';');
      });
    }
    return sdp.replace(m[0], `${m[0]}\r\na=fmtp:${pt} ` + Object.entries(want).map(([k, v]) => `${k}=${v}`).join(';'));
  }

  const send = (msg) => api.wsSend(msg).catch((e) => sysChat(cleanErr(e)));
  const signal = (to, data) => send({ type: 'signal', to, data });

  function newPeer(remote) {
    closePeer(remote);
    const pc = new RTCPeerConnection({ iceServers: ICE });
    peers.set(remote, pc);
    pc.onicecandidate = (e) => e.candidate && signal(remote, { candidate: e.candidate.toJSON() });
    pc.onconnectionstatechange = () => {
      if (mode === 'viewer') showViewerState(pc.connectionState);
      if (pc.connectionState === 'failed') sysChat(`Connection to ${remote} failed (a firewall may be blocking it).`);
    };
    return pc;
  }

  function closePeer(remote) {
    const pc = peers.get(remote);
    if (pc) pc.close();
    peers.delete(remote);
    pendingIce.delete(remote);
  }

  async function addIce(remote, cand) {
    const pc = peers.get(remote);
    if (!pc || !pc.remoteDescription) {
      if (!pendingIce.has(remote)) pendingIce.set(remote, []);
      pendingIce.get(remote).push(cand);
      return;
    }
    try {
      await pc.addIceCandidate(cand);
    } catch {}
  }

  async function flushIce(remote) {
    const pc = peers.get(remote);
    for (const c of pendingIce.get(remote) || []) {
      try {
        await pc.addIceCandidate(c);
      } catch {}
    }
    pendingIce.delete(remote);
  }

  // ---- Hosting ----
  async function openPicker() {
    if (mode) return;
    const st = S.audio || {};
    $('pickerAudioNote').textContent = st.pluginConnected
      ? '✓ Stream Out plugin connected: friends hear your exact master mix.'
      : st.captureAvailable
        ? "FL Studio's audio is captured on its own. For the exact master mix with any audio driver, add the Stream Out plugin to FL's Master track."
        : 'Add the Stream Out plugin to FL\'s Master track, or tick "whole PC audio" above.';
    $('sysAudio').checked = false;
    $('picker').hidden = false;
    $('sourceGrid').innerHTML = '<span class="muted">Looking for windows…</span>';
    const sources = await api.getSources();
    const isFL = (s) => /FL Studio/i.test(s.name);
    sources.sort((a, b) => isFL(b) - isFL(a) || a.isScreen - b.isScreen);
    chosenSource = sources.find(isFL) || null;
    $('sourceGrid').innerHTML = sources
      .map(
        (s) => `<button class="source ${isFL(s) ? 'fl' : ''} ${chosenSource && chosenSource.id === s.id ? 'sel' : ''}" data-id="${esc(s.id)}">
          <img src="${s.thumb}" alt=""><span>${esc(s.isScreen ? `Entire screen (${s.name})` : s.name)}</span></button>`
      )
      .join('');
    $('sourceGrid').onclick = (e) => {
      const b = e.target.closest('.source');
      if (!b) return;
      chosenSource = sources.find((s) => s.id === b.dataset.id);
      for (const x of $('sourceGrid').children) x.classList.toggle('sel', x === b);
      $('pickerStart').disabled = false;
    };
    $('pickerStart').disabled = !chosenSource;
  }

  async function start(sourceId, wantSystemAudio) {
    if (mode) return;
    mode = 'host';
    host = S.me;
    systemAudio = !!wantSystemAudio;
    const held = S.projects.find((p) => p.lock && p.lock.holder === S.me);
    projectId = held ? held.id : null;
    try {
      await api.selectSource(sourceId, systemAudio);
      stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 30 }, audio: systemAudio });
      const vt = stream.getVideoTracks()[0];
      vt.contentHint = 'detail'; // keep FL's small text sharp
      vt.onended = () => stop();
      if (systemAudio && stream.getAudioTracks()[0]) {
        audioTrack = stream.getAudioTracks()[0];
        meterFrom(new MediaStream([audioTrack]));
      } else {
        audioTrack = await startPcmTrack();
      }
      await send({ type: 'live-start', projectId });
    } catch (e) {
      sysChat(`Couldn't go live: ${cleanErr(e)}`);
      stop();
      return;
    }
    showPanel();
    $('liveVideo').srcObject = stream;
    $('liveVideo').muted = true; // don't play your own audio back
    sysChat('You are live. Friends can click Watch.');
  }

  async function startPcmTrack() {
    actx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
    await actx.audioWorklet.addModule('pcm-worklet.js');
    workletNode = new AudioWorkletNode(actx, 'pcm-player', { outputChannelCount: [2] });
    const dest = actx.createMediaStreamDestination();
    dest.channelCount = 2;
    workletNode.connect(dest);
    analyser = actx.createAnalyser();
    analyser.fftSize = 1024;
    workletNode.connect(analyser);
    runMeter();
    await api.liveAudio(true);
    return dest.stream.getAudioTracks()[0];
  }

  function meterFrom(ms) {
    actx = new AudioContext();
    analyser = actx.createAnalyser();
    analyser.fftSize = 1024;
    actx.createMediaStreamSource(ms).connect(analyser);
    runMeter();
  }

  function runMeter() {
    const data = new Float32Array(analyser.fftSize);
    const tick = () => {
      if (!analyser) return;
      analyser.getFloatTimeDomainData(data);
      let peak = 0;
      for (const v of data) peak = Math.max(peak, Math.abs(v));
      const db = 20 * Math.log10(peak || 1e-6);
      $('meterFill').style.width = `${Math.max(0, Math.min(100, ((db + 60) / 60) * 100))}%`;
      meterRaf = requestAnimationFrame(tick);
    };
    tick();
  }

  api.onPcm((chunk) => {
    if (workletNode) workletNode.port.postMessage(chunk, [chunk.samples.buffer]);
  });

  async function viewerJoined(viewer) {
    if (mode !== 'host') return;
    const pc = newPeer(viewer);
    for (const t of stream.getVideoTracks()) pc.addTrack(t, stream);
    if (audioTrack) pc.addTrack(audioTrack, stream);
    for (const sender of pc.getSenders()) {
      const p = sender.getParameters();
      if (!p.encodings || !p.encodings.length) p.encodings = [{}];
      if (sender.track.kind === 'audio') p.encodings[0].maxBitrate = AUDIO_KBPS * 1000;
      else {
        p.encodings[0].maxBitrate = VIDEO_KBPS * 1000;
        p.encodings[0].maxFramerate = 30;
        p.degradationPreference = 'maintain-resolution';
      }
      sender.setParameters(p).catch(() => {});
    }
    const offer = await pc.createOffer();
    offer.sdp = tuneOpus(offer.sdp);
    await pc.setLocalDescription(offer);
    signal(viewer, { sdp: pc.localDescription.toJSON() });
    sysChat(`${viewer} joined`);
    updateHead();
  }

  // ---- Watching ----
  async function watch(hostName) {
    if (mode) return;
    mode = 'viewer';
    host = hostName;
    showPanel();
    $('liveVideo').srcObject = null;
    $('liveVideo').muted = false;
    $('liveOverlay').textContent = `Connecting to ${hostName}…`;
    await send({ type: 'live-join', host: hostName });
  }

  async function onSignal(from, data) {
    if (mode === 'viewer' && from === host && data.sdp && data.sdp.type === 'offer') {
      const pc = newPeer(from);
      pc.ontrack = (e) => {
        const v = $('liveVideo');
        if (v.srcObject !== e.streams[0]) v.srcObject = e.streams[0];
        v.play().catch(() => {});
      };
      await pc.setRemoteDescription(data.sdp);
      await flushIce(from);
      const answer = await pc.createAnswer();
      answer.sdp = tuneOpus(answer.sdp);
      await pc.setLocalDescription(answer);
      signal(from, { sdp: pc.localDescription.toJSON() });
    } else if (mode === 'host' && data.sdp && data.sdp.type === 'answer') {
      const pc = peers.get(from);
      if (pc) {
        await pc.setRemoteDescription(data.sdp);
        await flushIce(from);
      }
    } else if (data.candidate) {
      addIce(from, data.candidate);
    }
  }

  function showViewerState(st) {
    const o = $('liveOverlay');
    if (st === 'connected') o.textContent = '';
    else if (st === 'failed') o.textContent = `Couldn't connect to ${host}. If you're on different networks, Tailscale usually fixes this.`;
    else if (st === 'disconnected') o.textContent = 'Connection interrupted, reconnecting…';
  }

  // ---- Leaving ----
  function stop() {
    if (!mode) return;
    if (mode === 'host') send({ type: 'live-stop' });
    if (mode === 'viewer') send({ type: 'live-leave', host });
    for (const r of [...peers.keys()]) closePeer(r);
    if (stream) stream.getTracks().forEach((t) => t.stop());
    if (audioTrack) audioTrack.stop();
    api.liveAudio(false);
    cancelAnimationFrame(meterRaf);
    analyser = null;
    workletNode = null;
    if (actx) actx.close();
    actx = stream = audioTrack = null;
    mode = host = projectId = null;
    $('liveVideo').srcObject = null;
    hidePanel();
  }

  // ---- Chat & reactions ----
  function addChat(html, cls = '') {
    const li = document.createElement('li');
    li.className = cls;
    li.innerHTML = html;
    $('chatLog').appendChild(li);
    $('chatLog').scrollTop = $('chatLog').scrollHeight;
  }
  const sysChat = (text) => addChat(esc(text), 'sys');

  function floatReaction(emoji, from) {
    const el = document.createElement('div');
    el.className = 'react-float';
    el.style.left = `${10 + Math.random() * 80}%`;
    el.innerHTML = `${esc(emoji)}<small>${esc(from)}</small>`;
    $('reactLayer').appendChild(el);
    setTimeout(() => el.remove(), 2700);
  }

  $('chatForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const text = $('chatInput').value.trim();
    if (!text || !mode) return;
    send({ type: 'chat', host, text });
    $('chatInput').value = '';
  });
  $('reactBtns').innerHTML = REACTIONS.map((r) => `<button class="ghost" data-r="${r}">${r}</button>`).join('');
  $('reactBtns').onclick = (e) => {
    const b = e.target.closest('button[data-r]');
    if (b && mode) send({ type: 'react', host, emoji: b.dataset.r });
  };
  $('liveVol').oninput = (e) => ($('liveVideo').volume = Number(e.target.value));

  // ---- Messages from the server ----
  api.onLive((m) => {
    if (m.type === 'signal') onSignal(m.from, m.data).catch((e) => sysChat(`Stream error: ${e.message}`));
    else if (m.type === 'viewer-joined') viewerJoined(m.viewer).catch((e) => sysChat(`Stream error: ${e.message}`));
    else if (m.type === 'viewer-left') {
      closePeer(m.viewer);
      if (mode === 'host') sysChat(`${m.viewer} left`);
    } else if (m.type === 'live-ended' && mode === 'viewer' && m.host === host) {
      for (const r of [...peers.keys()]) closePeer(r);
      $('liveVideo').srcObject = null;
      $('liveOverlay').textContent = `${m.host} ended the stream.`;
      sysChat(`${m.host} ended the stream`);
      mode = 'ended';
    } else if (m.type === 'chat' && m.host === host) {
      addChat(`<b style="color:${color(m.from)}">${esc(m.from)}</b>${esc(m.text)}`);
    } else if (m.type === 'react' && m.host === host) {
      floatReaction(m.emoji, m.from);
    }
  });

  // ---- Panel ----
  function showPanel() {
    $('chatLog').innerHTML = '';
    $('livePanel').hidden = false;
    $('main').hidden = true;
    $('hostBar').hidden = mode !== 'host';
    $('viewerBar').hidden = mode !== 'viewer';
    $('liveClose').textContent = mode === 'host' ? 'Stop streaming' : 'Leave';
    updateHead();
  }

  function hidePanel() {
    $('livePanel').hidden = true;
    $('main').hidden = !S || !S.me;
    $('liveOverlay').textContent = '';
  }

  $('liveClose').onclick = () => {
    if (mode === 'ended') {
      mode = null;
      host = null;
      hidePanel();
    } else stop();
  };

  function updateHead() {
    if (!S || !mode) return;
    const session = (S.live || []).find((s) => s.host === host);
    const pid = session ? session.projectId : projectId;
    const p = pid && S.projects.find((x) => x.id === pid);
    $('liveTitle').textContent = mode === 'host' ? `You${p ? ` · ${p.name}` : ''}` : `${host}${p ? ` · ${p.name}` : ''}`;
    const viewers = session ? session.viewers : [];
    $('liveViewers').textContent = viewers.length ? `${viewers.length} watching: ${viewers.join(', ')}` : mode === 'host' ? 'nobody watching yet' : '';
    if (mode === 'host') updateAudioStatus();
  }

  function updateAudioStatus() {
    const el = $('audioStatus');
    const a = S.audio || {};
    let text;
    let cls = 'ok';
    if (systemAudio) text = "Audio: your whole PC's sound";
    else if (a.source === 'plugin') text = `Audio: Stream Out plugin ✓ exact master mix (${a.rate / 1000} kHz)`;
    else if (a.source === 'app') text = 'Audio: FL Studio only ✓';
    else {
      cls = 'warn';
      text = a.captureError
        ? `No audio yet: ${a.captureError}. Add the Stream Out plugin to FL's Master track.`
        : 'No audio yet: waiting for FL Studio…';
    }
    el.textContent = text;
    el.className = `audio-status ${cls}`;
  }

  function renderLiveNow() {
    const others = (S.live || []).filter((s) => s.host !== S.me);
    $('liveNow').innerHTML = others
      .map((s) => {
        const p = s.projectId && S.projects.find((x) => x.id === s.projectId);
        const watching = s.viewers.length ? ` · ${s.viewers.length} watching` : '';
        return `<div class="livecard"><span class="dotlive"></span>
          <span class="who"><b>${esc(s.host)}</b> is live${p ? ` on <b>${esc(p.name)}</b>` : ''}<span class="muted">${watching}</span></span>
          <button class="primary" data-watch="${esc(s.host)}" ${mode ? 'disabled' : ''}>Watch</button></div>`;
      })
      .join('');
  }

  $('liveNow').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-watch]');
    if (b) watch(b.dataset.watch);
  });
  $('goLiveBtn').onclick = () => (mode === 'host' ? showPanel() : openPicker());
  $('pickerCancel').onclick = () => ($('picker').hidden = true);
  $('pickerStart').onclick = () => {
    $('picker').hidden = true;
    if (chosenSource) start(chosenSource.id, $('sysAudio').checked);
  };

  api.onState(() => {
    $('goLiveBtn').hidden = !S.me;
    $('goLiveBtn').disabled = !S.connected || mode === 'viewer';
    $('goLiveBtn').classList.toggle('on', mode === 'host');
    $('goLiveBtn').textContent = mode === 'host' ? '● Live' : '● Go Live';
    renderLiveNow();
    updateHead();
  });

  return { start, watch, stop, openPicker, get mode() { return mode; }, peers };
})();
