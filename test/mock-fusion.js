// Imitates the MCP server in Fusion: sessions, its error replies, and ways to misbehave.

import http from 'node:http';
import { randomUUID } from 'node:crypto';

export const TOOLS = [
  { name: 'fusion_mcp_read', description: 'Read', inputSchema: { type: 'object' } },
  { name: 'fusion_mcp_execute', description: 'Execute', inputSchema: { type: 'object' } },
];
export const RESOURCES = [{ uri: 'resource://mcp.example', name: 'example' }];

export class MockFusion {
  sessions = new Map();
  log = []; // every JSON-RPC message accepted, in order
  tools = TOOLS;
  onCall = null; // (message, response) => true if it dealt with the response itself
  hang = false;

  async start(port = 0) {
    this.server = http.createServer((request, response) => this.#handle(request, response));
    await new Promise((resolve) => this.server.listen(port, '127.0.0.1', resolve));
    this.port = this.server.address().port;
    return this;
  }

  async stop() {
    this.sessions.clear();
    if (!this.server?.listening) return;
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }

  count(method) {
    return this.log.filter((message) => message.method === method).length;
  }

  async #handle(request, response) {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    if (this.hang) return;
    const json = (status, value, headers = {}) => {
      response.writeHead(status, { 'Content-Type': 'application/json', ...headers });
      response.end(value === undefined ? undefined : JSON.stringify(value));
    };
    const sessionId = request.headers['mcp-session-id'];
    if (request.method === 'DELETE') {
      this.log.push({ method: 'DELETE' });
      return json(this.sessions.delete(sessionId) ? 200 : 404, {});
    }
    const message = JSON.parse(Buffer.concat(chunks));
    const reply = (result) => json(200, { jsonrpc: '2.0', id: message.id, result });

    if (message.method === 'initialize') {
      this.log.push(message);
      const id = randomUUID();
      this.sessions.set(id, { ready: false });
      const result = {
        protocolVersion: message.params.protocolVersion,
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: 'Mock Fusion', version: '1' },
      };
      return json(200, { jsonrpc: '2.0', id: message.id, result }, { 'MCP-Session-Id': id });
    }
    if (!sessionId) return json(400, { error: 'Missing MCP-Session-Id header' });
    const session = this.sessions.get(sessionId);
    if (!session) return json(404, { error: 'Session not found' });
    this.log.push(message);
    if (message.id === undefined) {
      if (message.method === 'notifications/initialized') session.ready = true;
      return json(202);
    }
    if (!session.ready) {
      return json(200, { jsonrpc: '2.0', id: message.id, error: { code: -32600, message: 'Session not initialized.' } });
    }
    switch (message.method) {
      case 'tools/list':
        // Two pages, so that paging gets exercised.
        return message.params.cursor
          ? reply({ tools: this.tools.slice(1) })
          : reply({ tools: this.tools.slice(0, 1), nextCursor: 'more' });
      case 'resources/list':
        return reply({ resources: RESOURCES });
      case 'resources/read':
        return reply({ contents: [{ uri: message.params.uri, text: 'contents' }] });
      case 'tools/call':
        if (this.onCall?.(message, response)) return;
        return reply({ content: [{ type: 'text', text: JSON.stringify(message.params) }], extra: 'kept' });
      default:
        return json(200, { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'not found' } });
    }
  }
}

/** A port that nothing is listening on. */
export async function freePort() {
  const mock = await new MockFusion().start();
  await mock.stop();
  return mock.port;
}

export async function until(condition, what = 'condition') {
  const deadline = Date.now() + 5_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
