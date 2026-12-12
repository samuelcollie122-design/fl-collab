// FL Collab sync server: projects, check-out locks, versions, live updates.
// Start: GROUP_KEY=yoursecret node server.js
const express = require('express');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { Store } = require('./store');

/**
 * Starts the server. Resolves once it is listening.
 * Used by `node server.js` (settings from environment variables) and by the FL Collab app
 * when someone ticks "Host the server on this PC".
 */
function startServer({ port = 8787, groupKey, dataDir, maxUploadMb = 512, maxPreviewMb = 100, host } = {}) {
  if (!groupKey) throw new Error('A group key is required');
  const PORT = port;
  const GROUP_KEY = groupKey;
  const DATA_DIR = path.resolve(dataDir || path.join(__dirname, 'data'));
  const MAX_UPLOAD_MB = maxUploadMb;
  const MAX_PREVIEW_MB = maxPreviewMb;

  const store = new Store(DATA_DIR);
  const app = express();

  function safeEqual(a, b) {
    const A = Buffer.from(String(a));
    const B = Buffer.from(String(b));
    return A.length === B.length && crypto.timingSafeEqual(A, B);
  }

  function cleanName(s) {
    return String(s || '').replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 40);
  }

  function decodeHeader(v) {
    try {
      return decodeURIComponent(v || '');
    } catch {
      return '';
    }
  }

  app.get('/health', (req, res) => res.json({ ok: true }));

  // Every /api request needs the group key and a display name.
  app.use('/api', (req, res, next) => {
    if (!safeEqual(req.get('x-group-key') || '', GROUP_KEY)) {
      return res.status(401).json({ error: 'Wrong group key' });
    }
    const user = cleanName(decodeHeader(req.get('x-user')));
    if (!user) return res.status(400).json({ error: 'Missing user name' });
    req.user = user;
    store.seeUser(user);
    next();
  });

  const json = express.json({ limit: '100kb' });
  const wrap = (fn) => (req, res) => {
    try {
      fn(req, res);
    } catch (e) {
      res.status(e.status || 500).json({ error: e.status ? e.message : 'Server error' });
      if (!e.status) console.error(e);
    }
  };

  app.get('/api/projects', wrap((req, res) => res.json(store.listProjects())));

  app.post('/api/projects', json, wrap((req, res) => {
    const name = cleanName(req.body && req.body.name);
    if (!name) return res.status(400).json({ error: 'Project needs a name' });
    const p = store.create(name, req.user);
    broadcast({ text: `${req.user} created "${p.name}"`, projectId: p.id });
    res.json(p);
  }));

  app.post('/api/projects/:id/checkout', json, wrap((req, res) => {
    const force = !!(req.body && req.body.force);
    const { project, tookFrom } = store.checkout(req.params.id, req.user, force);
    broadcast({
      text: tookFrom
        ? `${req.user} took over "${project.name}" from ${tookFrom}`
        : `${req.user} checked out "${project.name}"`,
      projectId: project.id,
      tookFrom,
    });
    res.json(project);
  }));

  app.post('/api/projects/:id/pass', json, wrap((req, res) => {
    const to = cleanName(req.body && req.body.to) || null;
    const p = store.pass(req.params.id, req.user, to === req.user ? null : to);
    broadcast({
      text: to ? `${req.user} passed "${p.name}" to ${to}` : `${req.user} finished with "${p.name}" (it's free)`,
      projectId: p.id,
      passedTo: to,
    });
    res.json(p);
  }));

  app.post(
    '/api/projects/:id/versions',
    express.raw({ type: 'application/zip', limit: `${MAX_UPLOAD_MB}mb` }),
    wrap((req, res) => {
      const note = decodeHeader(req.get('x-note')).replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 120);
      const flp = decodeHeader(req.get('x-flp-name')).slice(0, 200);
      const v = store.addVersion(req.params.id, req.user, req.body, { note, flp });
      const p = store.get(req.params.id);
      broadcast({ text: `${req.user} uploaded v${v.n} of "${p.name}"${note ? ` (${note})` : ''}`, projectId: p.id });
      res.json(v);
    })
  );

  const AUDIO_TYPES = { mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', flac: 'audio/flac' };

  app.post(
    '/api/projects/:id/versions/:n/preview',
    express.raw({ type: () => true, limit: `${MAX_PREVIEW_MB}mb` }),
    wrap((req, res) => {
      const n = parseInt(req.params.n, 10);
      const { project, version } = store.setPreview(req.params.id, n, req.user, req.body);
      broadcast({ text: `${req.user} added a preview for v${n} of "${project.name}"`, projectId: project.id });
      res.json(version);
    })
  );

  app.get('/api/projects/:id/versions/:n/preview', wrap((req, res) => {
    const n = parseInt(req.params.n, 10);
    const { version, file } = store.previewFile(req.params.id, n);
    res.type(AUDIO_TYPES[version.preview.ext] || 'application/octet-stream');
    res.sendFile(file);
  }));

  // ---- Timestamped comments ----
  const cleanText = (s, max) => String(s || '').replace(/[\x00-\x09\x0b-\x1f\x7f]/g, '').trim().slice(0, max);

  app.post('/api/projects/:id/versions/:n/comments', json, wrap((req, res) => {
    const text = cleanText(req.body && req.body.text, 1000);
    if (!text) return res.status(400).json({ error: 'Comment is empty' });
    const t = req.body.t === null || req.body.t === undefined ? null : Number(req.body.t);
    const { project, comment } = store.addComment(req.params.id, parseInt(req.params.n, 10), req.user, { t, text });
    broadcast({ text: `${req.user} commented on "${project.name}" v${req.params.n}`, projectId: project.id, comment: true });
    res.json(comment);
  }));

  app.post('/api/projects/:id/versions/:n/comments/:cid', json, wrap((req, res) => {
    const body = req.body || {};
    store.updateComment(req.params.id, parseInt(req.params.n, 10), req.params.cid, req.user, {
      resolved: body.resolved,
      remove: body.remove === true,
    });
    broadcast(null);
    res.json({ ok: true });
  }));

  // ---- Plugin check ----
  function cleanPlugins(list) {
    if (!Array.isArray(list)) return [];
    return list.slice(0, 300).map((p) => ({
      name: cleanText(p && p.name, 80),
      vendor: cleanText(p && p.vendor, 80),
      format: ['VST', 'VST3', 'CLAP'].includes(p && p.format) ? p.format : 'VST',
      file: cleanText(p && p.file, 120),
    })).filter((p) => p.name);
  }

  app.post('/api/projects/:id/versions/:n/plugins', json, wrap((req, res) => {
    store.setVersionPlugins(req.params.id, parseInt(req.params.n, 10), req.user, cleanPlugins(req.body && req.body.plugins));
    broadcast(null);
    res.json({ ok: true });
  }));

  app.post('/api/me/plugins', express.json({ limit: '1mb' }), wrap((req, res) => {
    const keys = Array.isArray(req.body && req.body.keys) ? req.body.keys : [];
    store.setUserPlugins(req.user, [...new Set(keys.map((k) => String(k).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 120)).filter(Boolean))].slice(0, 20000));
    broadcast(null);
    res.json({ ok: true });
  }));

  app.get('/api/projects/:id/versions/:n/file', wrap((req, res) => {
    const n = parseInt(req.params.n, 10);
    const { project, file } = store.versionFile(req.params.id, n);
    const safe = project.name.replace(/[^\w\- ]/g, '_');
    res.download(file, `${safe} v${n}.zip`);
  }));

  // ---- Live updates over WebSocket ----
  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws' });
  wss.on('error', () => {}); // listen errors (e.g. port in use) are reported by startServer's promise
  const clients = new Map(); // ws -> user name
  const live = new Map(); // host name -> { host, projectId, startedAt, viewers: Set<name> }
  const follow = new Map(); // user -> { from, projectId, state, at }: what's happening in their FL Studio

  function relayFollow(user, entry) {
    const raw = JSON.stringify({ type: 'follow', from: user, entry });
    for (const [ws, name] of clients) if (name !== user && ws.readyState === 1) ws.send(raw);
  }

  function snapshot() {
    return {
      projects: store.listProjects(),
      users: store.users(),
      online: [...new Set(clients.values())],
      live: [...live.values()].map((s) => ({ ...s, viewers: [...s.viewers] })),
      pluginCheck: store.pluginCheck(),
      follow: [...follow.values()],
    };
  }

  function sendTo(user, msg) {
    const raw = JSON.stringify(msg);
    for (const [ws, name] of clients) if (name === user && ws.readyState === 1) ws.send(raw);
  }

  function isConnected(user) {
    for (const name of clients.values()) if (name === user) return true;
    return false;
  }

  function endLive(host, reason) {
    const s = live.get(host);
    if (!s) return;
    live.delete(host);
    for (const v of s.viewers) sendTo(v, { type: 'live-ended', host, reason });
    broadcast({ text: `${host} stopped streaming` });
  }

  function leaveLive(host, viewer) {
    const s = live.get(host);
    if (!s || !s.viewers.delete(viewer)) return;
    sendTo(host, { type: 'viewer-left', viewer });
    broadcast(null);
  }

  // Live streaming: the server only relays WebRTC signaling and chat; audio/video go peer-to-peer.
  function handleLive(user, m) {
    switch (m.type) {
      case 'follow': {
        // Live FL Studio state (tempo, position, pattern...) for the follow-along panel.
        const prev = follow.get(user);
        const now = Date.now();
        if (prev && now - prev.at < 100) return; // throttle
        if (!m.state || typeof m.state !== 'object' || JSON.stringify(m.state).length > 30000) return;
        const projectId = typeof m.projectId === 'string' ? m.projectId : null;
        const entry = { from: user, projectId, state: m.state, at: now };
        follow.set(user, entry);
        relayFollow(user, entry);
        break;
      }
      case 'follow-stop':
        if (follow.delete(user)) relayFollow(user, null);
        break;
      case 'live-start': {
        const projectId = typeof m.projectId === 'string' ? m.projectId : null;
        const p = projectId && store.listProjects().find((x) => x.id === projectId);
        const prev = live.get(user);
        live.set(user, { host: user, projectId: p ? p.id : null, startedAt: Date.now(), viewers: prev ? prev.viewers : new Set() });
        broadcast({ text: `${user} is live${p ? ` on "${p.name}"` : ''}`, live: user });
        break;
      }
      case 'live-stop':
        endLive(user, 'stopped');
        break;
      case 'live-join': {
        const s = live.get(String(m.host));
        if (!s || s.host === user) return;
        s.viewers.add(user);
        sendTo(s.host, { type: 'viewer-joined', viewer: user });
        broadcast(null);
        break;
      }
      case 'live-leave':
        leaveLive(String(m.host), user);
        break;
      case 'signal': {
        // Only between a host and one of its viewers.
        const to = String(m.to || '');
        const s1 = live.get(user);
        const s2 = live.get(to);
        const ok = (s1 && s1.viewers.has(to)) || (s2 && s2.viewers.has(user));
        if (ok && m.data && typeof m.data === 'object') sendTo(to, { type: 'signal', from: user, data: m.data });
        break;
      }
      case 'chat':
      case 'react': {
        const s = live.get(String(m.host));
        if (!s || (s.host !== user && !s.viewers.has(user))) return;
        const msg = { type: m.type, host: s.host, from: user, at: Date.now() };
        if (m.type === 'chat') {
          msg.text = String(m.text || '').replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 500);
          if (!msg.text) return;
        } else {
          const allowed = ['🔥', '👀', '😂', '❤️', '👏', '🤯'];
          if (!allowed.includes(m.emoji)) return;
          msg.emoji = m.emoji;
        }
        sendTo(s.host, msg);
        for (const v of s.viewers) sendTo(v, msg);
        break;
      }
    }
  }

  function broadcast(event) {
    const msg = JSON.stringify({ type: 'state', ...snapshot(), event: event || null });
    for (const ws of clients.keys()) if (ws.readyState === 1) ws.send(msg);
  }

  wss.on('connection', (ws) => {
    ws.isAlive = true;
    ws.on('pong', () => (ws.isAlive = true));
    const authTimer = setTimeout(() => ws.close(4001, 'auth timeout'), 5000);

    ws.on('message', (raw) => {
      let m;
      try {
        m = JSON.parse(raw);
      } catch {
        return;
      }
      if (clients.has(ws)) return handleLive(clients.get(ws), m);
      const user = cleanName(m.user);
      if (m.type === 'hello' && user && safeEqual(m.key || '', GROUP_KEY)) {
        clearTimeout(authTimer);
        clients.set(ws, user);
        store.seeUser(user);
        broadcast(null);
      } else {
        ws.close(4003, 'Wrong group key');
      }
    });

    ws.on('close', () => {
      clearTimeout(authTimer);
      const user = clients.get(ws);
      if (!clients.delete(ws)) return;
      if (!isConnected(user)) {
        // Last connection for this person: end their stream and leave any they were watching.
        endLive(user, 'disconnected');
        for (const s of live.values()) leaveLive(s.host, user);
        if (follow.delete(user)) relayFollow(user, null);
      }
      broadcast(null);
    });
  });

  // Drop connections that stopped answering.
  const pinger = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, 30000).unref();

  return new Promise((resolve, reject) => {
    const fail = (e) => {
      clearInterval(pinger);
      reject(e);
    };
    server.once('error', fail);
    server.listen(PORT, host, () => {
      server.off('error', fail);
      resolve({
        server,
        port: server.address().port,
        dataDir: DATA_DIR,
        close: () =>
          new Promise((done) => {
            clearInterval(pinger);
            for (const ws of wss.clients) ws.terminate();
            wss.close();
            server.close(() => done());
            server.closeAllConnections?.();
          }),
      });
    });
  });
}

module.exports = { startServer };

if (require.main === module) {
  if (!process.env.GROUP_KEY) {
    console.error('Set the GROUP_KEY environment variable (the password your group shares).');
    process.exit(1);
  }
  startServer({
    port: Number(process.env.PORT) || 8787,
    groupKey: process.env.GROUP_KEY,
    dataDir: process.env.DATA_DIR,
    maxUploadMb: Number(process.env.MAX_UPLOAD_MB) || 512,
    maxPreviewMb: Number(process.env.MAX_PREVIEW_MB) || 100,
  }).then(
    (s) => console.log(`FL Collab server on http://localhost:${s.port}  (data: ${s.dataDir})`),
    (e) => {
      console.error(e.code === 'EADDRINUSE' ? `Port ${process.env.PORT || 8787} is already in use.` : e.message);
      process.exit(1);
    }
  );
}
