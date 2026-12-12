import { z } from 'zod';
import type { Credentials, VerifiedCredentials } from './storage.js';

const userSchema = z.object({ id: z.uuid(), name: z.string().max(300), email: z.email().max(320), timezone: z.string().optional() });
const membershipsSchema = z.array(z.object({
  id: z.uuid(), organization: z.object({ id: z.uuid(), name: z.string(), currency: z.string().optional() }), role: z.string(),
}));
const activeSchema = z.object({ id: z.uuid(), organization_id: z.uuid(), start: z.string(), user_id: z.uuid() }).passthrough();
type Query = Record<string, string | number | boolean | string[] | undefined>;

export class SolidTimeError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

const messages: Record<number, string> = {
  401: 'SolidTime rejected the API token. Verify the instance and token, or replace the token on the account page.',
  403: 'SolidTime denied this action for the linked account.',
  404: 'SolidTime could not find the requested record or endpoint.',
  409: 'SolidTime reported a conflict. Refresh the relevant time entries before retrying.',
  422: 'SolidTime rejected the requested values. Check the IDs, timestamps, overlap, and project or task selection.',
  429: 'SolidTime rate limited this account. Try again later.',
};

export class SolidTimeClient {
  constructor(private readonly origin: string, private readonly token: string) {}

  async request(path: string, options: { method?: 'POST' | 'PUT'; query?: Query; body?: object } = {}) {
    const url = new URL(`/api/v1${path}`, this.origin);
    for (const [name, value] of Object.entries(options.query ?? {})) {
      if (Array.isArray(value)) for (const id of value) url.searchParams.append(`${name}[]`, id);
      else if (value !== undefined) url.searchParams.set(name, typeof value === 'boolean' ? (value ? 'true' : 'false') : String(value));
    }
    let response: Response;
    try {
      response = await fetch(url, {
        method: options.method ?? 'GET', redirect: 'error', signal: AbortSignal.timeout(12_000),
        headers: { Accept: 'application/json', Authorization: `Bearer ${this.token}`, ...(options.body && { 'Content-Type': 'application/json' }) },
        body: options.body && JSON.stringify(options.body),
      });
    } catch {
      const detail = options.method ? ' Check SolidTime before retrying this change.' : '';
      throw new SolidTimeError(502, `Could not reach SolidTime.${detail}`);
    }
    if (!response.ok) {
      await response.body?.cancel();
      const detail = options.method ? ' Check SolidTime before retrying this change.' : '';
      throw new SolidTimeError(response.status, messages[response.status] ?? `SolidTime returned HTTP ${response.status}.${detail}`);
    }
    try {
      const chunks: Uint8Array[] = [];
      let size = 0;
      for await (const chunk of response.body ?? []) {
        size += chunk.byteLength;
        if (size > 2_000_000) throw new Error('Response too large');
        chunks.push(chunk);
      }
      return z.object({ data: z.unknown(), meta: z.unknown().optional() }).parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    } catch {
      const detail = options.method ? ' Check SolidTime before retrying this change.' : '';
      throw new SolidTimeError(502, `SolidTime returned an unreadable or oversized response.${detail}`);
    }
  }

  async profile() { return userSchema.parse((await this.request('/users/me')).data); }

  async memberships() { return membershipsSchema.parse((await this.request('/users/me/memberships')).data); }

  async active() {
    try {
      return activeSchema.parse((await this.request('/users/me/time-entries/active')).data);
    } catch (error) {
      if (error instanceof SolidTimeError && error.status === 404) return null;
      throw error;
    }
  }
}

export async function verifySolidTime(origin: string, token: string): Promise<VerifiedCredentials> {
  const { id, name, email } = await new SolidTimeClient(origin, token).profile();
  return { origin, token, userId: id, name, email };
}

export function clientFor(connection: Credentials): SolidTimeClient {
  return new SolidTimeClient(connection.origin, connection.token);
}
