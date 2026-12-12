// Stores projects, locks and version files on disk.
// db.json holds metadata; files/<projectId>/v<n>.zip holds each version.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

// Identify audio by its first bytes, not by what the client claims.
function sniffAudio(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  const head = buf.subarray(0, 4).toString('latin1');
  if (buf.subarray(0, 3).toString('latin1') === 'ID3') return 'mp3';
  if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return 'mp3'; // MPEG frame sync
  if (head === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WAVE') return 'wav';
  if (head === 'OggS') return 'ogg';
  if (head === 'fLaC') return 'flac';
  return null;
}

// "Serum 2", "Serum2" and "serum-2" all become "serum2".
const pluginKey = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
// FL Collab's own Stream Out plugin only passes audio through, so a song never needs it.
const isOwnPlugin = (pl) => pluginKey(pl.name) === 'flcollabstreamout' || pluginKey(pl.file) === 'flcollabstreamout';

function hasPlugin(set, keys, pl) {
  const name = pluginKey(pl.name);
  const file = pluginKey(pl.file);
  if (set.has(name) || (file && set.has(file))) return true;
  // VST2 names in projects are cut off at ~32 characters.
  if (name.length >= 20) return keys.some((k) => k.startsWith(name));
  return false;
}

class Store {
  constructor(dir) {
    this.dir = dir;
    this.filesDir = path.join(dir, 'files');
    fs.mkdirSync(this.filesDir, { recursive: true });
    this.dbFile = path.join(dir, 'db.json');
    this.db = fs.existsSync(this.dbFile)
      ? JSON.parse(fs.readFileSync(this.dbFile, 'utf8'))
      : { projects: [], users: [] };
  }

  save() {
    const tmp = this.dbFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.db, null, 2));
    fs.renameSync(tmp, this.dbFile);
  }

  listProjects() {
    return this.db.projects;
  }

  users() {
    return this.db.users;
  }

  seeUser(name) {
    if (!this.db.users.includes(name)) {
      this.db.users.push(name);
      this.save();
    }
  }

  get(id) {
    const p = this.db.projects.find((x) => x.id === id);
    if (!p) throw httpError(404, 'Project not found');
    return p;
  }

  create(name, user) {
    if (this.db.projects.some((p) => p.name.toLowerCase() === name.toLowerCase())) {
      throw httpError(409, 'A project with that name already exists');
    }
    const p = {
      id: crypto.randomUUID(),
      name,
      createdBy: user,
      createdAt: Date.now(),
      lock: { holder: user, since: Date.now() }, // creator starts with it
      versions: [],
    };
    this.db.projects.push(p);
    this.save();
    return p;
  }

  checkout(id, user, force) {
    const p = this.get(id);
    const prev = p.lock ? p.lock.holder : null;
    if (prev && prev !== user && !force) {
      throw httpError(409, `${prev} has this project right now`);
    }
    if (prev !== user) p.lock = { holder: user, since: Date.now() };
    this.save();
    return { project: p, tookFrom: prev && prev !== user ? prev : null };
  }

  pass(id, user, to) {
    const p = this.get(id);
    if (!p.lock || p.lock.holder !== user) {
      throw httpError(403, "You don't have this project checked out");
    }
    p.lock = to ? { holder: to, since: Date.now() } : null;
    this.save();
    return p;
  }

  addVersion(id, user, buf, { note, flp }) {
    const p = this.get(id);
    if (!p.lock || p.lock.holder !== user) {
      throw httpError(403, "You don't have this project checked out");
    }
    if (!Buffer.isBuffer(buf) || buf.length < 4 || buf[0] !== 0x50 || buf[1] !== 0x4b) {
      throw httpError(400, 'Upload must be a zip file');
    }
    const last = p.versions[p.versions.length - 1];
    const n = (last ? last.n : 0) + 1;
    fs.mkdirSync(path.join(this.filesDir, p.id), { recursive: true });
    fs.writeFileSync(this.versionPath(p.id, n), buf);
    const v = {
      n,
      by: user,
      at: Date.now(),
      note: note || '',
      flp: flp || '',
      size: buf.length,
      sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    };
    p.versions.push(v);
    this.save();
    return v;
  }

  // A preview can be added by whoever holds the project, or by the version's author
  // (so a render that finishes after passing still lands on the right version).
  setPreview(id, n, user, buf) {
    const p = this.get(id);
    const v = p.versions.find((x) => x.n === n);
    if (!v) throw httpError(404, 'Version not found');
    const holder = p.lock ? p.lock.holder : null;
    if (holder !== user && v.by !== user) {
      throw httpError(403, 'Only the person who made this version (or who has the project) can add its preview');
    }
    const ext = sniffAudio(buf);
    if (!ext) throw httpError(400, 'Preview must be an MP3, WAV, OGG or FLAC file');
    if (v.preview) {
      try {
        fs.unlinkSync(this.previewPath(p.id, n, v.preview.ext));
      } catch {}
    }
    fs.mkdirSync(path.join(this.filesDir, p.id), { recursive: true });
    fs.writeFileSync(this.previewPath(p.id, n, ext), buf);
    v.preview = { ext, size: buf.length, by: user, at: Date.now() };
    this.save();
    return { project: p, version: v };
  }

  previewFile(id, n) {
    const p = this.get(id);
    const v = p.versions.find((x) => x.n === n);
    if (!v || !v.preview) throw httpError(404, 'No preview for this version');
    return { project: p, version: v, file: this.previewPath(p.id, n, v.preview.ext) };
  }

  previewPath(id, n, ext) {
    return path.join(this.filesDir, id, `v${n}.preview.${ext}`);
  }

  version(id, n) {
    const p = this.get(id);
    const v = p.versions.find((x) => x.n === n);
    if (!v) throw httpError(404, 'Version not found');
    return { project: p, version: v };
  }

  // ---- Timestamped comments on a version's preview ----
  addComment(id, n, user, { t, text }) {
    const { project, version } = this.version(id, n);
    const c = {
      id: crypto.randomUUID(),
      by: user,
      at: Date.now(),
      t: Number.isFinite(t) && t >= 0 ? Math.round(t * 10) / 10 : null,
      text,
      resolved: false,
    };
    version.comments = version.comments || [];
    if (version.comments.length >= 500) throw httpError(400, 'Too many comments on this version');
    version.comments.push(c);
    this.save();
    return { project, version, comment: c };
  }

  updateComment(id, n, cid, user, { resolved, remove }) {
    const { project, version } = this.version(id, n);
    const list = version.comments || [];
    const i = list.findIndex((c) => c.id === cid);
    if (i < 0) throw httpError(404, 'Comment not found');
    if (remove) {
      if (list[i].by !== user) throw httpError(403, 'You can only delete your own comments');
      list.splice(i, 1);
    } else {
      list[i].resolved = !!resolved;
      list[i].resolvedBy = resolved ? user : undefined;
    }
    this.save();
    return { project, version };
  }

  // ---- Plugin check ----
  setVersionPlugins(id, n, user, plugins) {
    const { project, version } = this.version(id, n);
    const holder = project.lock ? project.lock.holder : null;
    if (holder !== user && version.by !== user) throw httpError(403, 'Not allowed');
    version.plugins = plugins.filter((pl) => !isOwnPlugin(pl));
    this.save();
    return { project, version };
  }

  setUserPlugins(user, keys) {
    this.db.userPlugins = this.db.userPlugins || {};
    this.db.userPlugins[user] = { keys, at: Date.now() };
    this.save();
  }

  /** For the latest version of each project: which of its plugins each person is missing. */
  pluginCheck() {
    const known = this.db.userPlugins || {};
    const out = {};
    for (const p of this.db.projects) {
      const v = p.versions[p.versions.length - 1];
      if (!v || !v.plugins) continue;
      const missing = {};
      for (const [user, { keys }] of Object.entries(known)) {
        const set = new Set(keys);
        missing[user] = v.plugins.filter((pl) => !isOwnPlugin(pl) && !hasPlugin(set, keys, pl)).map((pl) => pl.name);
      }
      out[p.id] = { n: v.n, missing };
    }
    return out;
  }

  versionFile(id, n) {
    const p = this.get(id);
    const v = p.versions.find((x) => x.n === n);
    if (!v) throw httpError(404, 'Version not found');
    return { project: p, version: v, file: this.versionPath(p.id, n) };
  }

  versionPath(id, n) {
    return path.join(this.filesDir, id, `v${n}.zip`);
  }
}

module.exports = { Store, httpError, sniffAudio, pluginKey };
