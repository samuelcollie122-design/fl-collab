// Where FL Studio keeps its user data (scripts, plugin database...).
// Not always Documents\Image-Line: OneDrive can move Documents, and FL lets you pick another folder.
// FL records the real location in the registry, so read it from there.
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

function regValue(key, name) {
  if (process.platform !== 'win32') return null;
  try {
    const out = execFileSync('reg', ['query', key, '/v', name], {
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const line = out.split(/\r?\n/).find((l) => l.trim().startsWith(name + ' ') || l.trim().startsWith(name + '\t'));
    const m = line && line.match(/REG_(?:EXPAND_)?SZ\s+(.+)$/);
    if (!m) return null;
    return m[1].trim().replace(/%([^%]+)%/g, (all, v) => process.env[v] || all);
  } catch {
    return null;
  }
}

/** The user's Documents folder (follows OneDrive and other redirects). */
function documentsDir() {
  return (
    regValue('HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders', 'Personal') ||
    path.join(os.homedir(), 'Documents')
  );
}

let cached = null;

/** e.g. C:\Users\me\OneDrive\Documents\Image-Line\FL Studio */
function flUserDir() {
  if (!cached) {
    const shared = regValue('HKCU\\Software\\Image-Line\\Shared\\Paths', 'Shared data');
    cached = path.join(shared || path.join(documentsDir(), 'Image-Line'), 'FL Studio');
  }
  return cached;
}

module.exports = { flUserDir, documentsDir };
