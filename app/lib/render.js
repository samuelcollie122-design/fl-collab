// Renders an .flp to MP3 with FL Studio's command line: FL64.exe /R"<out>" /Emp3 "<project.flp>"
// This only works while FL Studio is closed: with FL open, the command is handed to the
// running window and nothing gets rendered. So callers check isRunning() first.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');

const RENDER_TIMEOUT_MS = 10 * 60 * 1000;

/** Find FL64.exe in the usual install places; newest version wins. */
function findFL() {
  const roots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(Boolean);
  const found = [];
  for (const r of roots) {
    const il = path.join(r, 'Image-Line');
    let dirs = [];
    try {
      dirs = fs.readdirSync(il).filter((d) => /^FL Studio/i.test(d));
    } catch {
      continue;
    }
    for (const d of dirs) {
      const exe = path.join(il, d, 'FL64.exe');
      if (fs.existsSync(exe)) found.push(exe);
    }
  }
  const year = (p) => Number((p.match(/FL Studio (\d+)/i) || [])[1] || 0);
  found.sort((a, b) => year(b) - year(a));
  return found[0] || null;
}

/** True if any FL Studio window is open. */
function isRunning() {
  return new Promise((resolve) => {
    execFile('tasklist', ['/NH', '/FO', 'CSV'], { windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, out) => {
      if (err) return resolve(false);
      resolve(/"FL64( \(scaled\))?\.exe"/i.test(out));
    });
  });
}

function findMp3(dir) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (ent.name === 'src') continue;
      const f = findMp3(p);
      if (f) return f;
    } else if (ent.name.toLowerCase().endsWith('.mp3') && fs.statSync(p).size > 0) {
      return p;
    }
  }
  return null;
}

/**
 * Render a project to MP3. Resolves with the MP3 path (inside a temp folder the caller removes).
 * FL ignores the /R output path when the .flp sits in a folder with the same name as the song
 * ("Song\Song.flp", which is how projects are stored here), so we render from a copy of the
 * project folder under a neutral name, and then look for the MP3 anywhere in the temp folder.
 */
function render(flExe, flpPath, projectDir) {
  return new Promise((resolve, reject) => {
    if (!flExe || !fs.existsSync(flExe)) return reject(new Error('FL Studio not found. Set its location in Settings.'));
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flcollab-render-'));
    const srcDir = path.join(outDir, 'src');
    const root = projectDir || path.dirname(flpPath);
    try {
      fs.cpSync(root, srcDir, {
        recursive: true,
        filter: (s) => !/[\\/](backup|\.old|\.view|\.previews)$/i.test(s),
      });
      // Copies of read-only files stay read-only; that's fine for rendering.
    } catch (e) {
      return reject(new Error(`Couldn't prepare the project for rendering: ${e.message}`));
    }
    flpPath = path.join(srcDir, path.relative(root, flpPath));
    const outBase = path.join(outDir, 'out', 'preview');
    fs.mkdirSync(path.dirname(outBase), { recursive: true });
    // FL parses its own command line, so the quoting has to be exactly this.
    const args = [`/R"${outBase}"`, '/Emp3', `"${flpPath}"`];
    const child = spawn(flExe, args, { windowsVerbatimArguments: true, windowsHide: true });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('Rendering took longer than 10 minutes and was stopped'));
    }, RENDER_TIMEOUT_MS);
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('exit', () => {
      clearTimeout(timer);
      const mp3 = findMp3(outDir);
      if (mp3) return resolve(mp3);
      fs.rm(outDir, { recursive: true, force: true }, () => {});
      reject(new Error('FL Studio finished without producing an MP3 (was FL open?)'));
    });
  });
}

module.exports = { findFL, isRunning, render };
