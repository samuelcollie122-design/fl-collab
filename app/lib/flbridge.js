// Follow-along: runs flmidi (which creates the "FL Collab" MIDI port), decodes the state the
// FL Collab script in FL Studio sends through it, and emits it as 'state' events.
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { spawn } = require('child_process');
const { flUserDir } = require('./flpaths');

const REQUEST_FULL = 'f07d467f52f7';

function hardwareDir() {
  return path.join(flUserDir(), 'Settings', 'Hardware', 'FL Collab');
}

class FLBridge extends EventEmitter {
  constructor({ exe, log = () => {} }) {
    super();
    this.exe = exe;
    this.log = log;
    this.child = null;
    this.ready = false;
    this.error = null;
    this.chunks = new Map(); // msg id -> array of chunk strings
    this.state = null; // merged full + tick
    this.lastSeen = 0;
    this.retry = null;
    this.stopped = false;
  }

  available() {
    return !!this.exe && fs.existsSync(this.exe);
  }

  start() {
    this.stopped = false;
    if (this.child || !this.available()) return;
    const child = spawn(this.exe, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child = child;
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => {
      out += d;
      let i;
      while ((i = out.indexOf('\n')) >= 0) {
        this.line(out.slice(0, i).trim());
        out = out.slice(i + 1);
      }
    });
    child.stderr.on('data', (d) => (err += d));
    child.on('close', (code) => { // 'close' waits for stderr, so the error message is complete
      this.child = null;
      this.ready = false;
      this.error = code ? (err.trim().split('\n').pop() || `exit ${code}`).replace(/^flmidi: /, '') : null;
      this.emit('status');
      if (!this.stopped && code !== 3) this.retry = setTimeout(() => this.start(), 5000);
    });
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.retry);
    if (this.child) this.child.kill();
  }

  /** Ask the FL script for a complete update. */
  requestFull() {
    if (this.child && this.ready) this.child.stdin.write(`SEND ${REQUEST_FULL}\n`);
  }

  line(l) {
    if (l === 'READY') {
      this.ready = true;
      this.error = null;
      this.emit('status');
      this.requestFull();
      return;
    }
    if (!l.startsWith('SYSEX ')) return;
    const b = Buffer.from(l.slice(6), 'hex');
    // F0 7D 46 <id> <idx> <count> <ascii json> F7
    if (b.length < 7 || b[0] !== 0xf0 || b[1] !== 0x7d || b[2] !== 0x46 || b[b.length - 1] !== 0xf7) return;
    const [id, idx, count] = [b[3], b[4], b[5]];
    if (id === 0x7f || count === 0 || idx >= count) return;
    if (!this.chunks.has(id) || this.chunks.get(id).length !== count) this.chunks.set(id, new Array(count).fill(null));
    const parts = this.chunks.get(id);
    parts[idx] = b.subarray(6, b.length - 1).toString('latin1');
    if (parts.some((x) => x === null)) return;
    this.chunks.delete(id);
    let msg;
    try {
      msg = JSON.parse(parts.join(''));
    } catch {
      return;
    }
    const wasConnected = this.connected();
    this.lastSeen = Date.now();
    if (msg.k === 'full') this.state = { ...(this.state || {}), ...msg };
    else if (msg.k === 'tick' && this.state) Object.assign(this.state, msg);
    else if (msg.k === 'tick') return this.requestFull();
    delete this.state.k;
    if (!wasConnected) {
      this.log('FL Studio connected for follow-along');
      this.emit('status');
    }
    this.emit('state', this.state);
  }

  /** True if the FL script has sent anything recently (it sends a heartbeat every 3 s). */
  connected() {
    return Date.now() - this.lastSeen < 8000;
  }

  status() {
    return {
      available: this.available(),
      port: this.ready,
      fl: this.connected(),
      error: this.error,
      scriptInstalled: fs.existsSync(path.join(hardwareDir(), 'device_FLCollab.py')),
    };
  }

  /** Copy the FL Collab script into FL Studio's hardware scripts folder. */
  static installScript(srcDir) {
    const dest = hardwareDir();
    fs.mkdirSync(dest, { recursive: true });
    fs.copyFileSync(path.join(srcDir, 'device_FLCollab.py'), path.join(dest, 'device_FLCollab.py'));
    return dest;
  }
}

function defaultMidiExe(appDir) {
  const candidates = [
    path.join(process.resourcesPath || '', 'native', 'flmidi.exe'),
    path.join(appDir, 'native', 'flmidi.exe'),
    path.join(appDir, '..', 'native', 'build', 'Release', 'flmidi.exe'),
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

module.exports = { FLBridge, defaultMidiExe, hardwareDir };
