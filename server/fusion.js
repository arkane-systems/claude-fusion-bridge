// Finding and starting the Fusion application itself.

import { execFile, spawn } from 'node:child_process';
import { readdir, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** True or false, or null if it can't be determined. */
export async function isFusionRunning() {
  try {
    if (process.platform === 'win32') {
      const tasklist = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tasklist.exe');
      const { stdout } = await run(tasklist, ['/NH', '/FO', 'CSV', '/FI', 'IMAGENAME eq Fusion360.exe'], {
        windowsHide: true,
        timeout: 5_000,
      });
      return stdout.includes('Fusion360.exe');
    }
    if (process.platform === 'darwin') {
      await run('/usr/bin/pgrep', ['-f', 'Autodesk Fusion.*/Contents/MacOS/'], { timeout: 5_000 });
      return true;
    }
  } catch (error) {
    if (process.platform === 'darwin' && error.code === 1) return false; // pgrep: no match
  }
  return null;
}

/** Start Fusion. Resolves once it has been asked to start; throws if it can't be found. */
export async function launchFusion() {
  if (process.platform === 'win32') {
    const target = (await findShortcut()) ?? (await findLauncher());
    if (!target) throw new Error('Could not find Autodesk Fusion on this computer');
    // Through Explorer, so that Fusion belongs to the desktop and not to
    // Claude, and doesn't close when this extension stops.
    const explorer = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'explorer.exe');
    await new Promise((resolve, reject) => {
      const child = spawn(explorer, [target], { detached: true, stdio: 'ignore' });
      child.once('error', reject);
      child.once('spawn', resolve);
      child.unref();
    });
    return;
  }
  if (process.platform === 'darwin') {
    try {
      await run('/usr/bin/open', ['-a', 'Autodesk Fusion']);
    } catch {
      await run('/usr/bin/open', ['-a', 'Autodesk Fusion 360']);
    }
    return;
  }
  throw new Error(`Autodesk Fusion doesn't run on ${process.platform}`);
}

async function findShortcut() {
  const roots = [
    process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming'),
    process.env.ProgramData ?? 'C:\\ProgramData',
  ];
  for (const root of roots) {
    const programs = path.join(root, 'Microsoft', 'Windows', 'Start Menu', 'Programs');
    for (const directory of [path.join(programs, 'Autodesk'), programs]) {
      const names = await readdir(directory).catch(() => []);
      const name = names.find((candidate) => /^Autodesk Fusion( 360)?\.lnk$/i.test(candidate));
      if (name) return path.join(directory, name);
    }
  }
  return null;
}

async function findLauncher() {
  const local = process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local');
  const production = path.join(local, 'Autodesk', 'webdeploy', 'production');
  let newest = null;
  for (const name of await readdir(production).catch(() => [])) {
    const file = path.join(production, name, 'FusionLauncher.exe');
    const info = await stat(file).catch(() => null);
    if (info && (!newest || info.mtimeMs > newest.modified)) newest = { file, modified: info.mtimeMs };
  }
  return newest?.file ?? null;
}
