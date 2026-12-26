// The MCP server that Claude talks to. It answers for itself whenever it can,
// and only goes to Fusion for work that needs Fusion.

import { setTimeout as sleep } from 'node:timers/promises';
import { LATEST_PROTOCOL, UpstreamError } from './upstream.js';

const PROTOCOLS = [LATEST_PROTOCOL, '2025-06-18', '2025-03-26', '2024-11-05'];
const NO_INPUT = { type: 'object', properties: {}, additionalProperties: false };

const LOCAL_TOOLS = [
  {
    name: 'fusion_status',
    title: 'Check Fusion',
    description:
      'Check whether Autodesk Fusion is running and its MCP server is reachable, and refresh the list of Fusion tools. ' +
      'Never starts Fusion.',
    inputSchema: NO_INPUT,
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'fusion_launch',
    title: 'Start Fusion',
    description:
      'Start Autodesk Fusion on this computer and wait for its MCP server. Use this when a Fusion tool reports that ' +
      'Fusion is not running and the user wants to work in Fusion. Starting can take a minute or more; if it is still ' +
      'starting when this returns, wait and call fusion_status. Does nothing if Fusion is already available.',
    inputSchema: NO_INPUT,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
];

// Listed only while Fusion's own tools are unknown. Claude Desktop reads the tool
// list once, when it starts, and ignores later change notices. Without these, the
// first run could start Fusion but not use it. (Observed with version 20.3155.1.)
const STAND_IN_TOOLS = [
  {
    name: 'fusion_tools',
    title: 'Describe Fusion tools',
    description:
      "Describe Fusion's own tools when they are not in your tool list. Without a name, lists them. With a name, returns " +
      'that tool\'s full description and input schema; read this before using the tool through fusion_call.',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string', description: 'The Fusion tool to describe in full' } },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'fusion_call',
    title: 'Use a Fusion tool',
    description:
      "Call one of Fusion's own tools when it is not in your tool list. Use fusion_tools first to get its input schema. " +
      'If the tool is in your tool list, call it directly instead.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'The Fusion tool to call' },
        arguments: { type: 'object', description: "Arguments matching that tool's input schema" },
      },
      required: ['name'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
];

const INSTRUCTIONS =
  'Tools for Autodesk Fusion, which may or may not be running. The bridge connects to Fusion on the first call that ' +
  'needs it. If a tool reports that Fusion is not running, use fusion_launch if the user wants to work in Fusion. If ' +
  'fusion_call is listed, Fusion\'s own tools were not known when the list was made: once Fusion is running, use ' +
  'fusion_tools and fusion_call to reach them.';

const PREFERENCE = 'Preferences > General > API > Fusion MCP Server';

const text = (value, isError = false) => ({ content: [{ type: 'text', text: value }], ...(isError && { isError }) });

/** Turn a fusion_call into the call it stands for, keeping _meta (progress tokens) in place. */
function unwrapCall({ arguments: call, ...rest }) {
  if (typeof call?.name !== 'string') throw Object.assign(new Error('fusion_call needs the name of a tool'), { code: -32602 });
  return { ...rest, name: call.name, arguments: call.arguments ?? {} };
}

export class Bridge {
  #inFlight = new Map();
  #refreshing = null;
  #refreshedAt = -Infinity;
  #launching = null;
  #listed = new Set(); // Fusion tools in the last list the client was given
  #launchedAt = -Infinity;

  constructor({ upstream, catalogue, fusion, send, serverInfo, timing = {} }) {
    this.upstream = upstream;
    this.catalogue = catalogue;
    this.fusion = fusion;
    this.send = send;
    this.serverInfo = serverInfo;
    this.timing = {
      firstListMs: 5_000, // how long a first-ever tools/list may wait for Fusion
      freshMs: 60_000, // how long a refreshed list counts as current
      launchMs: 50_000, // stays under the 60 s request limit common in MCP clients
      alreadyRunningMs: 10_000,
      pollMs: 1_000,
      relaunchMs: 180_000,
      ...timing,
    };
  }

  /** Handle one message from the client. Never rejects. */
  async receive(message) {
    if (Array.isArray(message)) {
      await Promise.all(message.map((item) => this.receive(item)));
      return;
    }
    if (typeof message?.method !== 'string') return; // a reply; we never ask for one
    if (message.id === undefined) {
      if (message.method === 'notifications/cancelled') this.#inFlight.get(message.params?.requestId)?.abort();
      return;
    }

    const { id, method, params = {} } = message;
    const controller = new AbortController();
    this.#inFlight.set(id, controller);
    let reply;
    try {
      reply = await this.#dispatch(method, params, controller.signal);
    } catch (error) {
      const explanation = error instanceof UpstreamError ? await this.#explain(error) : error.message;
      reply = { error: { code: error.code ?? -32000, message: explanation } };
    } finally {
      this.#inFlight.delete(id);
    }
    if (!controller.signal.aborted) this.send({ jsonrpc: '2.0', id, ...reply });
  }

  async #dispatch(method, params, signal) {
    switch (method) {
      case 'initialize':
        return {
          result: {
            protocolVersion: PROTOCOLS.includes(params.protocolVersion) ? params.protocolVersion : LATEST_PROTOCOL,
            capabilities: { tools: { listChanged: true }, resources: { listChanged: true } },
            serverInfo: this.serverInfo,
            instructions: INSTRUCTIONS,
          },
        };
      case 'ping':
        return { result: {} };
      case 'tools/list': {
        await this.#prepareLists();
        const names = new Set([...LOCAL_TOOLS, ...STAND_IN_TOOLS].map((tool) => tool.name));
        const remote = (this.catalogue.tools ?? []).filter((tool) => !names.has(tool.name));
        this.#listed = new Set(remote.map((tool) => tool.name));
        return { result: { tools: [...LOCAL_TOOLS, ...(remote.length ? remote : STAND_IN_TOOLS)] } };
      }
      case 'resources/list':
        await this.#prepareLists();
        return { result: { resources: this.catalogue.resources ?? [] } };
      case 'resources/templates/list':
        return { result: { resourceTemplates: [] } };
      case 'resources/read':
        return this.#forward(method, params, signal);
      case 'tools/call':
        if (params.name === 'fusion_status') return { result: await this.#status() };
        if (params.name === 'fusion_launch') return { result: await this.#launch(signal) };
        if (params.name === 'fusion_tools') return { result: await this.#describe(params.arguments?.name) };
        try {
          return await this.#forward(method, params.name === 'fusion_call' ? unwrapCall(params) : params, signal);
        } catch (error) {
          // A tool result, not a protocol error, so that Claude reads it and can act on it.
          if (error instanceof UpstreamError) return { result: text(await this.#explain(error), true) };
          throw error;
        }
      default:
        throw Object.assign(new Error(`Method not found: ${method}`), { code: -32601 });
    }
  }

  async #forward(method, params, signal) {
    const { result, error } = await this.upstream.request(method, params, { signal, onNotification: this.send });
    // Fusion may have come up, or been updated, since the lists were saved.
    this.#refreshInBackground();
    return error ? { error } : { result };
  }

  // --- Tool and resource lists ---

  /** Answer from the saved lists at once; wait for Fusion only if there are none. */
  async #prepareLists() {
    if (this.catalogue.tools) {
      this.#refreshInBackground();
      return;
    }
    const waiting = new AbortController();
    await Promise.race([
      this.#refresh().catch(() => {}),
      sleep(this.timing.firstListMs, null, { signal: waiting.signal }).catch(() => {}),
    ]);
    waiting.abort();
  }

  #refreshInBackground() {
    if (performance.now() - this.#refreshedAt > this.timing.freshMs) this.#refresh().catch(() => {});
  }

  #refresh() {
    this.#refreshing ??= this.#fetchLists().finally(() => (this.#refreshing = null));
    return this.#refreshing;
  }

  async #fetchLists() {
    const tools = await this.#fetchAll('tools/list', 'tools');
    const { capabilities } = await this.upstream.connect();
    const resources = capabilities.resources ? await this.#fetchAll('resources/list', 'resources') : [];
    this.#refreshedAt = performance.now();
    const changed = await this.catalogue.update({ tools, resources });
    if (changed.tools) this.send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
    if (changed.resources) this.send({ jsonrpc: '2.0', method: 'notifications/resources/list_changed' });
  }

  async #fetchAll(method, key) {
    const items = [];
    let cursor;
    do {
      const { result, error } = await this.upstream.request(method, cursor ? { cursor } : {}, { timeoutMs: 15_000 });
      if (!Array.isArray(result?.[key])) throw new Error(`${method} failed: ${error?.message ?? 'malformed reply'}`);
      items.push(...result[key]);
      cursor = result.nextCursor;
    } while (cursor);
    return items;
  }

  // --- Local tools ---

  async #status() {
    try {
      await this.#refresh();
    } catch (error) {
      if (error.kind === 'interrupted') return text(await this.#explain(new UpstreamError('unresponsive')));
      if (error instanceof UpstreamError) return text(await this.#explain(error));
      return text(`Fusion's MCP server is reachable, but its tool list could not be read: ${error.message}`);
    }
    return text(this.#ready());
  }

  async #describe(name) {
    if (!this.catalogue.tools) {
      try {
        await this.#refresh();
      } catch (error) {
        const reason = error instanceof UpstreamError ? await this.#explain(error) : error.message;
        return text(`Fusion's tools are not known yet. ${reason}`, true);
      }
    }
    if (!name) {
      const lines = this.catalogue.tools.map((tool) => `- ${tool.name}: ${(tool.description ?? '').split('\n')[0]}`);
      return text(`${lines.join('\n')}\n\nCall fusion_tools again with a name for that tool's full description and input schema.`);
    }
    const tool = this.catalogue.tools.find((candidate) => candidate.name === name);
    if (!tool) return text(`Fusion has no tool called ${name}. Call fusion_tools without a name to list them.`, true);
    return text(`${tool.description ?? ''}\n\nInput schema:\n${JSON.stringify(tool.inputSchema)}`);
  }

  #ready() {
    const tools = (this.catalogue.tools ?? []).map((tool) => tool.name);
    const names = tools.join(', ');
    const unlisted = tools.some((name) => !this.#listed.has(name));
    return (
      `Autodesk Fusion is running and its MCP server is available on port ${this.upstream.port}. Fusion tools: ${names}.` +
      (unlisted
        ? ' Any that are not in your tool list can be used now through fusion_tools and fusion_call, if you have those. ' +
          'They will be listed directly after Claude Desktop is next restarted.'
        : '')
    );
  }

  async #launch(signal) {
    if (await this.#reachable()) return text(this.#ready());

    const running = await this.fusion.isRunning();
    const starting = performance.now() - this.#launchedAt < this.timing.relaunchMs;
    if (!running && !starting) {
      try {
        this.#launching ??= this.fusion.launch().finally(() => (this.#launching = null));
        await this.#launching;
      } catch (error) {
        return text(`Autodesk Fusion could not be started: ${error.message}. Ask the user to start it.`, true);
      }
      this.#launchedAt = performance.now();
    }

    const patience = running && !starting ? this.timing.alreadyRunningMs : this.timing.launchMs;
    const deadline = performance.now() + patience;
    while (performance.now() < deadline && !signal.aborted) {
      await sleep(this.timing.pollMs);
      if (await this.#reachable()) return text(this.#ready());
    }
    if (running && !starting) return text(await this.#explain(new UpstreamError('unreachable')), true);
    return text(
      'Autodesk Fusion has been asked to start, but its MCP server is not available yet. Fusion can take a minute or ' +
        'more, and may be waiting for the user to sign in. Wait, then call fusion_status. If Fusion is fully open and ' +
        `still unavailable, its MCP server may be turned off: ${PREFERENCE}.`,
    );
  }

  async #reachable() {
    try {
      await this.#refresh();
      return true;
    } catch {
      return false;
    }
  }

  // --- Explanations ---

  async #explain({ kind, message }) {
    const { port } = this.upstream;
    switch (kind) {
      case 'unreachable': {
        const running = await this.fusion.isRunning();
        if (running === false) {
          return (
            'Autodesk Fusion is not running, so nothing was sent to it. If the user wants to work in Fusion, call ' +
            'fusion_launch or ask them to start it, then try again.'
          );
        }
        return (
          `${running ? 'Autodesk Fusion is running, but its' : "Autodesk Fusion's"} MCP server is not answering on port ` +
          `${port}, so nothing was sent to it. If Fusion is still starting, wait and try again. Otherwise ask the user ` +
          `to check that the server is turned on in Fusion (${PREFERENCE}) and that its port matches this extension's settings.`
        );
      }
      case 'unresponsive':
        return (
          'Autodesk Fusion did not answer the connection request, so nothing was sent to it. It may be busy or showing a ' +
          'dialog that needs the user. Try again once it responds.'
        );
      case 'interrupted':
        return (
          `The connection to Autodesk Fusion was lost after this request was sent (${message}). It may or may not have ` +
          'taken effect, and it was not retried. Check the current state of the design before repeating it.'
        );
      default:
        return (
          `The request was refused: ${message}. If this persists, another program may be using port ${port}; ask the user ` +
          `to compare this extension's port with the one in Fusion (${PREFERENCE}).`
        );
    }
  }
}
