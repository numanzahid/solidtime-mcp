import { randomUUID } from 'node:crypto';
import { closeSync, constants, mkdirSync, openSync } from 'node:fs';
import { appendFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { RequestId } from '@modelcontextprotocol/sdk/types.js';
import type { RequestHandler } from 'express';

const flags = constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY | constants.O_NOFOLLOW;
const mcpMethods = new Set(['initialize', 'notifications/initialized', 'notifications/cancelled', 'ping', 'tools/list', 'tools/call']);
type Client = 'chatgpt' | 'claude' | 'other';
export type AuditRequest = {
  request_id: string;
  client: Client;
  account_ref?: string;
  action?: 'verify_token' | 'approve' | 'cancel' | 'replace_token' | 'disconnect';
  mcpMethods: Set<string>;
};
type Pending = { tool: string; started: number };
type Outcome = 'success' | 'error' | 'no_response';
type Event =
  | { event: 'http_request'; request_id: string; client: Client; account_ref?: string; action?: AuditRequest['action'];
      method: string; route: string; status: number | null; outcome: 'completed' | 'aborted'; duration_ms: number;
      peer_ip?: string; forwarded_ip?: string; mcp_methods?: string[] }
  | { event: 'tool_call'; request_id: string; client: Client; account_ref?: string;
      tool: string; outcome: Outcome; duration_ms: number };

function identifyClient(userAgent: string | undefined): Client {
  if (/^openai-mcp\//i.test(userAgent ?? '')) return 'chatgpt';
  if (/^(?:claude(?:-mcp)?|anthropic(?:-mcp)?)\//i.test(userAgent ?? '')) return 'claude';
  return 'other';
}

function ip(value: string | undefined): string | undefined {
  return value && isIP(value) ? value : undefined;
}

export function openAppAudit(enabled = 'false', directory = './logs') {
  if (enabled === 'false') return undefined;
  if (enabled !== 'true') throw new Error('APP_LOG_ENABLED must be true or false');

  const file = join(directory, 'app.jsonl');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  closeSync(openSync(file, flags, 0o600));
  let lastWarning = -Infinity;

  return async (event: Event) => {
    try {
      // Reopen the file on every write so logrotate can rename it without a restart.
      await appendFile(file, `${JSON.stringify({ ts: new Date().toISOString(), ...event })}\n`, { flag: flags, mode: 0o600 });
    } catch {
      if (Date.now() - lastWarning >= 60_000) {
        console.error('Could not write the MCP app audit log');
        lastWarning = Date.now();
      }
    }
  };
}

export type AppAudit = NonNullable<ReturnType<typeof openAppAudit>>;

export function logRequests(audit: AppAudit, routeFor: (path: string) => string): RequestHandler {
  return (req, res, next) => {
    const started = performance.now();
    const context: AuditRequest = {
      request_id: randomUUID(), client: identifyClient(req.get('user-agent')), mcpMethods: new Set(),
    };
    res.locals.auditRequest = context;
    const record = (outcome: 'completed' | 'aborted') => {
      const { request_id, client, account_ref, action, mcpMethods } = context;
      void audit({
        event: 'http_request', request_id, client, account_ref, action, method: req.method,
        route: routeFor(req.path), status: outcome === 'completed' || res.headersSent ? res.statusCode : null,
        outcome, duration_ms: Math.round(performance.now() - started),
        peer_ip: ip(req.socket.remoteAddress),
        forwarded_ip: ip(req.get('cf-connecting-ip')) ?? ip(req.get('x-forwarded-for')?.split(',')[0]?.trim()),
        mcp_methods: mcpMethods.size ? [...mcpMethods] : undefined,
      });
    };
    const aborted = () => record('aborted');
    res.once('close', aborted);
    res.once('finish', () => {
      res.off('close', aborted);
      record('completed');
    });
    next();
  };
}

export class AuditedMcpServer extends McpServer {
  private readonly toolNames = new Set<string>();

  override registerTool: McpServer['registerTool'] = (name, config, callback) => {
    const tool = super.registerTool(name, config, callback);
    this.toolNames.add(name);
    return tool;
  };

  async connectWithAudit(transport: Transport, audit: AppAudit | undefined, context: AuditRequest | undefined) {
    if (!audit || !context) return this.connect(transport);

    const pending = new Map<RequestId, Pending>();
    const record = (call: Pending, outcome: Outcome) => audit({
      event: 'tool_call', request_id: context.request_id, client: context.client, account_ref: context.account_ref,
      tool: call.tool, outcome, duration_ms: Math.round(performance.now() - call.started),
    });
    transport.onmessage = message => {
      if (!('method' in message)) return;
      context.mcpMethods.add(mcpMethods.has(message.method) ? message.method : 'other');
      if (message.method !== 'tools/call' || !('id' in message)) return;
      const name = message.params?.name;
      const tool = typeof name === 'string' && this.toolNames.has(name) ? name : 'unrecognized';
      pending.set(message.id, { tool, started: performance.now() });
    };
    const send = transport.send.bind(transport);
    transport.send = async (message, options) => {
      if (('result' in message || 'error' in message) && message.id !== undefined) {
        const call = pending.get(message.id);
        if (call) {
          pending.delete(message.id);
          await record(call, 'error' in message || message.result.isError === true ? 'error' : 'success');
        }
      }
      await send(message, options);
    };
    transport.onclose = () => {
      for (const call of pending.values()) void record(call, 'no_response');
      pending.clear();
    };
    return this.connect(transport);
  }
}
