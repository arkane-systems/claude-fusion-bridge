// Runs the real entry point as Claude Desktop does.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { freePort, MockFusion, until } from './mock-fusion.js';

const ENTRY = fileURLToPath(new URL('../server/index.js', import.meta.url));

test('one process survives Fusion being closed, opened, and closed again', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'fusion-bridge-'));
  const port = await freePort();
  const mock = new MockFusion();
  const child = spawn(process.execPath, [ENTRY], {
    env: { ...process.env, FUSION_MCP_PORT: String(port), FUSION_BRIDGE_CACHE_DIR: directory },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  t.after(async () => {
    child.kill();
    await mock.stop();
    await rm(directory, { recursive: true, force: true });
  });

  const received = [];
  createInterface({ input: child.stdout }).on('line', (line) => received.push(JSON.parse(line)));
  const ask = async (id, method, params) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    await until(() => received.some((message) => message.id === id), method);
    return received.find((message) => message.id === id);
  };
  const callTool = (id) => ask(id, 'tools/call', { name: 'fusion_mcp_read', arguments: {} });

  assert.ok((await ask(1, 'initialize', { protocolVersion: '2025-06-18' })).result);
  assert.equal((await callTool(2)).result.isError, true);
  await mock.start(port);
  assert.ok(!(await callTool(3)).result.isError);
  await mock.stop();
  assert.equal((await callTool(4)).result.isError, true);
  await mock.start(port);
  assert.ok(!(await callTool(5)).result.isError);

  child.stdin.write('not json\n');
  await until(() => received.some((message) => message.error?.code === -32700), 'the parse error');

  const exited = once(child, 'exit');
  child.stdin.end();
  assert.deepEqual(await exited, [0, null]);
  assert.equal(mock.count('DELETE'), 1, 'ends its session on the way out');
});
