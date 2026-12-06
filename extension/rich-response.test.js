import { describe, it, expect, beforeAll } from 'vitest';
import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('./rich-response.js', import.meta.url), 'utf8');
let capture;
beforeAll(() => {
  const scope = {};
  new Function('globalThis', source)(scope);
  capture = scope.__timepassRichResponse.capture;
});
function root(html) {
  return new JSDOM(`<response-container>${html}</response-container>`, { url: 'https://gemini.google.com/app' }).window.document.querySelector('response-container');
}

describe('rich Gemini response capture', () => {
  it('preserves structure, code, links and TeX once across formats', () => {
    const result = capture(root(`<h2>Answer</h2><p>Hello <strong>world</strong> <a href="/app/123">source</a>.</p>
      <div class="katex-display"><span class="katex"><span class="katex-mathml"><math display="block"><semantics><mfrac><mi>a</mi><mi>b</mi></mfrac><annotation encoding="application/x-tex">\\frac{a}{b}</annotation></semantics></math></span><span class="katex-html" aria-hidden="true">duplicate</span></span></div>
      <pre><code class="language-js">const x = 1;</code></pre><table><tr><th>A</th><td>B</td></tr></table>`));
    expect(result.markdown).toContain('## Answer');
    expect(result.markdown).toContain('**world**');
    expect(result.markdown).toContain('[source](https://gemini.google.com/app/123)');
    expect(result.markdown).toContain('$$\n\\frac{a}{b}\n$$');
    expect(result.markdown).not.toContain('duplicate');
    expect(result.markdown).toContain('```js\nconst x = 1;\n```');
    expect(result.html).toContain('<math display="block">');
    expect(result.outline.children.some(n => n.type === 'math')).toBe(true);
    expect(result.warnings.some(w => w.includes('Tables'))).toBe(true);
  });

  it('removes active content, unsafe links and images without fetching them', () => {
    const result = capture(root(`<script>evil()</script><p onclick="evil()">Safe <a href="javascript:evil()">link</a><img src="https://evil.invalid/x" onerror="evil()" alt="diagram"></p><iframe src="https://evil.invalid"></iframe>`));
    expect(result.html).not.toContain('<script>');
    expect(result.html).not.toContain('onclick');
    expect(result.html).not.toContain('javascript:');
    expect(result.html).not.toContain('evil.invalid');
    expect(result.html).toContain('[Image: diagram]');
    expect(result.warnings.some(w => w.includes('Images'))).toBe(true);
    expect(result.html).toContain("default-src 'none'");
  });

  it('warns if math has no LaTeX and fails loudly on oversized responses', () => {
    const math = capture(root('<math><mi>x</mi><mo>+</mo><mn>1</mn></math>'));
    expect(math.warnings.join(' ')).toContain('no exposed LaTeX');
    expect(math.markdown).toContain('x+1');
    expect(() => capture(root('<p>' + 'x'.repeat(2_000_001) + '</p>'))).toThrow('text limit');
  });

  it('escapes unsafe text and handles fences inside code', () => {
    const result = capture(root('<p>&lt;script&gt; *literal*</p><pre><code>```\ncode</code></pre>'));
    expect(result.html).toContain('&lt;script&gt;');
    expect(result.markdown).toContain('\\<script\\> \\*literal\\*');
    expect(result.markdown).toContain('````\n```\ncode\n````');
  });
});
