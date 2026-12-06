import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { GeminiAdapter } from '../adapter/gemini-adapter.js';

export function createTools(adapter: GeminiAdapter): Server {
  const server = new Server(
    {
      name: 'gemini-automation',
      version: '1.0.0',
    },
    {
      capabilities: {
        tools: {},
      },
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: 'browser_ask',
        description: 'Send a prompt to Gemini chatbot and return its response',
        inputSchema: {
          type: 'object',
          properties: {
            prompt: { type: 'string', description: 'The prompt to send' },
          },
          required: ['prompt'],
        },
      },
      {
        name: 'browser_observe',
        description: 'Observe the current Gemini response until it stops growing (no typing)',
        inputSchema: {
          type: 'object',
          properties: {
            timeoutMs: { type: 'number', description: 'Max wait in ms (default 60000)' },
            settleMs: { type: 'number', description: 'Stability window in ms (default 3000)' },
          },
        },
      },
      {
        name: 'browser_dom_snapshot',
        description: 'Capture an accessibility-oriented DOM snapshot of the current page',
        inputSchema: {
          type: 'object',
          properties: {
            selector: { type: 'string', description: 'CSS selector (default: document root)' },
            maxDepth: { type: 'number', description: 'Maximum tree depth to serialize (default 10)' },
          },
        },
      },
      {
        name: 'browser_capture_response',
        description: 'Capture the latest Gemini response as a sanitized HTML, reconstructed Markdown, JSON outline, plain text, or PDF. Completion is not verified.',
        inputSchema: {
          type: 'object',
          properties: {
            format: { type: 'string', enum: ['json', 'html', 'markdown', 'text', 'pdf'], description: 'Output format (default: json)' },
          },
        },
      },
      {
        name: 'browser_screenshot',
        description: 'Capture a viewport screenshot as a base64 PNG data URL',
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'browser_navigate',
        description: 'Navigate the Gemini tab to a URL (reuses an existing Gemini tab)',
        inputSchema: {
          type: 'object',
          properties: { url: { type: 'string', description: 'URL to navigate to' } },
          required: ['url'],
        },
      },
      {
        name: 'browser_tabs',
        description: 'List all open browser tabs with their titles and URLs',
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'browser_history',
        description: 'Retrieve recent chat history from the Gemini sidebar',
        inputSchema: { type: 'object', properties: {} },
      },
    ],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;

    switch (name) {
      case 'browser_ask': {
        const prompt = (args as any).prompt as string;
        if (!prompt) {
          return { content: [{ type: 'text', text: 'Error: prompt is required' }], isError: true };
        }
        const response = await adapter.ask(prompt);
        const text = response.text || '(empty response)';
        return { content: [{ type: 'text', text }] };
      }
      case 'browser_observe': {
        const timeoutMs = (args as any)?.timeoutMs as number | undefined;
        const settleMs = (args as any)?.settleMs as number | undefined;
        const observed = await adapter.observe({ timeoutMs, settleMs });
        const text = observed.text || '(no response observed)';
        return { content: [{ type: 'text', text }] };
      }
      case 'browser_dom_snapshot': {
        const selector = (args as any)?.selector as string | undefined;
        const maxDepth = (args as any)?.maxDepth as number | undefined;
        const snapshot = await adapter.dumpDom(selector, maxDepth);
        return { content: [{ type: 'text', text: JSON.stringify(snapshot, null, 2) }] };
      }
      case 'browser_capture_response': {
        const format = (args as any)?.format ?? 'json';
        if (!['json', 'html', 'markdown', 'text', 'pdf'].includes(format)) {
          return { content: [{ type: 'text', text: 'Error: invalid response format' }], isError: true };
        }
        if (format === 'pdf') {
          const { pdf, warnings } = await adapter.captureResponsePdf();
          return { content: [
            { type: 'text', text: JSON.stringify({ warnings }) },
            { type: 'resource', resource: { uri: 'timepass://capture/response.pdf', mimeType: 'application/pdf', blob: pdf.toString('base64') } },
          ] };
        }
        const result = await adapter.captureResponse();
        if (format === 'json') return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
        return { content: [
          { type: 'text', text: result[format as 'html' | 'markdown' | 'text'] },
          { type: 'text', text: JSON.stringify({ generating: result.generating, warnings: result.warnings }) },
        ] };
      }
      case 'browser_screenshot': {
        const dataUrl = await adapter.captureScreenshot();
        // Full data URL — MCP clients embed/decode it directly; truncating
        // would render the base64 unusable.
        return { content: [{ type: 'text', text: dataUrl }] };
      }
      case 'browser_navigate': {
        const url = (args as any).url as string;
        if (!url) {
          return { content: [{ type: 'text', text: 'Error: url is required' }], isError: true };
        }
        const result = await adapter.navigate(url);
        return { content: [{ type: 'text', text: `Navigated to ${result.url ?? url} (tab ${result.tabId})` }] };
      }
      case 'browser_tabs': {
        const tabs = await adapter.listTabs();
        const lines = tabs.map((t: any) => `[${t.tabId}] ${t.title} - ${t.url}`);
        return { content: [{ type: 'text', text: lines.join('\n') || '(no tabs)' }] };
      }
      case 'browser_history': {
        const history = await adapter.listHistory();
        const lines = history.map((h: any) => `${h.title} - ${h.url}`);
        return { content: [{ type: 'text', text: lines.join('\n') || '(no history)' }] };
      }
      default:
        return {
          content: [{ type: 'text', text: `Unknown tool: ${name}` }],
          isError: true,
        };
    }
  });

  return server;
}
