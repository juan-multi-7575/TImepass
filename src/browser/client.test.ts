import { describe, expect, it, vi } from 'vitest';
import { BrowserClient, PageActionError } from './client.js';
import type { ActionResult, ActionPayload, BrowserDriver } from '../driver/driver.interface.js';

function driverReturning(reply: unknown, success = true): BrowserDriver & { calls: ActionPayload[] } {
  const calls: ActionPayload[] = [];
  return {
    calls,
    connect: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
    onEvent: vi.fn(),
    offEvent: vi.fn(),
    executeAction: (async <T,>(payload: ActionPayload): Promise<ActionResult<T>> => {
      calls.push(payload);
      return { success, data: reply as T, error: success ? undefined : String(reply) };
    }) as BrowserDriver['executeAction'],
  };
}

const readReply = {
  ok: true,
  data: { url: 'https://example.com/', title: 'Example', markdown: '# Hi', chars: 4, totalChars: 4, nextOffset: null, truncated: false, format: 'markdown' },
  tier: 'dom',
  mode: 'warm',
};

describe('BrowserClient', () => {
  it('unwraps the typed page envelope and forwards the action name', async () => {
    const driver = driverReturning(readReply);
    const client = new BrowserClient(driver);
    const result = await client.read({ maxChars: 500 });
    expect(result).toMatchObject({ title: 'Example', nextOffset: null });
    expect(driver.calls[0]).toMatchObject({ action: 'page_read', payload: { maxChars: 500 } });
  });

  it('throws a typed PageActionError for an ok:false reply', async () => {
    const driver = driverReturning({
      ok: false,
      error: { code: 'permission_required', message: 'No access', origin: 'https://example.com', pattern: 'https://example.com/*' },
    });
    const client = new BrowserClient(driver);
    const error = (await client.read().catch((e) => e)) as PageActionError;
    expect(error).toBeInstanceOf(PageActionError);
    expect(error.code).toBe('permission_required');
    expect(error.pattern).toBe('https://example.com/*');
    expect(error.message).toContain('permission_required');
  });

  it('maps a transport failure to a timeout-coded error', async () => {
    const driver = driverReturning('Extension not connected over WebSocket bridge.', false);
    const client = new BrowserClient(driver);
    const error = (await client.snapshot().catch((e) => e)) as PageActionError;
    expect(error).toBeInstanceOf(PageActionError);
    expect(error.code).toBe('timeout');
    expect(error.hint).toContain('extension');
  });

  it('accepts a pre-typed bare payload so the client survives the rollout', async () => {
    const driver = driverReturning({ tabs: [{ id: 1, url: 'https://a.test/', title: 'A' }] });
    const client = new BrowserClient(driver);
    await expect(client.tabs()).resolves.toMatchObject({ tabs: [{ id: 1 }] });
  });

  it('passes the caller budget to the driver for act', async () => {
    const driver = driverReturning({ ok: true, data: { action: 'click', tier: 'dom', native: false, url: 'u', changed: true, generation: 2 } });
    const client = new BrowserClient(driver);
    const result = await client.click({ ref: 'e3', timeoutMs: 5000 } as never);
    expect(result).toMatchObject({ tier: 'dom', changed: true });
    expect(driver.calls[0].timeoutMs).toBe(5000);
  });

  it('maps select() onto the type contract without inventing an action', async () => {
    const driver = driverReturning({ ok: true, data: { action: 'select', tier: 'dom', native: false, url: 'u', changed: true, generation: 1 } });
    const client = new BrowserClient(driver);
    await client.select({ ref: 'e9', option: 'CA' });
    expect(driver.calls[0]).toMatchObject({ action: 'page_act', payload: { action: 'select', text: 'CA', ref: 'e9' } });
  });
});
