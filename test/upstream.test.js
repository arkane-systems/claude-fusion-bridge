import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { takeSseMessages, Upstream } from '../server/upstream.js';

test('SSE messages survive being split at any point', () => {
  const stream = ': comment\r\n\r\nevent: message\r\ndata: {"a":\r\ndata: 1}\r\n\r\ndata: {"b":2}\n\n';
  for (let cut = 0; cut <= stream.length; cut++) {
    const first = takeSseMessages(stream.slice(0, cut));
    const second = takeSseMessages(first.rest + stream.slice(cut));
    assert.deepEqual([...first.messages, ...second.messages], [{ a: 1 }, { b: 2 }], `cut at ${cut}`);
  }
});

test('some other web server on the port is rejected', async () => {
  const server = http.createServer((request, response) => response.end('<html>hello</html>'));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const upstream = new Upstream({ port: server.address().port, clientInfo: {} });
  await assert.rejects(upstream.request('tools/call'), { kind: 'rejected' });
  server.close();
});
