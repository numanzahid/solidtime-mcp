import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { mkdtemp, readFile, rename, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp } from '../dist/app.js';
import { readConfig } from '../dist/config.js';
import { openAppAudit } from '../dist/app-audit.js';

const callback = 'http://127.0.0.1:5555/callback';
const pendingTicket = /name="ticket" value="([a-f0-9]{64})"/;
const badOrg = randomUUID();

function fakeAccount(name) {
  return { name, org: randomUUID(), user: randomUUID(), member: randomUUID(), token: `test-${name}-upstream-token`, timer: null };
}

async function listen(server, port = 0) {
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

function mockSolidTime(accounts) {
  return createServer(async (req, res) => {
    const token = req.headers.authorization?.slice('Bearer '.length);
    const account = accounts.get(token);
    const url = new URL(req.url, 'http://fixture.example');
    const path = url.pathname.replace('/api/v1/', '');
    const send = (status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data }));
    };
    if (!account) return send(401, null);
    if (path === 'users/me') return send(200, { id: account.user, name: account.name, email: `${account.name.toLowerCase()}@example.com`, timezone: 'UTC' });
    if (path === 'users/me/memberships') return send(200, [{ id: account.member, role: 'employee', organization: { id: account.org, name: account.name } }]);
    if (path === 'users/me/time-entries/active') return send(account.timer ? 200 : 404, account.timer);
    const [, org, resource, id] = path.split('/');
    if (org !== account.org || resource !== 'time-entries') return send(403, null);
    if (req.method === 'GET') {
      assert.equal(url.searchParams.get('member_id'), account.member);
      assert.equal(url.searchParams.get('start'), '2026-12-10T04:00:00Z');
      if (id === 'aggregate') return send(200, { seconds: 3600 });
      return send(200, [{ description: account.name }]);
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (req.method === 'POST') {
      assert.equal(body.member_id, account.member);
      if (body.end === null) {
        account.timer = { id: randomUUID(), organization_id: org, user_id: account.user, start: '2026-12-10T04:00:00Z' };
        return send(200, account.timer);
      }
      assert.equal(body.start, '2026-12-10T04:00:00Z');
      return send(200, { id: randomUUID(), ...body });
    }
    if (req.method === 'PUT') {
      if (account.timer?.id === id) account.timer = null;
      return send(200, { id, ...body });
    }
    send(404, null);
  });
}

function browser(base) {
  const cookies = new Map();
  return async (url, form, options = {}) => {
    // Send browser headers verbatim. Fetch supplies its own Sec-Fetch-Mode.
    const body = form && new URLSearchParams(form).toString();
    const response = await new Promise((resolve, reject) => {
      const outgoing = request(new URL(url, base), {
        method: form ? 'POST' : 'GET',
        headers: {
          ...(form && {
            'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body),
            ...(url !== '/token' && { Origin: base }),
          }),
          Cookie: Array.from(cookies, ([name, value]) => `${name}=${value}`).join('; '),
          ...options.headers,
        },
      }, incoming => {
        const chunks = [];
        incoming.on('data', chunk => chunks.push(chunk));
        incoming.on('error', reject);
        incoming.on('end', () => {
          const headers = new Headers();
          for (const [name, values] of Object.entries(incoming.headersDistinct)) {
            for (const value of values) headers.append(name, value);
          }
          resolve(new Response(chunks.length ? Buffer.concat(chunks) : null, { status: incoming.statusCode, headers }));
        });
      });
      outgoing.on('error', reject);
      outgoing.end(body);
    });
    for (const cookie of response.headers.getSetCookie()) {
      const [name, value] = cookie.split(';')[0].split('=');
      if (value) cookies.set(name, value);
      else cookies.delete(name);
    }
    return response;
  };
}

async function openConnection(base, client, upstream, account, { allowWrite, includeResource = true, privateNavigation = false, web = browser(base) } = {}) {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const authorization = new URLSearchParams({
    client_id: client.client_id, response_type: 'code', redirect_uri: callback, state: 'fixture-state',
    scope: 'solidtime offline_access', code_challenge: challenge, code_challenge_method: 'S256', prompt: 'consent',
    ...(includeResource && { resource: `${base}/mcp` }),
  });
  const begin = await web(`/authorize?${authorization}`);
  assert.equal(begin.status, 303, await begin.text());
  const link = begin.headers.get('location');
  assert.match(link, /\/link\//);
  const linkPage = await web(link);
  assert.equal(linkPage.headers.get('referrer-policy'), 'no-referrer');
  assert.match(await linkPage.text(), /Personal API token/);
  const wrongOrigin = await web(link, { instance: upstream, token: account.token }, { headers: { Origin: 'https://example.net' } });
  assert.equal(wrongOrigin.status, 403);
  const firefoxHeaders = { Origin: 'null', 'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' };
  if (privateNavigation) {
    const form = { instance: upstream, token: account.token };
    for (const headers of [
      { Origin: 'null' },
      { ...firefoxHeaders, 'Sec-Fetch-Site': 'same-site' },
      { ...firefoxHeaders, 'Sec-Fetch-Site': 'cross-site' },
      { ...firefoxHeaders, Origin: 'https://example.net' },
    ]) assert.equal((await web(link, form, { headers })).status, 403);
  }
  const navigation = privateNavigation ? { headers: firefoxHeaders } : undefined;
  const preview = await web(link, { instance: upstream, token: account.token }, navigation);
  assert.equal(preview.status, 200);
  const body = await preview.text();
  assert.ok(body.includes(account.name));
  assert.ok(!body.includes(account.token));
  const ticket = pendingTicket.exec(body)?.[1];
  assert.ok(ticket, body);
  const confirm = await web(link, { action: 'confirm', ticket, ...(allowWrite && { write: 'yes' }) }, navigation);
  assert.equal(confirm.status, 303, await confirm.text());
  let resumed = await web(confirm.headers.get('location'));
  if (resumed.status === 200) {
    // The provider clears the previous account session when a browser links a different account.
    const form = await resumed.text();
    const action = /<form[^>]*action="([^"]+)"/.exec(form)?.[1];
    const csrf = /name="xsrf" value="([^"]+)"/.exec(form)?.[1];
    assert.ok(action && csrf, form);
    const cleared = await web(action, { xsrf: csrf, logout: 'yes' });
    assert.ok([302, 303].includes(cleared.status), await cleared.text());
    resumed = await web(cleared.headers.get('location'));
  }
  assert.ok([302, 303].includes(resumed.status), await resumed.text());
  const complete = new URL(resumed.headers.get('location'), base);
  assert.equal(complete.origin + complete.pathname, callback, complete.toString());
  assert.equal(complete.searchParams.get('state'), 'fixture-state');
  assert.equal(complete.searchParams.get('iss'), base);
  const code = complete.searchParams.get('code');
  assert.ok(code, complete.toString());
  const exchange = { grant_type: 'authorization_code', client_id: client.client_id, redirect_uri: callback, code, code_verifier: verifier,
    ...(includeResource && { resource: `${base}/mcp` }) };
  const wrong = await web('/token', { ...exchange, code_verifier: randomBytes(32).toString('base64url') });
  assert.equal(wrong.status, 400);
  const issued = await web('/token', exchange);
  const tokens = await issued.json();
  assert.equal(issued.status, 200, JSON.stringify(tokens));
  assert.notEqual(tokens.access_token, account.token);
  assert.ok(tokens.refresh_token);
  return { tokens, web, exchange };
}

async function connectMcp(base, token) {
  const mcp = new Client({ name: 'fixture', version: '1.0.0' });
  await mcp.connect(new StreamableHTTPClientTransport(new URL('/mcp', base), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return mcp;
}

test('OAuth, tenant isolation, account management, token storage, and time tools', async t => {
  const alice = fakeAccount('Alice');
  const alex = { ...alice, token: 'test-Alice-replacement-token' };
  const blair = fakeAccount('Blair');
  const upstream = mockSolidTime(new Map([[alice.token, alice], [alex.token, alex], [blair.token, blair]]));
  const upstreamOrigin = await listen(upstream);
  t.after(() => upstream.close());
  const folder = await mkdtemp(join(tmpdir(), 'solidtime-mcp-'));
  t.after(async () => rm(folder, { recursive: true, force: true }));
  const server = createServer();
  const base = await listen(server);
  const database = join(folder, 'vault.sqlite');
  const logs = join(folder, 'logs');
  const auditFile = join(logs, 'app.jsonl');
  assert.equal(openAppAudit('false', logs), undefined);
  await assert.rejects(stat(logs), { code: 'ENOENT' });
  const config = readConfig({ PUBLIC_ORIGIN: base, DATABASE_PATH: database,
    DATA_ENCRYPTION_KEY: randomBytes(32).toString('hex'), COOKIE_SIGNING_KEY: randomBytes(32).toString('hex'),
    SOLIDTIME_INSTANCES: JSON.stringify([{ name: 'Fixture', origin: upstreamOrigin }]), ENABLE_WRITES: 'true', OAUTH_REDIRECT_URIS: callback,
    APP_LOG_ENABLED: 'true', APP_LOG_DIR: logs });
  let service = await buildApp(config);
  server.on('request', service.app);
  t.after(() => { server.close(); service.close(); });

  const unauthenticated = await fetch(`${base}/mcp`);
  assert.equal(unauthenticated.status, 401);
  const missing = await fetch(`${base}/unlogged-private-path?unlogged-private-query=1`);
  assert.equal(missing.status, 404);
  assert.match(unauthenticated.headers.get('www-authenticate'), /oauth-protected-resource\/mcp/);
  const protectedResource = await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json();
  assert.deepEqual(protectedResource.authorization_servers, [base]);
  assert.equal(protectedResource.resource, `${base}/mcp`);
  const discovery = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
  assert.equal(discovery.issuer, base);
  assert.ok(discovery.code_challenge_methods_supported.includes('S256'));
  const register = redirect => fetch(discovery.registration_endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ redirect_uris: [redirect], grant_types: ['authorization_code', 'refresh_token'], token_endpoint_auth_method: 'none' }),
  });
  assert.equal((await register('https://example.net/callback')).status, 400);
  for (const redirect of ['https://claude.ai/api/mcp/auth_callback', 'https://chatgpt.com/connector_platform_oauth_redirect', 'https://chatgpt.com/connector/oauth/callback_fixture']) {
    const response = await register(redirect);
    assert.equal(response.status, 201, await response.text());
  }
  const registered = await register(callback);
  const client = await registered.json();
  assert.equal(registered.status, 201, JSON.stringify(client));
  const raw = await fetch(`${base}/mcp`, { headers: { Authorization: `Bearer ${alice.token}` } });
  assert.equal(raw.status, 401);
  const a = await openConnection(base, client, upstreamOrigin, alice, { allowWrite: true });
  const b = await openConnection(base, client, upstreamOrigin, blair, { includeResource: false, privateNavigation: true, web: a.web });
  const aMcp = await connectMcp(base, a.tokens.access_token);
  const bMcp = await connectMcp(base, b.tokens.access_token);
  t.after(async () => { await aMcp.close(); await bMcp.close(); });
  assert.ok((await aMcp.listTools()).tools.some(tool => tool.name === 'start_timer'));
  assert.ok(!(await bMcp.listTools()).tools.some(tool => tool.name === 'start_timer'));
  const call = (mcp, name, args = {}) => mcp.callTool({ name, arguments: args });
  assert.equal((await call(aMcp, 'list_organizations')).structuredContent.data[0].id, alice.org);
  assert.equal((await call(bMcp, 'list_organizations')).structuredContent.data[0].id, blair.org);
  assert.equal((await call(bMcp, 'get_profile')).structuredContent.name, 'Blair');
  const dates = { start: '2026-12-10T09:00:00+05:00', end: '2026-12-10T10:00:00+05:00' };
  const args = { organization_id: alice.org, ...dates };
  const expectedDenied = await call(bMcp, 'list_time_entries', args);
  assert.equal(expectedDenied.isError, true);
  assert.match(expectedDenied.content[0].text, /not a member/);
  assert.equal((await call(aMcp, 'list_time_entries', args)).structuredContent.data.entries[0].description, 'Alice');
  assert.equal((await call(aMcp, 'summarize_time', args)).structuredContent.data.seconds, 3600);
  const entry = (await call(aMcp, 'create_time_entry', { ...args, description: 'Test entry' })).structuredContent.data;
  assert.ok(entry.id);
  assert.equal((await call(aMcp, 'update_time_entry', { organization_id: alice.org, entry_id: entry.id, description: 'Updated' })).structuredContent.data.description, 'Updated');
  const timer = (await call(aMcp, 'start_timer', { organization_id: alice.org })).structuredContent.data;
  assert.equal((await call(aMcp, 'start_timer', { organization_id: alice.org })).isError, true);
  assert.equal((await call(aMcp, 'stop_timer', { entry_id: badOrg })).isError, true);
  assert.equal((await call(aMcp, 'stop_timer', { entry_id: timer.id })).structuredContent.data.id, timer.id);
  assert.equal((await call(aMcp, 'get_active_timer')).structuredContent.data, null);
  assert.equal((await call(aMcp, 'unknown_private_tool_name')).isError, true);
  assert.equal((await call(aMcp, 'list_time_entries')).isError, true);

  async function readAudit(until) {
    for (let attempt = 0; attempt < 25; attempt++) {
      const text = await readFile(auditFile, 'utf8');
      const entries = text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
      if (until(entries)) return { text, entries };
      await setTimeout(20);
    }
    assert.fail('Expected MCP app log entry was not written');
  }
  const { text: auditText, entries } = await readAudit(rows =>
    rows.some(entry => entry.event === 'tool_call' && entry.tool === 'list_time_entries' && entry.outcome === 'error'
      && rows.some(request => request.event === 'http_request' && request.request_id === entry.request_id)));
  const orgReads = entries.filter(entry => entry.event === 'tool_call' && entry.tool === 'list_organizations' && entry.outcome === 'success');
  assert.equal(orgReads.length, 2);
  assert.notEqual(orgReads[0].account_ref, orgReads[1].account_ref);
  assert.ok(entries.some(entry => entry.tool === 'list_time_entries' && entry.outcome === 'error'));
  assert.ok(entries.some(entry => entry.tool === 'unrecognized' && entry.outcome === 'error'));
  assert.ok(entries.some(entry => entry.event === 'http_request' && entry.route === '/mcp' && entry.status === 401));
  assert.ok(entries.some(entry => entry.event === 'http_request' && entry.route === 'unmatched' && entry.status === 404));
  assert.ok(entries.some(entry => entry.event === 'http_request' && entry.route === '/link/:uid' && entry.action === 'approve' && entry.status === 303));
  for (const call of orgReads) {
    const request = entries.find(entry => entry.event === 'http_request' && entry.request_id === call.request_id);
    assert.equal(request?.route, '/mcp');
    assert.deepEqual(request.mcp_methods, ['tools/call']);
    assert.equal(request.account_ref, call.account_ref);
  }
  for (const secret of [alice.token, a.tokens.access_token, alice.user, alice.org, 'Alice', 'Test entry',
    'unknown_private_tool_name', 'unlogged-private-path', 'unlogged-private-query']) {
    assert.ok(!auditText.includes(secret));
  }
  assert.equal((await stat(auditFile)).mode & 0o777, 0o600);
  await rename(auditFile, auditFile + '.1');
  assert.equal((await call(aMcp, 'get_profile')).structuredContent.name, 'Alice');
  const rotated = await readAudit(rows => rows.some(entry => entry.event === 'http_request' && entry.route === '/mcp'));
  const afterRotation = rotated.entries.find(entry => entry.event === 'tool_call' && entry.tool === 'get_profile');
  assert.ok(afterRotation);
  assert.equal(afterRotation.account_ref, orgReads[0].account_ref);

  // Open the database again before using an existing connection.
  server.removeListener('request', service.app);
  service.close();
  service = await buildApp(config);
  server.on('request', service.app);
  assert.equal((await call(aMcp, 'get_profile')).structuredContent.name, 'Alice');

  const management = async (credential, action) => {
    const form = await a.web('/account', { instance: upstreamOrigin, token: credential });
    const page = await form.text();
    const ticket = pendingTicket.exec(page)?.[1];
    assert.ok(ticket, page);
    return await (await a.web('/account/change', { ticket, action })).text();
  };
  assert.match(await management(alex.token, 'replace'), /Token replaced for 1 connection/);
  assert.equal((await call(aMcp, 'get_profile')).structuredContent.name, 'Alice');
  const dbFiles = await Promise.all([database, `${database}-wal`].map(file => readFile(file)));
  for (const file of dbFiles) {
    for (const secret of [alice.token, alex.token, blair.token, a.tokens.access_token, b.tokens.refresh_token]) assert.ok(!file.includes(secret));
  }
  const refreshed = await b.web('/token', { grant_type: 'refresh_token', client_id: client.client_id, refresh_token: b.tokens.refresh_token });
  const newTokens = await refreshed.json();
  assert.equal(refreshed.status, 200, JSON.stringify(newTokens));
  assert.notEqual(newTokens.refresh_token, b.tokens.refresh_token);
  assert.match(await management(alex.token, 'disconnect'), /Disconnected 1 connection/);
  assert.equal((await fetch(`${base}/mcp`, { headers: { Authorization: `Bearer ${a.tokens.access_token}` } })).status, 401);
  assert.equal((await a.web('/token', { grant_type: 'refresh_token', client_id: client.client_id, refresh_token: a.tokens.refresh_token })).status, 400);
  assert.equal((await call(bMcp, 'get_profile')).structuredContent.name, 'Blair');
  const replay = await b.web('/token', b.exchange);
  assert.equal(replay.status, 400);
  assert.equal((await fetch(`${base}/mcp`, { headers: { Authorization: `Bearer ${newTokens.access_token}` } })).status, 401);
});
