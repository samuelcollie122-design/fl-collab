// Keeps local project folders in step with the server:
// download on check-out, auto-upload when FL saves, upload + release on pass.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const AdmZip = require('adm-zip');
const { projectPlugins } = require('./plugins');

const META = '.flcollab.json';
const AUDIO_EXT = new Set(['.wav', '.mp3', '.ogg', '.flac', '.aif', '.aiff', '.m4a']);
const PREVIEW_EXT = new Set(['.mp3', '.wav', '.ogg', '.flac']);
const IGNORED_DIRS = new Set(['backup', '.old', '.view', '.previews']);
const AUTOSAVE_DEBOUNCE_MS = 5000;
const AUTOSAVE_MIN_GAP_MS = 60000;
const PREVIEW_FILE_DEBOUNCE_MS = 3000;
const FL_CHECK_INTERVAL_MS = 10000;

// Names of the .flp files at the top of a project folder, lower-case, without extension.
function topFlpBases(dir) {
  try {
    return new Set(
      fs
        .readdirSync(dir)
        .filter((f) => f.toLowerCase().endsWith('.flp'))
        .map((f) => f.slice(0, -4).toLowerCase())
    );
  } catch {
    return new Set();
  }
}

// An audio file next to the .flp with the same name ("My Song.mp3" next to "My Song.flp")
// is an export of the song: it's used as the preview, not shared as part of the project.
function isPreviewName(rel, flpBases) {
  if (rel.includes('/') || rel.includes('\\')) return false;
  const ext = path.extname(rel).toLowerCase();
  return PREVIEW_EXT.has(ext) && flpBases.has(rel.slice(0, -ext.length).toLowerCase());
}

function findPreviewFile(dir) {
  const bases = topFlpBases(dir);
  let best = null;
  for (const f of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    if (!isPreviewName(f, bases)) continue;
    const abs = path.join(dir, f);
    const st = fs.statSync(abs);
    if (st.isFile() && (!best || st.mtimeMs > best.mtimeMs)) best = { path: abs, mtimeMs: st.mtimeMs };
  }
  return best ? best.path : null;
}

function safeFolderName(name) {
  const s = String(name).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '').slice(0, 60);
  return s || 'project';
}

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
}

function listFiles(dir) {
  const out = [];
  const walk = (rel) => {
    const abs = path.join(dir, rel);
    for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
      const r = rel ? path.join(rel, ent.name) : ent.name;
      if (ent.isDirectory()) {
        if (!IGNORED_DIRS.has(ent.name.toLowerCase())) walk(r);
      } else if (ent.isFile() && ent.name !== META) {
        out.push(r);
      }
    }
  };
  if (fs.existsSync(dir)) walk('');
  const bases = topFlpBases(dir);
  return out.filter((r) => !isPreviewName(r, bases)).sort();
}

function contentHash(dir) {
  const h = crypto.createHash('sha256');
  for (const rel of listFiles(dir)) {
    h.update(rel.split(path.sep).join('/'));
    h.update('\0');
    h.update(fs.readFileSync(path.join(dir, rel)));
    h.update('\0');
  }
  return h.digest('hex');
}

function makeZip(dir) {
  const zip = new AdmZip();
  for (const rel of listFiles(dir)) {
    zip.addFile(rel.split(path.sep).join('/'), fs.readFileSync(path.join(dir, rel)));
  }
  return zip.toBuffer();
}

function extractZip(buf, dest) {
  const root = path.resolve(dest);
  const zip = new AdmZip(buf);
  for (const e of zip.getEntries()) {
    if (e.isDirectory) continue;
    const target = path.resolve(root, e.entryName);
    if (!target.startsWith(root + path.sep)) throw new Error(`Unsafe path in download: ${e.entryName}`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, e.getData());
  }
}

function findFlp(dir) {
  const flps = listFiles(dir).filter((f) => f.toLowerCase().endsWith('.flp'));
  flps.sort((a, b) => a.split(path.sep).length - b.split(path.sep).length);
  return flps[0] || null;
}

function setReadOnly(dir, readOnly) {
  for (const rel of listFiles(dir)) {
    try {
      fs.chmodSync(path.join(dir, rel), readOnly ? 0o444 : 0o666);
    } catch {}
  }
}

class Sync {
  /**
   * @param {object} o
   * @param {import('./api').Api} o.api
   * @param {string} o.workspace  folder where projects live
   * @param {string} o.me         this user's name
   * @param {() => void} [o.onChange]
   * @param {(msg: string, level?: string) => void} [o.log]
   * @param {{findFL: Function, isRunning: Function, render: Function}} [o.renderer]
   * @param {string} [o.flPath]  FL64.exe location (auto-detected if empty)
   */
  constructor({ api, workspace, me, onChange, log, renderer, flPath }) {
    this.api = api;
    this.workspace = workspace;
    this.me = me;
    this.onChange = onChange || (() => {});
    this.log = log || (() => {});
    this.autoUpload = true;
    this.autoPreview = true;
    this.renderer = renderer || require('./render');
    this.flPath = flPath || this.renderer.findFL();
    this.projects = []; // latest list from the server
    this.previewJobs = new Map(); // projectId -> { n, state: 'queued'|'waiting'|'rendering'|'failed', error }
    this.previewTimers = new Map(); // projectId -> debounce for exported preview files
    this.queueRunning = false;
    this.queueRetry = null;
    this.scannedPreviews = false;
    this.watchers = new Map(); // projectId -> fs.FSWatcher
    this.timers = new Map(); // projectId -> autosave timer
    this.lastUpload = new Map(); // projectId -> time
    this.dirty = new Set();
    this.busy = new Map(); // projectId -> label
    fs.mkdirSync(workspace, { recursive: true });
  }

  folder(p) {
    return path.join(this.workspace, safeFolderName(p.name));
  }

  readMeta(p) {
    try {
      const m = JSON.parse(fs.readFileSync(path.join(this.folder(p), META), 'utf8'));
      return m.projectId === p.id ? m : null;
    } catch {
      return null;
    }
  }

  writeMeta(p, meta) {
    fs.writeFileSync(path.join(this.folder(p), META), JSON.stringify({ projectId: p.id, ...meta }, null, 2));
  }

  localInfo(p) {
    const m = this.readMeta(p);
    return {
      hasLocal: !!m,
      localVersion: m ? m.version : 0,
      folder: this.folder(p),
      dirty: this.dirty.has(p.id),
      watching: this.watchers.has(p.id),
      busy: this.busy.get(p.id) || null,
      preview: this.previewJobs.get(p.id) || null,
    };
  }

  async withBusy(p, label, fn) {
    if (this.busy.has(p.id)) throw new Error(`Still busy: ${this.busy.get(p.id)}`);
    this.busy.set(p.id, label);
    this.onChange();
    try {
      return await fn();
    } finally {
      this.busy.delete(p.id);
      this.onChange();
    }
  }

  // Move an existing folder out of the way instead of deleting anything.
  moveAside(dir) {
    if (!fs.existsSync(dir) || fs.readdirSync(dir).length === 0) return null;
    const oldRoot = path.join(this.workspace, '.old');
    fs.mkdirSync(oldRoot, { recursive: true });
    const target = path.join(oldRoot, `${path.basename(dir)} ${stamp()}`);
    setReadOnly(dir, false);
    fs.renameSync(dir, target);
    return target;
  }

  /** Start a new group project from an .flp on disk (plus audio files next to it). */
  async create(flpPath, name) {
    const p = await this.api.createProject(name);
    return this.withBusy(p, 'Uploading first version', async () => {
      const dir = this.folder(p);
      const moved = this.moveAside(dir);
      if (moved) this.log(`Moved an older folder named "${path.basename(dir)}" to ${moved}`);
      fs.mkdirSync(dir, { recursive: true });
      const srcDir = path.dirname(flpPath);
      fs.copyFileSync(flpPath, path.join(dir, path.basename(flpPath)));
      let audio = 0;
      for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
        if (ent.isFile() && AUDIO_EXT.has(path.extname(ent.name).toLowerCase())) {
          fs.copyFileSync(path.join(srcDir, ent.name), path.join(dir, ent.name));
          audio++;
        }
      }
      this.writeMeta(p, { version: 0, lastHash: null });
      await this.uploadNow(p, 'First version');
      this.watch(p);
      this.log(`Created "${p.name}"${audio ? ` with ${audio} audio file(s)` : ''}`);
      return p;
    });
  }

  /** Lock the project for me and make sure my folder has the latest version. */
  async checkout(p, force = false) {
    const fresh = await this.api.checkout(p.id, force);
    return this.withBusy(fresh, 'Downloading', async () => {
      await this.ensureLatest(fresh);
      this.watch(fresh);
      return fresh;
    });
  }

  async ensureLatest(p) {
    const dir = this.folder(p);
    const latest = p.versions[p.versions.length - 1];
    const meta = this.readMeta(p);
    if (latest && (!meta || meta.version < latest.n)) {
      const moved = this.moveAside(dir);
      if (moved && meta) this.log(`Kept your previous copy of "${p.name}" in ${moved}`);
      const buf = await this.api.download(p.id, latest.n);
      fs.mkdirSync(dir, { recursive: true });
      extractZip(buf, dir);
      this.writeMeta(p, { version: latest.n, lastHash: contentHash(dir) });
      this.dirty.delete(p.id);
      this.log(`Downloaded v${latest.n} of "${p.name}"`);
    } else {
      fs.mkdirSync(dir, { recursive: true });
      setReadOnly(dir, false);
      if (!meta) this.writeMeta(p, { version: 0, lastHash: null });
      const m = this.readMeta(p);
      if (m.lastHash && contentHash(dir) !== m.lastHash) this.dirty.add(p.id);
    }
  }

  /** Upload the folder as a new version. Returns null if nothing changed (unless forced). */
  async uploadNow(p, note, { force = false } = {}) {
    const dir = this.folder(p);
    const meta = this.readMeta(p) || { version: 0, lastHash: null };
    const hash = contentHash(dir);
    if (!force && hash === meta.lastHash) {
      this.dirty.delete(p.id);
      return null;
    }
    const flp = findFlp(dir);
    if (!flp) throw new Error(`No .flp file in ${dir}`);
    const v = await this.api.uploadVersion(p.id, makeZip(dir), { note, flp: flp.split(path.sep).join('/') });
    this.writeMeta(p, { version: v.n, lastHash: hash });
    this.lastUpload.set(p.id, Date.now());
    this.dirty.delete(p.id);
    if (this.autoPreview) this.queuePreview(p, v.n);
    // Record which plugins this version uses, for the plugin check (doesn't hold up the upload).
    try {
      const plugins = projectPlugins(path.join(dir, flp));
      this.api.setVersionPlugins(p.id, v.n, plugins).catch(() => {});
    } catch (e) {
      this.log(`Couldn't read the plugin list of "${p.name}": ${e.message}`, 'warn');
    }
    return v;
  }

  async upload(p, note) {
    return this.withBusy(p, 'Uploading', () => this.uploadNow(p, note, { force: false }));
  }

  /** Upload any changes, then hand the project to someone (or free it). */
  async pass(p, to) {
    return this.withBusy(p, 'Passing', async () => {
      this.unwatch(p);
      const note = to ? `Passed to ${to}` : 'Done for now';
      let v = null;
      const meta = this.readMeta(p);
      const latest = p.versions[p.versions.length - 1];
      const upToDate = meta && (!latest || meta.version >= latest.n);
      try {
        // Only upload if my folder holds the current version (never push a stale copy).
        if (upToDate) v = await this.uploadNow(p, note);
      } catch (e) {
        this.watch(p);
        throw e;
      }
      await this.api.pass(p.id, to);
      // Make the old copy read-only so a stray Ctrl+S in FL can't be mistaken for real work.
      setReadOnly(this.folder(p), true);
      // Nothing new to upload? Still make sure the version I'm handing over has a preview.
      if (!v && upToDate && latest && !latest.preview && latest.by === this.me && this.autoPreview) {
        this.queuePreview(p, latest.n);
      }
      return v;
    });
  }

  /** Download a version into a separate, throwaway "listen" folder. Returns the .flp path. */
  async viewCopy(p, n) {
    const dir = path.join(this.workspace, '.view', `${safeFolderName(p.name)} v${n}`);
    if (!fs.existsSync(dir)) {
      await this.withBusy(p, `Downloading v${n}`, async () => {
        const buf = await this.api.download(p.id, n);
        fs.mkdirSync(dir, { recursive: true });
        extractZip(buf, dir);
      });
    }
    const flp = findFlp(dir);
    return flp ? path.join(dir, flp) : dir;
  }

  flpPath(p) {
    const flp = findFlp(this.folder(p));
    return flp ? path.join(this.folder(p), flp) : null;
  }

  // ---- Watching for FL saves ----
  watch(p) {
    if (this.watchers.has(p.id)) return;
    const dir = this.folder(p);
    fs.mkdirSync(dir, { recursive: true });
    const w = fs.watch(dir, { recursive: true }, (evt, file) => {
      if (!file) return;
      const parts = String(file).split(/[\\/]/);
      if (parts[parts.length - 1] === META) return;
      if (parts.some((s) => IGNORED_DIRS.has(s.toLowerCase()))) return;
      if (isPreviewName(String(file), topFlpBases(dir))) {
        // An MP3/WAV export of the song: use it as the preview once FL finishes writing it.
        clearTimeout(this.previewTimers.get(p.id));
        this.previewTimers.set(p.id, setTimeout(() => this.handlePreviewFile(p), PREVIEW_FILE_DEBOUNCE_MS));
        return;
      }
      if (!this.dirty.has(p.id)) {
        this.dirty.add(p.id);
        this.onChange();
      }
      if (this.autoUpload && String(file).toLowerCase().endsWith('.flp')) this.scheduleAutosave(p);
    });
    w.on('error', (e) => this.log(`Stopped watching "${p.name}": ${e.message}`, 'error'));
    this.watchers.set(p.id, w);
    this.onChange();
  }

  unwatch(p) {
    const w = this.watchers.get(p.id);
    if (w) w.close();
    this.watchers.delete(p.id);
    clearTimeout(this.timers.get(p.id));
    this.timers.delete(p.id);
    clearTimeout(this.previewTimers.get(p.id));
    this.previewTimers.delete(p.id);
    this.onChange();
  }

  scheduleAutosave(p) {
    clearTimeout(this.timers.get(p.id));
    const since = Date.now() - (this.lastUpload.get(p.id) || 0);
    const wait = Math.max(AUTOSAVE_DEBOUNCE_MS, AUTOSAVE_MIN_GAP_MS - since);
    this.timers.set(
      p.id,
      setTimeout(async () => {
        this.timers.delete(p.id);
        if (!this.watchers.has(p.id) || this.busy.has(p.id)) return;
        try {
          const v = await this.upload(p, 'Auto-save');
          if (v) this.log(`Auto-uploaded v${v.n} of "${p.name}"`);
        } catch (e) {
          this.log(`Auto-upload of "${p.name}" failed: ${e.message}`, 'error');
        }
      }, wait)
    );
  }

  // ---- Previews ----

  /** Ask for an MP3 preview of version n. Only the newest request per project is kept. */
  queuePreview(p, n) {
    const job = this.previewJobs.get(p.id);
    if (job && job.n >= n && job.state !== 'failed') return;
    this.previewJobs.set(p.id, { n, state: 'queued', error: null });
    this.onChange();
    this.kickQueue();
  }

  /** Make a preview of the latest version now (the "Make preview" button). */
  async makePreview(p) {
    const meta = this.readMeta(p);
    const latest = p.versions[p.versions.length - 1];
    if (!meta || !latest || meta.version < latest.n) throw new Error('Get the latest version first');
    const mine = p.lock && p.lock.holder === this.me;
    if (mine && contentHash(this.folder(p)) !== meta.lastHash) {
      const v = await this.upload(p, 'Before preview'); // queues its own preview
      if (v) return;
    }
    const job = this.previewJobs.get(p.id);
    if (job && job.state === 'failed') this.previewJobs.delete(p.id);
    this.queuePreview(p, meta.version);
  }

  async kickQueue() {
    if (this.queueRunning) return;
    this.queueRunning = true;
    clearTimeout(this.queueRetry);
    try {
      for (const [id, job] of this.previewJobs) {
        if (job.state === 'failed') continue;
        if (await this.renderer.isRunning()) {
          // FL can only render from the command line while it's closed.
          for (const j of this.previewJobs.values()) if (j.state !== 'failed') j.state = 'waiting';
          this.onChange();
          this.queueRetry = setTimeout(() => this.kickQueue(), FL_CHECK_INTERVAL_MS);
          return;
        }
        job.state = 'rendering';
        this.onChange();
        try {
          const done = await this.renderJob(id, job);
          if (done && this.previewJobs.get(id) === job) this.previewJobs.delete(id);
        } catch (e) {
          job.state = 'failed';
          job.error = e.message;
          this.log(`Preview failed: ${e.message}`, 'error');
        }
        this.onChange();
      }
    } finally {
      this.queueRunning = false;
    }
    // Jobs may have been added (or re-queued) while rendering.
    if ([...this.previewJobs.values()].some((j) => j.state === 'queued')) setImmediate(() => this.kickQueue());
  }

  /** Render one job. Returns true when finished, false when it should run again later. */
  async renderJob(id, job) {
    const fresh = await this.api.listProjects();
    this.projects = fresh;
    const p = fresh.find((x) => x.id === id);
    if (!p) return true;
    const v = p.versions.find((x) => x.n === job.n);
    if (v && v.preview) return true; // someone already added one
    const dir = this.folder(p);
    const meta = this.readMeta(p);
    const sameVersion = meta && meta.version === job.n && contentHash(dir) === meta.lastHash;
    if (!sameVersion) {
      const mine = p.lock && p.lock.holder === this.me && this.watchers.has(p.id);
      if (mine && meta && meta.version >= job.n) {
        // Saved again since that version (e.g. saved right before closing FL): upload, which queues a newer preview.
        job.state = 'queued';
        await this.flushUpload(p);
        return false;
      }
      throw new Error(`"${p.name}" v${job.n}: your folder no longer matches that version, so it can't be rendered`);
    }
    const flp = this.flpPath(p);
    if (!flp) throw new Error(`No .flp in ${dir}`);
    this.log(`Rendering an MP3 preview of "${p.name}" v${job.n}...`);
    const mp3 = await this.renderer.render(this.flPath, flp, dir);
    try {
      const buf = fs.readFileSync(mp3);
      await this.api.uploadPreview(p.id, job.n, buf);
      this.cachePreview(p.id, job.n, 'mp3', buf);
    } finally {
      // Remove the whole temp render folder (the MP3 can be a few levels down in it).
      let tmpRoot = path.dirname(mp3);
      for (let d = tmpRoot; d !== path.dirname(d); d = path.dirname(d)) {
        if (path.basename(d).startsWith('flcollab-render-')) {
          tmpRoot = d;
          break;
        }
      }
      fs.rm(tmpRoot, { recursive: true, force: true }, () => {});
    }
    this.log(`Preview ready for "${p.name}" v${job.n}`);
    return true;
  }

  async flushUpload(p) {
    clearTimeout(this.timers.get(p.id));
    this.timers.delete(p.id);
    try {
      const v = await this.upload(p, 'Auto-save');
      if (v) this.log(`Auto-uploaded v${v.n} of "${p.name}"`);
    } catch (e) {
      // Busy with something else: try again shortly.
      setTimeout(() => this.kickQueue(), 3000);
    }
  }

  /** The user exported "<song>.mp3" (or .wav etc.) next to the .flp: attach it as the preview. */
  async handlePreviewFile(p) {
    this.previewTimers.delete(p.id);
    const dir = this.folder(p);
    const file = findPreviewFile(dir);
    if (!file) return;
    try {
      let meta = this.readMeta(p);
      if (!meta) return;
      if (contentHash(dir) !== meta.lastHash) {
        await this.upload(p, 'With exported preview');
        meta = this.readMeta(p);
      }
      const n = meta.version;
      if (!n) return;
      const buf = fs.readFileSync(file);
      await this.api.uploadPreview(p.id, n, buf);
      this.cachePreview(p.id, n, path.extname(file).slice(1).toLowerCase(), buf);
      const job = this.previewJobs.get(p.id);
      if (job && job.n <= n) this.previewJobs.delete(p.id);
      this.onChange();
      this.log(`Using your export "${path.basename(file)}" as the preview for v${n}`);
    } catch (e) {
      if (/Still busy/.test(e.message)) {
        this.previewTimers.set(p.id, setTimeout(() => this.handlePreviewFile(p), PREVIEW_FILE_DEBOUNCE_MS));
      } else {
        this.log(`Couldn't add your exported preview: ${e.message}`, 'error');
      }
    }
  }

  previewCachePath(id, n, ext) {
    return path.join(this.workspace, '.previews', id, `v${n}.${ext}`);
  }

  cachePreview(id, n, ext, buf) {
    const f = this.previewCachePath(id, n, ext);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, buf);
  }

  /** Get preview audio for playback (cached on disk after the first download). */
  async getPreview(p, n) {
    const v = p.versions.find((x) => x.n === n);
    if (!v || !v.preview) throw new Error(`v${n} has no preview yet`);
    const f = this.previewCachePath(p.id, n, v.preview.ext);
    if (fs.existsSync(f) && fs.statSync(f).size === v.preview.size) return { data: fs.readFileSync(f), ext: v.preview.ext };
    const buf = await this.api.downloadPreview(p.id, n);
    this.cachePreview(p.id, n, v.preview.ext, buf);
    return { data: buf, ext: v.preview.ext };
  }

  /** React to fresh server state: resume or stop watching based on who holds each lock. */
  reconcile(projects) {
    this.projects = projects;
    if (!this.scannedPreviews) {
      // After a restart: re-queue previews for my versions that never got one.
      this.scannedPreviews = true;
      if (this.autoPreview) {
        for (const p of projects) {
          const latest = p.versions[p.versions.length - 1];
          const meta = this.readMeta(p);
          if (latest && !latest.preview && latest.by === this.me && meta && meta.version === latest.n) {
            this.queuePreview(p, latest.n);
          }
        }
      }
    }
    for (const p of projects) {
      const mine = p.lock && p.lock.holder === this.me;
      if (!mine && this.watchers.has(p.id)) {
        this.unwatch(p);
        const who = p.lock ? p.lock.holder : 'nobody';
        this.log(`"${p.name}" is no longer yours (now: ${who}). Your local copy is untouched.`, 'warn');
      }
      if (mine && !this.watchers.has(p.id)) {
        const m = this.readMeta(p);
        const latest = p.versions[p.versions.length - 1];
        // Resume automatically only if this folder is already on the latest version.
        if (m && (!latest || m.version >= latest.n)) {
          setReadOnly(this.folder(p), false);
          this.watch(p);
        }
      }
    }
  }

  stopAll() {
    for (const id of [...this.watchers.keys()]) this.unwatch({ id });
    clearTimeout(this.queueRetry);
  }
}

module.exports = { Sync, safeFolderName, listFiles, contentHash, findFlp, findPreviewFile, isPreviewName };
