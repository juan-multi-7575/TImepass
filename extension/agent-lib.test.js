import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const source = readFileSync(new URL('./agent-lib.js', import.meta.url), 'utf8');
const mod = { exports: {} };
new Function('module', 'exports', 'self', source)(mod, mod.exports, mod.exports);
const {
  BUDGETS,
  isVisible,
  clip,
  accessibleName,
  roleOf,
  isInteractive,
  stateOf,
  headingLevel,
  controlValue,
  collectInteractive,
  readPage,
  createRefStore,
} = mod.exports;

let dom;
beforeEach(() => {
  dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://example.com/' });
});

const doc = () => dom.window.document;
const html = (markup) => {
  doc().body.innerHTML = markup;
  return doc().body;
};
const el = (markup) => html(markup).firstElementChild;

describe('visibility and clipping', () => {
  it('refuses hidden, aria-hidden and display:none nodes without layout', () => {
    const node = el('<div><span hidden>a</span><span aria-hidden="true">b</span><span style="display:none">c</span><span style="visibility:hidden">d</span><span style="opacity:0">e</span></div>');
    for (const child of node.children) expect(isVisible(child)).toBe(false);
  });

  it('keeps aria-disabled elements visible (they are still on screen)', () => {
    expect(isVisible(el('<div aria-disabled="true">x</div>'))).toBe(true);
  });

  it('clips long strings and collapses whitespace', () => {
    expect(clip('  a   b\n\nc ', 100)).toBe('a b c');
    expect(clip('x'.repeat(20), 5)).toBe('xxxx…');
  });
});

describe('accessible name', () => {
  it('prefers aria-label, then aria-labelledby, then label, then text', () => {
    expect(accessibleName(el('<button aria-label="Close">×</button>'))).toBe('Close');
    doc().body.innerHTML = '<span id="lbl">Search docs</span><input aria-labelledby="lbl">';
    expect(accessibleName(doc().querySelector('input'))).toBe('Search docs');
    doc().body.innerHTML = '<label for="q">Email</label><input id="q">';
    expect(accessibleName(doc().querySelector('input'))).toBe('Email');
    expect(accessibleName(el('<button>  Save   changes </button>'))).toBe('Save changes');
  });

  it('falls back to alt, placeholder and title', () => {
    expect(accessibleName(el('<img alt="Chart of sales">'))).toBe('Chart of sales');
    expect(accessibleName(el('<input placeholder="Search…">'))).toBe('Search…');
    expect(accessibleName(el('<div title="Tooltip"></div>'))).toBe('Tooltip');
  });
});

describe('roles and interactivity', () => {
  it('derives implicit roles, including input types', () => {
    expect(roleOf(el('<a href="/x">l</a>'))).toBe('link');
    expect(roleOf(el('<a>not a link</a>'))).toBe('generic');
    expect(roleOf(el('<input type="checkbox">'))).toBe('checkbox');
    expect(roleOf(el('<input type="submit">'))).toBe('button');
    expect(roleOf(el('<h3>t</h3>'))).toBe('heading');
    expect(roleOf(el('<div role="tab">T</div>'))).toBe('tab');
  });

  it('treats widget roles, tabindex and onclick as interactive', () => {
    const ctx = { styleReads: { count: 0 } };
    expect(isInteractive(el('<div role="button">x</div>'), ctx)).toBe(true);
    expect(isInteractive(el('<div tabindex="0">x</div>'), ctx)).toBe(true);
    expect(isInteractive(el('<li onclick="go()">x</li>'), ctx)).toBe(true);
    expect(isInteractive(el('<input type="hidden">'), ctx)).toBe(false);
    expect(isInteractive(el('<a>no href</a>'), ctx)).toBe(false);
    expect(isInteractive(el('<p>plain</p>'), ctx)).toBe(false);
  });

  it('bounds getComputedStyle reads', () => {
    const ctx = { styleReads: { count: BUDGETS.maxStyleReads } };
    const node = el('<div>plain</div>');
    node.style.cursor = 'pointer';
    // Budget exhausted: the style heuristic must not be consulted again.
    expect(isInteractive(node, ctx)).toBe(false);
    expect(ctx.styleReads.count).toBe(BUDGETS.maxStyleReads);
  });
});

describe('state and values', () => {
  it('reports checked/expanded/disabled and heading level', () => {
    expect(stateOf(el('<input type="checkbox" checked>'), 'checkbox')).toMatchObject({ checked: 'true' });
    expect(stateOf(el('<button aria-expanded="false">m</button>'), 'button')).toMatchObject({ expanded: 'false' });
    expect(stateOf(el('<button disabled>x</button>'), 'button')).toMatchObject({ disabled: 'true' });
    expect(headingLevel(el('<h2>t</h2>'))).toBe(2);
    expect(headingLevel(el('<div role="heading" aria-level="3">t</div>'))).toBe(3);
  });

  it('reports the SELECTED option, not the first one', () => {
    const select = el('<select><option>NY</option><option selected>CA</option></select>');
    expect(controlValue(select, 'combobox')).toBe('CA');
  });

  it('redacts password values', () => {
    expect(controlValue(el('<input type="password" value="hunter2">'), 'textbox')).toBe('••••••');
  });
});

describe('collectInteractive', () => {
  it('collects controls, landmarks and headings in document order', () => {
    const root = html(`
      <h1>Title</h1>
      <form>
        <label>Email <input type="email" value="a@b.c"></label>
        <button>Send</button>
      </form>
      <a href="/next">Next</a>`);
    const { entries } = collectInteractive(root);
    expect(entries.map((entry) => `${entry.role}:${entry.name}`)).toEqual([
      'heading:Title',
      'textbox:Email',
      'button:Send',
      'link:Next',
    ]);
    expect(entries[1].value).toBe('a@b.c');
  });

  it('does not index hidden subtrees', () => {
    const root = html('<div><button hidden>Hidden</button><button>Shown</button></div>');
    expect(collectInteractive(root).entries.map((entry) => entry.name)).toEqual(['Shown']);
  });

  it('keeps one-character link text (pagination "2"…"9")', () => {
    const root = html('<nav><a href="/p/2">2</a><a href="/p/3">3</a></nav>');
    expect(collectInteractive(root).entries.map((entry) => entry.name)).toEqual(['2', '3']);
  });

  it('keeps a listbox and each of its options addressable', () => {
    const root = html('<div role="listbox" aria-label="Pick"><div role="option">Alpha</div><div role="option">Beta</div></div>');
    expect(collectInteractive(root).entries.map((entry) => entry.name)).toEqual(['Pick', 'Alpha', 'Beta']);
  });

  it('reports truncation when the node budget is hit', () => {
    const rows = Array.from({ length: 60 }, (_, i) => `<button>B${i}</button>`).join('');
    const result = collectInteractive(html(rows), { maxNodes: 10 });
    expect(result.truncated).toBe(true);
    expect(result.gaps.join(' ')).toMatch(/budget hit/);
  });

  it('reports truncation when the ref budget is hit', () => {
    const rows = Array.from({ length: 20 }, (_, i) => `<button>B${i}</button>`).join('');
    expect(collectInteractive(html(rows), { maxRefs: 5 }).entries).toHaveLength(5);
  });

  it('reports iframes as a gap instead of silently ignoring them', () => {
    const gaps = collectInteractive(html('<iframe src="https://x.test/"></iframe><button>b</button>')).gaps;
    expect(gaps.join(' ')).toContain('iframe');
  });

  it('skips script/style/svg subtrees', () => {
    const root = html('<script>var a = "<button>x</button>"</script><svg><text>t</text></svg><button>Real</button>');
    expect(collectInteractive(root).entries.map((entry) => entry.name)).toEqual(['Real']);
  });
});

describe('readPage', () => {
  it('renders headings, paragraphs, lists, links and code as Markdown', () => {
    const root = html(`
      <main>
        <h1>Doc</h1>
        <p>Intro text.</p>
        <ul><li>One</li><li>Two</li></ul>
        <pre>const x = 1;</pre>
        <a href="/next">Next page</a>
      </main>`);
    const { markdown } = readPage(root);
    expect(markdown).toContain('# Doc');
    expect(markdown).toContain('Intro text.');
    expect(markdown).toContain('- One');
    expect(markdown).toContain('```\nconst x = 1;\n```');
    expect(markdown).toContain('[Next page](/next)');
  });

  it('prunes nav/footer/aside chrome', () => {
    const root = html('<main><p>Body</p><nav><a href="/a">Menu</a></nav></main><footer>Legal</footer>');
    const { markdown } = readPage(root);
    expect(markdown).toContain('Body');
    expect(markdown).not.toContain('Menu');
    expect(markdown).not.toContain('Legal');
  });

  it('renders tables as pipe rows and marks the selected option', () => {
    const root = html('<main><table><tr><th>City</th><th>Sel</th></tr><tr><td>NY</td><td><select><option>no</option><option selected>yes</option></select></td></tr></table></main>');
    const { markdown } = readPage(root);
    expect(markdown).toContain('| City | Sel |');
    expect(markdown).toContain('| NY | *yes |');
  });

  it('never leaks script or style text', () => {
    const root = html('<main><script>secret()</script><style>.a{}</style><p>Visible</p></main>');
    const { markdown } = readPage(root);
    expect(markdown).toContain('Visible');
    expect(markdown).not.toContain('secret');
  });

  it('truncates at maxChars and says so', () => {
    const root = html('<main><p>' + 'word '.repeat(500) + '</p></main>');
    const result = readPage(root, { maxChars: 100 });
    expect(result.markdown.length).toBeLessThanOrEqual(100);
    expect(result.truncated).toBe(true);
    expect(result.totalChars).toBeGreaterThan(100);
  });

  it('truncates on the node budget', () => {
    const rows = Array.from({ length: 200 }, (_, i) => `<p>p${i}</p>`).join('');
    const result = readPage(html('<main>' + rows + '</main>'), { maxNodes: 20 });
    expect(result.truncated).toBe(true);
  });

  it('renders images with alt text and drops decorative ones', () => {
    const root = html('<main><img src="/a.png" alt="Chart"><img src="/b.png"></main>');
    expect(readPage(root).markdown).toContain('![Chart](/a.png)');
  });

  it('does not duplicate a container and the blocks inside it', () => {
    const root = html('<main><div><p>Alpha</p><p>Beta</p></div></main>');
    const { markdown } = readPage(root);
    expect(markdown.match(/Alpha/g)).toHaveLength(1);
    expect(markdown.match(/Beta/g)).toHaveLength(1);
  });

  it('keeps bare text that lives directly in a container', () => {
    const root = html('<main><div>Loose text<span> inline</span></div></main>');
    expect(readPage(root).markdown).toContain('Loose text');
  });

  it('defaults to the main landmark when no root is given', () => {
    html('<header>Chrome</header><main><p>Content</p></main>');
    expect(readPage(doc()).markdown).toContain('Content');
  });
});

describe('createRefStore', () => {
  it('assigns stable refs and resolves them back to elements', () => {
    const button = el('<button>Go</button>');
    const store = createRefStore();
    store.assign([{ el: button }]);
    expect(store.size()).toBe(1);
    expect(store.resolve('e1')).toBe(button);
    expect(store.resolve('e9')).toBeNull();
  });

  it('keeps refs valid within a generation and bumps on demand', () => {
    const store = createRefStore();
    store.assign([{ el: el('<button>a</button>') }]);
    expect(store.generation()).toBe(0);
    expect(store.bump()).toBe(1);
  });

  it('refuses a ref whose element was detached', () => {
    doc().body.innerHTML = '<button>gone</button>';
    const button = doc().querySelector('button');
    const store = createRefStore();
    store.assign([{ el: button }]);
    button.remove();
    expect(store.resolve('e1')).toBeNull();
  });

  it('reassigning drops the previous set', () => {
    const store = createRefStore();
    store.assign([{ el: el('<button>a</button>') }, { el: el('<button>b</button>') }]);
    store.assign([{ el: el('<button>c</button>') }]);
    expect(store.size()).toBe(1);
    expect(store.resolve('e2')).toBeNull();
  });
});
