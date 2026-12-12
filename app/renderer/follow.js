// Follow-along: shows what's happening in a friend's FL Studio (tempo, transport, position,
// the current pattern's step grid), plus the setup window for linking your own FL Studio.
const follow = (() => {
  let watching = null; // whose FL we have open in the panel

  const entries = () => (S && S.follow ? S.follow.filter((f) => f.from !== S.me && f.state) : []);
  const entryOf = (name) => entries().find((f) => f.from === name);

  function hexColor(c) {
    // FL colors are 0xBBGGRR.
    const r = c & 0xff;
    const g = (c >> 8) & 0xff;
    const b = (c >> 16) & 0xff;
    return `rgb(${r},${g},${b})`;
  }

  function bar(pos) {
    const m = String(pos || '').match(/^(\d+):(\d+)/);
    return m ? `bar ${m[1]}, beat ${m[2]}` : '';
  }

  function summary(st) {
    const bits = [st.playing ? '▶ playing' : '■ stopped'];
    if (st.recording) bits.push('● recording');
    if (st.bpm) bits.push(`${st.bpm} BPM`);
    bits.push(st.mode === 'song' ? 'song mode' : `pattern ${st.pattern}${st.patternName ? ` “${st.patternName}”` : ''}`);
    if (st.playing && st.pos) bits.push(bar(st.pos));
    return bits.join(' · ');
  }

  // Cards in the "now" area for friends who have FL linked but aren't streaming.
  function renderCards() {
    const live = new Set((S.live || []).map((s) => s.host));
    const html = entries()
      .filter((f) => !live.has(f.from))
      .map((f) => {
        const p = f.projectId && S.projects.find((x) => x.id === f.projectId);
        return `<div class="followcard"><span>🎛</span>
          <span class="who"><b>${esc(f.from)}</b>${p ? ` is working on <b>${esc(p.name)}</b>` : ' has FL Studio open'}
          <span class="muted">· ${esc(summary(f.state))}</span></span>
          <button data-follow="${esc(f.from)}">Follow along</button></div>`;
      })
      .join('');
    let box = $('followCards');
    if (!box) {
      box = document.createElement('div');
      box.id = 'followCards';
      box.className = 'livenow';
      $('liveNow').after(box);
    }
    box.innerHTML = html;
    // Live cards get a follow button too when that person has FL linked.
    for (const card of document.querySelectorAll('#liveNow .livecard')) {
      const host = card.querySelector('[data-watch]')?.dataset.watch;
      if (host && entryOf(host) && !card.querySelector('[data-follow]')) {
        card.querySelector('[data-watch]').insertAdjacentHTML('beforebegin', `<button data-follow="${esc(host)}">Follow along</button>`);
      }
    }
  }

  function renderPanel() {
    if (!watching) return;
    const f = entryOf(watching);
    if (!f) {
      $('followTransport').innerHTML = `<span class="muted">${esc(watching)}'s FL Studio isn't linked right now.</span>`;
      $('followGrid').innerHTML = '';
      return;
    }
    const st = f.state;
    const p = f.projectId && S.projects.find((x) => x.id === f.projectId);
    $('followTitle').textContent = `${f.from}'s FL Studio${p ? ` · ${p.name}` : ''}`;
    const peak = Math.max(0, Math.min(100, ((20 * Math.log10(st.peak || 1e-6) + 60) / 60) * 100));
    $('followTransport').innerHTML = `
      <span class="st ${st.playing ? 'on' : ''}">${st.playing ? '▶ Playing' : '■ Stopped'}</span>
      ${st.recording ? '<span class="st" style="background:#ff4d4d;color:#fff">● Rec</span>' : ''}
      <span class="big">${st.bpm ?? '—'}</span><span class="muted">BPM</span>
      <span class="big">${esc(st.pos || '—')}</span><span class="muted">bar:beat:tick</span>
      <span>${st.mode === 'song' ? 'Song mode' : 'Pattern mode'} · Pattern ${st.pattern}${st.patternName ? ` “${esc(st.patternName)}”` : ''}</span>
      <span class="meter" title="Master level"><span style="width:${peak}%"></span></span>`;
    const len = st.length || 16;
    $('followGrid').innerHTML = (st.channels || [])
      .map((c, i) => {
        const col = hexColor(c.color || 0);
        const cells = [...(c.steps || '').padEnd(len, '0')]
          .map((b, k) => `<span class="cell ${b === '1' ? 'on' : k % 4 === 0 ? 'beat' : ''}"></span>`)
          .join('');
        return `<div class="frow ${i === st.selected ? 'sel' : ''} ${c.muted ? 'muted' : ''}" style="--c:${col}">
          <span class="nm" title="${esc(c.name)}">${esc(c.name || `Channel ${i + 1}`)}</span><span class="cells">${cells}</span></div>`;
      })
      .join('') || '<span class="muted">No channels in this pattern.</span>';
  }

  function open(name) {
    watching = name;
    $('followPanel').hidden = false;
    renderPanel();
  }

  $('followClose').onclick = () => {
    watching = null;
    $('followPanel').hidden = true;
  };
  document.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-follow]');
    if (b) open(b.dataset.follow);
  });

  // Strip under the video while watching someone's stream.
  function renderStrip() {
    const host = $('liveTitle').textContent.split(' · ')[0];
    const f = host && entryOf(host);
    $('followStrip').textContent = f ? summary(f.state) : '';
  }

  // ---- Your own FL link ----
  function renderSetup() {
    const b = S.flBridge;
    $('flLinkBtn').hidden = !S.me;
    if (!b) return;
    const linked = b.fl;
    $('flLinkBtn').textContent = linked ? '🎛 FL linked' : '🎛 FL link';
    $('flLinkBtn').classList.toggle('on', linked);
    const item = (ok, yes, no) => `<li class="${ok ? 'ok' : 'no'}">${ok ? '✓' : '○'} ${ok ? yes : no}</li>`;
    $('flChecklist').innerHTML = [
      b.available ? item(b.port, '"FL Collab" MIDI port is ready', `MIDI port not ready${b.error ? `: ${esc(b.error)}` : ''}`) : item(false, '', 'The flmidi helper is missing (build the native folder)'),
      item(b.scriptInstalled, 'FL Collab script installed in FL Studio', 'FL Collab script not installed yet'),
      item(b.fl, 'FL Studio is connected and sharing', 'FL Studio is not connected yet (see the steps below)'),
    ].join('');
    $('flInstall').textContent = b.scriptInstalled ? 'Reinstall FL script' : 'Install FL script';
  }

  $('flLinkBtn').onclick = () => ($('flSetup').hidden = false);
  $('flSetupClose').onclick = () => ($('flSetup').hidden = true);
  $('flInstall').onclick = () => api.action('installFLScript').catch(() => {});

  function update() {
    if (!S) return;
    renderCards();
    renderPanel();
    renderStrip();
    renderSetup();
  }

  api.onState(update);
  // Fast updates between full state pushes.
  api.onFollow(({ from, entry }) => {
    if (!S) return;
    S.follow = (S.follow || []).filter((f) => f.from !== from);
    if (entry) S.follow.push(entry);
    renderCards();
    if (from === watching) renderPanel();
    renderStrip();
  });

  return { open, get watching() { return watching; } };
})();
