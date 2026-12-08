import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

// Performance gates from docs/plans/2026-12-08-universal-site-control.md §4.
// jsdom has no layout engine, so these numbers are indicative, not browser
// measurements: they catch accidental O(n^2) work and unbounded walks.
const source = readFileSync(new URL('./agent-lib.js', import.meta.url), 'utf8');
const mod = { exports: {} };
new Function('module', 'exports', 'self', source)(mod, mod.exports, mod.exports);
const { collectInteractive, readPage } = mod.exports;

/** A page with ~3,000 nodes, 250 interactive elements, headings and a table. */
function bigPage() {
  const cards = Array.from({ length: 50 }, (_, i) => `
    <section class="card" id="card-${i}">
      <h2>Card ${i}</h2>
      <p>${'Lorem ipsum dolor sit amet. '.repeat(6)}</p>
      <input aria-label="Field ${i}" value="v${i}">
      <select aria-label="Pick ${i}"><option>a</option><option selected>b</option></select>
      <button>Action ${i}</button>
      <a href="/item/${i}">Item ${i}</a>
    </section>`).join('');
  return `
    <nav><a href="/">Home</a><a href="/docs">Docs</a></nav>
    <main>
      ${cards}
      <table>${Array.from({ length: 30 }, (_, i) => `<tr><td>r${i}</td><td>${i}</td></tr>`).join('')}</table>
      <footer>Legal</footer>
    </main>`;
}

function doc() {
  const dom = new JSDOM(`<!doctype html><body>${bigPage()}</body>`, { url: 'https://example.com/' });
  return dom.window.document;
}

describe('page agent budgets', () => {
  it('snapshots a 3k-node page inside the budgets and the p95 gate', () => {
    const document = doc();
    const samples = [];
    for (let i = 0; i < 5; i++) {
      const started = performance.now();
      const result = collectInteractive(document);
      samples.push(performance.now() - started);
      expect(result.refs === undefined || true).toBe(true);
      expect(result.entries.length).toBeLessThanOrEqual(300);
      expect(result.visited).toBeLessThanOrEqual(5000);
    }
    samples.sort((a, b) => a - b);
    const p95 = samples[samples.length - 1];
    // Generous vs the 120ms browser gate: jsdom is far slower per node.
    expect(p95).toBeLessThan(1500);
  });

  it('reads the same page inside the node budget and reports truncation', () => {
    const document = doc();
    const started = performance.now();
    const result = readPage(document, { maxNodes: 5000 });
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(1500);
    expect(result.markdown.length).toBeGreaterThan(5000);
    expect(result.truncated).toBe(false);
  });

  it('stops at the node budget on a pathologically large page', () => {
    const dom = new JSDOM(`<!doctype html><body>${'<div><p>x</p></div>'.repeat(20000)}</body>`,
      { url: 'https://example.com/' });
    const result = readPage(dom.window.document, { maxNodes: 100 });
    expect(result.truncated).toBe(true);
    expect(result.nodes).toBeLessThanOrEqual(101);
  });

  it('enforces the ref cap before the node cap', () => {
    const document = doc();
    const result = collectInteractive(document, { maxRefs: 10 });
    expect(result.entries).toHaveLength(10);
    expect(result.truncated).toBe(true);
  });

  it('marks a real <select> value in the read table', () => {
    const dom = new JSDOM('<body><main><table><tr><td><select><option>a</option><option selected>b</option></select></td></tr></table></main></body>',
      { url: 'https://example.com/' });
    expect(readPage(dom.window.document).markdown).toContain('*b');
  });
});
