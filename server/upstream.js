// A small MCP Streamable HTTP client for the server inside Fusion.
//
// Hand-written rather than built on an SDK because the bridge has to know one
// thing SDKs hide: whether a failed request could have reached Fusion. A
// modelling command that never left can be retried; one that did must not be.

import http from 'node:http';

export const LATEST_PROTOCOL = '2025-11-25';

/**
 * kind:
 *   unreachable  nothing is listening; the request was not sent
 *   unresponsive the handshake got no answer; the request was not sent
 *   rejected     an unexpected HTTP or handshake reply; the request was refused
 *   interrupted  the connection failed after sending; the outcome is unknown
 *   cancelled    the client gave up on the request
 */
export class UpstreamError extends Error {
  constructor(kind, message) {
    super(message);
    this.name = 'UpstreamError';
    this.kind = kind;
  }
}

/** Pull complete SSE events out of a buffer; returns the parsed messages and the remainder. */
export function takeSseMessages(buffer) {
  const events = buffer.split(/\r?\n\r?\n/);
  const rest = events.pop();
  const messages = [];
  for (const event of events) {
    const data = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).replace(/^ /, ''))
      .join('\n');
    if (data) messages.push(JSON.parse(data));
  }
  return { messages, rest };
}

export class Upstream {
  #session = null;
  #connecting = null;
  #nextId = 1;

  constructor({ port, clientInfo, handshakeTimeoutMs = 10_000 }) {
    this.port = port;
    this.clientInfo = clientInfo;
    this.handshakeTimeoutMs = handshakeTimeoutMs;
  }

  /** Open a session if there isn't one. Concurrent callers share one handshake. */
  connect() {
    if (this.#session) return Promise.resolve(this.#session);
    this.#connecting ??= this.#handshake()
      .then((session) => (this.#session = session))
      .finally(() => (this.#connecting = null));
    return this.#connecting;
  }

  /**
   * Send a request and return the JSON-RPC reply ({result} or {error}).
   * Tool calls have no timeout by default: modelling can be slow, and the
   * client has its own limit and can cancel.
   */
  async request(method, params = {}, { signal, timeoutMs, onNotification } = {}) {
    for (let attempt = 0; ; attempt++) {
      const session = await this.connect();
      if (signal?.aborted) throw new UpstreamError('cancelled', 'Cancelled before sending');

      const id = this.#nextId++;
      let reply;
      try {
        reply = await this.#post({ jsonrpc: '2.0', id, method, params }, { session, signal, timeoutMs, onNotification });
      } catch (error) {
        if (error.kind === 'cancelled') this.#cancelUpstream(session, id);
        else this.#forget(session);
        throw error;
      }

      if (reply.status === 404) {
        // Fusion was restarted and doesn't know our session. It refused the
        // request without running it, so a new session and a resend are safe.
        this.#forget(session);
        if (attempt === 0) continue;
      }
      if (reply.status !== 200) {
        throw new UpstreamError('rejected', `HTTP ${reply.status} from port ${this.port}`);
      }
      if (!reply.message) {
        throw new UpstreamError('interrupted', 'The reply ended before a result arrived');
      }
      return reply.message;
    }
  }

  /** End the session politely; never throws. */
  async close() {
    const session = this.#session;
    this.#session = null;
    if (session?.id) await this.#send('DELETE', null, { session, timeoutMs: 1_000 }).catch(() => {});
  }

  #forget(session) {
    if (this.#session === session) this.#session = null;
  }

  #cancelUpstream(session, requestId) {
    const params = { requestId, reason: 'Cancelled by client' };
    this.#post({ jsonrpc: '2.0', method: 'notifications/cancelled', params }, { session, timeoutMs: 5_000 }).catch(() => {});
  }

  async #handshake() {
    const options = { timeoutMs: this.handshakeTimeoutMs };
    try {
      const reply = await this.#post(
        {
          jsonrpc: '2.0',
          id: this.#nextId++,
          method: 'initialize',
          params: { protocolVersion: LATEST_PROTOCOL, capabilities: {}, clientInfo: this.clientInfo },
        },
        options,
      );
      const result = reply.message?.result;
      if (reply.status !== 200 || !result?.protocolVersion) {
        throw new UpstreamError('rejected', `Port ${this.port} did not complete an MCP handshake (HTTP ${reply.status})`);
      }
      const session = {
        id: reply.headers['mcp-session-id'],
        protocolVersion: result.protocolVersion,
        capabilities: result.capabilities ?? {},
      };
      await this.#post({ jsonrpc: '2.0', method: 'notifications/initialized' }, { ...options, session });
      return session;
    } catch (error) {
      // The caller's own request hasn't been sent yet, so a handshake that
      // dies midway isn't "interrupted" from its point of view.
      if (error.kind === 'interrupted') throw new UpstreamError('unresponsive', error.message);
      throw error;
    }
  }

  #post(message, options) {
    return this.#send('POST', message, options);
  }

  #send(verb, message, { session, signal, timeoutMs, onNotification } = {}) {
    return new Promise((resolve, reject) => {
      const body = message ? Buffer.from(JSON.stringify(message)) : null;
      const headers = { Accept: 'application/json, text/event-stream' };
      if (body) {
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = body.length;
      }
      if (session?.id) headers['Mcp-Session-Id'] = session.id;
      if (session) headers['MCP-Protocol-Version'] = session.protocolVersion;

      let connected = false;
      let timer;
      const settle = (finish, value) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        finish(value);
      };
      const fail = (error) => {
        if (!(error instanceof UpstreamError)) {
          error = new UpstreamError(connected ? 'interrupted' : 'unreachable', error.message);
        }
        settle(reject, error);
        request.destroy();
      };
      const onAbort = () => fail(new UpstreamError('cancelled', 'Cancelled by client'));

      // One connection per request. Fusion drops idle connections after five
      // seconds, and reusing one as it closes would make a request that was
      // never read look like one that might have run.
      const request = http.request(
        { host: '127.0.0.1', port: this.port, path: '/mcp', method: verb, headers, agent: false },
        (response) => {
          const { statusCode: status, headers: replyHeaders } = response;
          const isSse = /^text\/event-stream/i.test(replyHeaders['content-type'] ?? '');
          const finish = (reply) => settle(resolve, { status, headers: replyHeaders, message: reply });
          let text = '';
          response.setEncoding('utf8');
          response.on('error', fail);
          response.on('data', (chunk) => {
            text += chunk;
            if (!isSse) return;
            try {
              const { messages, rest } = takeSseMessages(text);
              text = rest;
              for (const item of messages) {
                if (item.id === message?.id && ('result' in item || 'error' in item)) {
                  finish(item);
                  request.destroy();
                } else if (item.method && item.id === undefined) {
                  onNotification?.(item);
                }
              }
            } catch (error) {
              fail(error);
            }
          });
          response.on('end', () => {
            if (isSse || status !== 200 || !text) return finish(undefined);
            try {
              finish(JSON.parse(text));
            } catch (error) {
              // A handshake with something that isn't MCP lands here.
              fail(new UpstreamError(session ? 'interrupted' : 'rejected', `Unreadable reply: ${error.message}`));
            }
          });
        },
      );
      request.on('socket', (socket) => socket.once('connect', () => (connected = true)));
      request.on('error', fail);
      if (timeoutMs) {
        timer = setTimeout(() => fail(new Error(`No reply within ${timeoutMs / 1000} s`)), timeoutMs);
      }
      if (signal?.aborted) return onAbort();
      signal?.addEventListener('abort', onAbort, { once: true });
      request.end(body ?? undefined);
    });
  }
}
