// Convert a single Gemini response subtree into bounded, inert representations.
// This script has no side effects until capture() is called.
(function (scope) {
  'use strict';

  const MAX_NODES = 20000;
  const MAX_TEXT = 2_000_000;
  const MAX_DEPTH = 100;
  const ALLOWED = new Set(['p', 'div', 'span', 'section', 'article', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'blockquote', 'pre', 'code', 'strong', 'b', 'em', 'i', 'del', 's', 'a', 'br', 'hr', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'sup', 'sub', 'details', 'summary', 'math', 'mrow', 'mi', 'mn', 'mo', 'ms', 'mtext', 'mfrac', 'msqrt', 'mroot', 'msup', 'msub', 'msubsup', 'mover', 'munder', 'munderover', 'mtable', 'mtr', 'mtd', 'semantics', 'annotation']);
  const DROP = new Set(['script', 'style', 'iframe', 'object', 'embed', 'button', 'svg', 'input', 'textarea', 'select', 'template', 'noscript']);
  const BLOCKS = new Set(['p', 'div', 'section', 'article', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'blockquote', 'pre', 'table', 'tr', 'details', 'summary']);
  const escapeHtml = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const mdText = s => String(s).replace(/([\\`*_[\]<>])/g, '\\$1');

  function safeUrl(value, base) {
    try {
      if (!value || value.length > 8192) return '';
      const url = new URL(value, base);
      return ['http:', 'https:'].includes(url.protocol) ? url.href : '';
    } catch { return ''; }
  }

  function capture(root, options = {}) {
    if (!root) throw new Error('No Gemini response container found');
    // The clone freezes the visible subtree for all outputs. Closed shadow roots
    // cannot be cloned, and asset retrieval is intentionally disabled.
    const snapshot = root.cloneNode(true);
    const warnings = new Set();
    let nodes = 0;
    let chars = 0;
    const base = options.baseUrl || 'https://gemini.google.com/';
    function walk(el, depth) {
      if (++nodes > MAX_NODES || depth > MAX_DEPTH) throw new Error('Response exceeds capture node or depth limit');
      if (el.nodeType === 3) {
        chars += el.nodeValue.length;
        if (chars > MAX_TEXT) throw new Error('Response exceeds capture text limit');
        return { type: 'text', text: el.nodeValue };
      }
      if (el.nodeType !== 1) return null;
      const tag = el.localName.toLowerCase();
      if (DROP.has(tag)) {
        if (['svg', 'iframe', 'object', 'embed'].includes(tag)) warnings.add('Some embedded or graphical content was omitted.');
        return null;
      }
      if (el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true') return null;
      if (tag === 'canvas') warnings.add('Canvas content cannot be captured as text.');
      if (el.shadowRoot) warnings.add('Shadow-root content is not included in this capture.');
      if (tag === 'img') {
        warnings.add('Images are represented by alt text; image data is not embedded.');
        return { type: 'image', alt: el.getAttribute('alt') || '' };
      }
      // KaTeX commonly contains both accessible MathML and visual HTML. Capture
      // the enclosing math once rather than duplicating both representations.
      if ((el.classList.contains('katex') || tag === 'math') && !el.closest('.katex .katex')) {
        const annotation = el.querySelector('annotation[encoding="application/x-tex" i]');
        const math = tag === 'math' ? el : el.querySelector('math');
        const tex = annotation ? annotation.textContent : '';
        const display = el.getAttribute('display') === 'block' || !!el.closest('.katex-display') || el.classList.contains('katex-display');
        if (!tex) warnings.add('Some math has no exposed LaTeX source; visual text is used in Markdown.');
        // Rebuild MathML through the same allowlist; suppress re-detection.
        const mathTree = math ? walkMath(math, depth + 1) : null;
        if (mathTree && display) mathTree.attributes.display = 'block';
        const visualMath = math && math.cloneNode(true);
        if (visualMath) visualMath.querySelectorAll('annotation, annotation-xml').forEach(n => n.remove());
        return { type: 'math', tex, display, fallback: visualMath ? (visualMath.textContent || '') : (el.textContent || ''), mathml: mathTree };
      }
      if (el.classList.contains('katex-display') && el.querySelector('.katex')) {
        return walk(el.querySelector('.katex'), depth + 1);
      }
      const attrs = {};
      if (tag === 'a') {
        const href = safeUrl(el.getAttribute('href') || '', base);
        if (href) attrs.href = href;
        else if (el.hasAttribute('href')) warnings.add('An unsafe or invalid link was omitted.');
      }
      if (tag === 'code') {
        const language = (el.getAttribute('class') || '').match(/(?:^|\s)language-([\w+-]+)/);
        if (language) attrs.language = language[1];
      }
      if (tag === 'th' || tag === 'td') {
        for (const name of ['colspan', 'rowspan']) {
          const value = el.getAttribute(name);
          if (value && /^\d{1,3}$/.test(value)) attrs[name] = value;
        }
      }
      const outputTag = ALLOWED.has(tag) ? tag : 'div';
      if (!ALLOWED.has(tag) && tag !== 'response-container') warnings.add('Some custom UI was converted to generic containers.');
      const children = Array.from(el.childNodes).map(child => walk(child, depth + 1)).filter(Boolean);
      return { type: 'element', tag: outputTag, attributes: attrs, children };
    }
    function walkMath(el, depth) {
      if (++nodes > MAX_NODES || depth > MAX_DEPTH) throw new Error('Response exceeds capture node or depth limit');
      if (el.nodeType === 3) {
        chars += el.nodeValue.length;
        if (chars > MAX_TEXT) throw new Error('Response exceeds capture text limit');
        return { type: 'text', text: el.nodeValue };
      }
      if (el.nodeType !== 1 || !ALLOWED.has(el.localName.toLowerCase())) return null;
      const tag = el.localName.toLowerCase();
      const attrs = {};
      if (tag === 'annotation' && el.getAttribute('encoding') === 'application/x-tex') attrs.encoding = 'application/x-tex';
      if (tag === 'math' && el.getAttribute('display') === 'block') attrs.display = 'block';
      return { type: 'element', tag, attributes: attrs, children: Array.from(el.childNodes).map(child => walkMath(child, depth + 1)).filter(Boolean) };
    }
    const tree = walk(snapshot, 0);
    function html(node) {
      if (node.type === 'text') return escapeHtml(node.text);
      if (node.type === 'image') return `<span class="image-alt">[Image: ${escapeHtml(node.alt || 'no alt text')}]</span>`;
      if (node.type === 'math') return node.mathml ? html(node.mathml) : `<span>${escapeHtml(node.tex || node.fallback)}</span>`;
      const attrs = Object.entries(node.attributes).filter(([key]) => key !== 'language').map(([key, value]) => ` ${key}="${escapeHtml(value)}"`).join('');
      const children = node.children.map(html).join('');
      if (node.tag === 'br' || node.tag === 'hr') return `<${node.tag}>`;
      return `<${node.tag}${attrs}>${children}</${node.tag}>`;
    }
    function plain(node) {
      if (node.type === 'text') return node.text;
      if (node.type === 'image') return node.alt ? `[Image: ${node.alt}]` : '[Image]';
      if (node.type === 'math') return node.tex || node.fallback;
      return node.children.map(plain).join('') + (BLOCKS.has(node.tag) || node.tag === 'br' ? '\n' : '');
    }
    function markdown(node, parentTag) {
      if (node.type === 'text') return mdText(node.text);
      if (node.type === 'image') return `[Image: ${mdText(node.alt || 'no alt text')}]`;
      if (node.type === 'math') return node.tex ? (node.display ? `\n\n$$\n${node.tex}\n$$\n\n` : `$${node.tex}$`) : mdText(node.fallback);
      const body = node.children.map(child => markdown(child, node.tag)).join('');
      switch (node.tag) {
        case 'br': return '  \n';
        case 'hr': return '\n\n---\n\n';
        case 'strong': case 'b': return `**${body}**`;
        case 'em': case 'i': return `*${body}*`;
        case 'del': case 's': return `~~${body}~~`;
        case 'a': return node.attributes.href ? `[${body}](${node.attributes.href.replace(/[()]/g, c => encodeURIComponent(c))})` : body;
        case 'code': {
          const raw = plain(node).replace(/\n$/, '');
          const ticks = '`'.repeat(Math.max(1, ...Array.from(raw.matchAll(/`+/g), m => m[0].length + 1)));
          return `${ticks}${raw}${ticks}`;
        }
        case 'pre': {
          const code = node.children.find(c => c.type === 'element' && c.tag === 'code');
          const raw = plain(node).replace(/\n+$/, '');
          const ticks = '`'.repeat(Math.max(3, ...Array.from(raw.matchAll(/`+/g), m => m[0].length + 1)));
          return `\n\n${ticks}${code?.attributes.language || ''}\n${raw}\n${ticks}\n\n`;
        }
        case 'li': return `\n${parentTag === 'ol' ? '1.' : '-'} ${body.trim()}`;
        case 'blockquote': return `\n\n${body.trim().split('\n').map(line => `> ${line}`).join('\n')}\n\n`;
        case 'table': warnings.add('Tables are exported as sanitized HTML in Markdown.'); return `\n\n${html(node)}\n\n`;
        default:
          if (/^h[1-6]$/.test(node.tag)) return `\n\n${'#'.repeat(Number(node.tag[1]))} ${body.trim()}\n\n`;
          return BLOCKS.has(node.tag) ? `\n${body}\n` : body;
      }
    }
    const markdownText = markdown(tree).replace(/\n{3,}/g, '\n\n').trim() + '\n';
    const documentHtml = '<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'"><title>Gemini response</title><style>body{font:16px/1.6 system-ui,sans-serif;max-width:900px;margin:2rem auto;padding:0 1rem}pre{white-space:pre-wrap;background:#f3f3f3;padding:1em}table{border-collapse:collapse}td,th{border:1px solid #bbb;padding:.4em}blockquote{border-left:3px solid #aaa;padding-left:1em}img{max-width:100%}</style></head><body>' + html(tree) + '</body></html>';
    return { version: 1, text: plain(tree).replace(/\n{3,}/g, '\n\n').trim(), markdown: markdownText, html: documentHtml, outline: tree, warnings: Array.from(warnings), nodeCount: nodes };
  }
  scope.__timepassRichResponse = { capture };
})(typeof globalThis !== 'undefined' ? globalThis : this);
