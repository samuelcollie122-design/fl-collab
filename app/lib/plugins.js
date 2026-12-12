// Plugin check helpers:
//  - installedKeys(): what plugins FL Studio knows are installed on this PC (from its plugin database)
//  - projectPlugins(): which third-party plugins an .flp uses
const fs = require('fs');
const os = require('os');
const path = require('path');
const { readPlugins } = require('./flp');

const pluginKey = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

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
  keys.delete('');
  return [...keys];
}

/** Third-party plugins an .flp uses (FL's own plugins are left out: everyone with FL has them). */
function projectPlugins(flpPath) {
  return readPlugins(fs.readFileSync(flpPath))
    .filter((p) => p.format !== 'native')
    .map((p) => ({ name: p.name, vendor: p.vendor, format: p.format, file: p.file || '' }));
}

module.exports = { installedKeys, projectPlugins, pluginKey, pluginDbDir };
