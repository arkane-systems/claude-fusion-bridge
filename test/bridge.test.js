import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { Bridge } from '../server/bridge.js';
import { Catalogue } from '../server/catalogue.js';
import { Upstream } from '../server/upstream.js';
import { freePort, MockFusion, RESOURCES, TOOLS, until } from './mock-fusion.js';

const REMOTE = TOOLS.map((tool) => tool.name);
const LOCAL = ['fusion_status', 'fusion_launch'];
const STAND_INS = ['fusion_tools', 'fusion_call'];

let mock, port, directory, sent, fusion, bridge, nextId;

/** Build a bridge as a new Claude session would, sharing the cache directory. */
async function newBridge(timing = {}) {
  sent = [];
  nextId = 1;
  const catalogue = new Catalogue(directory);
  await catalogue.load();
  bridge = new Bridge({
    upstream: new Upstream({ port, clientInfo: { name: 'test', version: '0' }, handshakeTimeoutMs: 200 }),
    catalogue,
    fusion,
    send: (message) => sent.push(message),
    serverInfo: { name: 'test', version: '0' },
    timing: { pollMs: 10, launchMs: 300, alreadyRunningMs: 50, firstListMs: 1_000, ...timing },
  });
}

async function ask(method, params) {
  const id = nextId++;
  await bridge.receive({ jsonrpc: '2.0', id, method, params });
  return sent.find((message) => message.id === id);
}
const call = async (name, args = {}) => (await ask('tools/call', { name, arguments: args })).result;
const listNames = async () => (await ask('tools/list')).result.tools.map((tool) => tool.name);
const notified = (method) => sent.filter((message) => message.method === method).length;

beforeEach(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), 'fusion-bridge-'));
  mock = new MockFusion();
  port = await freePort();
  fusion = { running: false, launches: 0, isRunning: async () => fusion.running, launch: async () => void fusion.launches++ };
  await newBridge();
});
afterEach(async () => {
  await bridge.upstream.close();
  await mock.stop();
  await rm(directory, { recursive: true, force: true });
});

test('initialize succeeds without Fusion and echoes a supported protocol version', async () => {
  const { result } = await ask('initialize', { protocolVersion: '2025-06-18' });
  assert.equal(result.protocolVersion, '2025-06-18');
  assert.deepEqual(result.capabilities, { tools: { listChanged: true }, resources: { listChanged: true } });
  assert.equal((await ask('initialize', { protocolVersion: '1999-01-01' })).result.protocolVersion, '2025-11-25');
});

test('with Fusion closed and nothing saved, the stand-ins are listed', async () => {
  assert.deepEqual(await listNames(), [...LOCAL, ...STAND_INS]);
  assert.deepEqual((await ask('resources/list')).result.resources, []);
});

test('with Fusion open, all pages of its tools are listed', async () => {
  await mock.start(port);
  assert.deepEqual(await listNames(), [...LOCAL, ...REMOTE]);
  assert.deepEqual((await ask('resources/list')).result.resources, RESOURCES);
});

test('a later session lists saved tools while Fusion is closed', async () => {
  await mock.start(port);
  await listNames();
  await mock.stop();
  await newBridge();
  assert.deepEqual(await listNames(), [...LOCAL, ...REMOTE]);
  assert.deepEqual((await ask('resources/list')).result.resources, RESOURCES);
});

test('a damaged cache file is ignored', async () => {
  await writeFile(path.join(directory, 'catalogue.json'), '{"tools": [tru');
  await newBridge();
  assert.deepEqual(await listNames(), [...LOCAL, ...STAND_INS]);
});

test('a changed tool list is announced once and saved', async () => {
  await mock.start(port);
  await listNames();
  await newBridge();
  mock.tools = [...TOOLS, { name: 'fusion_mcp_new', inputSchema: { type: 'object' } }];
  assert.deepEqual(await listNames(), [...LOCAL, ...REMOTE], 'answers from the saved list first');
  await until(() => notified('notifications/tools/list_changed'), 'the change notice');
  assert.equal(notified('notifications/resources/list_changed'), 0);
  assert.ok((await listNames()).includes('fusion_mcp_new'));
  assert.match(await readFile(path.join(directory, 'catalogue.json'), 'utf8'), /fusion_mcp_new/);
  assert.equal(notified('notifications/tools/list_changed'), 1);
});

test('tool calls pass through unaltered, including unknown fields', async () => {
  await mock.start(port);
  const params = { name: 'fusion_mcp_read', arguments: { text: 'Ø5 × 3 — ✓' }, _meta: { progressToken: 7 } };
  const { result } = await ask('tools/call', params);
  assert.deepEqual(JSON.parse(result.content[0].text), params);
  assert.equal(result.extra, 'kept');
});

test('concurrent first calls share one handshake', async () => {
  await mock.start(port);
  await Promise.all([call('fusion_mcp_read'), call('fusion_mcp_read'), call('fusion_mcp_read')]);
  assert.equal(mock.count('initialize'), 1);
  assert.equal(mock.count('tools/call'), 3);
});

test('a call with Fusion closed explains itself, and works once Fusion opens', async () => {
  const failed = await call('fusion_mcp_read');
  assert.equal(failed.isError, true);
  assert.match(failed.content[0].text, /not running, so nothing was sent/);
  await mock.start(port);
  assert.ok(!(await call('fusion_mcp_read')).isError);
});

test('Fusion running with its server off points to the preference', async () => {
  fusion.running = true;
  assert.match((await call('fusion_mcp_read')).content[0].text, /is running, but its MCP server.*Preferences/s);
});

test('after Fusion restarts, a call reconnects and runs exactly once', async () => {
  await mock.start(port);
  await call('fusion_mcp_execute');
  await mock.stop();
  await mock.start(port);
  mock.log = [];
  assert.ok(!(await call('fusion_mcp_execute')).isError);
  assert.equal(mock.count('tools/call'), 1);
  assert.equal(mock.count('initialize'), 1);
});

test('a call that dies midway is reported and never repeated', async () => {
  await mock.start(port);
  mock.onCall = (message, response) => (response.destroy(), true);
  const result = await call('fusion_mcp_execute');
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /may or may not have taken effect/);
  assert.equal(mock.count('tools/call'), 1);
});

test('a hung Fusion is reported as busy, with nothing sent', async () => {
  await mock.start(port);
  mock.hang = true;
  assert.match((await call('fusion_mcp_execute')).content[0].text, /did not answer.*nothing was sent/s);
});

test('progress is relayed and streamed results are understood', async () => {
  await mock.start(port);
  const progress = { jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: 7, progress: 1 } };
  mock.onCall = (message, response) => {
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.write(`event: message\ndata: ${JSON.stringify(progress)}\n\n`);
    response.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { content: [] } })}\n\n`);
    return true; // leaves the stream open
  };
  assert.deepEqual(await call('fusion_mcp_execute'), { content: [] });
  assert.deepEqual(sent.find((message) => message.method === 'notifications/progress'), progress);
});

test('cancelling tells Fusion, using its own request id, and sends no reply', async () => {
  await mock.start(port);
  mock.onCall = () => true; // never answers
  const pending = bridge.receive({ jsonrpc: '2.0', id: 'x', method: 'tools/call', params: { name: 'fusion_mcp_execute' } });
  await until(() => mock.count('tools/call'), 'the call');
  await bridge.receive({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'x' } });
  await pending;
  await until(() => mock.count('notifications/cancelled'), 'the cancellation');
  const find = (method) => mock.log.find((message) => message.method === method);
  assert.equal(find('notifications/cancelled').params.requestId, find('tools/call').id);
  assert.ok(!sent.some((message) => message.id === 'x'));
});

test('resources can be read, and fail with a protocol error when Fusion is closed', async () => {
  const uri = RESOURCES[0].uri;
  assert.match((await ask('resources/read', { uri })).error.message, /not running/);
  await mock.start(port);
  assert.equal((await ask('resources/read', { uri })).result.contents[0].text, 'contents');
});

test('fusion_status reports both states and never starts Fusion', async () => {
  assert.match((await call('fusion_status')).content[0].text, /not running/);
  await mock.start(port);
  assert.match((await call('fusion_status')).content[0].text, /available.*fusion_mcp_read/);
  assert.equal(notified('notifications/tools/list_changed'), 1);
  assert.equal(fusion.launches, 0);
});

test('fusion_launch starts Fusion and waits for its server', async () => {
  fusion.launch = async () => {
    fusion.launches++;
    setTimeout(() => mock.start(port), 50);
  };
  assert.match((await call('fusion_launch')).content[0].text, /is available/);
  assert.equal(fusion.launches, 1);
  await call('fusion_launch');
  assert.equal(fusion.launches, 1, 'does nothing when already available');
});

test('fusion_launch does not start a second copy while the first is loading', async () => {
  const first = await call('fusion_launch');
  assert.ok(!first.isError);
  assert.match(first.content[0].text, /asked to start/);
  await call('fusion_launch');
  assert.equal(fusion.launches, 1);
});

test('fusion_launch leaves a running Fusion alone', async () => {
  fusion.running = true;
  const result = await call('fusion_launch');
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Preferences/);
  assert.equal(fusion.launches, 0);
});

test('fusion_launch reports a failure to start', async () => {
  fusion.launch = async () => {
    throw new Error('Could not find Autodesk Fusion on this computer');
  };
  const result = await call('fusion_launch');
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Could not find/);
});

test('a client that never re-reads its tool list can still use Fusion on the first run', async () => {
  await listNames(); // Fusion closed, nothing saved; the only list this client ever reads
  assert.match((await call('fusion_tools')).content[0].text, /not known yet.*not running/s);
  fusion.launch = async () => mock.start(port);
  assert.match((await call('fusion_launch')).content[0].text, /through fusion_tools and fusion_call/);
  assert.match((await call('fusion_tools')).content[0].text, /- fusion_mcp_execute: Execute/);
  assert.match((await call('fusion_tools', { name: 'fusion_mcp_execute' })).content[0].text, /Input schema:\n{"type":"object"}/);
  assert.equal((await call('fusion_tools', { name: 'nope' })).isError, true);

  const inner = { name: 'fusion_mcp_execute', arguments: { x: 1 } };
  const { result } = await ask('tools/call', { name: 'fusion_call', arguments: inner, _meta: { progressToken: 7 } });
  assert.deepEqual(JSON.parse(result.content[0].text), { ...inner, _meta: { progressToken: 7 } });
  assert.equal((await ask('tools/call', { name: 'fusion_call', arguments: {} })).error.code, -32602);
});

test('fusion_status does not mention the stand-ins once Fusion tools are listed', async () => {
  await mock.start(port);
  await listNames();
  assert.doesNotMatch((await call('fusion_status')).content[0].text, /fusion_call/);
});

test('unknown methods get the standard error', async () => {
  assert.equal((await ask('prompts/list')).error.code, -32601);
});
