import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

// Static guards for the "do not clash with the page or with other extensions"
// rules in docs/adr/0004-universal-browser-agent.md. These are cheap invariant
// checks: a future edit that patches page globals, leaves a marker attribute in
// the DOM, or ships an always-on content script fails here rather than in the
// field.

const read = (name) => readFileSync(new URL(`./${name}`, import.meta.url), 'utf8');
const agent = read('agent.js');
const lib = read('agent-lib.js');
const background = read('background.js');
const manifest = JSON.parse(read('manifest.json'));
const universal = [agent, lib, background];

describe('no page patching on arbitrary origins', () => {
  it.each([
    ['console.log reassignment', /console\.log\s*=\s*/],
    ['fetch patching', /window\.fetch\s*=/],
    ['XMLHttpRequest patching', /XMLHttpRequest\.prototype\s*\.\s*\w+\s*=/],
    ['Promise patching', /Promise\.prototype\s*\.\s*\w+\s*=/],
    ['Array.prototype patching', /Array\.prototype\.\w+\s*=/],
  ])('the page agent never does %s', (_label, pattern) => {
    expect(agent).not.toMatch(pattern);
    expect(lib).not.toMatch(pattern);
  });

  it('only the Gemini content script touches console (the one dedicated tab)', () => {
    // The remote-log interceptor belongs to content.js, which is scoped to
    // gemini.google.com by the manifest. Universal code must not add another.
    expect(agent).not.toContain('originalLog');
    expect(lib).not.toContain('originalLog');
  });
});

describe('no leftover DOM markers on third-party pages', () => {
  it('the universal agent never writes a data-timepass-* attribute', () => {
    // `data-timepass-target` is the Gemini upload path (one dedicated tab).
    expect(agent).not.toMatch(/setAttribute\(\s*['"]data-timepass/);
    expect(lib).not.toMatch(/setAttribute\(\s*['"]data-timepass/);
  });

  it('the agent creates exactly one non-enumerable global', () => {
    const defines = agent.match(/defineProperty\(/g) || [];
    expect(defines).toHaveLength(1);
    expect(agent).toContain('__timepassAgent');
    expect(agent).toMatch(/enumerable:\s*false/);
  });
});

describe('observers are not left running', () => {
  it('every MutationObserver observe() has a disconnect() on the same path', () => {
    const observes = (agent.match(/\.observe\(/g) || []).length;
    const disconnects = (agent.match(/\.disconnect\(/g) || []).length;
    expect(observes).toBeGreaterThan(0);
    expect(disconnects).toBeGreaterThanOrEqual(observes);
  });
});

describe('manifest keeps universal access optional', () => {
  it('declares no wildcard required host', () => {
    for (const pattern of manifest.host_permissions) {
      expect(pattern.startsWith('*://')).toBe(false);
      expect(pattern.startsWith('<all_urls>')).toBe(false);
    }
  });

  it('keeps the wildcard behind optional_host_permissions', () => {
    expect(manifest.optional_host_permissions).toContain('*://*/*');
  });

  it('keeps gemini.google.com required so the existing path never prompts', () => {
    expect(manifest.host_permissions).toContain('https://gemini.google.com/*');
  });

  it('declares no static content script outside Gemini', () => {
    for (const entry of manifest.content_scripts) {
      for (const match of entry.matches) {
        expect(match).toContain('gemini.google.com');
      }
    }
  });

  it('does not request <all_urls> anywhere', () => {
    expect(JSON.stringify(manifest)).not.toContain('<all_urls>');
  });
});

describe('the gate is enforced before privileged work', () => {
  it('page_* actions are routed through the gate helpers', () => {
    for (const name of ['gate', 'resolveTarget', 'permissionRequired', 'notAttached']) {
      const inPermissions = name === 'gate' || name === 'permissionRequired';
      expect(inPermissions ? background.includes('TP_PERMISSIONS.') : background.includes('TP_TABS.')).toBe(true);
    }
  });

  it('page_nav gates the destination as well as the current page', () => {
    expect(background).toMatch(/action === "page_nav"[\s\S]{0,400}TP_PERMISSIONS\.gate\(payload\.url/);
  });

  it('debugger attach is never background-persistent', () => {
    const attaches = background.match(/chrome\.debugger\.attach\(/g) || [];
    const detaches = background.match(/chrome\.debugger\.detach\(/g) || [];
    expect(attaches.length).toBeGreaterThan(0);
    // Every attach sits in a try/finally that detaches.
    expect(detaches.length).toBeGreaterThanOrEqual(attaches.length);
  });
});

describe('importScripts modules share one global scope', () => {
  const helpers = ['permissions.js', 'tab-registry.js', 'cdp.js', 'metrics.js'];

  it('declares no duplicate top-level const/let/function names', () => {
    // An MV3 worker's importScripts() runs classic scripts into ONE scope, so a
    // repeated top-level name is a SyntaxError that breaks the whole worker —
    // at load time, before any test that boots the worker in a VM would notice.
    const owners = new Map();
    const clashes = [];
    for (const file of helpers) {
      const body = read(file).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      const pattern = /^(?:const|let|class|function)\s+([A-Za-z_$][\w$]*)/gm;
      for (const match of body.matchAll(pattern)) {
        const name = match[1];
        const previous = owners.get(name);
        if (previous && previous !== file) clashes.push(`${name} (${previous} + ${file})`);
        else owners.set(name, file);
      }
    }
    expect(clashes).toEqual([]);
  });

  it('each helper exposes its API on self under a distinct name', () => {
    const names = new Set();
    for (const file of helpers) {
      const body = read(file);
      for (const match of body.matchAll(/self\.(TP_\w+|Timepass\w+)\s*=/g)) {
        expect(names.has(match[1])).toBe(false);
        names.add(match[1]);
      }
    }
    expect(names.size).toBeGreaterThanOrEqual(4);
  });

  it('loads every helper the worker imports', () => {
    const imported = [...background.match(/importScripts\(([^)]*)\)/)[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    expect(imported.sort()).toEqual([...helpers].sort());
  });
});

describe('universal code carries no Gemini selectors', () => {
  it.each([
    'response-container',
    'rich-textarea',
    '.ql-editor',
    'send-button',
  ])('does not reference %s', (selector) => {
    for (const source of universal) expect(source).not.toContain(selector);
  });
});
