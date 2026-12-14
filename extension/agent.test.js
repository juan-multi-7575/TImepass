import { describe, it, expect, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const libSource = readFileSync(new URL('./agent-lib.js', import.meta.url), 'utf8');
const agentSource = readFileSync(new URL('./agent.js', import.meta.url), 'utf8');

let dom;
let listener;

afterEach(() => {
  dom?.window.close();
  vi.useRealTimers();
});

/**
 * Boot a page with the agent injected the way the service worker does it:
 * agent-lib.js first, then agent.js, in an isolated world that has only
 * `chrome.runtime.onMessage` (the ISOLATED-world contract).
 */
function setup(markup, url = 'https://example.com/') {
  dom = new JSDOM(`<!doctype html><html><head><title>Test page</title></head><body>${markup}</body></html>`, {
    url,
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const w = dom.window;
  w.chrome = { runtime: { onMessage: { addListener: (fn) => { listener = fn; } } } };
  w.console.error = vi.fn();
  w.eval(libSource);
  w.eval(agentSource);
  return {
    w,
    doc: w.document,
    /** Send an agent action and await its reply. */
    call(action, payload = {}) {
      return new Promise((resolve) => {
        const kept = listener({ action, payload }, {}, resolve);
        expect(kept).toBe(true);
      });
    },
  };
}

describe('agent bootstrap', () => {
  it('registers a listener and answers ping', async () => {
    const { call } = setup('<button>Go</button>');
    const reply = await call('agent_ping');
    expect(reply).toMatchObject({ ok: true, data: { url: 'https://example.com/', title: 'Test page' } });
  });

  it('is idempotent: a second injection keeps the first instance', async () => {
    const { w } = setup('<button>Go</button>');
    const first = w.__timepassAgent;
    w.eval(agentSource);
    expect(w.__timepassAgent).toBe(first);
  });

  it('exposes no enumerable global on window', () => {
    const { w } = setup('<button>Go</button>');
    expect(Object.keys(w).includes('__timepassAgent')).toBe(false);
    expect(w.__timepassAgent).toBeTruthy();
  });

  it('fails loudly when agent-lib is missing', () => {
    dom = new JSDOM('<!doctype html><body></body>', { url: 'https://example.com/', runScripts: 'outside-only' });
    const w = dom.window;
    w.chrome = { runtime: { onMessage: { addListener: () => {} } } };
    w.console.error = vi.fn();
    w.eval(agentSource);
    expect(w.__timepassAgent).toBeUndefined();
    expect(w.console.error).toHaveBeenCalledWith(expect.stringContaining('agent-lib.js'));
  });
});

describe('agent_snapshot', () => {
  it('returns refs with role, name, state and value', async () => {
    const { call } = setup(`
      <h1>Inbox</h1>
      <input type="checkbox" aria-label="Select all" checked>
      <input aria-label="Search" value="draft">
      <button>Compose</button>`);
    const { data } = await call('agent_snapshot');
    expect(data.refs.map((ref) => `${ref.ref}:${ref.role}`)).toEqual([
      'e1:heading',
      'e2:checkbox',
      'e3:textbox',
      'e4:button',
    ]);
    expect(data.refs[1].state).toMatchObject({ checked: 'true' });
    expect(data.refs[2].value).toBe('draft');
    expect(data.generation).toBe(0);
    expect(data.truncated).toBe(false);
  });

  it('honours a selector scope', async () => {
    const { call } = setup('<div id="a"><button>A</button></div><div id="b"><button>B</button></div>');
    const { data } = await call('agent_snapshot', { selector: '#b' });
    expect(data.refs.map((ref) => ref.name)).toEqual(['B']);
  });

  it('refuses an unmatched selector with a typed error', async () => {
    const { call } = setup('<button>x</button>');
    const reply = await call('agent_snapshot', { selector: '#nope' });
    expect(reply).toMatchObject({ ok: false, error: { code: 'invalid_payload' } });
  });
});

describe('agent_read', () => {
  it('returns Markdown with pagination offsets', async () => {
    const { call } = setup('<main>' + '<p>' + 'word '.repeat(300) + '</p></main>');
    const first = await call('agent_read', { maxChars: 100 });
    // Rendering trims the trailing space, so a 100-char budget yields 99-100.
    expect(first.data.chars).toBeGreaterThanOrEqual(95);
    expect(first.data.truncated).toBe(true);
    // Markdown rendering trims trailing whitespace, so the slice can be one or
    // two characters short of the budget; the offset must simply advance.
    expect(first.data.nextOffset).toBeGreaterThanOrEqual(95);
    expect(first.data.nextOffset).toBeLessThanOrEqual(100);

    const second = await call('agent_read', { maxChars: 100, offset: first.data.nextOffset });
    expect(second.data.markdown).not.toBe(first.data.markdown);
    expect(second.data.nextOffset).toBeGreaterThan(first.data.nextOffset);
  });

  it('reports completion with a null offset', async () => {
    const { call } = setup('<main><p>Short.</p></main>');
    const { data } = await call('agent_read');
    expect(data.nextOffset).toBeNull();
    expect(data.truncated).toBe(false);
    expect(data.markdown).toContain('Short.');
  });
});

describe('agent_act: clicking', () => {
  it('clicks the referenced element and reports the dom tier', async () => {
    const { call, doc } = setup('<button>Send</button><div id="out"></div>');
    const onClick = vi.fn(() => {
      doc.getElementById('out').appendChild(doc.createElement('p'));
    });
    doc.querySelector('button').addEventListener('click', onClick);
    await call('agent_snapshot');

    const { data } = await call('agent_act', { action: 'click', ref: 'e1', settleMs: 10 });
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(data).toMatchObject({ action: 'click', tier: 'dom', native: false, changed: true });
  });

  it('falls back to the pointer rung when .click() changes nothing', async () => {
    const { call, doc } = setup('<div id="card" role="button">Card</div><div id="out"></div>');
    const card = doc.getElementById('card');
    let domClicks = 0;
    card.click = () => { domClicks++; };
    card.addEventListener('mouseup', () => doc.getElementById('out').appendChild(doc.createElement('b')));
    await call('agent_snapshot');

    const { data } = await call('agent_act', { action: 'click', ref: 'e1', settleMs: 10 });
    expect(domClicks).toBe(1);
    expect(data).toMatchObject({ tier: 'pointer', changed: true });
  });

  it('rejects a stale ref instead of clicking something else', async () => {
    const { call, doc } = setup('<button>One</button>');
    await call('agent_snapshot');
    doc.body.innerHTML = '<button>Two</button>';
    const reply = await call('agent_act', { action: 'click', ref: 'e1' });
    expect(reply).toMatchObject({ ok: false, error: { code: 'stale_ref' } });
    expect(reply.error.message).toContain('snapshot');
  });

  it('bumps the generation when the URL changes between snapshots', async () => {
    const { call, w } = setup('<button>Go</button>');
    expect((await call('agent_snapshot')).data.generation).toBe(0);
    w.history.pushState({}, '', '/next');
    const { data } = await call('agent_snapshot');
    expect(data.generation).toBe(1);
    expect(data.refs[0].ref).toBe('e1');
  });

  it('accepts a CSS selector when no ref is available', async () => {
    const { call, doc } = setup('<button id="b">Go</button>');
    const onClick = vi.fn();
    doc.getElementById('b').addEventListener('click', onClick);
    const { data } = await call('agent_act', { action: 'click', selector: '#b', settleMs: 10 });
    expect(onClick).toHaveBeenCalled();
    expect(data.action).toBe('click');
  });

  it('rejects an unknown ref from a different page state', async () => {
    const { call } = setup('<button>Go</button>');
    const reply = await call('agent_act', { action: 'click', ref: 'e99' });
    expect(reply.error.code).toBe('stale_ref');
  });
});

describe('agent_act: typing and keys', () => {
  it('types into a textarea through the native setter and reports agreement', async () => {
    const { call, doc } = setup('<textarea aria-label="Bio"></textarea>');
    await call('agent_snapshot');
    const events = [];
    doc.querySelector('textarea').addEventListener('input', () => events.push('input'));
    const { data } = await call('agent_act', { action: 'type', ref: 'e1', text: 'hello world', settleMs: 10 });
    expect(doc.querySelector('textarea').value).toBe('hello world');
    expect(events).toContain('input');
    expect(data).toMatchObject({ tier: 'dom', changed: true });
  });

  it('types into a contenteditable through insertText', async () => {
    const { call, doc } = setup('<div contenteditable="true" role="textbox"></div>');
    doc.execCommand = () => false; // force the fallback path
    await call('agent_snapshot');
    await call('agent_act', { action: 'type', ref: 'e1', text: 'rich text', settleMs: 10 });
    expect(doc.querySelector('[contenteditable]').textContent).toBe('rich text');
  });

  it('dispatches Enter with the right key metadata', async () => {
    const { call, doc } = setup('<input aria-label="Search" value="q">');
    const seen = [];
    doc.querySelector('input').addEventListener('keydown', (event) => seen.push([event.key, event.keyCode]));
    await call('agent_snapshot');
    await call('agent_act', { action: 'press', key: 'Enter', ref: 'e1', settleMs: 0 });
    expect(seen).toEqual([['Enter', 13]]);
  });
});

describe('agent_act: select, scroll, hover, focus, wait', () => {
  it('selects an option by label and fires input+change', async () => {
    const { call, doc } = setup('<select aria-label="State"><option>NY</option><option>CA</option></select>');
    await call('agent_snapshot');
    const events = [];
    const select = doc.querySelector('select');
    select.addEventListener('change', () => events.push('change'));
    select.addEventListener('input', () => events.push('input'));
    await call('agent_act', { action: 'select', ref: 'e1', text: 'CA', settleMs: 10 });
    expect(select.value).toBe('CA');
    expect(events).toEqual(['input', 'change']);
  });

  it('refuses an option that does not exist', async () => {
    const { call } = setup('<select aria-label="State"><option>NY</option></select>');
    await call('agent_snapshot');
    const reply = await call('agent_act', { action: 'select', ref: 'e1', text: 'TX' });
    expect(reply).toMatchObject({ ok: false, error: { code: 'invalid_payload' } });
  });

  it('selects inside a custom listbox widget', async () => {
    const { call, doc } = setup('<div role="combobox" aria-label="Pick"><div role="option" id="a">Alpha</div><div role="option">Beta</div></div>');
    const clicked = vi.fn();
    doc.getElementById('a').addEventListener('click', clicked);
    await call('agent_snapshot');
    await call('agent_act', { action: 'select', ref: 'e1', text: 'Alpha', settleMs: 0 });
    expect(clicked).toHaveBeenCalled();
  });

  it('scrolls the viewport', async () => {
    const { call, w } = setup('<div style="height:5000px">tall</div>');
    w.scrollBy = vi.fn();
    const { data } = await call('agent_act', { action: 'scroll', dy: 400, settleMs: 0 });
    expect(w.scrollBy).toHaveBeenCalledWith(expect.objectContaining({ top: 400 }));
    expect(data.action).toBe('scroll');
  });

  it('hovers with a pointer sequence', async () => {
    const { call, doc } = setup('<button>Menu</button><div id="out"></div>');
    doc.querySelector('button').addEventListener('mouseover', () => doc.getElementById('out').appendChild(doc.createElement('i')));
    await call('agent_snapshot');
    const { data } = await call('agent_act', { action: 'hover', ref: 'e1', settleMs: 10 });
    expect(data).toMatchObject({ tier: 'pointer', changed: true });
  });

  it('focuses an element', async () => {
    const { call, doc } = setup('<input aria-label="Name">');
    await call('agent_snapshot');
    await call('agent_act', { action: 'focus', ref: 'e1', settleMs: 0 });
    expect(doc.activeElement).toBe(doc.querySelector('input'));
  });

  it('waits for a selector, then times out with a typed error', async () => {
    const { call, doc } = setup('<div id="host"></div>');
    doc.body.insertAdjacentHTML('beforeend', '<span class="late">here</span>');
    await expect(call('agent_act', { action: 'wait', selector: 'span.late', timeoutMs: 1000 })).resolves.toMatchObject({
      ok: true,
      data: { action: 'wait', changed: true },
    });
    // Waiting on a selector that never appears is a timeout, not an error: it
    // is exactly what `wait` is for.
    const reply = await call('agent_act', { action: 'wait', selector: '#never', timeoutMs: 60 });
    expect(reply).toMatchObject({ ok: false, error: { code: 'timeout' } });
  });
});

describe('agent_act: validation', () => {
  it('rejects a missing action', async () => {
    const { call } = setup('<button>x</button>');
    expect(await call('agent_act', {})).toMatchObject({ ok: false, error: { code: 'invalid_payload' } });
  });

  it('rejects click without a target', async () => {
    const { call } = setup('<button>x</button>');
    expect((await call('agent_act', { action: 'click' })).error.code).toBe('invalid_payload');
  });

  it('ignores unrelated chrome messages', () => {
    setup('<button>x</button>');
    expect(listener({ action: 'inject_and_send' }, {}, () => {})).toBeUndefined();
  });
});
