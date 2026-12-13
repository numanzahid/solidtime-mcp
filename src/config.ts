import { z } from 'zod';

export const MCP_SCOPE = 'solidtime';

const loopbacks = new Set(['localhost', '127.0.0.1', '[::1]']);

export function isLoopback(url: URL): boolean {
  return loopbacks.has(url.hostname);
}

function readOrigin(value: string): URL {
  const url = new URL(value);
  if (url.origin === 'null' || url.username || url.password || url.pathname !== '/' || url.search || url.hash
    || (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback(url)))) {
    throw new Error('Expected an HTTPS origin or a loopback HTTP origin');
  }
  return url;
}

const instanceSchema = z.array(z.object({ name: z.string().min(1).max(100), origin: z.string() })).min(1).max(20);

function readKey(value: string | undefined, name: string): Buffer {
  if (!value || !/^[0-9a-fA-F]{64}$/.test(value)) throw new Error(`${name} must contain 64 hexadecimal characters`);
  return Buffer.from(value, 'hex');
}

export function readConfig(env: NodeJS.ProcessEnv) {
  const port = z.coerce.number().int().min(1).max(65535).parse(env.PORT ?? '3000');
  const publicUrl = readOrigin(env.PUBLIC_ORIGIN ?? `http://127.0.0.1:${port}`);
  const instances = new Map(instanceSchema.parse(JSON.parse(env.SOLIDTIME_INSTANCES ||
    '[{"name":"SolidTime Cloud","origin":"https://app.solidtime.io"}]')).map(({ name, origin }) => {
      const url = readOrigin(origin);
      if (url.protocol !== 'https:' && publicUrl.protocol === 'https:') throw new Error('SolidTime instances require HTTPS in production');
      return [url.origin, name] as const;
    }));
  const redirects = new Set((env.OAUTH_REDIRECT_URIS ?? '').split(',').map(value => value.trim()).filter(Boolean));
  for (const redirect of redirects) {
    const url = new URL(redirect);
    if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback(url))) || url.username || url.password || url.hash) {
      throw new Error('OAUTH_REDIRECT_URIS must contain exact HTTPS or loopback HTTP callback URLs');
    }
  }
  const encryptionKey = readKey(env.DATA_ENCRYPTION_KEY, 'DATA_ENCRYPTION_KEY');
  const cookieKey = readKey(env.COOKIE_SIGNING_KEY, 'COOKIE_SIGNING_KEY');
  if (encryptionKey.equals(cookieKey)) throw new Error('The encryption and cookie keys must be different');
  const trustProxy = z.coerce.number().int().min(0).max(5).parse(env.TRUST_PROXY_HOPS ?? '0');
  if (env.ENABLE_WRITES !== undefined && !['true', 'false'].includes(env.ENABLE_WRITES)) {
    throw new Error('ENABLE_WRITES must be true or false');
  }
  return {
    origin: publicUrl.origin,
    secure: publicUrl.protocol === 'https:',
    resource: `${publicUrl.origin}/mcp`,
    instances,
    redirects,
    encryptionKey,
    cookieKey: cookieKey.toString('hex'),
    port,
    trustProxy,
    host: env.HOST ?? '127.0.0.1',
    databasePath: env.DATABASE_PATH ?? './data/solidtime-mcp.sqlite',
    enableWrites: env.ENABLE_WRITES === 'true',
    appLogEnabled: env.APP_LOG_ENABLED ?? env.TOOL_LOG_ENABLED,
    appLogDir: env.APP_LOG_DIR || env.TOOL_LOG_DIR || undefined,
  };
}

export type Config = ReturnType<typeof readConfig>;

export function isAllowedRedirect(redirect: string, config: Config): boolean {
  if (config.redirects.has(redirect)) return true;
  if (redirect === 'https://claude.ai/api/mcp/auth_callback' || redirect === 'https://chatgpt.com/connector_platform_oauth_redirect') return true;
  return /^https:\/\/chatgpt\.com\/connector\/oauth\/[a-zA-Z0-9_-]{1,128}$/.test(redirect);
}
