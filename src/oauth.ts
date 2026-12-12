import { exportJWK, generateKeyPair } from 'jose';
import Provider, { errors, interactionPolicy } from 'oidc-provider';
import type { Configuration, Interaction } from 'oidc-provider';
import { isAllowedRedirect, MCP_SCOPE } from './config.js';
import type { Config } from './config.js';
import type { Storage } from './storage.js';

export async function makeProvider(config: Config, storage: Storage) {
  const { Check } = interactionPolicy;
  const policy = interactionPolicy.base();
  policy.get('login')!.checks.add(new Check('link_solidtime', 'Link a SolidTime account',
    ({ oidc }) => !oidc.result?.login), 0);

  const settings: Configuration = {
    adapter: name => storage.adapter(name),
    jwks: await storage.getSigningKeys(async () => {
      const { privateKey } = await generateKeyPair('RS256', { extractable: true });
      return { keys: [{ ...await exportJWK(privateKey), alg: 'RS256', use: 'sig', kid: 'solidtime-mcp' }] };
    }),
    findAccount: async (_ctx, id) => {
      if (!storage.getConnection(id)) return undefined;
      return { accountId: id, claims: async () => ({ sub: id }) };
    },
    cookies: { keys: [config.cookieKey], short: { secure: config.secure, sameSite: 'lax' }, long: { secure: config.secure, sameSite: 'lax' } },
    clientBasedCORS: (_ctx, origin, client) => client.clientAuthMethod === 'none'
      && (client.redirectUris?.some(uri => new URL(uri).origin === origin) ?? false),
    scopes: ['openid', 'offline_access'],
    responseTypes: ['code'],
    clientAuthMethods: ['none', 'client_secret_basic', 'client_secret_post'],
    clientDefaults: { grant_types: ['authorization_code', 'refresh_token'], token_endpoint_auth_method: 'none' },
    pkce: { required: () => true },
    expiresWithSession: () => false,
    issueRefreshToken: (_ctx, client) => client.grantTypeAllowed('refresh_token'),
    rotateRefreshToken: true,
    ttl: { AccessToken: 900, AuthorizationCode: 90, Interaction: 600, Session: 600, RefreshToken: 30 * 86400, Grant: 30 * 86400 },
    interactions: { policy, url: (_ctx, interaction) => `/link/${interaction.uid}` },
    routes: { authorization: '/authorize', token: '/token', registration: '/register', revocation: '/revoke' },
    features: {
      devInteractions: { enabled: false }, userinfo: { enabled: false },
      requestObjects: { enabled: false }, backchannelLogout: { enabled: false },
      registration: { enabled: true, issueRegistrationAccessToken: false },
      revocation: { enabled: true },
      resourceIndicators: {
        enabled: true,
        defaultResource: () => config.resource,
        useGrantedResource: () => true,
        getResourceServerInfo: (_ctx, resource) => {
          if (resource !== config.resource) throw new errors.InvalidTarget('Unknown resource');
          return { scope: MCP_SCOPE, audience: config.resource, accessTokenFormat: 'opaque', accessTokenTTL: 900 };
        },
      },
    },
    discovery: { scopes_supported: [MCP_SCOPE, 'offline_access'] },
    // Run the same allowlist for every client, including dynamically registered clients.
    extraClientMetadata: {
      properties: ['redirect_uris'],
      validator: (_ctx, _key, _value, metadata) => {
        if (metadata.sector_identifier_uri !== undefined || metadata.jwks_uri !== undefined) {
          throw new errors.InvalidClientMetadata('Remote client metadata URLs are unavailable with this registration method');
        }
        if (!metadata.redirect_uris?.length || !metadata.redirect_uris.every(uri => isAllowedRedirect(uri, config))) {
          throw new errors.InvalidClientMetadata('Register an approved redirect URI');
        }
      },
    },
  };
  const provider = new Provider(config.origin, settings);
  provider.proxy = config.trustProxy > 0;
  provider.on('grant.revoked', (_ctx, grantId) => storage.forgetGrant(grantId));
  return provider;
}

export function displayClient(interaction: Interaction): string {
  const redirect = new URL(String(interaction.params.redirect_uri));
  if (redirect.hostname === 'chatgpt.com') return 'ChatGPT (chatgpt.com)';
  if (redirect.hostname === 'claude.ai') return 'Claude (claude.ai)';
  return redirect.host;
}

export function callbackOrigin(interaction: Interaction): string {
  return new URL(String(interaction.params.redirect_uri)).origin;
}
