// The last tool and resource lists Fusion gave us, kept on disk so that Claude
// can be told what Fusion offers while Fusion is closed.

import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export function defaultCacheDir(env = process.env, platform = process.platform, home = os.homedir()) {
  if (env.FUSION_BRIDGE_CACHE_DIR) return env.FUSION_BRIDGE_CACHE_DIR;
  const base =
    platform === 'win32'
      ? (env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local'))
      : platform === 'darwin'
        ? path.join(home, 'Library', 'Caches')
        : (env.XDG_CACHE_HOME ?? path.join(home, '.cache'));
  return path.join(base, 'claude-fusion-bridge');
}

export class Catalogue {
  tools = null;
  resources = null;

  constructor(directory = defaultCacheDir()) {
    this.file = path.join(directory, 'catalogue.json');
  }

  /** Read the saved lists. A missing or damaged file just means "nothing known yet". */
  async load() {
    try {
      const saved = JSON.parse(await readFile(this.file, 'utf8'));
      if (Array.isArray(saved.tools) && Array.isArray(saved.resources)) {
        this.tools = saved.tools;
        this.resources = saved.resources;
      }
    } catch {
      // Nothing usable.
    }
  }

  /** Adopt new lists; returns which of them changed. */
  async update({ tools, resources }) {
    const changed = {
      tools: JSON.stringify(tools) !== JSON.stringify(this.tools),
      resources: JSON.stringify(resources) !== JSON.stringify(this.resources),
    };
    this.tools = tools;
    this.resources = resources;
    if (changed.tools || changed.resources) await this.#save();
    return changed;
  }

  async #save() {
    // Several Claude sessions may run a bridge each, so replace the file atomically.
    const temporary = `${this.file}.${process.pid}.tmp`;
    try {
      await mkdir(path.dirname(this.file), { recursive: true });
      await writeFile(temporary, JSON.stringify({ tools: this.tools, resources: this.resources }));
      await rename(temporary, this.file);
    } catch (error) {
      console.error(`Could not save the tool list: ${error.message}`);
      await rm(temporary, { force: true }).catch(() => {});
    }
  }
}
