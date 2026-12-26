#!/usr/bin/env node
// Entry point: MCP over stdio on one side, Fusion's local HTTP server on the other.

import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { Bridge } from './bridge.js';
import { Catalogue } from './catalogue.js';
import { isFusionRunning, launchFusion } from './fusion.js';
import { Upstream } from './upstream.js';

const DEFAULT_PORT = 27182;

function readPort(value) {
  const port = Number(value);
  if (Number.isInteger(port) && port > 0 && port <= 65535) return port;
  // An unset optional setting can arrive as an unexpanded "${user_config.port}".
  if (value && !value.startsWith('${')) console.error(`Ignoring invalid port "${value}"; using ${DEFAULT_PORT}`);
  return DEFAULT_PORT;
}

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const serverInfo = { name: 'claude-fusion-bridge', version };
const upstream = new Upstream({ port: readPort(process.env.FUSION_MCP_PORT), clientInfo: serverInfo });
const catalogue = new Catalogue();
await catalogue.load();

const bridge = new Bridge({
  upstream,
  catalogue,
  serverInfo,
  fusion: { isRunning: isFusionRunning, launch: launchFusion },
  send: (message) => process.stdout.write(`${JSON.stringify(message)}\n`),
});

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  await upstream.close();
  process.exit(0);
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on('line', (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    process.stdout.write('{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error"}}\n');
    return;
  }
  bridge.receive(message);
});
lines.on('close', stop);
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
process.stdout.on('error', stop);

console.error(`Fusion bridge ${version} ready; will use port ${upstream.port} when needed`);
