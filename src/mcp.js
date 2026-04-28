'use strict';

const { spawn } = require('child_process');
const readline = require('readline');
const http = require('http');
const https = require('https');

const { httpPost } = require('./http');
const { C, colorize, log, logSection, truncate } = require('./logger');

let rpcSeq = 1;

function rpc(method, params) {
  return { jsonrpc: '2.0', id: rpcSeq++, method, params: params ?? {} };
}

function notify(method, params) {
  return { jsonrpc: '2.0', method, params: params ?? {} };
}

function mcpContentToText(content) {
  if (!content) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((item) => {
      if (item.type === 'text') return item.text;
      if (item.type === 'image') return `[image/${item.mimeType}]`;
      return JSON.stringify(item);
    }).join('\n');
  }
  return JSON.stringify(content);
}

function mcpToOpenAITool(serverName, tool) {
  return {
    type: 'function',
    function: {
      name: `${serverName}__${tool.name}`,
      description: tool.description || '',
      parameters: tool.inputSchema || { type: 'object', properties: {}, required: [] },
    },
  };
}

class StdioMcpClient {
  constructor(name, command, args, env) {
    this.name = name;
    this.command = command;
    this.args = args || [];
    this.env = env || {};
    this.proc = null;
    this.pending = new Map();
  }

  async connect() {
    this.proc = spawn(this.command, this.args, {
      env: { ...process.env, ...this.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    this.proc.stderr.on('data', (data) => {
      log('INFO', C.dim, `MCP/${this.name}`, truncate(data.toString().trim(), 200));
    });

    this.proc.on('exit', (code) => {
      if (code) {
        log('WARN', C.yellow, `MCP/${this.name}`, `exited code=${code}`);
      }

      for (const [, callbacks] of this.pending) {
        callbacks.reject(new Error(`MCP server ${this.name} exited`));
      }
      this.pending.clear();
    });

    readline.createInterface({ input: this.proc.stdout, crlfDelay: Infinity }).on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;

      let message;
      try {
        message = JSON.parse(trimmed);
      } catch {
        return;
      }

      const callbacks = message.id != null ? this.pending.get(message.id) : null;
      if (!callbacks) return;

      this.pending.delete(message.id);
      if (message.error) {
        callbacks.reject(new Error(JSON.stringify(message.error)));
      } else {
        callbacks.resolve(message.result);
      }
    });

    await this.rpc('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      clientInfo: { name: 'agentic-loop', version: '1.0.0' },
    });
    this.write(notify('notifications/initialized'));
    log('OK', C.green, `MCP/${this.name}`, 'stdio connected');
  }

  write(payload) {
    this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  rpc(method, params) {
    return new Promise((resolve, reject) => {
      const request = rpc(method, params);
      this.pending.set(request.id, { resolve, reject });
      this.write(request);
    });
  }

  async listTools() {
    const response = await this.rpc('tools/list', {});
    return response?.tools || [];
  }

  async callTool(name, args) {
    const response = await this.rpc('tools/call', { name, arguments: args });
    if (!response) throw new Error('Empty response');
    if (response.isError) throw new Error(mcpContentToText(response.content));
    return response.content;
  }

  async close() {
    if (!this.proc || this.proc.killed) return;
    try {
      await this.rpc('shutdown', {});
    } catch {}
    this.proc.kill();
  }
}

class SseMcpClient {
  constructor(name, url, headers) {
    this.name = name;
    this.baseUrl = url.replace(/\/$/, '');
    this.headers = headers || {};
    this.pending = new Map();
    this.mode = null;
    this.postUrl = null;
    this.sessionId = null;
    this.sseReq = null;
  }

  async connect() {
    if (await this.tryStreamable()) return;
    await this.connectSse();
  }

  async tryStreamable() {
    try {
      log('INFO', C.dim, `MCP/${this.name}`, `Probing Streamable HTTP: POST ${this.baseUrl}`);

      const { body, headers } = await httpPost(
        this.baseUrl,
        { ...this.headers, Accept: 'application/json, text/event-stream' },
        rpc('initialize', {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          clientInfo: { name: 'agentic-loop', version: '1.0.0' },
        })
      );

      const hasSession = Boolean(headers['mcp-session-id']);
      const hasResult = body?.result?.protocolVersion != null;
      if (!hasSession && !hasResult) {
        return false;
      }

      if (hasSession) {
        this.sessionId = headers['mcp-session-id'];
      }

      this.postUrl = this.baseUrl;
      this.mode = 'streamable';

      try {
        await this.postRaw(notify('notifications/initialized'));
      } catch {}

      const sessionLabel = this.sessionId ? `${this.sessionId.slice(0, 12)}...` : 'sessionless';
      log('OK', C.green, `MCP/${this.name}`, `Streamable HTTP connected (${sessionLabel})`);
      return true;
    } catch (error) {
      log('INFO', C.dim, `MCP/${this.name}`, `Streamable probe failed: ${error.message.slice(0, 150)}`);
      return false;
    }
  }

  connectSse() {
    return new Promise((resolve, reject) => {
      const parsedUrl = new URL(this.baseUrl);
      const lib = parsedUrl.protocol === 'https:' ? https : http;

      log('INFO', C.dim, `MCP/${this.name}`, `Trying legacy SSE: GET ${this.baseUrl}`);

      const timeout = setTimeout(() => {
        if (this.sseReq) {
          try {
            this.sseReq.destroy();
          } catch {}
        }
        reject(new Error(`SSE connection timeout after 10s for ${this.name}`));
      }, 10000);

      let resolved = false;
      const complete = (error) => {
        if (resolved) return;
        resolved = true;
        clearTimeout(timeout);
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      };

      const req = lib.request({
        hostname: parsedUrl.hostname,
        port: parsedUrl.port || (parsedUrl.protocol === 'https:' ? 443 : 80),
        path: parsedUrl.pathname + parsedUrl.search,
        method: 'GET',
        headers: { ...this.headers, Accept: 'text/event-stream' },
      }, (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          complete(new Error(`SSE GET returned HTTP ${res.statusCode}`));
          return;
        }

        let buffer = '';
        let dataBlock = '';

        res.on('data', (chunk) => {
          buffer += chunk.toString();
          const lines = buffer.split('\n');
          buffer = lines.pop();

          for (const line of lines) {
            if (line.startsWith('data:')) {
              dataBlock += line.slice(5).trimStart();
            } else if (line.trim() === '' && dataBlock) {
              this.onSseEvent(dataBlock, complete);
              dataBlock = '';
            }
          }
        });

        res.on('error', (error) => complete(error));
      });

      req.on('error', (error) => complete(error));
      this.sseReq = req;
      req.end();
    });
  }

  onSseEvent(data, resolveConnect) {
    if (resolveConnect && !this.postUrl && (data.startsWith('/') || data.startsWith('http'))) {
      const parsedUrl = new URL(this.baseUrl);
      this.postUrl = data.startsWith('http') ? data : `${parsedUrl.protocol}//${parsedUrl.host}${data}`;
      this.mode = 'sse';

      this.rpcOverPost('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        clientInfo: { name: 'agentic-loop', version: '1.0.0' },
      }).then(() => {
        this.postRaw(notify('notifications/initialized'));
        log('OK', C.green, `MCP/${this.name}`, 'Legacy SSE connected');
        resolveConnect();
      }).catch((error) => resolveConnect(error));
      return;
    }

    let message;
    try {
      message = JSON.parse(data);
    } catch {
      return;
    }

    const callbacks = message.id != null ? this.pending.get(message.id) : null;
    if (!callbacks) return;

    this.pending.delete(message.id);
    if (message.error) {
      callbacks.reject(new Error(JSON.stringify(message.error)));
    } else {
      callbacks.resolve(message.result);
    }
  }

  async postRaw(payload) {
    const headers = {
      ...this.headers,
      Accept: 'application/json, text/event-stream',
    };

    if (this.sessionId) {
      headers['mcp-session-id'] = this.sessionId;
    }

    await httpPost(this.postUrl, headers, payload);
  }

  rpcOverPost(method, params) {
    return new Promise((resolve, reject) => {
      const request = rpc(method, params);
      this.pending.set(request.id, { resolve, reject });

      const headers = { ...this.headers };
      if (this.sessionId) {
        headers['mcp-session-id'] = this.sessionId;
      }

      httpPost(this.postUrl, headers, request).catch(reject);
    });
  }

  async streamableRpc(method, params) {
    const headers = {
      ...this.headers,
      Accept: 'application/json, text/event-stream',
    };

    if (this.sessionId) {
      headers['mcp-session-id'] = this.sessionId;
    }

    const { body } = await httpPost(this.postUrl, headers, rpc(method, params));
    const resultEnvelope = Array.isArray(body)
      ? body.find((entry) => entry.result !== undefined || entry.error !== undefined)
      : body;

    if (!resultEnvelope) throw new Error('Empty streamable response');
    if (resultEnvelope.error) throw new Error(JSON.stringify(resultEnvelope.error));
    return resultEnvelope.result;
  }

  async listTools() {
    const response = this.mode === 'streamable'
      ? await this.streamableRpc('tools/list', {})
      : await this.rpcOverPost('tools/list', {});

    return response?.tools || [];
  }

  async callTool(name, args) {
    const response = this.mode === 'streamable'
      ? await this.streamableRpc('tools/call', { name, arguments: args })
      : await this.rpcOverPost('tools/call', { name, arguments: args });

    if (!response) throw new Error('Empty response from callTool');
    if (response.isError) throw new Error(mcpContentToText(response.content));
    return response.content;
  }

  async close() {
    if (this.sseReq) {
      try {
        this.sseReq.destroy();
      } catch {}
    }
  }
}

async function bootMcpServers(mcpConfig) {
  const clients = {};
  const toolMap = {};
  const tools = [];

  const entries = Object.entries(mcpConfig || {});
  if (!entries.length) {
    return { clients, toolMap, tools };
  }

  logSection(`Connecting ${entries.length} MCP Server(s)`);

  for (const [name, conf] of entries) {
    let client;

    try {
      if (conf.command) {
        client = new StdioMcpClient(name, conf.command, conf.args, conf.env);
      } else if (conf.url) {
        client = new SseMcpClient(name, conf.url, conf.headers);
      } else {
        log('WARN', C.yellow, `MCP/${name}`, 'No url or command; skipping');
        continue;
      }

      await client.connect();
      const discoveredTools = await client.listTools();
      clients[name] = client;

      for (const tool of discoveredTools) {
        const definition = mcpToOpenAITool(name, tool);
        const functionName = definition.function.name;

        toolMap[functionName] = {
          kind: 'mcp',
          client,
          mcpToolName: tool.name,
          description: tool.description || '',
          execute: async (args) => {
            const content = await client.callTool(tool.name, args);
            return mcpContentToText(content);
          },
        };

        tools.push(definition);
      }

      client.discoveredTools = discoveredTools;
    } catch (error) {
      log('ERROR', C.red, `MCP/${name}`, `Connection failed: ${error.message}`);
    }
  }

  if (tools.length > 0) {
    logSection(`Registered Tools (${tools.length} total)`);

    for (const [name, client] of Object.entries(clients)) {
      const discoveredTools = client.discoveredTools || [];
      process.stderr.write(
        `${colorize(C.cyan + C.bold, `  - ${name}`)} ${colorize(C.dim, `(${discoveredTools.length} tool${discoveredTools.length !== 1 ? 's' : ''})\n`)}`
      );

      for (const tool of discoveredTools) {
        const functionName = `${name}__${tool.name}`;
        const description = (tool.description || '').replace(/\n/g, ' ').slice(0, 80);
        process.stderr.write(`    ${colorize(C.yellow, functionName.padEnd(45))} ${colorize(C.dim, description)}\n`);
      }

      process.stderr.write('\n');
    }
  } else {
    log('WARN', C.yellow, 'MCP TOOLS', 'No MCP tools registered from config.');
  }

  return { clients, toolMap, tools };
}

module.exports = {
  bootMcpServers,
};
