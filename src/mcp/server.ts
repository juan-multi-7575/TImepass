import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { GeminiAdapter } from '../adapter/gemini-adapter.js';
import { createTools } from './tools.js';

export async function createMcpServer(adapter?: GeminiAdapter) {
  const ada = adapter ?? new GeminiAdapter();

  // The bridge server keeps listening even when no extension has dialed in
  // yet (the driver rejects after its own 10s ceiling but leaves the server
  // up), so tools work as soon as the extension connects. Log loudly here —
  // a silent catch made MCP tools fail with "extension not connected" and no
  // hint why.
  await ada.connect().catch((error) => {
    console.error(
      '[timepass-mcp] Bridge not connected yet — starting MCP server anyway; tools will fail until the extension connects:',
      error instanceof Error ? error.message : error,
    );
  });

  // Best-effort shutdown so the WS server and pending timers don't outlive
  // the MCP process.
  const shutdown = () => {
    ada.close()
      .catch(() => undefined)
      .finally(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  return createTools(ada);
}

export async function startStdio() {
  const server = await createMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('[timepass-mcp] running on stdio');
}
