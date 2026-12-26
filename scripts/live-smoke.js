// Read-only check of the bridge against a real, running Fusion.
// Usage: node scripts/live-smoke.js [path to server/index.js]

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const entry = process.argv[2] ?? fileURLToPath(new URL('../server/index.js', import.meta.url));
const directory = mkdtempSync(path.join(os.tmpdir(), 'fusion-bridge-'));
const child = spawn(process.execPath, [entry], {
  env: { ...process.env, FUSION_BRIDGE_CACHE_DIR: directory },
  stdio: ['pipe', 'pipe', 'inherit'],
});
const waiting = new Map();
createInterface({ input: child.stdout }).on('line', (line) => {
  const message = JSON.parse(line);
  if (message.id === undefined) console.log(`(notification: ${message.method})`);
  waiting.get(message.id)?.(message);
});

let nextId = 1;
async function ask(method, params = {}) {
  const id = nextId++;
  const started = performance.now();
  const reply = await new Promise((resolve) => {
    waiting.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  console.log(`${method}: ${Math.round(performance.now() - started)} ms`);
  if (reply.error) throw new Error(`${method}: ${reply.error.message}`);
  return reply.result;
}

const timer = setTimeout(() => {
  console.error('Timed out');
  child.kill();
  process.exit(1);
}, 45_000);
try {
  await ask('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'smoke', version: '0' } });
  const { tools } = await ask('tools/list');
  console.log(tools.map((tool) => `  ${tool.name}`).join('\n'));
  const { resources } = await ask('resources/list');
  console.log(`  ${resources.length} resources`);
  const status = await ask('tools/call', { name: 'fusion_status', arguments: {} });
  console.log(`  ${status.content[0].text}`);
  if (tools.length <= 2) throw new Error('No Fusion tools were listed; is Fusion running with its MCP server on?');
  if (resources.length) {
    const { contents } = await ask('resources/read', { uri: resources[0].uri });
    console.log(`  read ${contents[0].uri} (${contents[0].text.length} characters)`);
  }
  console.log('OK');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  clearTimeout(timer);
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.stdin.end();
  await exited;
  rmSync(directory, { recursive: true, force: true });
}
