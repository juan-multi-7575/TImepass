import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('./background.js', import.meta.url), 'utf8');
const helperSources = {
  'permissions.js': readFileSync(new URL('./permissions.js', import.meta.url), 'utf8'),
  'tab-registry.js': readFileSync(new URL('./tab-registry.js', import.meta.url), 'utf8'),
  'cdp.js': readFileSync(new URL('./cdp.js', import.meta.url), 'utf8'),
  'metrics.js': readFileSync(new URL('./metrics.js', import.meta.url), 'utf8'),
};

const GEMINI_TAB = { id: 5, url: 'https://gemini.google.com/app', title: 'Gemini', status: 'complete', windowId: 1, groupId: -1, active: false };
const SITE_TAB = { id: 9, url: 'https://docs.example.com/guide', title: 'Docs', status: 'complete', windowId: 1, groupId: -1, active: false };

/**
 * Boot background.js in a VM with a fake chrome surface.
 *
 * @param {{enabled?: boolean, granted?: string[], session?: object, tabs?: object[], allowAll?: boolean, metrics?: object}} options
 */
function setup(options = {}) {
  const socket = { readyState: 1, send: vi.fn(), sendRaw: null };
  const session = { agentTabs: options.session ?? { attached: [], mine: [], auto: false } };
  if (options.metrics) session.agentMetrics = options.metrics;
  const tabs = options.tabs ?? [GEMINI_TAB, SITE_TAB];
  const grantedOrigins = options.granted ?? ['https://gemini.google.com/*'];

  const chrome = {
    storage: {
      local: {
        set: vi.fn(),
        get: vi.fn(async (keys) => {
          const store = { universalEnabled: options.enabled === true, allowAllSites: options.allowAll === true };
          if (typeof keys === 'string') return { [keys]: store[keys] };
          const out = {};
          for (const key of keys || []) out[key] = store[key];
          return out;
        }),
      },
      session: {
        get: vi.fn(async (key) => (typeof key === 'string' ? { [key]: session[key] } : { ...session })),
        set: vi.fn(async (items) => Object.assign(session, items)),
      },
    },
    runtime: { onMessage: { addListener: vi.fn() }, getManifest: () => ({ version: '1.1.0' }) },
    permissions: {
      getAll: vi.fn(async () => ({ origins: grantedOrigins })),
      remove: vi.fn(async () => true),
      onRemoved: { addListener: vi.fn() },
    },
    tabs: {
      query: vi.fn(async (query = {}) => {
        if (!query.url) return tabs;
        return tabs.filter((tab) => /^https?:/.test(tab.url || ''));
      }),
      get: vi.fn(async (id) => {
        const found = tabs.find((tab) => tab.id === id);
        if (!found) throw new Error(`No tab with id: ${id}`);
        return found;
      }),
      sendMessage: vi.fn(async (_tabId, message) => {
        // The page agent answers ping with ok:true; other agent_* actions get a
        // canned payload so routing can be asserted without a real page.
        if (message && message.action === 'agent_ping') return { ok: true, data: {} };
        return { ok: true, data: { routed: message && message.action } };
      }),
      create: vi.fn(async ({ url }) => ({ id: 42, url, title: '', status: 'complete', windowId: 1, groupId: -1 })),
      update: vi.fn(async (id, props) => ({ ...(tabs.find((t) => t.id === id) || { id }), ...props })),
      remove: vi.fn(async () => {}),
      group: vi.fn(async () => 7),
      onRemoved: { addListener: vi.fn() },
    },
    tabGroups: { query: vi.fn(async () => []), update: vi.fn() },
    // A debugger fake that behaves like Chrome: commands fail unless this
    // client is attached, so the ownership probe is exercised for real.
    debugger: (() => {
      const state = { attached: false };
      return {
        state,
        attach: vi.fn(async () => { state.attached = true; }),
        detach: vi.fn(async () => { state.attached = false; }),
        sendCommand: vi.fn(async (_target, method) => {
          if (!state.attached) throw new Error(`Debugger is not attached to the tab with id: 9`);
          if (method === 'Runtime.evaluate') return { result: { value: true } };
          return {};
        }),
      };
    })(),
    scripting: { executeScript: vi.fn(async () => []) },
    sidePanel: { setPanelBehavior: vi.fn(async () => {}) },
  };

  const quiet = { log() {}, warn() {}, error() {}, info() {} };
  const context = vm.createContext({
    chrome,
    console: quiet,
    fetch: async () => { throw new Error('offline'); },
    AbortController,
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    WebSocket: { OPEN: 1 },
    URL,
    encodeURIComponent,
    importScripts: (...names) => names.forEach((name) => {
      const helperModule = { exports: {} };
      context.module = helperModule;
      context.exports = helperModule.exports;
      vm.runInContext(helperSources[name], context);
      delete context.module;
      delete context.exports;
    }),
  });
  context.self = context;
  vm.runInContext(source + '\nglobalThis.run = handleServerMessage; globalThis.setSocket = value => { ws = value; };', context);
  context.setSocket(socket);

  return {
    chrome,
    session,
    /** Dispatch an action and return the reply the worker sent back. */
    async call(action, payload = {}) {
      socket.send.mockClear();
      await context.run({ id: 'req', action, payload });
      expect(socket.send).toHaveBeenCalledTimes(1);
      return JSON.parse(socket.send.mock.calls[0][0]);
    },
  };
}

describe('page_* routing: feature flag', () => {
  it('answers not_implemented for every page action while the flag is off', async () => {
    const { call } = setup({ enabled: false });
    const reply = await call('page_read', { tabId: 9 });
    expect(reply).toMatchObject({ success: true, response: { ok: false, error: { code: 'not_implemented' } } });
  });

  it('still reports capabilities so a caller can see why it is refused', async () => {
    const { call } = setup({ enabled: false });
    const reply = await call('page_capabilities');
    expect(reply.response).toMatchObject({
      ok: true,
      data: {
        universalEnabled: false,
        version: '1.1.0',
        grantedOrigins: ['https://gemini.google.com'],
        cdpAvailable: true,
        tiers: [],
        budgets: { maxRefs: 300, maxNodes: 5000 },
      },
    });
  });

  it('hides latency metrics unless debug is requested', async () => {
    const metrics = { page_read: [120, 200, 90, 110, 130] };
    const quiet = await setup({ enabled: true, metrics }).call('page_capabilities');
    expect(quiet.response.data.metrics).toBeUndefined();

    const loud = await setup({ enabled: true, metrics }).call('page_capabilities', { debug: true });
    expect(loud.response.data.metrics).toEqual({
      page_read: { count: 5, p50: 120, p95: 200, max: 200 },
    });
  });

  it('answers capabilities with an empty metrics map when nothing was sampled', async () => {
    const reply = await setup({ enabled: true }).call('page_capabilities', { debug: true });
    expect(reply.response.data.metrics).toEqual({});
  });
});

describe('page_* routing: attachment gate', () => {
  it('refuses when nothing is attached', async () => {
    const { call } = setup({ enabled: true, granted: ['https://gemini.google.com/*', 'https://docs.example.com/*'] });
    const reply = await call('page_read', {});
    expect(reply.response).toMatchObject({ ok: false, error: { code: 'tab_not_attached' } });
  });

  it('refuses a tab that is not in the attached set', async () => {
    const { call } = setup({ enabled: true, session: { attached: [5], mine: [], auto: false } });
    const reply = await call('page_read', { tabId: 9 });
    expect(reply.response.error.code).toBe('tab_not_attached');
  });

  it('drops a closed tab from the registry instead of acting on a phantom id', async () => {
    const { call, session } = setup({ enabled: true, session: { attached: [77], mine: [], auto: false } });
    const reply = await call('page_read', { tabId: 77 });
    expect(reply.response.error.code).toBe('tab_not_attached');
    expect(session.agentTabs.attached).toEqual([]);
  });

  it('lists only attached tabs with their grant state', async () => {
    const { call } = setup({
      enabled: true,
      granted: ['https://gemini.google.com/*'],
      session: { attached: [5, 9], mine: [], auto: false },
    });
    const reply = await call('page_tabs', { scope: 'attached' });
    expect(reply.response.data.tabs).toEqual([
      expect.objectContaining({ id: 5, attached: true, granted: true }),
      expect.objectContaining({ id: 9, attached: true, granted: false }),
    ]);
  });

  it('attaches an existing tab and persists the registry', async () => {
    const { call, session } = setup({ enabled: true, granted: ['https://gemini.google.com/*'] });
    const reply = await call('page_attach', { tabId: 5 });
    expect(reply.response.data.attached).toEqual([5]);
    expect(session.agentTabs.attached).toEqual([5]);
  });

  it('detaches one tab and then all of them', async () => {
    const { call, session } = setup({ enabled: true, session: { attached: [5, 9], mine: [9], auto: false } });
    await call('page_detach', { tabId: 9 });
    expect(session.agentTabs).toMatchObject({ attached: [5], mine: [] });
    await call('page_detach', {});
    expect(session.agentTabs.attached).toEqual([]);
  });
});

describe('page_* routing: host grant gate', () => {
  it('refuses an ungranted origin with the pattern to request', async () => {
    const { call } = setup({ enabled: true, session: { attached: [9], mine: [], auto: false } });
    const reply = await call('page_snapshot', { tabId: 9 });
    expect(reply.response).toMatchObject({
      ok: false,
      error: { code: 'permission_required', origin: 'https://docs.example.com', pattern: 'https://docs.example.com/*' },
    });
  });

  it('passes the gate for a granted origin and routes to the page agent', async () => {
    const { call, chrome } = setup({
      enabled: true,
      granted: ['https://gemini.google.com/*', 'https://docs.example.com/*'],
      session: { attached: [9], mine: [], auto: false },
    });
    const reply = await call('page_snapshot', { tabId: 9 });
    expect(reply.response).toMatchObject({ ok: true, data: { routed: 'agent_snapshot' } });
    // Warm path already answered ping, so no injection was paid for.
    expect(chrome.scripting.executeScript).not.toHaveBeenCalled();
  });

  it('injects agent-lib.js then agent.js on the cold path', async () => {
    const { call, chrome } = setup({
      enabled: true,
      granted: ['https://gemini.google.com/*', 'https://docs.example.com/*'],
      session: { attached: [9], mine: [], auto: false },
    });
    // First ping fails (nothing injected), then it succeeds once injected.
    chrome.tabs.sendMessage.mockImplementationOnce(async () => { throw new Error('no receiver'); });
    const reply = await call('page_read', { tabId: 9 });
    expect(reply.response).toMatchObject({ ok: true, data: { routed: 'agent_read' } });
    expect(chrome.scripting.executeScript).toHaveBeenCalledWith({
      target: { tabId: 9, allFrames: false },
      files: ['agent-lib.js', 'agent.js'],
    });
  });

  it('treats the required Gemini origin as granted', async () => {
    const { call } = setup({ enabled: true, session: { attached: [5], mine: [], auto: false } });
    const reply = await call('page_read', { tabId: 5 });
    expect(reply.response.ok).toBe(true);
  });

  it('reports an injection failure as permission_required with a hint', async () => {
    const { call, chrome } = setup({
      enabled: true,
      granted: ['https://gemini.google.com/*', 'https://docs.example.com/*'],
      session: { attached: [9], mine: [], auto: false },
    });
    chrome.tabs.sendMessage.mockImplementation(async () => { throw new Error('no receiver'); });
    chrome.scripting.executeScript.mockImplementation(async () => { throw new Error('Cannot access contents of the page'); });
    const reply = await call('page_read', { tabId: 9 });
    expect(reply.response).toMatchObject({ ok: false, error: { code: 'permission_required' } });
    expect(reply.response.error.hint).toMatch(/extension icon|grant/i);
  });

  it('navigates and waits for readiness without a fixed sleep', async () => {
    const { call, chrome } = setup({
      enabled: true,
      granted: ['https://gemini.google.com/*', 'https://docs.example.com/*'],
      session: { attached: [9], mine: [], auto: false },
    });
    const reply = await call('page_nav', { tabId: 9, kind: 'goto', url: 'https://docs.example.com/next' });
    expect(chrome.tabs.update).toHaveBeenCalledWith(9, { url: 'https://docs.example.com/next' });
    expect(reply.response).toMatchObject({ ok: true, data: { tabId: 9 } });
  });

  it('refuses an unsupported surface before asking for a grant', async () => {
    const { call } = setup({ enabled: true, allowAll: true });
    const reply = await call('page_open', { url: 'chrome://settings' });
    expect(reply.response.error.code).toBe('unsupported_surface');
  });

  it('gates the navigation DESTINATION, not just the page being left', async () => {
    const { call } = setup({
      enabled: true,
      granted: ['https://gemini.google.com/*', 'https://docs.example.com/*'],
      session: { attached: [9], mine: [], auto: false },
    });
    const reply = await call('page_nav', { tabId: 9, kind: 'goto', url: 'https://evil.example.net/' });
    expect(reply.response).toMatchObject({ ok: false, error: { code: 'permission_required', origin: 'https://evil.example.net' } });
  });

  it('opens and auto-attaches a granted URL, marking it agent-owned and grouped', async () => {
    const { call, chrome, session } = setup({ enabled: true, granted: ['https://gemini.google.com/*', 'https://docs.example.com/*'] });
    const reply = await call('page_open', { url: 'https://docs.example.com/guide' });
    expect(reply.response.data).toMatchObject({ tabId: 42, attached: true });
    expect(chrome.tabs.create).toHaveBeenCalled();
    expect(chrome.tabs.group).toHaveBeenCalledWith({ tabIds: [42] });
    expect(session.agentTabs).toMatchObject({ attached: [42], mine: [42] });
  });

  it('reports an unknown page action instead of silently succeeding', async () => {
    const { call } = setup({ enabled: true });
    const reply = await call('page_bogus');
    expect(reply.response).toMatchObject({ ok: false, error: { code: 'invalid_payload' } });
  });
});

describe('page_* routing: CDP tier', () => {
  const granted = ['https://gemini.google.com/*', 'https://docs.example.com/*'];

  it('attaches, dispatches trusted input, then detaches', async () => {
    const { call, chrome } = setup({
      enabled: true,
      granted,
      session: { attached: [9], mine: [], auto: false },
    });
    chrome.tabs.sendMessage.mockImplementation(async (_tabId, message) => {
      if (message.action === 'agent_ping') return { ok: true, data: {} };
      if (message.action === 'agent_rect') return { ok: true, data: { x: 10, y: 20, inViewport: true } };
      return { ok: true, data: {} };
    });

    const reply = await call('page_act', { tabId: 9, action: 'click', ref: 'e1', strategy: 'cdp', settleMs: 0 });
    expect(reply.response).toMatchObject({ ok: true, data: { action: 'click', tier: 'cdp', native: true } });
    expect(chrome.debugger.attach).toHaveBeenCalledWith({ tabId: 9 }, '1.3');
    expect(chrome.debugger.detach).toHaveBeenCalledWith({ tabId: 9 });
    // One ownership probe before attaching, then three mouse events.
    const methods = chrome.debugger.sendCommand.mock.calls.map((args) => args[1]);
    expect(methods).toEqual(['Runtime.enable', 'Input.dispatchMouseEvent', 'Input.dispatchMouseEvent', 'Input.dispatchMouseEvent']);
  });

  it('refuses a restricted surface without attaching', async () => {
    const { call, chrome } = setup({
      enabled: true,
      granted,
      tabs: [{ ...SITE_TAB, url: 'chrome://settings' }],
      session: { attached: [9], mine: [], auto: false },
    });
    // chrome:// is refused by the surface gate before the CDP branch anyway.
    const reply = await call('page_act', { tabId: 9, action: 'click', ref: 'e1', strategy: 'cdp' });
    expect(reply.response.error.code).toBe('unsupported_surface');
    expect(chrome.debugger.attach).not.toHaveBeenCalled();
  });

  it('reports debugger_unavailable when DevTools already holds the tab', async () => {
    const { call, chrome } = setup({
      enabled: true,
      granted,
      session: { attached: [9], mine: [], auto: false },
    });
    // Nothing attached and attach is refused: somebody else owns the tab.
    chrome.debugger.attach.mockImplementation(async () => { throw new Error('Another debugger is already attached to the tab with id: 9'); });

    const reply = await call('page_act', { tabId: 9, action: 'click', ref: 'e1', strategy: 'cdp' });
    expect(reply.response.error.code).toBe('debugger_unavailable');
    expect(reply.response.error.hint).toContain('DevTools');
  });

  it('adopts a session this worker already owns after a restart', async () => {
    const { call, chrome } = setup({
      enabled: true,
      granted,
      session: { attached: [9], mine: [], auto: false },
    });
    chrome.tabs.sendMessage.mockImplementation(async (_tabId, message) => {
      if (message.action === 'agent_rect') return { ok: true, data: { x: 1, y: 2, inViewport: true } };
      return { ok: true, data: {} };
    });
    // Pretend a previous worker incarnation left our session attached.
    chrome.debugger.state.attached = true;
    const reply = await call('page_act', { tabId: 9, action: 'click', ref: 'e2', strategy: 'cdp', settleMs: 0 });
    expect(reply.response.ok).toBe(true);
    // Probe said "owned", so no attach and no detach (we did not open it).
    expect(chrome.debugger.attach).not.toHaveBeenCalled();
    expect(chrome.debugger.detach).not.toHaveBeenCalled();
  });

  it('carries a stale ref through the CDP tier instead of clicking point 0,0', async () => {
    const { call, chrome } = setup({
      enabled: true,
      granted,
      session: { attached: [9], mine: [], auto: false },
    });
    chrome.tabs.sendMessage.mockImplementation(async (_tabId, message) => {
      if (message.action === 'agent_ping') return { ok: true, data: {} };
      if (message.action === 'agent_rect') return { ok: false, error: { code: 'stale_ref', message: 'Ref e1 is not on the current page.' } };
      return { ok: true, data: {} };
    });
    const reply = await call('page_act', { tabId: 9, action: 'click', ref: 'e1', strategy: 'cdp' });
    expect(reply.response.ok).toBe(false);
    expect(reply.response.error.message).toContain('not on the current page');
    expect(chrome.debugger.detach).toHaveBeenCalled();
  });
});

describe('page_eval', () => {
  const granted = ['https://gemini.google.com/*', 'https://docs.example.com/*'];

  it('uses the agent (isolated world) so no debugger banner is shown', async () => {
    const { call, chrome } = setup({ enabled: true, granted, session: { attached: [9], mine: [], auto: false } });
    chrome.tabs.sendMessage.mockImplementation(async (_tabId, message) => {
      if (message.action === 'agent_ping') return { ok: true, data: {} };
      if (message.action === 'agent_eval') return { ok: true, data: { value: 42, world: 'isolated' } };
      return { ok: true, data: {} };
    });
    const reply = await call('page_eval', { tabId: 9, expression: '6*7' });
    expect(reply.response).toMatchObject({ ok: true, data: { value: 42, world: 'isolated' } });
    expect(chrome.debugger.attach).not.toHaveBeenCalled();
  });

  it('falls back to a MAIN-world injection and reports CSP refusals', async () => {
    const { call, chrome } = setup({ enabled: true, granted, session: { attached: [9], mine: [], auto: false } });
    chrome.tabs.sendMessage.mockImplementation(async (_tabId, message) => {
      if (message.action === 'agent_ping') return { ok: true, data: {} };
      throw new Error('no receiver');
    });
    chrome.scripting.executeScript.mockImplementation(async () => {
      throw new Error('Refused to evaluate a string as JavaScript because Content Security Policy prohibits unsafe-eval');
    });
    const reply = await call('page_eval', { tabId: 9, expression: 'window.__X', world: 'main' });
    expect(reply.response).toMatchObject({ ok: false, error: { code: 'csp_blocked' } });
    expect(reply.response.error.hint).toContain('isolated');
  });

  it('rejects an empty expression', async () => {
    const { call } = setup({ enabled: true, granted, session: { attached: [9], mine: [], auto: false } });
    expect((await call('page_eval', { tabId: 9, expression: '  ' })).response.error.code).toBe('invalid_payload');
  });
});
