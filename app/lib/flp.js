// Minimal reader for FL Studio .flp files: finds the plugins a project uses.
// Format: "FLhd" header chunk, then "FLdt" chunk containing a stream of events.
// Event id ranges: 0-63 = 1-byte value, 64-127 = 2 bytes, 128-191 = 4 bytes,
// 192-255 = variable length (7-bit varint size, then data).
const TEXT = 192;
const DATA = 208;
const EV_VERSION = TEXT + 7; // 199: FL version string
const EV_PLUGIN_INTERNAL = TEXT + 9; // 201: plugin's internal name ("Fruity Wrapper" for VST/CLAP)
const EV_PLUGIN_NAME = TEXT + 11; // 203: name shown in FL (user can rename)
const EV_NEW_CHANNEL = 64; // a new channel starts
const EV_PLUGIN_DATA = DATA + 5; // 213: plugin state; for the wrapper, has the VST's name/vendor/path
const EV_MIXER_SLOT = 98; // 2-byte event: effect slot index on a mixer insert

function* events(buf) {
  if (buf.length < 22 || buf.toString('latin1', 0, 4) !== 'FLhd') throw new Error('Not an FL Studio project');
  const hdrLen = buf.readUInt32LE(4);
  let p = 8 + hdrLen;
  if (buf.toString('latin1', p, p + 4) !== 'FLdt') throw new Error('Damaged FL Studio project');
  const end = Math.min(buf.length, p + 8 + buf.readUInt32LE(p + 4));
  p += 8;
  while (p < end) {
    const id = buf[p++];
    if (id < 64) {
      yield { id, value: buf[p] };
      p += 1;
    } else if (id < 128) {
      yield { id, value: buf.readUInt16LE(p) };
      p += 2;
    } else if (id < 192) {
      yield { id, value: buf.readUInt32LE(p) };
      p += 4;
    } else {
      let size = 0;
      let shift = 0;
      let b;
      do {
        b = buf[p++];
        size |= (b & 0x7f) << shift;
        shift += 7;
      } while (b & 0x80 && shift < 35);
      yield { id, data: buf.subarray(p, p + size) };
      p += size;
    }
  }
}

function decodeText(data, utf16) {
  let s = utf16 ? data.toString('utf16le') : data.toString('latin1');
  return s.replace(/\0+$/, '').trim();
}

// The wrapper's plugin data: u32 kind, then records of { u32 id, u64 size, bytes }.
function parseWrapper(data) {
  const out = {};
  if (data.length < 4) return out;
  const kind = data.readUInt32LE(0);
  if (kind !== 8 && kind !== 10 && kind !== 11 && kind !== 12) return out;
  let p = 4;
  while (p + 12 <= data.length) {
    const id = data.readUInt32LE(p);
    const size = Number(data.readBigUInt64LE(p + 4));
    p += 12;
    if (size < 0 || p + size > data.length) break;
    const v = data.subarray(p, p + size);
    if (id === 54) out.name = v.toString('utf8').replace(/\0+$/, '');
    else if (id === 55) out.path = v.toString('utf8').replace(/\0+$/, '');
    else if (id === 56) out.vendor = v.toString('utf8').replace(/\0+$/, '');
    p += size;
  }
  return out;
}

/**
 * List the plugins used in an .flp.
 * Returns [{ name, vendor, format: 'VST'|'VST3'|'CLAP'|'native', count }], one entry per plugin.
 */
function readPlugins(buf) {
  let utf16 = true;
  const found = new Map();
  let internal = null;
  for (const ev of events(buf)) {
    if (ev.id === EV_VERSION) {
      const v = ev.data.toString('latin1').replace(/\0/g, '');
      const major = parseFloat(v);
      utf16 = !(major < 11.5);
    } else if (ev.id === EV_NEW_CHANNEL || ev.id === EV_MIXER_SLOT) {
      internal = null;
    } else if (ev.id === EV_PLUGIN_INTERNAL) {
      internal = decodeText(ev.data, utf16);
      if (internal && internal !== 'Fruity Wrapper') add(found, { name: internal, vendor: 'Image-Line', format: 'native' });
    } else if (ev.id === EV_PLUGIN_DATA && internal === 'Fruity Wrapper') {
      const w = parseWrapper(ev.data);
      if (w.name) {
        const path = (w.path || '').toLowerCase();
        const format = path.endsWith('.vst3') ? 'VST3' : path.endsWith('.clap') ? 'CLAP' : 'VST';
        const file = path ? path.split(/[\\/]/).pop().replace(/\.(vst3|dll|clap)$/i, '') : '';
        add(found, { name: w.name, vendor: w.vendor || '', format, file });
      }
      internal = null;
    }
  }
  return [...found.values()].sort((a, b) => (a.format === 'native') - (b.format === 'native') || a.name.localeCompare(b.name));
}

function add(map, p) {
  const key = `${p.format}:${p.name.toLowerCase()}`;
  const cur = map.get(key);
  if (cur) cur.count++;
  else map.set(key, { ...p, count: 1 });
}

module.exports = { readPlugins, events };
