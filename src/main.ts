import { buildApp } from './app.js';
import { readConfig } from './config.js';

try {
  process.umask(0o077);
  const config = readConfig(process.env);
  const { app, close } = await buildApp(config);
  const server = app.listen(config.port, config.host, () => console.log(`SolidTime MCP listening on port ${config.port}`));
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  server.on('error', (error: NodeJS.ErrnoException) => {
    console.error('Could not start SolidTime MCP:', error.code ?? 'listen failed');
    close();
    process.exitCode = 1;
  });
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => server.close(close));
} catch {
  console.error('Could not start SolidTime MCP. Check the environment variables, database, and tool log permissions.');
  process.exitCode = 1;
}
