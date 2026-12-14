import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('./background.js', import.meta.url), 'utf8');
// The worker importScripts()es its decision layers; the harness must do the same
// or the top-level wiring (tabs.onRemoved, permissions.onRemoved) would throw.
const helperSources = {
  'permissions.js': readFileSync(new URL('./permissions.js', import.meta.url), 'utf8'),
  'tab-registry.js': readFileSync(new URL('./tab-registry.js', import.meta.url), 'utf8'),
};
function setup(failPrint = false) {
  const socket = { readyState: 1, send: vi.fn() };
  const chrome = {
    storage: {
      local: { set: vi.fn(), get: vi.fn(async () => ({})) },
      session: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}) },
    },
    runtime: { onMessage: { addListener: vi.fn() }, getManifest: () => ({ version: '1.1.0' }) },
    permissions: {
      getAll: vi.fn(async () => ({ origins: ['https://gemini.google.com/*'] })),
      remove: vi.fn(async () => true),
      onRemoved: { addListener: vi.fn() },
    },
    tabs: {
      query: vi.fn(async () => [{ id: 5, url: 'https://gemini.google.com/app/kept', status: 'complete' }]),
      sendMessage: vi.fn(async () => ({ success: true, result: { html: '<html>safe</html>', warnings: ['warning'] } })),
      create: vi.fn(async () => ({ id: 6 })),
      get: vi.fn(async () => ({ id: 6, status: 'complete' })),
      update: vi.fn(), remove: vi.fn(async () => {}), group: vi.fn(async () => 1),
      onRemoved: { addListener: vi.fn() }
    },
    tabGroups: { query: vi.fn(async () => [{ id: 1 }]), update: vi.fn() },
    debugger: {
      attach: vi.fn(async () => {}), detach: vi.fn(async () => {}),
      sendCommand: vi.fn(async () => { if (failPrint) throw new Error('print failed'); return { data: 'JVBERg==' }; })
    }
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
      // Helpers end with the `self.X = module.exports = {...}` idiom; give the
      // scoped run a module stub so that shim evaluates inside the same context.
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
  return { chrome, socket, run: context.run };
}

describe('background PDF capture', () => {
  it('prints only the captured HTML in a temporary tab and preserves the conversation', async () => {
    const { chrome, socket, run } = setup();
    await run({ id: 'p1', action: 'capture_response_pdf', payload: { html: '<script>not used</script>' } });
    expect(chrome.tabs.update).not.toHaveBeenCalled();
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(5, expect.objectContaining({ action: 'capture_response' }));
    expect(chrome.tabs.create.mock.calls[0][0].url).toBe('data:text/html;charset=utf-8,%3Chtml%3Esafe%3C%2Fhtml%3E');
    expect(chrome.debugger.sendCommand).toHaveBeenCalledWith({ tabId: 6 }, 'Page.printToPDF', expect.any(Object));
    expect(chrome.debugger.detach).toHaveBeenCalled();
    expect(chrome.tabs.remove).toHaveBeenCalledWith(6);
    expect(JSON.parse(socket.send.mock.calls[0][0])).toMatchObject({ id: 'p1', success: true, response: { data: 'JVBERg==', warnings: ['warning'] } });
  });
  it('cleans up the debugger and temporary tab on print errors', async () => {
    const { chrome, socket, run } = setup(true);
    await run({ id: 'p2', action: 'capture_response_pdf' });
    expect(chrome.debugger.detach).toHaveBeenCalled();
    expect(chrome.tabs.remove).toHaveBeenCalledWith(6);
    expect(JSON.parse(socket.send.mock.calls.at(-1)[0])).toMatchObject({ id: 'p2', success: false, error: expect.stringContaining('print failed') });
  });
});
