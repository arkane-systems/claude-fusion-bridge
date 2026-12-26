// Validate the manifest and build dist/claude-fusion-bridge-<version>.mcpb.

import { execSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (name) => JSON.parse(readFileSync(new URL(`../${name}`, import.meta.url), 'utf8'));
const { name, version } = read('manifest.json');
if (read('package.json').version !== version) throw new Error('manifest.json and package.json versions differ');

mkdirSync(new URL('../dist', import.meta.url), { recursive: true });
const mcpb = 'npx --yes @anthropic-ai/mcpb@2.1.2';
const options = { cwd: root, stdio: 'inherit' };
execSync(`${mcpb} validate manifest.json`, options);
execSync(`${mcpb} pack . dist/${name}-${version}.mcpb`, options);
