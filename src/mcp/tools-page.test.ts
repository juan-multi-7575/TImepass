import { describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { GeminiAdapter } from '../adapter/gemini-adapter.js';
import { BrowserClient, PageActionError } from '../browser/client.js';
import type { BrowserDriver } from '../driver/driver.interface.js';
import { createTools } from './tools.js';

const adapter = {} as unknown as GeminiAdapter;

function fakeDriver(replyFor: (action: string) => unknown): BrowserDriver {
  return {
    connect: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    executeAction: vi.fn(async (payload) => ({ success: true, data: replyFor(payload.action) })),
  } as unknown as BrowserDriver;
}

async function connect(replyFor: (action: string) => unknown) {
  const browser = new BrowserClient(fakeDriver(replyFor));
  const server = createTools(adapter, browser);
  const client = new Client({ name: 'test', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return {
    client,
    async close() {
      await client.close();
      await server.close();
    },
  };
}

describe('MCP universal site tools', () => {
  it('lists the browser_site_* family next to the Gemini tools', async () => {
    const { client, close } = await connect(() => ({ ok: true, data: {} }));
    try {
      const names = (await client.listTools()).tools.map((t) => t.name);
      expect(names).toContain('browser_site_read');
      expect(names).toContain('browser_site_act');
      expect(names).toContain('browser_site_snapshot');
      // Gemini family untouched
      expect(names).toContain('browser_ask');
    } finally {
      await close();
    }
  });

  it('renders a truncated read with a continuation hint', async () => {
    const { client, close } = await connect(() => ({
      ok: true,
      data: {
        url: 'https://example.com/',
        title: 'Example',
        markdown: 'hello',
        chars: 5,
        totalChars: 50,
        nextOffset: 5,
        truncated: true,
        format: 'markdown',
      },
    }));
    try {
      const reply = await client.callTool({ name: 'browser_site_read', arguments: { maxChars: 5 } });
      const text = (reply.content as { type: string; text: string }[])[0].text;
      expect(text).toContain('# Example');
      expect(text).toContain('offset=5');
    } finally {
      await close();
    }
  });

  it('renders a snapshot as ref lines with role, name and state', async () => {
    const { client, close } = await connect(() => ({
      ok: true,
      data: {
        url: 'https://example.com/',
        title: 'Example',
        refs: [
          { ref: 'e1', role: 'button', name: 'Search', tag: 'button' },
          { ref: 'e2', role: 'checkbox', name: 'Remember', tag: 'input', state: { checked: 'true' } },
        ],
        visited: 42,
        generation: 3,
        truncated: false,
      },
    }));
    try {
      const reply = await client.callTool({ name: 'browser_site_snapshot', arguments: {} });
      const text = (reply.content as { type: string; text: string }[])[0].text;
      expect(text).toContain('[ref=e1] button "Search"');
      expect(text).toContain('[ref=e2] checkbox "Remember" [checked=true]');
      expect(text).toContain('generation 3');
    } finally {
      await close();
    }
  });

  it('turns a permission_required reply into an actionable error block', async () => {
    const { client, close } = await connect(() => ({
      ok: false,
      error: { code: 'permission_required', message: 'no access', origin: 'https://example.com', hint: 'Grant it in the side panel.' },
    }));
    try {
      const reply = await client.callTool({ name: 'browser_site_open', arguments: { url: 'https://example.com' } });
      expect(reply.isError).toBe(true);
      const text = (reply.content as { type: string; text: string }[])[0].text;
      expect(text).toContain('permission_required');
      expect(text).toContain('origin: https://example.com');
      expect(text).toContain('side panel');
    } finally {
      await close();
    }
  });

  it('reports when universal mode is not wired at all', async () => {
    const server = createTools(adapter);
    const client = new Client({ name: 'test', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b);
    await client.connect(a);
    try {
      const reply = await client.callTool({ name: 'browser_site_read', arguments: {} });
      expect(reply.isError).toBe(true);
      expect((reply.content as { text: string }[])[0].text).toContain('not wired');
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('surfaces act results with tier and change flags', async () => {
    const { client, close } = await connect(() => ({
      ok: true,
      data: { action: 'click', tier: 'pointer', native: false, url: 'https://example.com/', changed: true, generation: 4 },
    }));
    try {
      const reply = await client.callTool({ name: 'browser_site_act', arguments: { action: 'click', ref: 'e4' } });
      const text = (reply.content as { text: string }[])[0].text;
      expect(text).toContain('tier=pointer');
      expect(text).toContain('page changed');
    } finally {
      await close();
    }
  });

  it('keeps PageActionError importable for callers', () => {
    expect(new PageActionError('page_read', { code: 'stale_ref', message: 'x' }).code).toBe('stale_ref');
  });
});
