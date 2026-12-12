import { closeSync, constants, mkdirSync, openSync } from 'node:fs';
import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { RequestId } from '@modelcontextprotocol/sdk/types.js';

const flags = constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY | constants.O_NOFOLLOW;
type Client = 'chatgpt' | 'claude' | 'other';
type Context = { client: Client; account_ref?: string };
type Pending = { tool: string; started: number };
type Outcome = 'success' | 'error' | 'no_response';

export function identifyClient(userAgent: string | undefined): Client {
  if (/^openai-mcp\//i.test(userAgent ?? '')) return 'chatgpt';
  if (/^(?:claude(?:-mcp)?|anthropic(?:-mcp)?)\//i.test(userAgent ?? '')) return 'claude';
  return 'other';
}

export function openToolAudit(enabled = 'false', directory = './logs') {
  if (enabled === 'false') return undefined;
  if (enabled !== 'true') throw new Error('TOOL_LOG_ENABLED must be true or false');

  const file = join(directory, 'tool-calls.jsonl');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  closeSync(openSync(file, flags, 0o600));
  let lastWarning = -Infinity;

  return async ({ tool, started }: Pending, outcome: Outcome, context: Context) => {
    const duration_ms = Math.round(performance.now() - started);
    const record = { ts: new Date().toISOString(), tool, outcome, duration_ms, ...context };
    try {
      // Reopen the file on every write so logrotate can rename it without a restart.
      await appendFile(file, `${JSON.stringify(record)}\n`, { flag: flags, mode: 0o600 });
    } catch {
      if (Date.now() - lastWarning >= 60_000) {
        console.error('Could not write the MCP tool audit log');
        lastWarning = Date.now();
      }
    }
  };
}

export type ToolAudit = ReturnType<typeof openToolAudit>;

export class AuditedMcpServer extends McpServer {
  private readonly toolNames = new Set<string>();

  override registerTool: McpServer['registerTool'] = (name, config, callback) => {
    const tool = super.registerTool(name, config, callback);
    this.toolNames.add(name);
    return tool;
  };

  async connectWithAudit(transport: Transport, audit: ToolAudit, context: Context) {
    if (!audit) return this.connect(transport);

    const pending = new Map<RequestId, Pending>();
    transport.onmessage = message => {
      if (!('method' in message) || message.method !== 'tools/call' || !('id' in message)) return;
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
          const outcome = 'error' in message || message.result.isError === true ? 'error' : 'success';
          await audit(call, outcome, context);
        }
      }
      await send(message, options);
    };
    transport.onclose = () => {
      for (const call of pending.values()) void audit(call, 'no_response', context);
      pending.clear();
    };
    return this.connect(transport);
  }
}
