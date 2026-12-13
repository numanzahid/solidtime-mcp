# SolidTime MCP

Connect SolidTime to ChatGPT, Claude, and other AI clients using the Model Context Protocol (MCP). One self-hosted server can serve multiple people. Each person connects their own SolidTime account and decides whether to allow changes.

At the end of a busy week, you might be missing a time entry for a client call and still need to tally your project hours. With the connector, you can ask your AI client to review the week's activity, log the missing entry, and summarize your hours by project without leaving the conversation.

## Run the server

1. Copy `.env.example` to `.env` and restrict it to your user with `chmod 600 .env`.
2. Run `openssl rand -hex 32` twice. Put the two distinct values in `DATA_ENCRYPTION_KEY` and `COOKIE_SIGNING_KEY`.
3. Set `PUBLIC_ORIGIN` to the server's public HTTPS origin for remote clients, for example `https://mcp.example.com`. If TLS terminates at one local reverse proxy, set `TRUST_PROXY_HOPS=1` and proxy that hostname to `127.0.0.1:3000`. Preserve the public `Host` and set `X-Forwarded-Proto` from the actual connection. Route the whole hostname so that OAuth discovery and the account-linking page can reach the service too. Use the exact number of trusted proxy hops and keep the app port private.
4. Run `docker compose up -d --build`. Docker Compose publishes the port on loopback and persists the encrypted SQLite database in a named volume. Run one app replica per database. For local development, the default origin works without a TLS proxy.

Use `GET /health` for process health. Back up the SQLite database and encryption key securely and keep the key separate from the backup. Restoring an older database can restore revoked connections, so revoke any affected SolidTime tokens before using the restored service. Keep the encryption key stable across restarts.

SolidTime Cloud is available by default. Add self-hosted installations to `SOLIDTIME_INSTANCES` as a JSON list of objects with `name` and `origin`, using current versions of the SolidTime v1 API. Operators approve each origin. Users select from that list when linking. Actual tokens go through the account-linking page and do not belong in `.env` or the repository. See [SolidTime API access](https://docs.solidtime.io/user-guide/access-api).

## Connect an AI client

1. In SolidTime, use **Profile Settings > Create API Token** to create a dedicated personal token for this connection.
2. Add `https://mcp.example.com/mcp` as the remote MCP URL, replacing the example origin with your deployment.
   - **ChatGPT**. Add a custom MCP server, select **OAuth**, and use dynamic client registration. If you configure a workspace plugin with account-specific tool lists, enable dynamic tools. See [OpenAI's custom MCP setup](https://developers.openai.com/api/docs/guides/custom-mcp-server).
   - **Claude**. Add a custom connector, select **OAuth**, and choose **Automatic registration (DCR)**. Each user connects individually. See [Claude's custom connector setup](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp).
   - **Other clients**. Use Streamable HTTP and OAuth authorization code with S256 PKCE. Ask the operator to add the client's exact redirect URI to `OAUTH_REDIRECT_URIS` for dynamic registration. ChatGPT and Claude callback URLs are built in.
3. Follow the connector's sign-in prompt. Select the SolidTime instance on the account-linking page, paste the token, and verify the displayed account. Select **Link account** to approve. When writes are enabled on the server, you can opt in to them here.
4. Try asking, "Which SolidTime organizations can I access?" or "Summarize my time for last week by project."

The SolidTime API token is sent only to the selected SolidTime instance after account linking. The AI connector receives a separate, short-lived access token for the MCP service and refreshes it through OAuth. Connection credentials are encrypted at rest. Configure reverse proxies and tracing to omit authorization headers, request bodies, and OAuth callback query strings from logs.

Visit `/account` with a valid token for the same SolidTime account to replace the token or disconnect all of that account's links on this service. To enable write access for a previously read-only connection, reconnect and opt in after the operator enables `ENABLE_WRITES=true`.

## Tools

- **Read**. Identify your account, list organizations, projects, tasks, clients, and tags, review your time entries, summarize completed work, and check the active timer.
- **Write (opt-in)**. Log a completed entry, update an entry, and start or stop a timer. SolidTime applies the linked account's organization permissions.

## Application audit log

Set `APP_LOG_ENABLED=true` to write `app.jsonl` under `APP_LOG_DIR` (default `./logs`). With Docker Compose, this is the host directory. Create it with mode `0700` and make it writable by container UID 1000 before enabling logging. The previous `TOOL_LOG_ENABLED` and `TOOL_LOG_DIR` settings still work.

HTTP entries record the time, method, route, status, duration, peer IP, and available client and forwarded IP hints. Tool entries record the tool and its outcome. Both share a generated request ID and include a pseudonymous SolidTime account reference when known. Auth forms also record the action taken. Raw URLs and queries, credentials, arguments, and returned data stay out of the file.

Add a host logrotate rule with the absolute path to your log file. The app opens the current file for each write, and `create` preserves the original owner and group.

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

Use Node.js 24 or later. Run `npm ci` and `npm test` to exercise the OAuth and MCP flows with two accounts against a local SolidTime API fixture. To run the app locally, build it with `npm run build`, then run `node --env-file=.env dist/main.js`.

## License

[MIT](LICENSE). SolidTime MCP is an independent integration.
