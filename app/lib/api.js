// HTTP client for the FL Collab server.
class Api {
  constructor(cfg) {
    this.cfg = cfg;
  }

  base() {
    return this.cfg.serverUrl.replace(/\/+$/, '');
  }

  headers(extra) {
    return {
      'x-group-key': this.cfg.groupKey,
      'x-user': encodeURIComponent(this.cfg.name),
      ...extra,
    };
  }

  async req(method, p, { json, body, headers } = {}) {
    const h = this.headers({ ...(json ? { 'content-type': 'application/json' } : {}), ...headers });
    let res;
    try {
      res = await fetch(this.base() + p, { method, headers: h, body: json ? JSON.stringify(json) : body });
    } catch (e) {
      throw new Error(`Can't reach the server (${this.base()})`);
    }
    if (!res.ok) {
      let msg;
      try {
        msg = (await res.json()).error;
      } catch {
        msg = res.statusText;
      }
      const err = new Error(msg || `HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return res;
  }

  async listProjects() {
    return (await this.req('GET', '/api/projects')).json();
  }

  async createProject(name) {
    return (await this.req('POST', '/api/projects', { json: { name } })).json();
  }

  async checkout(id, force = false) {
    return (await this.req('POST', `/api/projects/${id}/checkout`, { json: { force } })).json();
  }

  async pass(id, to) {
    return (await this.req('POST', `/api/projects/${id}/pass`, { json: { to: to || null } })).json();
  }

  async uploadVersion(id, buf, { note, flp }) {
    const res = await this.req('POST', `/api/projects/${id}/versions`, {
      body: buf,
      headers: {
        'content-type': 'application/zip',
        'x-note': encodeURIComponent(note || ''),
        'x-flp-name': encodeURIComponent(flp || ''),
      },
    });
    return res.json();
  }

  async download(id, n) {
    const res = await this.req('GET', `/api/projects/${id}/versions/${n}/file`);
    return Buffer.from(await res.arrayBuffer());
  }

  async uploadPreview(id, n, buf) {
    const res = await this.req('POST', `/api/projects/${id}/versions/${n}/preview`, {
      body: buf,
      headers: { 'content-type': 'application/octet-stream' },
    });
    return res.json();
  }

  async downloadPreview(id, n) {
    const res = await this.req('GET', `/api/projects/${id}/versions/${n}/preview`);
    return Buffer.from(await res.arrayBuffer());
  }

  async addComment(id, n, t, text) {
    return (await this.req('POST', `/api/projects/${id}/versions/${n}/comments`, { json: { t, text } })).json();
  }

  async updateComment(id, n, cid, change) {
    return (await this.req('POST', `/api/projects/${id}/versions/${n}/comments/${cid}`, { json: change })).json();
  }

  async setVersionPlugins(id, n, plugins) {
    return (await this.req('POST', `/api/projects/${id}/versions/${n}/plugins`, { json: { plugins } })).json();
  }

  async setMyPlugins(keys) {
    return (await this.req('POST', '/api/me/plugins', { json: { keys } })).json();
  }

  wsUrl() {
    const u = new URL(this.base());
    u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
    u.pathname = u.pathname.replace(/\/+$/, '') + '/ws';
    return u.toString();
  }
}

module.exports = { Api };
