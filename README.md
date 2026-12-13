# SolidTime MCP

Connect [SolidTime](https://www.solidtime.io/) to ChatGPT, Claude, and other AI clients through the [Model Context Protocol (MCP)](https://modelcontextprotocol.io/). Run one server for multiple people. Each person links their own SolidTime account and can choose whether to allow edits and timer actions.

At the end of the week, you can ask an assistant to summarize time by project, find a missing entry, and log it using your existing SolidTime account.

## Start the server

You need Docker Compose and OpenSSL. SolidTime Cloud is available by default. You can also add your own server using the SolidTime v1 API.

1. Clone this repository and enter the directory. Run `umask 077` and `cp .env.example .env`.
2. Run `openssl rand -hex 32` twice. Set `DATA_ENCRYPTION_KEY` and `COOKIE_SIGNING_KEY` in `.env` to the two distinct results.
3. Run `docker compose up -d --build --wait`. Check `curl -fsS http://127.0.0.1:3000/health` for `{"status":"ok"}`. This default loopback endpoint is for local testing. Use a public HTTPS origin for ChatGPT or Claude web.

Compose stores encrypted credentials and OAuth state in a SQLite volume. Keep the encryption key stable across restarts and back it up separately from the database. Use one app replica per database. Restoring an older backup can restore revoked connections. Revoke affected tokens in SolidTime before serving a restored database.

## Deploy over HTTPS

1. Set `PUBLIC_ORIGIN` to your public HTTPS origin, such as `https://solidtime-mcp.example.com`.
2. For a single trusted reverse proxy, set `TRUST_PROXY_HOPS=1`. Keep the app port private and have the proxy preserve the public `Host` and supply the scheme from the trusted connection. Route the entire hostname so the OAuth endpoints and sign-in pages are reachable.
3. Recreate the service with `docker compose up -d --build --wait`. Verify `/health` on the public hostname.

For Caddy on the same host, use this configuration with your hostname.

```caddyfile
solidtime-mcp.example.com {
    reverse_proxy 127.0.0.1:3000
}
```

If the proxy is containerized, use a shared Docker network and target the MCP container's port 3000. Configure access logs and tracing to omit authorization headers, bodies, and OAuth query strings.

## Connect an AI client

1. In SolidTime, open **Profile Settings > Create API Token** and create a personal token for this connection. [SolidTime API access](https://docs.solidtime.io/user-guide/access-api)
2. Add `https://solidtime-mcp.example.com/mcp` to your AI client, using your deployment hostname.
   - **ChatGPT**. Add a custom MCP server and choose **OAuth** with dynamic client registration. Enable dynamic tools for workspace plugins that need different tool lists per connected account. [ChatGPT setup](https://developers.openai.com/api/docs/guides/custom-mcp-server)
   - **Claude**. Add a custom remote connector, choose **OAuth**, and select **Automatic registration (DCR)**. Each person signs in separately. [Claude setup](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp)
   - **Other MCP clients**. Use Streamable HTTP and OAuth authorization code with S256 PKCE. Add the client's exact redirect URI to `OAUTH_REDIRECT_URIS` if needed for dynamic registration.
3. Follow the connector's sign-in prompt to the MCP service. Select your SolidTime instance, paste your personal token, confirm the displayed account, and select **Link account**.
4. Try asking, "Which SolidTime organizations can I access?" or "Summarize my time last week by project."

The MCP service stores the personal token encrypted and uses it to call the selected SolidTime instance. The connector receives a separate short-lived OAuth token for the MCP server. To replace your SolidTime token or disconnect all links for that account, visit `/account` on your MCP hostname and verify a valid token for the same account.

## Tools and configuration

- **Read**. View your account, organizations, projects, tasks, clients, tags, time entries, summaries, and active timer.
- **Write**. Create or edit time entries and start or stop timers. Set `ENABLE_WRITES=true` on the server and opt in during account linking. SolidTime applies the permissions of the linked account. To give an existing read-only link write access, reconnect and opt in.

| Variable | Purpose |
|----------|---------|
| `PUBLIC_ORIGIN` | Exact origin clients use. Start with the loopback value in `.env.example` for local testing. |
| `DATA_ENCRYPTION_KEY`, `COOKIE_SIGNING_KEY` | Two distinct 32-byte keys in hexadecimal. |
| `TRUST_PROXY_HOPS` | `0` for direct local access, `1` for one trusted reverse proxy. Set to match the deployment. |
| `SOLIDTIME_INSTANCES` | JSON array of approved origins. Defaults to SolidTime Cloud. Each entry has `name` and `origin`. |
| `OAUTH_REDIRECT_URIS` | Extra exact OAuth callback URLs, separated by commas. ChatGPT and Claude callbacks are built in. |
| `PORT` | Host port. Defaults to `3000`. Match it in `PUBLIC_ORIGIN` for a loopback deployment. |
| `ENABLE_WRITES` | Offer write access during account linking. Defaults to `false`. |
| `APP_LOG_ENABLED`, `APP_LOG_DIR` | Optional app logging switch and log directory. |

For a self-hosted instance, add it to `SOLIDTIME_INSTANCES` in `.env`, for example `SOLIDTIME_INSTANCES='[{"name":"My SolidTime","origin":"https://time.example.com"}]'`. Put personal API tokens in the account-linking form.

## Application audit log

Set `APP_LOG_ENABLED=true` to write `app.jsonl` under `APP_LOG_DIR` (default `./logs`). Under Compose, create that host directory with mode `0700` and make it writable by container UID 1000. The previous `TOOL_LOG_ENABLED` and `TOOL_LOG_DIR` settings still work.

A request ID links HTTP entries to their tool calls. Entries include status, duration, available source hints, and a pseudonymous SolidTime account reference when known. Raw URLs, queries, credentials, arguments, and returned data stay out of the log.

To rotate the logs on Linux, replace the example path with the absolute host path and add this rule to `/etc/logrotate.d/`.

```text
/path/to/logs/app.jsonl {
    daily
    rotate 30
    compress
    delaycompress
    missingok
    notifempty
    create 0600
}
```

## Develop

Use Node.js 24 or newer. Run `npm ci` and `npm test` to exercise the OAuth and MCP flows against a local fixture with two accounts. To start the app directly, run `npm run build` and `node --env-file=.env dist/main.js` after configuring `.env` for loopback.

## License

[MIT](LICENSE). SolidTime MCP is an independent integration.
