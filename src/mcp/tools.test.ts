import { describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { GeminiAdapter } from '../adapter/gemini-adapter.js';
import { createTools } from './tools.js';

describe('MCP rich response tool', () => {
  it('lists the tool and returns Markdown and a PDF resource over MCP', async () => {
    const adapter = {
      captureResponse: vi.fn(async () => ({ version: 1, text: 'answer', markdown: '# answer', html: '<p>answer</p>', outline: {}, generating: false, warnings: ['unverified'] })),
      captureResponsePdf: vi.fn(async () => ({ pdf: Buffer.from('%PDF'), warnings: ['unverified'] })),
    } as unknown as GeminiAdapter;
    const server = createTools(adapter);
    const client = new Client({ name: 'test', version: '1' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      expect((await client.listTools()).tools.map(t => t.name)).toContain('browser_capture_response');
      const md = await client.callTool({ name: 'browser_capture_response', arguments: { format: 'markdown' } });
      expect(md.content).toMatchObject([{ type: 'text', text: '# answer' }, { type: 'text', text: expect.stringContaining('unverified') }]);
      const pdf = await client.callTool({ name: 'browser_capture_response', arguments: { format: 'pdf' } });
      expect(pdf.content).toMatchObject([{ type: 'text' }, { type: 'resource', resource: { mimeType: 'application/pdf', blob: Buffer.from('%PDF').toString('base64') } }]);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
