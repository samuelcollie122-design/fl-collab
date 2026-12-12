// Plugin check helpers:
//  - installedKeys(): what plugins FL Studio knows are installed on this PC (from its plugin database)
//  - projectPlugins(): which third-party plugins an .flp uses
const fs = require('fs');
const os = require('os');
const path = require('path');
const { readPlugins } = require('./flp');

const pluginKey = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
// Our own streaming plugin passes audio through unchanged, so a song never needs it.
const OWN_PLUGIN = 'flcollabstreamout';

// Standard plugin folders, checked as well as FL's plugin database (which only lists plugins FL has scanned).
function pluginFolders() {
  const pf = process.env.ProgramFiles || 'C:\\Program Files';
  const cf = process.env.CommonProgramFiles || path.join(pf, 'Common Files');
  return [
    path.join(cf, 'VST3'),
    path.join(cf, 'VST2'),
    path.join(cf, 'CLAP'),
    path.join(pf, 'VSTPlugins'),
    path.join(pf, 'Steinberg', 'VSTPlugins'),
    path.join(cf, 'Steinberg', 'VST2'),
  ];
}

function scanFolder(dir, keys, depth = 0, budget = { n: 20000 }) {
  let ents = [];
  try {
    ents = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of ents) {
    if (--budget.n < 0) return;
    const m = e.name.match(/^(.*)\.(vst3|dll|clap)$/i);
    if (m) keys.add(pluginKey(m[1])); // a .vst3 bundle is a folder: count it and don't look inside
    else if (e.isDirectory() && depth < 4) scanFolder(path.join(dir, e.name), keys, depth + 1, budget);
  }
}

function pluginDbDir() {
  return path.join(os.homedir(), 'Documents', 'Image-Line', 'FL Studio', 'Presets', 'Plugin database', 'Installed');
}

/** Names FL uses for every installed plugin (display name, file name), normalised. */
function installedKeys(dbDir = pluginDbDir()) {
  const keys = new Set();
  const walk = (d) => {
    let ents = [];
    try {
      ents = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.toLowerCase().endsWith('.nfo')) {
        let text = '';
        try {
          text = fs.readFileSync(p, 'utf8');
        } catch {
          continue;
        }
        keys.add(pluginKey(e.name.slice(0, -4)));
        for (const line of text.split(/\r?\n/)) {
          const m = line.match(/^(ps_name|ps_file_name_\d+|ps_file_filename_\d+)=(.*)$/);
          if (!m) continue;
          const v = m[1].startsWith('ps_file_filename') ? path.win32.basename(m[2]).replace(/\.(vst3|dll|clap)$/i, '') : m[2];
          if (v) keys.add(pluginKey(v));
        }
      }
    }
  };
  walk(dbDir);
  for (const d of pluginFolders()) scanFolder(d, keys);
  keys.delete('');
  return [...keys];
}

/** Third-party plugins an .flp uses (FL's own plugins are left out: everyone with FL has them). */
function projectPlugins(flpPath) {
  return readPlugins(fs.readFileSync(flpPath))
    .filter((p) => p.format !== 'native' && pluginKey(p.name) !== OWN_PLUGIN && pluginKey(p.file) !== OWN_PLUGIN)
    .map((p) => ({ name: p.name, vendor: p.vendor, format: p.format, file: p.file || '' }));
}

module.exports = { installedKeys, projectPlugins, pluginKey, pluginDbDir, OWN_PLUGIN };
