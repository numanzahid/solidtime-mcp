import { createHmac } from 'node:crypto';
import express from 'express';
import type { Request, Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isAllowedRedirect, MCP_SCOPE } from './config.js';
import type { Config } from './config.js';
import { callbackOrigin, displayClient, makeProvider } from './oauth.js';
import { accountDetails, html, page, styles, tokenFields } from './pages.js';
import { SolidTimeError, verifySolidTime } from './solidtime.js';
import { Storage } from './storage.js';
import type { Connection } from './storage.js';
import { logRequests, openAppAudit } from './app-audit.js';
import type { AuditRequest } from './app-audit.js';
import { buildMcp } from './tools.js';

const tokenForm = z.object({ instance: z.string(), token: z.string().trim().regex(/^[\x21-\x7e]{1,8192}$/) });
const authorization = /^Bearer ([A-Za-z0-9_-]{20,256})$/i;
const ticketSchema = z.string().regex(/^[a-f0-9]{64}$/);
const auditRoutes = new Set([
  '/', '/health', '/style.css', '/account', '/account/change', '/mcp',
  '/authorize', '/register', '/token', '/revoke', '/jwks', '/session/end', '/session/end/confirm',
  '/.well-known/openid-configuration', '/.well-known/oauth-authorization-server',
  '/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp',
]);

function auditRoute(path: string): string {
  const route = path.toLowerCase().replace(/\/$/, '') || '/';
  if (auditRoutes.has(route)) return route;
  if (route.startsWith('/link/')) return '/link/:uid';
  if (route.startsWith('/authorize/')) return '/authorize/:uid';
  return 'unmatched';
}

export async function buildApp(config: Config) {
  const audit = openAppAudit(config.appLogEnabled, config.appLogDir);
  const storage = new Storage(config.databasePath, config.encryptionKey);
  let provider: Awaited<ReturnType<typeof makeProvider>>;
  try { provider = await makeProvider(config, storage); }
  catch (error) { storage.close(); throw error; }
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);
  if (audit) app.use(logRequests(audit, auditRoute));
  const publicHost = new URL(config.origin).host;
  const formParser = express.urlencoded({ extended: false, limit: '16kb', parameterLimit: 8 });
  const applyLimit = (limit: number) => rateLimit({ windowMs: 60_000, limit, standardHeaders: 'draft-8', legacyHeaders: false });
  const formLimit = applyLimit(20);
  const protocolLimit = applyLimit(120);
  const anonymousMcpLimit = applyLimit(60);
  const connectedMcpLimit = rateLimit({
    windowMs: 60_000, limit: 120, keyGenerator: (_req, res) => res.locals.accountId,
    standardHeaders: 'draft-8', legacyHeaders: false,
  });
  const metadata = `${config.origin}/.well-known/oauth-protected-resource/mcp`;
  const cleanExpired = setInterval(() => {
    try { storage.prune(); }
    catch { console.error('Could not prune expired SolidTime MCP credentials'); }
  }, 60_000).unref();

  app.get('/health', (_req, res) => { res.json({ status: 'ok' }); });
  app.use((req, res, next) => {
    if (req.get('host')?.toLowerCase() !== publicHost || (config.secure && !req.secure)) {
      res.sendStatus(421);
      return;
    }
    delete req.headers['x-forwarded-host'];
    delete req.headers['x-forwarded-port'];
    req.headers['x-forwarded-proto'] = req.protocol;
    res.set({ 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY' });
    if (config.secure) res.set('Strict-Transport-Security', 'max-age=31536000');
    next();
  });

  function sendPage(res: Response, title: string, content: string, status = 200, callback = '') {
    const destinations = callback ? `'self' ${callback}` : "'self'";
    res.status(status).set({
      'Cache-Control': 'no-store',
      'Content-Security-Policy': `default-src 'none'; style-src 'self'; form-action ${destinations}; frame-ancestors 'none'; base-uri 'none'`,
    }).type('html').send(page(title, content));
  }

  function sameOriginForm(req: Request, res: Response, next: () => void) {
    const origin = req.get('origin');
    // With no-referrer, Firefox can send a null Origin for a same-origin form navigation.
    const privateNavigation = origin === 'null'
      && req.get('sec-fetch-site') === 'same-origin'
      && req.get('sec-fetch-mode') === 'navigate'
      && req.get('sec-fetch-dest') === 'document'
      && req.is('application/x-www-form-urlencoded');
    if (origin !== config.origin && !privateNavigation) { res.sendStatus(403); return; }
    next();
  }

  function showTokenForm(res: Response, client?: string, message?: string, callback?: string) {
    sendPage(res, client ? 'Connect SolidTime' : 'Manage SolidTime connections', `
${client ? `<p>Link your SolidTime account to <strong>${html(client)}</strong>.</p>` : '<p>Use a valid SolidTime token for the account whose connections you want to manage.</p>'}
${message ? `<p role="alert">${html(message)}</p>` : ''}
<form method="post">${tokenFields(config.instances)}
<div class="actions"><button>Verify API token</button>${client ? '<button name="action" value="cancel" class="secondary" formnovalidate>Cancel</button>' : ''}</div></form>`, message ? 400 : 200, callback);
  }

  const checkToken = async (req: Request) => {
    const parsed = tokenForm.safeParse(req.body);
    if (!parsed.success || !config.instances.has(parsed.data.instance)) throw new SolidTimeError(400, 'Choose a listed instance and enter a valid API token.');
    return verifySolidTime(parsed.data.instance, parsed.data.token);
  };

  function noteAccount(res: Response, account: Pick<Connection, 'origin' | 'userId'>) {
    const context = res.locals.auditRequest as AuditRequest | undefined;
    if (context) context.account_ref = createHmac('sha256', config.encryptionKey)
      .update(`tool-audit\0${account.origin}\0${account.userId}`).digest('hex').slice(0, 24);
  }

  function showAccountError(res: Response, message: string, status = 400) {
    sendPage(res, 'Connection could not be changed', `<p role="alert">${html(message)}</p><p><a href="/account">Manage SolidTime connections</a></p>`, status);
  }

  app.get('/', (_req, res) => sendPage(res, 'SolidTime for AI tools',
    '<p>Connect ChatGPT, Claude, or another MCP client to SolidTime to review tracked hours and manage time entries.</p><p><a href="/account">Manage SolidTime connections</a></p>'));
  app.get('/style.css', (_req, res) => { res.type('css').send(styles); });

  app.get('/account', (_req, res) => showTokenForm(res));
  app.post('/account', sameOriginForm, formLimit, formParser, async (req, res) => {
    const context = res.locals.auditRequest as AuditRequest | undefined;
    if (context) context.action = 'verify_token';
    try {
      const verified = await checkToken(req);
      noteAccount(res, verified);
      const ticket = storage.savePending(verified, 'manage');
      sendPage(res, 'Manage SolidTime connections', `${accountDetails(verified.name, verified.email, verified.origin)}
<p>Replace the token used by all existing links for this account, or disconnect all of them.</p>
<form method="post" action="/account/change"><input type="hidden" name="ticket" value="${ticket}"><div class="actions">
<button name="action" value="replace">Replace token</button><button name="action" value="disconnect" class="secondary">Disconnect all</button></div></form>`);
    } catch (error) { showTokenForm(res, undefined, error instanceof SolidTimeError ? error.message : 'Could not verify this SolidTime account.'); }
  });
  app.post('/account/change', sameOriginForm, formLimit, formParser, (req, res) => {
    const parsed = z.object({ ticket: ticketSchema, action: z.enum(['replace', 'disconnect']) }).safeParse(req.body);
    const context = res.locals.auditRequest as AuditRequest | undefined;
    if (context && parsed.success) context.action = parsed.data.action === 'replace' ? 'replace_token' : 'disconnect';
    const pending = parsed.success ? storage.takePending(parsed.data.ticket, 'manage') : undefined;
    if (!pending || !parsed.success || !config.instances.has(pending.origin)) {
      showAccountError(res, 'The confirmation expired. Verify your SolidTime token again.');
      return;
    }
    noteAccount(res, pending);
    const count = storage.changeConnections(pending, parsed.data.action);
    const message = count === 0 ? 'No active connections were found.' : parsed.data.action === 'replace'
      ? `Token replaced for ${count} ${count === 1 ? 'connection' : 'connections'}.`
      : `Disconnected ${count} ${count === 1 ? 'connection' : 'connections'}.`;
    sendPage(res, 'Manage SolidTime connections', `<p role="status">${message}</p><p><a href="/account">Return to account management</a></p>`);
  });

  app.get('/link/:uid', async (req, res) => {
    const details = await provider.interactionDetails(req, res);
    if (details.uid !== req.params.uid || details.prompt.name !== 'login'
      || !isAllowedRedirect(String(details.params.redirect_uri), config)) { res.sendStatus(404); return; }
    showTokenForm(res, displayClient(details), undefined, callbackOrigin(details));
  });
  app.post('/link/:uid', sameOriginForm, formLimit, formParser, async (req, res) => {
    const context = res.locals.auditRequest as AuditRequest | undefined;
    const action = req.body?.action;
    if (context) context.action = action === 'confirm' ? 'approve' : action === 'cancel' ? 'cancel' : 'verify_token';
    const interaction = await provider.interactionDetails(req, res);
    if (interaction.uid !== req.params.uid || interaction.prompt.name !== 'login'
      || !isAllowedRedirect(String(interaction.params.redirect_uri), config)) { res.sendStatus(404); return; }
    if (action === 'cancel') { await provider.interactionFinished(req, res, { error: 'access_denied' }); return; }
    const client = displayClient(interaction);
    const callback = callbackOrigin(interaction);
    if (action !== 'confirm') {
      try {
        const verified = await checkToken(req);
        noteAccount(res, verified);
        const ticket = storage.savePending(verified, interaction.uid);
        sendPage(res, 'Approve this connection', `<p>Allow <strong>${html(client)}</strong> to read time tracking data for this account.</p>
${accountDetails(verified.name, verified.email, verified.origin)}
<form method="post"><input type="hidden" name="ticket" value="${ticket}">
${config.enableWrites ? '<label><input type="checkbox" name="write" value="yes"> Allow editing time entries and starting or stopping timers</label>' : ''}
<div class="actions"><button name="action" value="confirm">Link account</button><button name="action" value="cancel" class="secondary">Cancel</button></div></form>`, 200, callback);
      } catch (error) { showTokenForm(res, client, error instanceof SolidTimeError ? error.message : 'Could not verify this SolidTime account.', callback); }
      return;
    }
    const ticket = ticketSchema.safeParse(req.body.ticket);
    const pending = ticket.success ? storage.takePending(ticket.data, interaction.uid) : undefined;
    if (!pending || !config.instances.has(pending.origin)) {
      showTokenForm(res, client, 'The confirmation expired. Verify your SolidTime token again.', callback);
      return;
    }
    noteAccount(res, pending);
    if (!storage.claimInteraction(interaction.uid)) {
      sendPage(res, 'Connection already approved', '<p>Return to your MCP client to continue.</p>', 409);
      return;
    }
    const accountId = storage.newConnectionId();
    const grant = new provider.Grant({ accountId, clientId: String(interaction.params.client_id) });
    const scopes = new Set(String(interaction.params.scope ?? '').split(' '));
    grant.addOIDCScope(['openid', 'offline_access'].filter(scope => scopes.has(scope)).join(' '));
    grant.addResourceScope(config.resource, MCP_SCOPE);
    const grantId = await grant.save();
    storage.createConnection(accountId, pending, config.enableWrites && req.body.write === 'yes', grantId);
    await provider.interactionFinished(req, res, { login: { accountId, remember: false }, consent: { grantId } }, { mergeWithLastSubmission: false });
  });

  app.get(['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp'], (_req, res) => {
    res.json({ resource: config.resource, authorization_servers: [config.origin], scopes_supported: [MCP_SCOPE], bearer_methods_supported: ['header'], resource_name: 'SolidTime MCP' });
  });
  app.all('/mcp', async (req, res, next) => {
    if (req.get('origin') && req.get('origin') !== config.origin) { res.sendStatus(403); return; }
    res.set('Cache-Control', 'no-store');
    const header = authorization.exec(req.get('authorization') ?? '');
    const token = header?.[1] ? await provider.AccessToken.find(header[1]) : undefined;
    const connection = token?.accountId && token.aud === config.resource && !token.isExpired && token.scopes.has(MCP_SCOPE)
      ? storage.getConnection(token.accountId) : undefined;
    if (!token || !connection || !config.instances.has(connection.origin)) {
      await anonymousMcpLimit(req, res, error => {
        if (error) { next(error); return; }
        res.set('WWW-Authenticate', `Bearer resource_metadata="${metadata}", scope="${MCP_SCOPE}"`).sendStatus(401);
      });
      return;
    }
    res.locals.accountId = token.accountId;
    res.locals.connection = connection;
    noteAccount(res, connection);
    next();
  }, connectedMcpLimit, async (req, res) => {
    if (req.method !== 'POST') { res.set('Allow', 'POST').sendStatus(405); return; }
    const connection = res.locals.connection as Connection;
    const mcp = buildMcp({ ...connection, allowWrite: config.enableWrites && connection.allowWrite });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => { void mcp.close().catch(() => {}); });
    await mcp.connectWithAudit(transport, audit, res.locals.auditRequest as AuditRequest | undefined);
    await transport.handleRequest(req, res);
  });

  app.use(['/register', '/token', '/revoke', '/authorize'], protocolLimit);
  app.use(provider.callback());
  app.use((error: unknown, req: Request, res: Response, next: (error: unknown) => void) => {
    if (res.headersSent) { next(error); return; }
    if (req.path.startsWith('/link/')) {
      sendPage(res, 'Connection expired', '<p>Start a new connection from your MCP client.</p>', 400);
      return;
    }
    res.sendStatus(500);
  });
  return { app, close() { clearInterval(cleanExpired); storage.close(); } };
}
