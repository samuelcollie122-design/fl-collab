// Electron main process: settings, server connection, sync engine, window.
const { app, BrowserWindow, ipcMain, dialog, shell, Notification, desktopCapturer, session, clipboard } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');
const { Api } = require('./lib/api');
const { Sync } = require('./lib/sync');
const { findFL } = require('./lib/render');
const { AudioIntake, FLCapture, defaultCaptureExe, DEFAULT_PORT } = require('./lib/audiosrc');
const { FLBridge, defaultMidiExe } = require('./lib/flbridge');
const { installedKeys } = require('./lib/plugins');

const configFile = () => path.join(app.getPath('userData'), 'config.json');
let config = null;
let win = null;
let api = null;
let sync = null;
let ws = null;
let wsRetry = null;
let wsDelay = 1000;
const state = { connected: false, projects: [], users: [], online: [], live: [], pluginCheck: {}, follow: {}, log: [] };
let bridge = null;
let followTimer = null;
let followSentAt = 0;
let followActive = false;
let pluginScanTimer = null;
let intake = null;
let capture = null;
let pcmWanted = false;
let pendingSource = null; // { id, systemAudio } for the next getDisplayMedia call
let hosted = null; // the server, when this PC hosts it: { port, dataDir, key, close }
let hostError = null;

const DOWNLOAD_URL = 'https://github.com/samuelcollie122-design/fl-collab/releases/latest';
const DEFAULT_HOST_PORT = 8787;

function loadConfig() {
  try {
    return JSON.parse(fs.readFileSync(configFile(), 'utf8'));
  } catch {
    return null;
  }
}

function defaultWorkspace() {
  return path.join(app.getPath('documents'), 'FL Collab');
}

// ---- Hosting the server on this PC ----
function defaultServerData() {
  return path.join(app.getPath('documents'), 'FL Collab Server');
}

function serverModule() {
  // Packaged: bundled inside the app as server/. From source: the repo's server/ folder.
  const file = [path.join(__dirname, 'server', 'server.js'), path.join(__dirname, '..', 'server', 'server.js')].find((f) =>
    fs.existsSync(f)
  );
  if (!file) throw new Error('The server is missing from this copy of FL Collab');
  return require(file);
}

async function startHosting(cfg) {
  const port = cfg.hostPort || DEFAULT_HOST_PORT;
  const dataDir = cfg.hostDataDir || defaultServerData();
  if (hosted && hosted.port === port && hosted.key === cfg.groupKey && hosted.dataDir === dataDir) return;
  await stopHosting();
  try {
    const s = await serverModule().startServer({ port, groupKey: cfg.groupKey, dataDir });
    hosted = { ...s, key: cfg.groupKey };
    hostError = null;
    log(`Hosting the server on port ${s.port}. Songs are stored in ${s.dataDir}`);
  } catch (e) {
    hostError =
      e.code === 'EADDRINUSE'
        ? `Port ${port} is already in use. Is another FL Collab server already running on this PC?`
        : e.message;
    push();
    throw new Error(hostError);
  }
  push();
}

async function stopHosting() {
  if (!hosted) return;
  const h = hosted;
  hosted = null;
  await h.close();
}

/** Addresses friends can use to reach this PC, best first (Tailscale, then home network). */
function hostAddresses(port) {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' || a.internal || a.address.startsWith('169.254.')) continue;
      const tailscale = /tailscale/i.test(name) || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(a.address);
      const lan = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address);
      out.push({ url: `http://${a.address}:${port}`, kind: tailscale ? 'tailscale' : lan ? 'lan' : 'other', name });
    }
  }
  const rank = { tailscale: 0, lan: 1, other: 2 };
  return out.sort((x, y) => rank[x.kind] - rank[y.kind]);
}

function hostingState() {
  if (!config || !config.host) return null;
  const port = hosted ? hosted.port : config.hostPort || DEFAULT_HOST_PORT;
  return {
    running: !!hosted,
    error: hostError,
    port,
    dataDir: hosted ? hosted.dataDir : config.hostDataDir || defaultServerData(),
    addresses: hostAddresses(port),
  };
}

function log(text, level = 'info') {
  state.log.unshift({ text, level, at: Date.now() });
  state.log.length = Math.min(state.log.length, 100);
  push();
}

function push() {
  if (!win || win.isDestroyed()) return;
  win.webContents.send('state', {
    connected: state.connected,
    me: config ? config.name : null,
    workspace: config ? config.workspace : null,
    autoUpload: sync ? sync.autoUpload : true,
    autoPreview: sync ? sync.autoPreview : true,
    flFound: sync ? !!sync.flPath : false,
    users: state.users,
    online: state.online,
    live: state.live,
    pluginCheck: state.pluginCheck,
    follow: Object.values(state.follow),
    flBridge: bridge ? bridge.status() : null,
    hosting: hostingState(),
    myFollow: bridge && bridge.connected() ? bridge.state : null,
    audio: intake
      ? { ...intake.status(), captureAvailable: capture.available(), captureError: capture.lastError }
      : null,
    log: state.log,
    projects: state.projects.map((p) => ({ ...p, local: sync ? sync.localInfo(p) : null })),
  });
}

function notify(title, body) {
  if (Notification.isSupported()) new Notification({ title, body }).show();
}

function connect() {
  disconnect();
  if (!config) return;
  api = new Api(config);
  sync = new Sync({ api, workspace: config.workspace, me: config.name, onChange: push, log, flPath: config.flPath });
  sync.autoUpload = config.autoUpload !== false;
  sync.autoPreview = config.autoPreview !== false;
  openSocket();
}

function disconnect() {
  clearTimeout(wsRetry);
  if (ws) {
    ws.removeAllListeners();
    try {
      ws.close();
    } catch {}
    ws = null;
  }
  if (sync) sync.stopAll();
  state.connected = false;
}

function openSocket() {
  const sock = new WebSocket(api.wsUrl());
  ws = sock;
  sock.on('open', () => {
    sock.send(JSON.stringify({ type: 'hello', key: config.groupKey, user: config.name }));
  });
  sock.on('message', (raw) => {
    let m;
    try {
      m = JSON.parse(raw);
    } catch {
      return;
    }
    if (m.type !== 'state') {
      // Live-stream messages go straight to the window.
      if (m.type === 'follow') {
        if (m.entry) state.follow[m.from] = m.entry;
        else delete state.follow[m.from];
        if (win && !win.isDestroyed()) win.webContents.send('follow', { from: m.from, entry: m.entry });
        return;
      }
      if (LIVE_IN.has(m.type) && win && !win.isDestroyed()) win.webContents.send('live', m);
      return;
    }
    if (!state.connected) {
      log('Connected to server');
      scanPlugins();
      followActive = false; // re-send our FL state after reconnecting
      sendFollow();
    }
    state.connected = true;
    wsDelay = 1000;
    state.projects = m.projects;
    state.users = m.users;
    state.online = m.online;
    state.live = m.live || [];
    state.pluginCheck = m.pluginCheck || {};
    state.follow = Object.fromEntries((m.follow || []).map((f) => [f.from, f]));
    if (m.event) handleEvent(m.event);
    sync.reconcile(m.projects);
    push();
  });
  sock.on('close', (code, reason) => {
    if (ws !== sock) return;
    const wasConnected = state.connected;
    state.connected = false;
    if (code === 4003) {
      log('The server rejected the group key. Check Settings.', 'error');
      push();
      return;
    }
    if (wasConnected) log('Lost connection to server, retrying...', 'warn');
    push();
    wsRetry = setTimeout(openSocket, wsDelay);
    wsDelay = Math.min(wsDelay * 2, 30000);
  });
  sock.on('error', () => {}); // 'close' follows and handles retry
}

const LIVE_IN = new Set(['signal', 'viewer-joined', 'viewer-left', 'live-ended', 'chat', 'react']);
const LIVE_OUT = new Set(['live-start', 'live-stop', 'live-join', 'live-leave', 'signal', 'chat', 'react']);

function handleEvent(ev) {
  log(ev.text);
  if (ev.live && ev.live !== config.name) notify(`${ev.live} is live`, `${ev.text}. Open FL Collab to watch.`);
  const p = state.projects.find((x) => x.id === ev.projectId);
  if (!p) return;
  if (ev.passedTo === config.name) notify('Your turn!', `${ev.text}. Open FL Collab to get it.`);
  if (ev.tookFrom === config.name) notify('Project taken over', ev.text);
}

function findProject(id) {
  const p = state.projects.find((x) => x.id === id);
  if (!p) throw new Error('Project not found');
  return p;
}

async function openInFL(p) {
  const flp = sync.flpPath(p);
  if (!flp) throw new Error('No .flp file in the project folder yet');
  const err = await shell.openPath(flp);
  if (err) throw new Error(`Couldn't open in FL Studio: ${err}`);
}

// ---- IPC from the window ----
const actions = {
  async create({ name }) {
    const r = await dialog.showOpenDialog(win, {
      title: 'Pick the FL Studio project to share',
      filters: [{ name: 'FL Studio project', extensions: ['flp'] }],
      properties: ['openFile'],
    });
    if (r.canceled || !r.filePaths[0]) return null;
    const flp = r.filePaths[0];
    const projectName = (name || '').trim() || path.basename(flp, path.extname(flp));
    const p = await sync.create(flp, projectName);
    return { id: p.id };
  },
  async checkout({ id, force }) {
    const p = await sync.checkout(findProject(id), !!force);
    await openInFL(p);
  },
  async open({ id }) {
    const p = findProject(id);
    if (p.lock && p.lock.holder === config.name) {
      await sync.checkout(p); // no-op lock-wise; makes sure files are current
    }
    await openInFL(p);
  },
  async upload({ id, note }) {
    const v = await sync.upload(findProject(id), note || 'Manual upload');
    log(v ? `Uploaded v${v.n}` : 'Nothing changed since the last upload');
  },
  async pass({ id, to }) {
    const v = await sync.pass(findProject(id), to || null);
    if (v) log(`Uploaded v${v.n} before passing`);
  },
  async listen({ id, n }) {
    const target = await sync.viewCopy(findProject(id), n);
    const err = await shell.openPath(target);
    if (err) throw new Error(err);
  },
  async showFolder({ id }) {
    const p = findProject(id);
    const flp = sync.flpPath(p);
    if (flp) shell.showItemInFolder(flp);
    else shell.openPath(sync.folder(p));
  },
  async setAutoUpload({ on }) {
    sync.autoUpload = !!on;
    saveSetting('autoUpload', !!on);
    push();
  },
  async setAutoPreview({ on }) {
    sync.autoPreview = !!on;
    saveSetting('autoPreview', !!on);
    push();
  },
  async makePreview({ id }) {
    await sync.makePreview(findProject(id));
  },
  async comment({ id, n, t, text }) {
    await api.addComment(id, n, t, text);
  },
  async commentUpdate({ id, n, cid, resolved, remove }) {
    await api.updateComment(id, n, cid, remove ? { remove: true } : { resolved: !!resolved });
  },
  async installFLScript() {
    const dest = FLBridge.installScript(path.join(__dirname, 'fl-script'));
    log(`Installed the FL Collab script in ${dest}`);
    push();
  },
  async copyInvite({ url }) {
    if (!config || !config.host) throw new Error('You are not hosting the server');
    const text = [
      'Join my FL Collab group!',
      `1. Install FL Collab: ${DOWNLOAD_URL}`,
      '2. Open it and enter:',
      `   Server address: ${url}`,
      `   Group key: ${config.groupKey}`,
    ].join('\n');
    clipboard.writeText(text);
    log('Invite copied. Paste it to your friends.');
  },
  async showServerData() {
    const h = hostingState();
    if (h) shell.openPath(h.dataDir);
  },
  async restartHosting() {
    await startHosting(config);
    connect();
  },
  async rescanPlugins() {
    await scanPlugins(true);
  },
};

function saveSetting(key, value) {
  config[key] = value;
  fs.writeFileSync(configFile(), JSON.stringify(config, null, 2));
}

// Preview audio goes to the window as bytes; the player turns it into a blob URL.
ipcMain.handle('getPreview', async (e, id, n) => {
  if (!sync) throw new Error('Not set up yet');
  return sync.getPreview(findProject(id), n);
});

ipcMain.handle('action', async (e, name, args) => {
  if (!sync) throw new Error('Not set up yet');
  if (!actions[name]) throw new Error(`Unknown action ${name}`);
  try {
    return await actions[name](args || {});
  } catch (err) {
    log(err.message, 'error');
    throw err;
  }
});

ipcMain.handle('getConfig', () => ({
  ...(config || { serverUrl: 'http://localhost:8787', groupKey: '', name: '', workspace: defaultWorkspace() }),
  flDetected: findFL() || '',
}));

ipcMain.handle('saveConfig', async (e, c) => {
  const host = !!c.host;
  const hostPort = (config && config.hostPort) || DEFAULT_HOST_PORT;
  const next = {
    ...(config || {}),
    host,
    hostPort,
    serverUrl: host ? `http://localhost:${hostPort}` : String(c.serverUrl || '').trim(),
    groupKey: String(c.groupKey || ''),
    name: String(c.name || '').trim().slice(0, 40),
    workspace: String(c.workspace || '').trim() || defaultWorkspace(),
    flPath: String(c.flPath || '').trim(),
  };
  if (next.flPath && !fs.existsSync(next.flPath)) throw new Error('FL Studio was not found at that location');
  if (!/^https?:\/\/.+/i.test(next.serverUrl)) throw new Error('Server address must start with http:// or https://');
  if (!next.name) throw new Error('Pick a display name');
  if (!next.groupKey) throw new Error(host ? 'Pick a group key (your friends will type it in)' : 'Enter your group key');
  if (host && next.groupKey.length < 8) throw new Error('Use a group key of at least 8 characters, so strangers can\'t guess it');
  if (host) await startHosting(next);
  else await stopHosting();
  // Check the key before saving.
  const test = new Api(next);
  await test.listProjects();
  fs.mkdirSync(path.dirname(configFile()), { recursive: true });
  fs.writeFileSync(configFile(), JSON.stringify(next, null, 2));
  config = next;
  connect();
  return true;
});

// ---- Go Live ----
ipcMain.handle('wsSend', (e, msg) => {
  if (!msg || !LIVE_OUT.has(msg.type)) throw new Error('Not allowed');
  if (!ws || ws.readyState !== 1 || !state.connected) throw new Error('Not connected to the server');
  ws.send(JSON.stringify(msg));
});

// The window asks for FL's audio while it's streaming; start the FL-only capture helper if needed.
ipcMain.handle('liveAudio', (e, on) => {
  pcmWanted = !!on;
  capture.setWanted(pcmWanted);
  push();
});

ipcMain.handle('getSources', async () => {
  const sources = await desktopCapturer.getSources({ types: ['window', 'screen'], thumbnailSize: { width: 320, height: 180 } });
  return sources
    .filter((s) => !s.thumbnail.isEmpty()) // hidden helper windows can't be captured
    .map((s) => ({ id: s.id, name: s.name, thumb: s.thumbnail.toDataURL(), isScreen: s.id.startsWith('screen:') }));
});

ipcMain.handle('selectSource', (e, id, systemAudio) => {
  pendingSource = { id: String(id), systemAudio: !!systemAudio };
});

function setupDisplayMedia() {
  // getDisplayMedia() in the window gets whatever source was picked in our own picker.
  session.defaultSession.setDisplayMediaRequestHandler(async (request, callback) => {
    const want = pendingSource;
    pendingSource = null;
    if (!want) return callback({});
    const sources = await desktopCapturer.getSources({ types: ['window', 'screen'] });
    const src = sources.find((s) => s.id === want.id);
    if (!src) return callback({});
    callback(want.systemAudio ? { video: src, audio: 'loopback' } : { video: src });
  });
}

// ---- Plugin check: tell the server which plugins FL knows are installed here ----
async function scanPlugins(manual) {
  clearTimeout(pluginScanTimer);
  pluginScanTimer = setTimeout(scanPlugins, 30 * 60 * 1000);
  if (!api) return;
  try {
    const keys = installedKeys();
    await api.setMyPlugins(keys);
    if (manual) log(`Plugin list updated (${keys.length} names from FL's plugin database)`);
  } catch (e) {
    if (manual) log(`Couldn't update your plugin list: ${e.message}`, 'error');
  }
}

// ---- Follow-along: forward FL Studio's state to the group ----
function sendFollow() {
  clearTimeout(followTimer);
  if (!bridge || !ws || ws.readyState !== 1 || !state.connected) return;
  if (!bridge.connected() || !bridge.state) {
    if (followActive) ws.send(JSON.stringify({ type: 'follow-stop' }));
    followActive = false;
    return;
  }
  const wait = 200 - (Date.now() - followSentAt);
  if (wait > 0) {
    followTimer = setTimeout(sendFollow, wait);
    return;
  }
  const held = state.projects.find((p) => p.lock && p.lock.holder === config.name);
  ws.send(JSON.stringify({ type: 'follow', projectId: held ? held.id : null, state: bridge.state }));
  followSentAt = Date.now();
  followActive = true;
}

function setupBridge() {
  bridge = new FLBridge({ exe: defaultMidiExe(__dirname), log });
  bridge.on('status', push);
  let lastPush = 0;
  bridge.on('state', () => {
    sendFollow();
    if (Date.now() - lastPush > 250) {
      lastPush = Date.now();
      push();
    }
  });
  // Notice when FL goes quiet (closed), so friends stop seeing stale info.
  let wasFL = false;
  setInterval(() => {
    const now = bridge.connected();
    if (now !== wasFL) {
      wasFL = now;
      if (!now) sendFollow();
      push();
    }
  }, 2000);
  bridge.start();
}

function setupAudio() {
  intake = new AudioIntake({ port: Number(process.env.FLCOLLAB_AUDIO_PORT) || DEFAULT_PORT, log });
  capture = new FLCapture({ intake, exe: defaultCaptureExe(__dirname), log });
  intake.on('status', push);
  intake.on('pcm', (chunk) => {
    if (pcmWanted && win && !win.isDestroyed()) win.webContents.send('pcm', chunk);
  });
  intake.start();
}

ipcMain.handle('pickFL', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Find FL64.exe',
    defaultPath: 'C:\\Program Files\\Image-Line',
    filters: [{ name: 'FL Studio', extensions: ['exe'] }],
    properties: ['openFile'],
  });
  return r.canceled ? null : r.filePaths[0];
});

ipcMain.handle('pickFolder', async () => {
  const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'] });
  return r.canceled ? null : r.filePaths[0];
});

function createWindow() {
  win = new BrowserWindow({
    width: 1000,
    height: 720,
    minWidth: 760,
    minHeight: 500,
    backgroundColor: '#14141b',
    title: 'FL Collab',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.webContents.on('did-finish-load', push);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  // Dev helper: FLCOLLAB_SCREENSHOT=out.png saves a screenshot and quits.
  if (process.env.FLCOLLAB_SCREENSHOT) {
    win.webContents.on('did-finish-load', () => {
      setTimeout(async () => {
        if (process.env.FLCOLLAB_SCREENSHOT_JS) {
          // Dev/test automation: run a script in the window (as if from a click) and print its result.
          const result = await win.webContents
            .executeJavaScript(process.env.FLCOLLAB_SCREENSHOT_JS, true)
            .catch((e) => ({ error: String(e) }));
          console.log('AUTOMATION_RESULT ' + JSON.stringify(result));
          await new Promise((r) => setTimeout(r, 2500));
        }
        const img = await win.webContents.capturePage();
        fs.writeFileSync(process.env.FLCOLLAB_SCREENSHOT, img.toPNG());
        app.quit();
      }, Number(process.env.FLCOLLAB_SCREENSHOT_DELAY) || 2500);
    });
  }
}

if (process.env.FLCOLLAB_USER_DATA) app.setPath('userData', process.env.FLCOLLAB_USER_DATA);

app.whenReady().then(() => {
  app.setAppUserModelId('FL Collab');
  config = loadConfig();
  setupAudio();
  setupBridge();
  setupDisplayMedia();
  createWindow();
  if (config && config.host) {
    startHosting(config)
      .catch((e) => log(`Couldn't start the server: ${e.message}`, 'error'))
      .finally(connect);
  } else if (config) connect();
});

app.on('window-all-closed', () => {
  if (capture) capture.setWanted(false);
  if (intake) intake.stop();
  if (bridge) bridge.stop();
  disconnect();
  stopHosting().finally(() => app.quit());
});
