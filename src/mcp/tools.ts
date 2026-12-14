import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { GeminiAdapter } from '../adapter/gemini-adapter.js';
import { BrowserClient, PageActionError } from '../browser/client.js';

/**
 * Universal site-control tools (`browser_site_*`).
 *
 * Names are prefixed `browser_site_` so they never collide with the
 * Gemini-specific `browser_*` family above, whose semantics (an "ask" turn
 * against one dedicated tab) are different from "act on whichever tab the
 * user attached". See docs/adr/0004-universal-browser-agent.md.
 */
export const PAGE_TOOL_NAMES = new Set([
  'browser_site_open',
  'browser_site_read',
  'browser_site_snapshot',
  'browser_site_act',
  'browser_site_nav',
  'browser_site_tabs',
  'browser_site_attach',
  'browser_site_detach',
  'browser_site_eval',
  'browser_site_net',
  'browser_site_console',
]);

function pageTools() {
  const tabId = { type: 'number', description: 'Target tab id (default: the active attached tab)' };
  return [
    {
      name: 'browser_site_open',
      description:
        'Open a URL in an agent tab (attaches it). Universal mode is opt-in per origin: the first call against a new site returns permission_required and the user must grant it from the Timepass toolbar popup ("Allow this site").',
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'Absolute http(s) URL' },
          newTab: { type: 'boolean', description: 'Always open a fresh tab (default false: reuse)' },
          group: { type: 'boolean', description: 'Put the tab in the "🤖 Timepass Agent" group (default true)' },
          waitUntil: { type: 'string', enum: ['dom', 'load', 'network-idle'], description: 'Readiness signal (default dom)' },
          settleMs: { type: 'number', description: 'Extra mutation-quiescence wait in ms (default 150)' },
        },
        required: ['url'],
      },
    },
    {
      name: 'browser_site_read',
      description:
        'Read the attached tab as pruned Markdown (or plain text) — cheap, high-recall page content. Truncated reads return nextOffset for continuation.',
      inputSchema: {
        type: 'object',
        properties: {
          tabId,
          selector: { type: 'string', description: 'CSS selector scoping the read (default: main content)' },
          format: { type: 'string', enum: ['markdown', 'text'], description: 'Output format (default markdown)' },
          maxChars: { type: 'number', description: 'Character budget (default 20000, max 100000)' },
          offset: { type: 'number', description: 'Continuation offset from a previous truncated read' },
          includeLinks: { type: 'boolean', description: 'Append a link list' },
        },
      },
    },
    {
      name: 'browser_site_snapshot',
      description:
        'Snapshot the attached tab as an indexed interactive DOM: every actionable element gets a [ref=eN] handle plus role, accessible name and state. Read → snapshot → act-by-ref is the intended loop; refs go stale after the page changes.',
      inputSchema: {
        type: 'object',
        properties: {
          tabId,
          selector: { type: 'string', description: 'Scope the snapshot to a subtree' },
          maxRefs: { type: 'number', description: 'Ref budget (default 300)' },
          maxNodes: { type: 'number', description: 'Node visit budget (default 5000)' },
        },
      },
    },
    {
      name: 'browser_site_act',
      description:
        'Act on the attached tab: click, type, press, scroll, hover, focus, select, wait. Target by ref (preferred) or CSS selector. The reply states the tier that ran (dom/pointer/cdp) and whether the page changed.',
      inputSchema: {
        type: 'object',
        properties: {
          tabId,
          action: {
            type: 'string',
            enum: ['click', 'type', 'press', 'scroll', 'hover', 'focus', 'select', 'wait'],
          },
          ref: { type: 'string', description: 'Ref from the latest snapshot, e.g. e12' },
          selector: { type: 'string', description: 'CSS selector (fallback when no ref is known)' },
          text: { type: 'string', description: 'Text to type, or the option to select' },
          key: { type: 'string', description: 'Key for press, e.g. Enter, Tab, Escape, ArrowDown' },
          dy: { type: 'number', description: 'Scroll delta in CSS pixels' },
          settleMs: { type: 'number', description: 'Wait after the action before reporting changed' },
          strategy: { type: 'string', enum: ['auto', 'dom', 'pointer', 'cdp'], description: 'Input ladder rung to use (default auto)' },
          count: { type: 'number', description: 'Number of clicks (default 1)' },
          timeoutMs: { type: 'number', description: 'Action budget in ms' },
        },
        required: ['action'],
      },
    },
    {
      name: 'browser_site_nav',
      description: 'Navigate an attached tab: goto url, back, forward or reload.',
      inputSchema: {
        type: 'object',
        properties: {
          tabId,
          kind: { type: 'string', enum: ['goto', 'back', 'forward', 'reload'], description: 'Navigation kind (default goto)' },
          url: { type: 'string', description: 'Target URL for goto' },
          waitUntil: { type: 'string', enum: ['dom', 'load', 'network-idle'] },
        },
      },
    },
    {
      name: 'browser_site_tabs',
      description: 'List browser tabs with attach state and whether the extension holds a host grant for each origin.',
      inputSchema: {
        type: 'object',
        properties: {
          scope: { type: 'string', enum: ['attached', 'all', 'mine'], description: 'Default attached' },
        },
      },
    },
    {
      name: 'browser_site_attach',
      description: 'Attach an existing tab (by id) or open+attach a URL, so browser_site_* may act on it. Unattached tabs are always refused.',
      inputSchema: {
        type: 'object',
        properties: {
          tabId: { type: 'number', description: 'Existing tab to attach' },
          url: { type: 'string', description: 'Open and attach this URL instead' },
          auto: { type: 'boolean', description: 'Also attach tabs opened by an attached tab' },
        },
      },
    },
    {
      name: 'browser_site_detach',
      description: 'Detach one tab (or all) from agent control.',
      inputSchema: {
        type: 'object',
        properties: { tabId: { type: 'number', description: 'Tab to detach; omit to detach all' } },
      },
    },
    {
      name: 'browser_site_eval',
      description:
        'Evaluate a JavaScript expression in the attached tab. world=main reads page globals but is subject to the page CSP; world=isolated (default) is CSP-proof.',
      inputSchema: {
        type: 'object',
        properties: {
          tabId,
          expression: { type: 'string', description: 'JavaScript expression; its completion value is returned' },
          world: { type: 'string', enum: ['isolated', 'main'], description: 'Default isolated' },
          awaitPromise: { type: 'boolean', description: 'Await a returned promise (default true)' },
        },
        required: ['expression'],
      },
    },
    {
      name: 'browser_site_net',
      description: 'List recent network requests observed in the attached tab (requires the debugger tier to have been attached for that tab).',
      inputSchema: {
        type: 'object',
        properties: { tabId, limit: { type: 'number', description: 'Max entries (default 50)' } },
      },
    },
    {
      name: 'browser_site_console',
      description: 'List recent console messages observed in the attached tab.',
      inputSchema: {
        type: 'object',
        properties: { tabId, limit: { type: 'number', description: 'Max entries (default 50)' } },
      },
    },
  ];
}

/** Render a typed page failure as one actionable MCP text block. */
function pageErrorText(name: string, error: PageActionError): string {
  const lines = [`${name} failed: ${error.code}`, error.message];
  if (error.origin) lines.push(`origin: ${error.origin}`);
  if (error.hint) lines.push(`hint: ${error.hint}`);
  return lines.join('\n');
}

async function callPageTool(
  browser: BrowserClient | undefined,
  name: string,
  args: Record<string, unknown>,
) {
  if (!browser) {
    return {
      content: [{ type: 'text', text: 'Error: universal site control is not wired into this MCP server.' }],
      isError: true,
    };
  }

  try {
    switch (name) {
      case 'browser_site_open': {
        const url = args.url as string;
        if (!url) return { content: [{ type: 'text', text: 'Error: url is required' }], isError: true };
        const result = await browser.open({
          url,
          newTab: args.newTab as boolean | undefined,
          group: args.group as boolean | undefined,
          waitUntil: args.waitUntil as never,
          settleMs: args.settleMs as number | undefined,
        });
        return {
          content: [{ type: 'text', text: `Opened ${result.url} in tab ${result.tabId} (${result.status}, ready in ${result.readyMs}ms)` }],
        };
      }
      case 'browser_site_read': {
        const result = await browser.read({
          tabId: args.tabId as number | undefined,
          selector: args.selector as string | undefined,
          format: args.format as never,
          maxChars: args.maxChars as number | undefined,
          offset: args.offset as number | undefined,
          includeLinks: args.includeLinks as boolean | undefined,
        });
        const note = result.truncated
          ? `\n\n[truncated at ${result.chars}/${result.totalChars} chars — continue with offset=${result.nextOffset}]`
          : '';
        return { content: [{ type: 'text', text: `# ${result.title}\n${result.url}\n\n${result.markdown}${note}` }] };
      }
      case 'browser_site_snapshot': {
        const result = await browser.snapshot({
          tabId: args.tabId as number | undefined,
          selector: args.selector as string | undefined,
          maxRefs: args.maxRefs as number | undefined,
          maxNodes: args.maxNodes as number | undefined,
        });
        const lines = result.refs.map((ref) => {
          const state = ref.state ? ` ${Object.entries(ref.state).map(([k, v]) => `[${k}=${v}]`).join('')}` : '';
          const value = ref.value ? ` value="${ref.value}"` : '';
          return `- [ref=${ref.ref}] ${ref.role}${ref.name ? ` "${ref.name}"` : ''}${state}${value}`;
        });
        const gaps = result.gaps?.length ? `\n\ngaps: ${result.gaps.join('; ')}` : '';
        const truncated = result.truncated ? `\n\ntruncated: ${result.refs.length} refs / ${result.visited} nodes visited` : '';
        return { content: [{ type: 'text', text: `# ${result.title}\n${result.url} (generation ${result.generation})\n\n${lines.join('\n') || '(no interactive elements)'}${gaps}${truncated}` }] };
      }
      case 'browser_site_act': {
        const result = await browser.act({
          tabId: args.tabId as number | undefined,
          action: args.action as never,
          ref: args.ref as string | undefined,
          selector: args.selector as string | undefined,
          text: args.text as string | undefined,
          key: args.key as string | undefined,
          dy: args.dy as number | undefined,
          settleMs: args.settleMs as number | undefined,
          strategy: args.strategy as never,
          count: args.count as number | undefined,
          timeoutMs: args.timeoutMs as number | undefined,
        });
        const flags = [result.changed ? 'page changed' : 'no observable change', `tier=${result.tier}`, `native=${result.native}`];
        return {
          content: [{ type: 'text', text: `${result.action} ok on ${result.url} (${flags.join(', ')}). Re-snapshot before the next ref-based action.` }],
        };
      }
      case 'browser_site_nav': {
        const result = await browser.nav({
          tabId: args.tabId as number | undefined,
          kind: args.kind as never,
          url: args.url as string | undefined,
          waitUntil: args.waitUntil as never,
        });
        return { content: [{ type: 'text', text: `Navigated tab ${result.tabId} to ${result.url} (${result.status}) — ${result.title}` }] };
      }
      case 'browser_site_tabs': {
        const result = await browser.tabs({ scope: args.scope as never });
        const lines = result.tabs.map(
          (t) => `[${t.id}]${t.attached ? ' *' : ''}${t.mine ? ' +' : ''}${t.granted ? '' : ' (no grant)'} ${t.title} - ${t.url}`,
        );
        return { content: [{ type: 'text', text: lines.join('\n') || '(no tabs)' }] };
      }
      case 'browser_site_attach': {
        const result = await browser.attach({
          tabId: args.tabId as number | undefined,
          url: args.url as string | undefined,
          auto: args.auto as boolean | undefined,
        });
        return { content: [{ type: 'text', text: `attached: ${result.attached.join(', ') || '(none)'}` }] };
      }
      case 'browser_site_detach': {
        const result = await browser.detach(args.tabId as number | undefined);
        return { content: [{ type: 'text', text: `attached: ${result.attached.join(', ') || '(none)'}` }] };
      }
      case 'browser_site_eval': {
        const expression = args.expression as string;
        if (!expression) return { content: [{ type: 'text', text: 'Error: expression is required' }], isError: true };
        const result = await browser.eval({
          tabId: args.tabId as number | undefined,
          expression,
          world: args.world as never,
          awaitPromise: args.awaitPromise as boolean | undefined,
        });
        return { content: [{ type: 'text', text: JSON.stringify(result.value ?? null, null, 2) }] };
      }
      case 'browser_site_net': {
        const result = await browser.net({ tabId: args.tabId as number | undefined, limit: args.limit as number | undefined });
        const lines = result.requests.map((r) => `${r.status ?? '---'} ${r.method} ${r.url}${r.ms != null ? ` (${r.ms}ms)` : ''}`);
        return { content: [{ type: 'text', text: lines.join('\n') || '(no requests)' }] };
      }
      case 'browser_site_console': {
        const result = await browser.console({ tabId: args.tabId as number | undefined, limit: args.limit as number | undefined });
        const lines = result.messages.map((m) => `[${m.level}] ${m.text}`);
        return { content: [{ type: 'text', text: lines.join('\n') || '(no messages)' }] };
      }
      default:
        return { content: [{ type: 'text', text: `Unknown page tool: ${name}` }], isError: true };
    }
  } catch (error) {
    if (error instanceof PageActionError) {
      return { content: [{ type: 'text', text: pageErrorText(name, error) }], isError: true };
    }
    throw error;
  }
}

export function createTools(adapter: GeminiAdapter, browser?: BrowserClient): Server {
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
      ...pageTools(),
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
      default: {
        if (PAGE_TOOL_NAMES.has(name)) {
          return callPageTool(browser, name, (args ?? {}) as Record<string, unknown>);
        }
        return {
          content: [{ type: 'text', text: `Unknown tool: ${name}` }],
          isError: true,
        };
      }
    }
  });

  return server;
}
