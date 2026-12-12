// Renderer: draws the project list from state pushed by the main process.
const $ = (id) => document.getElementById(id);
const api = window.collab;

let S = null; // latest state
const ui = { history: new Set(), plugins: new Set(), passTo: {}, pending: new Set(), showComments: false };

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function ago(t) {
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 45) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(t).toLocaleDateString();
}

function color(name) {
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) % 360;
  return `hsl(${h} 65% 68%)`;
}

function sizeStr(b) {
  return b > 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`;
}

// ---- Setup ----
async function showSetup(canCancel) {
  const c = await api.getConfig();
  const f = $('setupForm');
  for (const k of ['name', 'serverUrl', 'groupKey', 'workspace', 'flPath']) f.elements[k].value = c[k] || '';
  f.elements.host.checked = !!c.host;
  if (c.host) f.elements.serverUrl.value = '';
  setupHostMode();
  f.elements.flPath.placeholder = c.flDetected || 'C:\\Program Files\\Image-Line\\FL Studio …\\FL64.exe';
  $('flHint').textContent = c.flDetected
    ? 'Leave empty to use the one found automatically.'
    : "FL Studio wasn't found automatically. Browse to FL64.exe to get MP3 previews.";
  $('cancelSetup').hidden = !canCancel;
  $('setupError').textContent = '';
  $('setup').hidden = false;
  $('main').hidden = true;
}

$('setupForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  const btn = f.querySelector('button[type=submit]');
  btn.disabled = true;
  $('setupError').textContent = '';
  try {
    await api.saveConfig(Object.fromEntries(new FormData(f)));
    $('setup').hidden = true;
    $('main').hidden = false;
  } catch (err) {
    $('setupError').textContent = cleanErr(err);
  } finally {
    btn.disabled = false;
  }
});

function setupHostMode() {
  const host = $('hostToggle').checked;
  const f = $('setupForm');
  $('serverUrlRow').hidden = host;
  f.elements.serverUrl.required = !host;
  $('genKey').hidden = !host;
  $('keyHint').hidden = !host;
  $('groupKey').type = host ? 'text' : 'password';
  $('setupIntro').textContent = host
    ? "FL Collab will run your group's server on this PC. Pick a group key, then send your friends the invite."
    : 'Ask whoever hosts your group for the server address and the group key.';
  f.querySelector('button[type=submit]').textContent = host ? 'Start server & connect' : 'Connect';
}
$('hostToggle').onchange = () => {
  setupHostMode();
  if ($('hostToggle').checked && !$('groupKey').value) $('genKey').click();
};
$('genKey').onclick = () => {
  // e.g. "k7f2-9xqa-m3pd": easy to read out, hard to guess (60 bits).
  const abc = 'abcdefghjkmnpqrstuvwxyz23456789';
  const r = crypto.getRandomValues(new Uint8Array(12));
  const k = [...r].map((b) => abc[b % abc.length]).join('');
  $('groupKey').value = `${k.slice(0, 4)}-${k.slice(4, 8)}-${k.slice(8)}`;
};

function renderHostBox() {
  const h = S.hosting;
  $('hostBox').hidden = !h;
  if (!h) return;
  const kinds = { tailscale: 'Tailscale (works for friends anywhere)', lan: 'Home network (same Wi-Fi only)', other: 'Other network' };
  const addrs = h.addresses.length
    ? h.addresses
        .map(
          (a, i) => `<li><code>${esc(a.url)}</code> <span class="muted">${kinds[a.kind]}</span>
            <button class="${i === 0 ? 'primary' : 'ghost'} tiny" data-invite="${esc(a.url)}">Copy invite</button></li>`
        )
        .join('')
    : '<li class="muted">No network found. Check your internet connection.</li>';
  const noTailscale = !h.addresses.some((a) => a.kind === 'tailscale');
  const html = h.running
    ? `<h2>🖥 You're hosting</h2>
       <p class="muted">Friends connect to one of these addresses with your group key. <b>Copy invite</b> copies both, plus the download link.</p>
       <ul class="addrs">${addrs}</ul>
       ${noTailscale ? '<p class="muted small">Friends not on your Wi-Fi? Install <b>Tailscale</b> (free) on your PC and theirs, then use the Tailscale address that appears here.</p>' : ''}
       <p class="muted small">If Windows asks whether to allow FL Collab on networks, click <b>Allow</b>. Keep FL Collab open while friends work. <a href="#" id="serverData">Song storage folder</a></p>`
    : `<h2>🖥 Server not running</h2><p class="error">${esc(h.error || 'Starting…')}</p>
       <button class="primary tiny" id="retryHost">Try again</button>`;
  if (html !== renderHostBox.last) $('hostBox').innerHTML = renderHostBox.last = html; // keep "Copied ✓" between updates
}
$('hostBox').addEventListener('click', (e) => {
  const inv = e.target.closest('[data-invite]');
  if (inv) {
    api.action('copyInvite', { url: inv.dataset.invite }).then(() => {
      inv.textContent = 'Copied ✓';
      setTimeout(() => (inv.textContent = 'Copy invite'), 2000);
    });
  }
  if (e.target.id === 'serverData') {
    e.preventDefault();
    api.action('showServerData');
  }
  if (e.target.id === 'retryHost') api.action('restartHosting').catch(() => {});
});

$('pickFolder').onclick = async () => {
  const d = await api.pickFolder();
  if (d) $('setupForm').elements.workspace.value = d;
};
$('pickFL').onclick = async () => {
  const f = await api.pickFL();
  if (f) $('setupForm').elements.flPath.value = f;
};
$('cancelSetup').onclick = () => {
  $('setup').hidden = true;
  $('main').hidden = false;
};
$('settingsBtn').onclick = () => showSetup(true);

function cleanErr(err) {
  return String(err && err.message ? err.message : err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}

// ---- Actions ----
async function run(key, name, args) {
  if (ui.pending.has(key)) return;
  ui.pending.add(key);
  render();
  try {
    await api.action(name, args);
  } catch {
    // error is already shown in the activity log
  } finally {
    ui.pending.delete(key);
    render();
  }
}

$('newBtn').onclick = () => {
  $('newForm').hidden = false;
  $('newName').focus();
};
$('newCancel').onclick = () => ($('newForm').hidden = true);
$('newForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = $('newName').value;
  await run('new', 'create', { name });
  $('newName').value = '';
  $('newForm').hidden = true;
});
$('autoUpload').onchange = (e) => api.action('setAutoUpload', { on: e.target.checked });
$('autoPreview').onchange = (e) => api.action('setAutoPreview', { on: e.target.checked });

$('list').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-act]');
  if (!b) return;
  const id = b.dataset.id;
  const p = S.projects.find((x) => x.id === id);
  const act = b.dataset.act;
  if (act === 'history') {
    ui.history.has(id) ? ui.history.delete(id) : ui.history.add(id);
    return render();
  }
  if (act === 'plugins') {
    ui.plugins.has(id) ? ui.plugins.delete(id) : ui.plugins.add(id);
    return render();
  }
  if (act === 'checkout') {
    const miss = myMissing(p);
    if (miss.length && !confirm(`"${p.name}" uses ${miss.length} plugin(s) you don't have:\n\n${miss.join('\n')}\n\nFL Studio will open it with those parts silent. Check it out anyway?`)) return;
  }
  if (act === 'takeover') {
    const ok = confirm(
      `${p.lock.holder} has "${p.name}" right now.\n\nTake it over anyway? Anything they haven't uploaded yet won't be in your copy.`
    );
    if (ok) run(id, 'checkout', { id, force: true });
    return;
  }
  if (act === 'pass') {
    const to = ui.passTo[id] || '';
    const msg = to
      ? `Pass "${p.name}" to ${to}?\n\nSave in FL Studio first - the latest save gets uploaded now.`
      : `Free up "${p.name}" so anyone can take it?\n\nSave in FL Studio first - the latest save gets uploaded now.`;
    if (confirm(msg)) run(id, 'pass', { id, to });
    return;
  }
  if (act === 'listen') return run(`${id}:v${b.dataset.n}`, 'listen', { id, n: Number(b.dataset.n) });
  if (act === 'play') return player.load(id, Number(b.dataset.n), { autoplay: true });
  run(id, act, { id });
});

$('list').addEventListener('change', (e) => {
  if (e.target.matches('select[data-pass]')) ui.passTo[e.target.dataset.pass] = e.target.value;
});

// ---- Rendering ----
// Plugins a song needs: FL Collab's own Stream Out plugin passes audio through, so it doesn't count.
const songPlugins = (v) => (v && v.plugins ? v.plugins.filter((pl) => pl.name.toLowerCase().replace(/[^a-z0-9]/g, '') !== 'flcollabstreamout') : []);

function myMissing(p) {
  const pc = S.pluginCheck && S.pluginCheck[p.id];
  return (pc && pc.missing[S.me]) || [];
}

function pluginTable(p, latest) {
  const pc = (S.pluginCheck && S.pluginCheck[p.id]) || { missing: {} };
  const people = Object.keys(pc.missing).sort((a, b) => (a === S.me ? -1 : b === S.me ? 1 : a.localeCompare(b)));
  const rows = songPlugins(latest)
    .map((pl) => {
      const cells = people
        .map((u) => (pc.missing[u].includes(pl.name) ? '<td class="no" title="Not installed">✗</td>' : '<td class="ok">✓</td>'))
        .join('');
      return `<tr><td>${esc(pl.name)}</td><td class="vendor">${esc(pl.vendor)} · ${esc(pl.format)}</td>${cells}</tr>`;
    })
    .join('');
  const head = people.map((u) => `<th>${u === S.me ? 'You' : esc(u)}</th>`).join('');
  return `<div class="plugins"><table><tr><th>Plugin (v${latest.n})</th><th></th>${head}</tr>${rows}</table>
    ${people.length < S.users.length ? '<p class="muted" style="font-size:12px">People who haven\'t opened FL Collab yet aren\'t listed.</p>' : ''}</div>`;
}

function card(p) {
  const me = S.me;
  const L = p.local || {};
  const holder = p.lock ? p.lock.holder : null;
  const mine = holder === me;
  const latest = p.versions[p.versions.length - 1];
  const busy = L.busy || (ui.pending.has(p.id) ? 'Working…' : null);
  const dis = busy || !S.connected ? 'disabled' : '';

  let badge;
  if (!holder) badge = `<span class="badge free">Free</span>`;
  else if (mine) badge = `<span class="badge mine">You have it</span>`;
  else badge = `<span class="badge other">${esc(holder)} has it · ${ago(p.lock.since)}</span>`;

  const flags = [];
  if (mine && L.dirty) flags.push('<span class="flag">changes not uploaded yet</span>');
  if (mine && latest && L.localVersion < latest.n) flags.push('<span class="flag">newer version on server</span>');
  const miss = myMissing(p);
  if (miss.length) flags.push(`<span class="flag bad" title="${esc(miss.join(', '))}">you're missing ${miss.length} plugin${miss.length > 1 ? 's' : ''}: ${esc(miss.slice(0, 3).join(', '))}${miss.length > 3 ? '…' : ''}</span>`);
  const openComments = latest && latest.comments ? latest.comments.filter((c) => !c.resolved).length : 0;
  if (openComments) flags.push(`<span>💬 ${openComments} comment${openComments > 1 ? 's' : ''} on v${latest.n}</span>`);
  const meta = latest
    ? `v${latest.n} by ${esc(latest.by)} · ${ago(latest.at)}${latest.note ? ` · “${esc(latest.note)}”` : ''}`
    : 'No versions yet';

  let actions = '';
  if (mine) {
    const others = S.users.filter((u) => u !== me);
    const sel = ui.passTo[p.id] || '';
    const opts =
      `<option value="">Anyone (free it)</option>` +
      others
        .map((u) => {
          const pc = S.pluginCheck && S.pluginCheck[p.id];
          const m = pc && pc.missing[u] ? pc.missing[u].length : 0;
          return `<option value="${esc(u)}" ${u === sel ? 'selected' : ''}>${esc(u)}${S.online.includes(u) ? ' ●' : ''}${m ? ` (missing ${m} plugin${m > 1 ? 's' : ''})` : ''}</option>`;
        })
        .join('');
    const needsGet = !L.hasLocal || (latest && L.localVersion < latest.n) || !L.watching;
    actions += `<button class="primary" data-act="open" data-id="${p.id}" ${dis}>${needsGet ? 'Get & open in FL' : 'Open in FL'}</button>`;
    if (!needsGet) actions += `<button data-act="upload" data-id="${p.id}" ${dis}>Upload now</button>`;
    actions += `<span class="passbox"><select data-pass="${p.id}" ${dis}>${opts}</select><button data-act="pass" data-id="${p.id}" ${dis}>Pass</button></span>`;
  } else if (!holder) {
    actions += `<button class="primary" data-act="checkout" data-id="${p.id}" ${dis}>Check out & open</button>`;
  } else {
    actions += `<button class="danger ghost" data-act="takeover" data-id="${p.id}" ${dis}>Take over</button>`;
  }
  // Preview: play the newest version that has one, and show render progress.
  const withPreview = [...p.versions].reverse().find((v) => v.preview);
  if (withPreview) {
    const label = latest && withPreview.n === latest.n ? `▶ Play v${withPreview.n}` : `▶ Play v${withPreview.n} (older)`;
    actions += `<button class="playv" data-act="play" data-id="${p.id}" data-n="${withPreview.n}">${label}</button>`;
  }
  const job = L.preview;
  if (job) {
    const txt = {
      queued: `Preview of v${job.n} queued`,
      waiting: `Preview of v${job.n} will render when you close FL Studio`,
      rendering: `Rendering preview of v${job.n}…`,
      failed: `Preview of v${job.n} failed`,
    }[job.state];
    const cls = job.state === 'failed' ? 'failed' : job.state === 'rendering' ? 'working' : '';
    actions += `<span class="pv ${cls}" title="${esc(job.error || '')}">${txt}</span>`;
  }
  const canPreview =
    latest && !latest.preview && L.hasLocal && L.localVersion === latest.n && (mine || latest.by === me) &&
    (!job || job.state === 'failed') && S.flFound;
  if (canPreview) {
    actions += `<button data-act="makePreview" data-id="${p.id}" ${dis}>${job ? 'Retry preview' : 'Make preview'}</button>`;
  }
  actions += `<span class="spacer"></span>`;
  if (busy) actions += `<span class="busy">${esc(busy)}</span>`;
  if (L.hasLocal) actions += `<button class="ghost" data-act="showFolder" data-id="${p.id}">Folder</button>`;
  if (songPlugins(latest).length) {
    actions += `<button class="ghost" data-act="plugins" data-id="${p.id}">🔌 Plugins (${songPlugins(latest).length})</button>`;
  }
  actions += `<button class="ghost" data-act="history" data-id="${p.id}">History (${p.versions.length})</button>`;

  let history = '';
  if (ui.history.has(p.id)) {
    const rows = [...p.versions]
      .reverse()
      .map(
        (v) => `<tr>
          <td class="n">v${v.n}</td>
          <td>${esc(v.by)}${v.note ? ` — ${esc(v.note)}` : ''}</td>
          <td class="when">${ago(v.at)} · ${sizeStr(v.size)}</td>
          <td class="btn">${v.preview ? `<button class="playv" data-act="play" data-id="${p.id}" data-n="${v.n}" title="Play the MP3 preview">▶</button>` : ''}</td>
          <td class="btn"><button data-act="listen" data-id="${p.id}" data-n="${v.n}" ${ui.pending.has(`${p.id}:v${v.n}`) ? 'disabled' : ''} title="Opens a separate copy. Changes to it are not shared.">Open copy</button></td>
        </tr>`
      )
      .join('');
    history = `<div class="history">${rows ? `<table>${rows}</table>` : '<span class="muted">No versions yet.</span>'}</div>`;
  }

  return `<div class="card ${mine ? 'mine' : ''}">
    <div class="card-head"><h3>${esc(p.name)}</h3>${badge}</div>
    <div class="meta">${meta}${flags.length ? ' · ' + flags.join(' · ') : ''}</div>
    <div class="actions">${actions}</div>
    ${ui.plugins.has(p.id) && songPlugins(latest).length ? pluginTable(p, latest) : ''}
    ${history}
  </div>`;
}

function render() {
  if (!S) return;
  renderHostBox();
  $('status').innerHTML = `<span class="dot ${S.connected ? 'on' : ''}"></span>${S.connected ? `Connected as <b>${esc(S.me)}</b>` : 'Offline'}`;
  $('online').innerHTML = S.online
    .map((u) => `<span class="avatar" title="${esc(u)} is online" style="background:${color(u)}">${esc(u[0].toUpperCase())}</span>`)
    .join('');
  $('autoUpload').checked = S.autoUpload;
  $('autoPreview').checked = S.autoPreview;
  $('autoPreview').disabled = !S.flFound;
  player.refresh();

  const sorted = [...S.projects].sort((a, b) => {
    const am = a.lock && a.lock.holder === S.me ? 0 : 1;
    const bm = b.lock && b.lock.holder === S.me ? 0 : 1;
    const at = a.versions.length ? a.versions[a.versions.length - 1].at : a.createdAt;
    const bt = b.versions.length ? b.versions[b.versions.length - 1].at : b.createdAt;
    return am - bm || bt - at;
  });
  $('list').innerHTML = sorted.length
    ? sorted.map(card).join('')
    : `<div class="empty">No projects yet.<br>Click <b>+ Share a project</b> and pick an .flp file to get started.</div>`;
  $('newBtn').disabled = !S.connected || ui.pending.has('new');

  $('log').innerHTML = S.log
    .map((l) => `<li class="${l.level}"><time>${new Date(l.at).toLocaleTimeString()}</time>${esc(l.text)}</li>`)
    .join('');
}

// ---- Player ----
const fmt = (s) => {
  if (!isFinite(s)) return '0:00';
  const m = Math.floor(s / 60);
  return `${m}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
};

const player = {
  audio: new Audio(),
  id: null,
  n: null,
  url: null,
  peaks: null,
  peakCache: new Map(),
  loadToken: 0,

  project() {
    return S && S.projects.find((p) => p.id === this.id);
  },

  versionsWithPreview() {
    const p = this.project();
    return p ? p.versions.filter((v) => v.preview).map((v) => v.n) : [];
  },

  async load(id, n, { autoplay = false } = {}) {
    const token = ++this.loadToken;
    // Switching versions of the same song keeps your place, for A/B comparing.
    const sameSong = this.id === id;
    const keepTime = sameSong ? this.audio.currentTime : 0;
    const wasPlaying = sameSong ? !this.audio.paused : autoplay;
    this.id = id;
    this.n = n;
    this.peaks = null;
    $('player').hidden = false;
    $('trackInfo').textContent = 'loading…';
    this.refresh();
    let res;
    try {
      res = await api.getPreview(id, n);
    } catch (err) {
      if (token === this.loadToken) $('trackInfo').textContent = cleanErr(err);
      return;
    }
    if (token !== this.loadToken) return;
    const types = { mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', flac: 'audio/flac' };
    const bytes = res.data instanceof Uint8Array ? res.data : new Uint8Array(res.data);
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = URL.createObjectURL(new Blob([bytes], { type: types[res.ext] || 'audio/mpeg' }));
    this.audio.src = this.url;
    await new Promise((r) => this.audio.addEventListener('loadedmetadata', r, { once: true }));
    if (token !== this.loadToken) return;
    if (keepTime) this.audio.currentTime = Math.min(keepTime, this.audio.duration || 0);
    if (wasPlaying) this.audio.play().catch(() => {});
    this.refresh();
    this.computePeaks(`${id}:${n}`, bytes, token);
  },

  async computePeaks(key, bytes, token) {
    if (this.peakCache.has(key)) {
      this.peaks = this.peakCache.get(key);
      return this.draw();
    }
    try {
      const ctx = new AudioContext();
      const buf = await ctx.decodeAudioData(bytes.slice().buffer);
      ctx.close();
      const N = 800;
      const ch = [...Array(buf.numberOfChannels).keys()].map((i) => buf.getChannelData(i));
      const step = Math.max(1, Math.floor(buf.length / N));
      const peaks = new Float32Array(N);
      for (let i = 0; i < N; i++) {
        let m = 0;
        for (const d of ch) for (let j = i * step, e = Math.min(d.length, j + step); j < e; j += 4) m = Math.max(m, Math.abs(d[j]));
        peaks[i] = m;
      }
      this.peakCache.set(key, peaks);
      if (token === this.loadToken) {
        this.peaks = peaks;
        this.draw();
      }
    } catch {
      // Waveform is a nice-to-have; playback still works.
    }
  },

  draw() {
    const c = $('wave');
    const w = (c.width = c.clientWidth * devicePixelRatio);
    const h = (c.height = 48 * devicePixelRatio);
    const g = c.getContext('2d');
    g.clearRect(0, 0, w, h);
    const d = this.audio.duration;
    const played = d ? this.audio.currentTime / d : 0;
    const css = getComputedStyle(document.documentElement);
    const on = css.getPropertyValue('--accent').trim();
    const off = '#3a3a4d';
    if (!this.peaks) {
      g.fillStyle = off;
      g.fillRect(0, h / 2 - 1, w, 2);
      g.fillStyle = on;
      g.fillRect(0, h / 2 - 1, w * played, 2);
      this.drawMarkers(g, w, h, d);
      return;
    }
    const bars = Math.floor(w / (3 * devicePixelRatio));
    const bw = Math.max(1, 2 * devicePixelRatio);
    let max = 0.01;
    for (const v of this.peaks) max = Math.max(max, v);
    for (let i = 0; i < bars; i++) {
      const v = this.peaks[Math.floor((i / bars) * this.peaks.length)] / max;
      const bh = Math.max(2, v * h * 0.9);
      g.fillStyle = i / bars < played ? on : off;
      g.fillRect(i * (w / bars), (h - bh) / 2, bw, bh);
    }
    this.drawMarkers(g, w, h, d);
  },

  version() {
    const p = this.project();
    return p && p.versions.find((x) => x.n === this.n);
  },

  drawMarkers(g, w, h, d) {
    const v = this.version();
    if (!v || !v.comments || !d) return;
    for (const c of v.comments) {
      if (c.t === null || c.resolved) continue;
      const x = Math.min(w - 2, (c.t / d) * w);
      g.fillStyle = '#f2e35b';
      g.fillRect(x - 1, 0, 3 * devicePixelRatio, h);
      g.beginPath();
      g.arc(x + 0.5, 4 * devicePixelRatio, 4 * devicePixelRatio, 0, Math.PI * 2);
      g.fill();
    }
  },

  refresh() {
    if (!this.id) return;
    const p = this.project();
    if (!p) return this.close();
    const v = p.versions.find((x) => x.n === this.n);
    $('trackName').textContent = p.name;
    if ($('trackInfo').textContent !== 'loading…' || this.audio.src) {
      $('trackInfo').textContent = v ? `v${v.n} by ${v.by}${v.note ? ` · ${v.note}` : ''}` : '';
    }
    const list = this.versionsWithPreview();
    const i = list.indexOf(this.n);
    $('prevVer').disabled = i <= 0;
    $('nextVer').disabled = i < 0 || i >= list.length - 1;
    $('playBtn').textContent = this.audio.paused ? '▶' : '❚❚';
    $('time').textContent = `${fmt(this.audio.currentTime)} / ${fmt(this.audio.duration)}`;
    $('cmtTime').textContent = fmt(this.audio.currentTime);
    const open = v && v.comments ? v.comments.filter((c) => !c.resolved).length : 0;
    $('cmtToggle').textContent = `💬 ${open}`;
    this.renderComments();
    this.draw();
  },

  renderComments() {
    $('comments').hidden = !ui.showComments || !this.id;
    if ($('comments').hidden) return;
    const p = this.project();
    const v = this.version();
    if (!p || !v) return;
    $('cmtTitle').textContent = `${p.name} v${v.n}`;
    const showResolved = $('cmtShowResolved').checked;
    const list = [...(v.comments || [])]
      .filter((c) => showResolved || !c.resolved)
      .sort((a, b) => (a.t ?? 1e9) - (b.t ?? 1e9) || a.at - b.at);
    const key = JSON.stringify([v.n, list, S.me]);
    if (key === this.lastCommentsKey) return; // avoid redrawing every animation frame
    this.lastCommentsKey = key;
    $('cmtList').innerHTML = list.length
      ? list
          .map(
            (c) => `<li class="cmt ${c.resolved ? 'resolved' : ''}" data-cid="${esc(c.id)}">
          <span class="t ${c.t === null ? 'none' : ''}" ${c.t === null ? '' : `data-seek="${c.t}"`} title="${c.t === null ? 'Whole song' : 'Jump here'}">${c.t === null ? '—' : fmt(c.t)}</span>
          <span class="body"><span class="by" style="color:${color(c.by)}">${esc(c.by)}</span>${esc(c.text)}</span>
          <button class="ghost" data-cact="${c.resolved ? 'reopen' : 'resolve'}" title="${c.resolved ? 'Reopen' : 'Mark as done'}">${c.resolved ? '↺' : '✓'}</button>
          ${c.by === S.me ? '<button class="ghost danger" data-cact="delete" title="Delete">✕</button>' : ''}
        </li>`
          )
          .join('')
      : '<li class="muted" style="font-size:13px">No comments yet. Play the song and leave one where something should change.</li>';
  },

  toggle() {
    if (!this.audio.src) return;
    this.audio.paused ? this.audio.play().catch(() => {}) : this.audio.pause();
  },

  step(dir) {
    const list = this.versionsWithPreview();
    const i = list.indexOf(this.n);
    const next = list[i + dir];
    if (next) this.load(this.id, next);
  },

  close() {
    this.audio.pause();
    this.audio.removeAttribute('src');
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = null;
    this.id = this.n = null;
    $('player').hidden = true;
    $('comments').hidden = true;
  },
};

player.audio.addEventListener('play', () => {
  const tick = () => {
    player.refresh();
    if (!player.audio.paused) requestAnimationFrame(tick);
  };
  tick();
});
player.audio.addEventListener('pause', () => player.refresh());
player.audio.addEventListener('ended', () => player.refresh());
$('playBtn').onclick = () => player.toggle();
$('prevVer').onclick = () => player.step(-1);
$('nextVer').onclick = () => player.step(1);
$('closePlayer').onclick = () => player.close();
$('cmtToggle').onclick = () => {
  ui.showComments = !ui.showComments;
  player.lastCommentsKey = null;
  player.refresh();
  if (ui.showComments) $('cmtText').focus();
};
$('cmtShowResolved').onchange = () => {
  player.lastCommentsKey = null;
  player.renderComments();
};
let commentTime = null; // time captured when you start typing, so the song can keep playing
$('cmtText').addEventListener('focus', () => (commentTime = player.audio.currentTime));
$('cmtForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const text = $('cmtText').value.trim();
  if (!text || !player.id) return;
  const t = $('cmtAtTime').checked ? (commentTime ?? player.audio.currentTime) : null;
  try {
    await api.action('comment', { id: player.id, n: player.n, t, text });
    $('cmtText').value = '';
    commentTime = player.audio.currentTime;
  } catch {}
});
$('cmtList').addEventListener('click', (e) => {
  const seek = e.target.closest('[data-seek]');
  if (seek) {
    player.audio.currentTime = Number(seek.dataset.seek);
    if (player.audio.paused) player.audio.play().catch(() => {});
    return player.refresh();
  }
  const b = e.target.closest('button[data-cact]');
  if (!b) return;
  const cid = b.closest('[data-cid]').dataset.cid;
  const act = b.dataset.cact;
  if (act === 'delete' && !confirm('Delete this comment?')) return;
  api.action('commentUpdate', { id: player.id, n: player.n, cid, resolved: act === 'resolve', remove: act === 'delete' }).catch(() => {});
});
$('wave').addEventListener('click', (e) => {
  const d = player.audio.duration;
  if (!d) return;
  const r = e.currentTarget.getBoundingClientRect();
  player.audio.currentTime = ((e.clientX - r.left) / r.width) * d;
  player.refresh();
});
window.addEventListener('resize', () => player.id && player.draw());
document.addEventListener('keydown', (e) => {
  if (e.code === 'Space' && player.id && !e.target.closest('input, select, textarea, button')) {
    e.preventDefault();
    player.toggle();
  }
});

api.onState((s) => {
  const first = !S;
  S = s;
  if (first) {
    $('settingsBtn').hidden = false;
    if (!s.me) return showSetup(false);
    $('main').hidden = false;
  }
  render();
});

setInterval(render, 30000); // keep "x min ago" fresh
