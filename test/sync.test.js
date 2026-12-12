// End-to-end test: starts a real server, then two "friends" pass a project back and forth.
// Run from the app folder: npm test
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { Api } = require('../app/lib/api');
const { Sync } = require('../app/lib/sync');

const PORT = 18787 + Math.floor(Math.random() * 1000);
const URL_ = `http://127.0.0.1:${PORT}`;
const KEY = 'test-key-123';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'flcollab-test-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
async function step(name, fn) {
  await fn();
  passed++;
  console.log(`  ✓ ${name}`);
}

async function main() {
  const srv = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'server.js')], {
    env: { ...process.env, PORT: String(PORT), GROUP_KEY: KEY, DATA_DIR: path.join(tmp, 'server-data') },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  try {
    await new Promise((res, rej) => {
      srv.stdout.on('data', (d) => String(d).includes('FL Collab server') && res());
      srv.on('exit', (c) => rej(new Error(`server exited ${c}`)));
    });

    // Stand-in for FL Studio: "renders" by writing an MP3-looking file.
    const fakeFL = {
      running: false,
      renders: 0,
      findFL: () => 'C:\\fake\\FL64.exe',
      isRunning: async () => fakeFL.running,
      render: async (exe, flp) => {
        fakeFL.renders++;
        const d = fs.mkdtempSync(path.join(tmp, 'render-'));
        const out = path.join(d, 'preview.mp3');
        fs.writeFileSync(out, Buffer.concat([Buffer.from('ID3\x04\x00\x00\x00\x00\x00\x00'), fs.readFileSync(flp)]));
        return out;
      },
    };
    const until = async (fn, what, ms = 8000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (await fn()) return;
        await sleep(100);
      }
      throw new Error(`Timed out waiting for: ${what}`);
    };

    const mk = (name, { previews = false } = {}) => {
      const api = new Api({ serverUrl: URL_, groupKey: KEY, name });
      const sync = new Sync({ api, workspace: path.join(tmp, `ws-${name}`), me: name, renderer: fakeFL });
      sync.autoPreview = previews;
      return { api, sync };
    };
    const sam = mk('Sam');
    const alex = mk('Alex');

    // A fake FL project with a sample next to it.
    const src = path.join(tmp, 'src');
    fs.mkdirSync(src);
    fs.writeFileSync(path.join(src, 'Beat.flp'), 'FLhd-fake-v1');
    fs.writeFileSync(path.join(src, 'kick.wav'), 'RIFF-kick');
    fs.writeFileSync(path.join(src, 'notes.txt'), 'not audio, should be skipped');

    await step('wrong group key is rejected', async () => {
      const bad = new Api({ serverUrl: URL_, groupKey: 'nope', name: 'Eve' });
      await assert.rejects(bad.listProjects(), /Wrong group key/);
    });

    let proj;
    await step('Sam shares a project (creates v1, keeps it checked out)', async () => {
      proj = await sam.sync.create(path.join(src, 'Beat.flp'), 'Beat');
      const list = await sam.api.listProjects();
      const p = list.find((x) => x.id === proj.id);
      assert.strictEqual(p.lock.holder, 'Sam');
      assert.strictEqual(p.versions.length, 1);
      assert.strictEqual(p.versions[0].flp, 'Beat.flp');
      const dir = sam.sync.folder(p);
      assert.ok(fs.existsSync(path.join(dir, 'kick.wav')));
      assert.ok(!fs.existsSync(path.join(dir, 'notes.txt')));
    });

    await step('duplicate project names are refused', async () => {
      await assert.rejects(sam.api.createProject('beat'), /already exists/);
    });

    await step('Alex cannot check out or upload while Sam has it', async () => {
      await assert.rejects(alex.api.checkout(proj.id), /Sam has this project/);
      const p = (await alex.api.listProjects())[0];
      await assert.rejects(alex.api.uploadVersion(p.id, Buffer.from('PK\x03\x04x'), {}), /don't have this project/);
    });

    await step('uploading with no changes is skipped', async () => {
      const p = (await sam.api.listProjects())[0];
      assert.strictEqual(await sam.sync.upload(p, 'nothing'), null);
    });

    await step('Sam edits, saves (auto-upload), and FL "save" is detected', async () => {
      const p = (await sam.api.listProjects())[0];
      sam.sync.lastUpload.set(p.id, 0); // skip the 60 s gap for the test
      fs.writeFileSync(path.join(sam.sync.folder(p), 'Beat.flp'), 'FLhd-fake-v2');
      await sleep(300);
      assert.ok(sam.sync.dirty.has(p.id), 'change should be noticed');
      // Wait for the 5 s debounce + upload.
      for (let i = 0; i < 40 && (await sam.api.listProjects())[0].versions.length < 2; i++) await sleep(250);
      const after = (await sam.api.listProjects())[0];
      assert.strictEqual(after.versions.length, 2);
      assert.strictEqual(after.versions[1].note, 'Auto-save');
    });

    await step('Sam passes to Alex (uploads pending changes first)', async () => {
      let p = (await sam.api.listProjects())[0];
      fs.writeFileSync(path.join(sam.sync.folder(p), 'Beat.flp'), 'FLhd-fake-v3');
      const v = await sam.sync.pass(p, 'Alex');
      assert.strictEqual(v.n, 3);
      p = (await sam.api.listProjects())[0];
      assert.strictEqual(p.lock.holder, 'Alex');
      assert.strictEqual(sam.sync.watchers.has(p.id), false);
    });

    await step('Alex gets the latest version', async () => {
      const p = (await alex.api.listProjects())[0];
      await alex.sync.checkout(p);
      const dir = alex.sync.folder(p);
      assert.strictEqual(fs.readFileSync(path.join(dir, 'Beat.flp'), 'utf8'), 'FLhd-fake-v3');
      assert.strictEqual(fs.readFileSync(path.join(dir, 'kick.wav'), 'utf8'), 'RIFF-kick');
      assert.strictEqual(alex.sync.localInfo(p).localVersion, 3);
    });

    await step('Alex adds a sample and frees the project', async () => {
      let p = (await alex.api.listProjects())[0];
      fs.mkdirSync(path.join(alex.sync.folder(p), 'Samples'));
      fs.writeFileSync(path.join(alex.sync.folder(p), 'Samples', 'snare.wav'), 'RIFF-snare');
      await alex.sync.pass(p, null);
      p = (await alex.api.listProjects())[0];
      assert.strictEqual(p.lock, null);
      assert.strictEqual(p.versions.length, 4);
    });

    await step('Sam checks out again: old copy moved aside, new files arrive', async () => {
      const p = (await sam.api.listProjects())[0];
      await sam.sync.checkout(p);
      const dir = sam.sync.folder(p);
      assert.strictEqual(fs.readFileSync(path.join(dir, 'Samples', 'snare.wav'), 'utf8'), 'RIFF-snare');
      const old = fs.readdirSync(path.join(sam.sync.workspace, '.old'));
      assert.strictEqual(old.length, 1);
      // Files are writable again after being read-only.
      fs.writeFileSync(path.join(dir, 'Beat.flp'), 'FLhd-fake-v5');
      sam.sync.unwatch(p);
    });

    await step('Alex opens an old version as a separate copy', async () => {
      const p = (await alex.api.listProjects())[0];
      const flp = await alex.sync.viewCopy(p, 1);
      assert.ok(flp.includes('.view'));
      assert.strictEqual(fs.readFileSync(flp, 'utf8'), 'FLhd-fake-v1');
    });

    await step('passing on without downloading works (no stale upload)', async () => {
      let p = (await alex.api.listProjects())[0];
      await alex.api.checkout(p.id, true);
      await alex.api.pass(p.id, 'Jordan');
      const jordan = mk('Jordan');
      p = (await jordan.api.listProjects())[0];
      const before = p.versions.length;
      assert.strictEqual(await jordan.sync.pass(p, 'Sam'), null);
      p = (await jordan.api.listProjects())[0];
      assert.strictEqual(p.lock.holder, 'Sam');
      assert.strictEqual(p.versions.length, before);
    });

    await step('Alex can take over (force) from Sam', async () => {
      const p = await alex.api.checkout((await alex.api.listProjects())[0].id, true);
      assert.strictEqual(p.lock.holder, 'Alex');
    });

    await step('zip with ../ paths is refused on download', async () => {
      const AdmZip = require(require.resolve('adm-zip', { paths: [path.join(__dirname, '..', 'app')] }));
      const z = new AdmZip();
      z.addFile('ok.flp', Buffer.from('x'));
      const buf = z.toBuffer();
      // Rewrite the entry name to escape the folder (same length keeps offsets valid).
      const evil = Buffer.from(buf.toString('binary').split('ok.flp').join('../a.f'), 'binary');
      const p = (await alex.api.listProjects())[0];
      await alex.api.uploadVersion(p.id, evil, { note: 'evil' });
      const fresh = (await alex.api.listProjects())[0];
      const mal = new Sync({ api: alex.api, workspace: path.join(tmp, 'ws-mal'), me: 'Mal' });
      await assert.rejects(mal.viewCopy(fresh, fresh.versions.length), /Unsafe path/);
      assert.ok(!fs.existsSync(path.join(tmp, 'ws-mal', '.view', 'a.f')));
    });

    // ---- Step 2: MP3 previews ----
    const kim = mk('Kim', { previews: true });
    const lee = mk('Lee');
    const psrc = path.join(tmp, 'psrc');
    fs.mkdirSync(psrc);
    fs.writeFileSync(path.join(psrc, 'Hook.flp'), 'FLhd-hook-v1');
    let hook;
    const getHook = async () => (await kim.api.listProjects()).find((x) => x.name === 'Hook');

    await step('preview waits while FL Studio is open', async () => {
      fakeFL.running = true;
      hook = await kim.sync.create(path.join(psrc, 'Hook.flp'), 'Hook');
      await until(() => kim.sync.previewJobs.get(hook.id)?.state === 'waiting', 'job to wait for FL');
      assert.strictEqual(fakeFL.renders, 0);
    });

    await step('preview renders and uploads once FL is closed', async () => {
      fakeFL.running = false;
      kim.sync.kickQueue();
      await until(async () => (await getHook()).versions[0].preview, 'preview on v1');
      const p = await getHook();
      assert.strictEqual(p.versions[0].preview.ext, 'mp3');
      assert.ok(!kim.sync.previewJobs.has(hook.id));
      const { data, ext } = await lee.sync.getPreview(p, 1);
      assert.strictEqual(ext, 'mp3');
      assert.ok(data.toString('latin1').endsWith('FLhd-hook-v1'));
    });

    await step('server refuses non-audio previews and previews from other people', async () => {
      await assert.rejects(kim.api.uploadPreview(hook.id, 1, Buffer.from('not audio at all')), /MP3, WAV/);
      const wav = Buffer.concat([Buffer.from('RIFF\x00\x00\x00\x00WAVE'), Buffer.alloc(8)]);
      await assert.rejects(lee.api.uploadPreview(hook.id, 1, wav), /Only the person/);
    });

    await step('an exported "<song>.mp3" becomes the preview and is not shared as a project file', async () => {
      let p = await getHook();
      const dir = kim.sync.folder(p);
      fs.writeFileSync(path.join(dir, 'Hook.flp'), 'FLhd-hook-v2');
      const v = await kim.sync.upload(p, 'v2'); // queues an auto-preview too
      await until(async () => (await getHook()).versions[1]?.preview, 'auto preview on v2');
      fs.writeFileSync(path.join(dir, 'Hook.mp3'), Buffer.from('ID3\x04\x00\x00\x00\x00\x00\x00my-own-export'));
      await until(async () => (await getHook()).versions[1].preview.size === 23, 'exported preview replaces it');
      p = await getHook();
      assert.strictEqual(p.versions.length, 2, 'export must not create a new version');
      assert.strictEqual(await kim.sync.upload(p, 'nothing'), null, 'export must not count as a project change');
      assert.strictEqual(v.n, 2);
    });

    await step('passing while FL is open: preview renders later and still lands on that version', async () => {
      let p = await getHook();
      fs.writeFileSync(path.join(kim.sync.folder(p), 'Hook.flp'), 'FLhd-hook-v3');
      fakeFL.running = true;
      const v = await kim.sync.pass(p, 'Lee');
      assert.strictEqual(v.n, 3);
      await until(() => kim.sync.previewJobs.get(hook.id)?.state === 'waiting', 'job waiting after pass');
      fakeFL.running = false;
      kim.sync.kickQueue();
      await until(async () => (await getHook()).versions[2].preview, 'preview on v3 after passing');
      p = await getHook();
      assert.strictEqual(p.lock.holder, 'Lee');
      assert.strictEqual(p.versions[2].preview.by, 'Kim');
    });

    // ---- Step 3: live sessions (signaling relay + chat) ----
    const WS = require(require.resolve('ws', { paths: [path.join(__dirname, '..', 'app')] }));
    const wsUrl = sam.api.wsUrl();
    const connectAs = (user, key = KEY) =>
      new Promise((resolve, reject) => {
        const c = new WS(wsUrl);
        c.inbox = [];
        c.on('message', (raw) => c.inbox.push(JSON.parse(raw)));
        c.on('open', () => {
          c.send(JSON.stringify({ type: 'hello', key, user }));
          resolve(c);
        });
        c.on('error', reject);
      });
    const waitFor = (c, pred, what) => until(() => c.inbox.some(pred), what);
    const lastState = (c) => [...c.inbox].reverse().find((m) => m.type === 'state');

    await step('live: host starts, viewer joins, host is told', async () => {
      const host = await connectAs('Host');
      const viewer = await connectAs('Viewer');
      await waitFor(viewer, (m) => m.type === 'state', 'first state');
      host.send(JSON.stringify({ type: 'live-start', projectId: hook.id }));
      await waitFor(viewer, (m) => m.type === 'state' && m.live.some((s) => s.host === 'Host'), 'live in state');
      assert.strictEqual(lastState(viewer).live.find((s) => s.host === 'Host').projectId, hook.id);
      viewer.send(JSON.stringify({ type: 'live-join', host: 'Host' }));
      await waitFor(host, (m) => m.type === 'viewer-joined' && m.viewer === 'Viewer', 'viewer-joined');

      // Signaling goes both ways, but only between host and its viewers.
      host.send(JSON.stringify({ type: 'signal', to: 'Viewer', data: { sdp: 'offer' } }));
      await waitFor(viewer, (m) => m.type === 'signal' && m.from === 'Host' && m.data.sdp === 'offer', 'offer relayed');
      viewer.send(JSON.stringify({ type: 'signal', to: 'Host', data: { sdp: 'answer' } }));
      await waitFor(host, (m) => m.type === 'signal' && m.from === 'Viewer', 'answer relayed');
      const outsider = await connectAs('Outsider');
      outsider.send(JSON.stringify({ type: 'signal', to: 'Host', data: { sdp: 'evil' } }));
      outsider.send(JSON.stringify({ type: 'chat', host: 'Host', text: 'spam' }));

      // Chat + reactions reach everyone in the session.
      viewer.send(JSON.stringify({ type: 'chat', host: 'Host', text: 'nice kick!' }));
      viewer.send(JSON.stringify({ type: 'react', host: 'Host', emoji: '🔥' }));
      viewer.send(JSON.stringify({ type: 'react', host: 'Host', emoji: '<script>' }));
      await waitFor(host, (m) => m.type === 'chat' && m.text === 'nice kick!' && m.from === 'Viewer', 'chat to host');
      await waitFor(viewer, (m) => m.type === 'react' && m.emoji === '🔥', 'reaction echoed to viewer');
      await sleep(200);
      assert.ok(!host.inbox.some((m) => m.data && m.data.sdp === 'evil'), 'outsider signal must be dropped');
      assert.ok(!host.inbox.some((m) => m.text === 'spam'), 'outsider chat must be dropped');
      assert.ok(!host.inbox.some((m) => m.emoji === '<script>'), 'unknown emoji must be dropped');

      // Host disconnecting ends the stream for viewers.
      host.close();
      await waitFor(viewer, (m) => m.type === 'live-ended' && m.host === 'Host', 'live-ended');
      await until(() => !lastState(viewer).live.some((s) => s.host === 'Host'), 'live removed from state');
      viewer.close();
      outsider.close();
    });

    // ---- Step 4: comments, plugin check, follow-along ----
    await step('comments: add at a time, resolve, only the author can delete', async () => {
      const p = await getHook();
      const c = await lee.api.addComment(p.id, 1, 12.34, 'kick too loud here');
      assert.strictEqual(c.t, 12.3);
      await kim.api.addComment(p.id, 1, null, 'love the whole thing');
      await assert.rejects(kim.api.addComment(p.id, 1, 5, '   '), /empty/);
      await kim.api.updateComment(p.id, 1, c.id, { resolved: true });
      let v = (await getHook()).versions[0];
      assert.strictEqual(v.comments.length, 2);
      assert.strictEqual(v.comments[0].resolved, true);
      assert.strictEqual(v.comments[0].resolvedBy, 'Kim');
      await assert.rejects(kim.api.updateComment(p.id, 1, c.id, { remove: true }), /your own/);
      await lee.api.updateComment(p.id, 1, c.id, { remove: true });
      v = (await getHook()).versions[0];
      assert.deepStrictEqual(v.comments.map((x) => x.text), ['love the whole thing']);
    });

    await step('plugin check: reads plugins from an .flp and finds who is missing what', async () => {
      const { readPlugins } = require('../app/lib/flp');
      // Build a small .flp by hand: one VST3 (Serum 2 via the wrapper) and one FL plugin.
      const varEv = (id, data) => {
        const size = [];
        let n = data.length;
        do {
          size.push((n & 0x7f) | (n > 0x7f ? 0x80 : 0));
          n >>= 7;
        } while (n);
        return Buffer.concat([Buffer.from([id, ...size]), data]);
      };
      const u16 = (s) => Buffer.from(s + '\0', 'utf16le');
      const rec = (id, str) => {
        const v = Buffer.from(str, 'utf8');
        const h = Buffer.alloc(12);
        h.writeUInt32LE(id, 0);
        h.writeBigUInt64LE(BigInt(v.length), 4);
        return Buffer.concat([h, v]);
      };
      const kind = Buffer.alloc(4);
      kind.writeUInt32LE(10, 0);
      const wrapper = Buffer.concat([kind, rec(54, 'Serum2'), rec(56, 'Xfer Records'), rec(55, 'C:\\VST3\\Serum2.vst3')]);
      const evs = Buffer.concat([
        varEv(199, Buffer.from('24.1.0\0', 'latin1')),
        Buffer.from([64, 0, 0]),
        varEv(201, u16('Fruity Wrapper')),
        varEv(213, wrapper),
        Buffer.from([64, 1, 0]),
        varEv(201, u16('Fruity Reeverb 2')),
      ]);
      const hdr = Buffer.alloc(14);
      hdr.write('FLhd', 0, 'latin1');
      hdr.writeUInt32LE(6, 4);
      const dt = Buffer.alloc(8);
      dt.write('FLdt', 0, 'latin1');
      dt.writeUInt32LE(evs.length, 4);
      const flp = Buffer.concat([hdr, dt, evs]);
      const pl = readPlugins(flp);
      assert.deepStrictEqual(pl.map((x) => [x.name, x.format]), [['Serum2', 'VST3'], ['Fruity Reeverb 2', 'native']]);
      assert.strictEqual(pl[0].vendor, 'Xfer Records');

      const p = await getHook();
      await lee.api.setVersionPlugins(p.id, 3, [{ name: 'Serum2', vendor: 'Xfer', format: 'VST3', file: 'serum2' }, { name: 'StudioVerse Audio Effects Stere', format: 'VST' }]);
      await kim.api.setMyPlugins(['serum 2', 'studioverse audio effects stereo']); // FL's own names
      await lee.api.setMyPlugins(['valhallavintageverb']);
      const c = await connectAs('Checker');
      await waitFor(c, (m) => m.type === 'state', 'state');
      const check = lastState(c).pluginCheck[p.id];
      c.close();
      assert.strictEqual(check.n, 3);
      assert.deepStrictEqual(check.missing.Kim, [], 'Kim has both (names differ only in spacing / truncation)');
      assert.deepStrictEqual(check.missing.Lee, ['Serum2', 'StudioVerse Audio Effects Stere']);
      await assert.rejects(sam.api.setVersionPlugins(p.id, 3, []), /Not allowed/);
    });

    await step('follow-along: FL state is relayed to others and cleared when the sender leaves', async () => {
      const a = await connectAs('Producer');
      const b = await connectAs('Friend');
      await waitFor(b, (m) => m.type === 'state', 'state');
      a.send(JSON.stringify({ type: 'follow', projectId: hook.id, state: { bpm: 140, playing: true, pattern: 2 } }));
      await waitFor(b, (m) => m.type === 'follow' && m.from === 'Producer' && m.entry.state.bpm === 140, 'follow relayed');
      assert.ok(!a.inbox.some((m) => m.type === 'follow'), 'sender does not get its own state back');
      const late = await connectAs('Latecomer');
      await waitFor(late, (m) => m.type === 'state' && m.follow.some((f) => f.from === 'Producer'), 'snapshot includes follow');
      a.close();
      await waitFor(b, (m) => m.type === 'follow' && m.from === 'Producer' && m.entry === null, 'cleared on disconnect');
      b.close();
      late.close();
    });

    await step('hosting from the app: startServer() runs in-process, checks the key, and closes cleanly', async () => {
      const { startServer } = require('../server/server.js');
      const dir = path.join(tmp, 'hosted');
      const h = await startServer({ port: 0, groupKey: 'host-key-123', dataDir: dir });
      const hostApi = new Api({ serverUrl: `http://127.0.0.1:${h.port}`, groupKey: 'host-key-123', name: 'Host' });
      assert.deepStrictEqual(await hostApi.listProjects(), []);
      const bad = new Api({ serverUrl: `http://127.0.0.1:${h.port}`, groupKey: 'wrong', name: 'X' });
      await assert.rejects(bad.listProjects(), /key/i);
      await assert.rejects(startServer({ port: h.port, groupKey: 'k', dataDir: dir }), (e) => e.code === 'EADDRINUSE');
      await h.close();
      await assert.rejects(hostApi.listProjects());
      assert.throws(() => startServer({ port: 0 }), /group key/);
    });

    kim.sync.stopAll();
    sam.sync.stopAll();
    alex.sync.stopAll();
    console.log(`\nAll ${passed} checks passed.`);
  } finally {
    srv.kill();
    await sleep(200);
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {}
  }
}

main().catch((e) => {
  console.error('\nFAILED:', e);
  process.exit(1);
});
