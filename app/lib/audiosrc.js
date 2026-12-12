// Local audio intake for Go Live.
// The Stream Out plugin (source 1) and the flcapture helper (source 2) connect to
// 127.0.0.1:<port> and send: "FLCA" u8 ver u8 source u16 channels u32 rate, then float32 frames.
// The plugin wins when both are connected (it hears the exact master mix with any audio driver).
const net = require('net');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { spawn, execFile } = require('child_process');

const DEFAULT_PORT = 47820;
const CHUNK_FRAMES = 960; // 20 ms at 48 kHz
const SOURCE_NAMES = { 1: 'plugin', 2: 'app' };

class AudioIntake extends EventEmitter {
  constructor({ port = DEFAULT_PORT, log = () => {} } = {}) {
    super();
    this.port = port;
    this.log = log;
    this.conns = new Set(); // { sock, source, rate, channels }
    this.server = null;
    this.listening = false;
    this.announced = {}; // source -> true once "connected" was logged
    this.offTimers = {}; // source -> timer that logs "disconnected" unless it comes back
  }

  start() {
    this.server = net.createServer((sock) => this.accept(sock));
    this.server.on('error', (e) => {
      this.listening = false;
      this.log(`Audio receiver couldn't start on port ${this.port}: ${e.code || e.message}`, 'error');
      this.emit('status');
    });
    // Loopback only: nothing outside this PC can send audio in.
    this.server.listen(this.port, '127.0.0.1', () => {
      this.listening = true;
      this.emit('status');
    });
  }

  stop() {
    for (const c of this.conns) c.sock.destroy();
    this.conns.clear();
    if (this.server) this.server.close();
  }

  accept(sock) {
    sock.setNoDelay(true);
    const c = { sock, source: null, rate: 0, channels: 0, header: Buffer.alloc(0), pending: Buffer.alloc(0) };
    const timeout = setTimeout(() => !c.source && sock.destroy(), 3000);
    sock.on('data', (buf) => {
      if (!c.source) {
        c.header = Buffer.concat([c.header, buf]);
        if (c.header.length < 12) return;
        if (c.header.toString('latin1', 0, 4) !== 'FLCA' || c.header[4] !== 1) return sock.destroy();
        c.source = SOURCE_NAMES[c.header[5]] || 'unknown';
        c.channels = c.header.readUInt16LE(6);
        c.rate = c.header.readUInt32LE(8);
        if (c.channels < 1 || c.channels > 8 || c.rate < 8000 || c.rate > 384000) return sock.destroy();
        clearTimeout(timeout);
        buf = c.header.subarray(12);
        c.header = null;
        this.conns.add(c);
        clearTimeout(this.offTimers[c.source]);
        if (!this.announced[c.source]) {
          this.announced[c.source] = true;
          this.log(c.source === 'plugin' ? 'Stream Out plugin connected' : 'Capturing FL Studio audio');
        }
        this.emit('status');
      }
      if (this.active() !== c) return; // a better source is connected; ignore this one
      c.pending = c.pending.length ? Buffer.concat([c.pending, buf]) : buf;
      const frameBytes = 4 * c.channels;
      const chunkBytes = CHUNK_FRAMES * frameBytes;
      while (c.pending.length >= chunkBytes) {
        const out = new Float32Array(CHUNK_FRAMES * c.channels);
        Buffer.from(out.buffer).set(c.pending.subarray(0, chunkBytes));
        c.pending = c.pending.subarray(chunkBytes);
        this.emit('pcm', { samples: out, rate: c.rate, channels: c.channels, source: c.source });
      }
    });
    const gone = () => {
      clearTimeout(timeout);
      if (this.conns.delete(c)) {
        this.emit('status');
        // Quick reconnects (FL re-preparing the plugin) aren't worth a message.
        clearTimeout(this.offTimers[c.source]);
        this.offTimers[c.source] = setTimeout(() => {
          if ([...this.conns].some((x) => x.source === c.source)) return;
          this.announced[c.source] = false;
          this.log(c.source === 'plugin' ? 'Stream Out plugin disconnected' : 'Stopped capturing FL Studio audio');
        }, 3000);
      }
    };
    sock.on('close', gone);
    sock.on('error', gone);
  }

  active() {
    let best = null;
    for (const c of this.conns) if (!best || (c.source === 'plugin' && best.source !== 'plugin')) best = c;
    return best;
  }

  status() {
    const a = this.active();
    return {
      listening: this.listening,
      port: this.port,
      source: a ? a.source : null,
      rate: a ? a.rate : 0,
      pluginConnected: [...this.conns].some((c) => c.source === 'plugin'),
    };
  }
}

/** Find FL Studio's process id, or null if it isn't running. */
function findFLPid() {
  return new Promise((resolve) => {
    execFile('tasklist', ['/NH', '/FO', 'CSV'], { windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, out) => {
      if (err) return resolve(null);
      const m = out.match(/^"FL64(?: \(scaled\))?\.exe","(\d+)"/im);
      resolve(m ? Number(m[1]) : null);
    });
  });
}

/**
 * Keeps the flcapture helper running against FL Studio while wanted and while the
 * plugin isn't connected. Retries every few seconds (e.g. until FL is opened).
 */
class FLCapture {
  constructor({ intake, exe, log = () => {} }) {
    this.intake = intake;
    this.exe = exe;
    this.log = log;
    this.child = null;
    this.wanted = false;
    this.timer = null;
    this.lastError = null;
    intake.on('status', () => this.tick());
  }

  available() {
    return !!this.exe && fs.existsSync(this.exe);
  }

  setWanted(on) {
    this.wanted = on;
    this.tick();
  }

  async tick() {
    clearTimeout(this.timer);
    const st = this.intake.status();
    const need = this.wanted && !st.pluginConnected && st.listening && this.available();
    if (!need) {
      if (this.child) this.child.kill();
      return;
    }
    if (this.child) return;
    const pid = await findFLPid();
    if (!pid) {
      this.lastError = 'FL Studio is not open';
      this.timer = setTimeout(() => this.tick(), 3000);
      this.intake.emit('status');
      return;
    }
    if (this.child || !this.wanted) return;
    const child = spawn(this.exe, ['--pid', String(pid), '--port', String(this.intake.port)], { windowsHide: true });
    this.child = child;
    this.lastError = null;
    let err = '';
    child.stderr.on('data', (d) => (err += d));
    child.on('exit', (code) => {
      this.child = null;
      if (code && code !== 0) {
        this.lastError = (err.trim().split('\n').pop() || `exit ${code}`).replace(/^flcapture: /, '');
        if (this.wanted) this.log(`FL audio capture stopped: ${this.lastError}`, 'warn');
      }
      if (this.wanted) this.timer = setTimeout(() => this.tick(), 3000);
      this.intake.emit('status');
    });
  }
}

function defaultCaptureExe(appDir) {
  const candidates = [
    path.join(process.resourcesPath || '', 'native', 'flcapture.exe'),
    path.join(appDir, 'native', 'flcapture.exe'),
    path.join(appDir, '..', 'native', 'build', 'Release', 'flcapture.exe'),
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

module.exports = { AudioIntake, FLCapture, findFLPid, defaultCaptureExe, DEFAULT_PORT };
