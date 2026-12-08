// Timepass Universal Agent - pure page helpers (snapshot + read)
//
// Everything here is a pure function of a DOM node tree: no chrome.* calls, no
// timers, no globals. agent.js owns the messaging and the ref store wiring;
// this file owns the decisions, which is what makes them testable in jsdom.
//
// Performance rules that are load-bearing (see docs/research/09-*):
//  - Visibility uses checkVisibility()/getClientRects(). getComputedStyle is
//    only consulted for a bounded number of candidates (MAX_STYLE_READS), since
//    each call can force a style/layout recalc and block the renderer.
//  - Every walk is bounded by a node budget and a wall clock; hitting either
//    sets `truncated` and returns what was collected instead of hanging.
//  - Read and snapshot are different views: read prunes to main content and
//    emits Markdown; snapshot keeps only interactive elements with refs.

'use strict';

/** Default budgets. Kept in sync with PageCapabilitiesResult.budgets. */
const BUDGETS = {
  maxNodes: 5000,
  maxRefs: 300,
  maxChars: 20000,
  hardMaxChars: 100000,
  maxMillis: 1500,
  maxStyleReads: 150,
  maxNameChars: 160,
  maxTableCellChars: 120,
  maxLinkHrefChars: 200,
};

/** Widget roles that are interactive even on a plain div. */
const WIDGET_ROLES = new Set([
  'button',
  'link',
  'checkbox',
  'radio',
  'switch',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
  'combobox',
  'listbox',
  'searchbox',
  'slider',
  'spinbutton',
  'textbox',
  'treeitem',
  'gridcell',
]);

/** Explicit roles worth surfacing even though they are not clickable. */
const LANDMARK_ROLES = new Set(['heading', 'dialog', 'alertdialog', 'alert', 'status', 'table', 'list', 'listitem', 'paragraph', 'img']);

/** Tags never traversed by the read view (no useful text, or noisy). */
const READ_SKIP_TAGS = new Set([
  'script',
  'style',
  'noscript',
  'template',
  'svg',
  'canvas',
  'iframe',
  'object',
  'embed',
  'audio',
  'video',
  'source',
  'track',
  'head',
  'meta',
  'link',
  'title',
]);

/** Tags pruned from the read view unless they are the read root. */
const READ_BOILERPLATE_TAGS = new Set(['nav', 'footer', 'aside', 'header']);

/** id/class/role names that mark chrome rather than content. */
const BOILERPLATE_NAME = /(^|[\s_-])(nav|navbar|menu|footer|sidebar|breadcrumb|banner|cookie|consent|advert|ads?|promo|newsletter|social|share|toolbar|pagination|skip-link)([\s_-]|$)/i;

const HEADING_TAGS = { h1: 1, h2: 2, h3: 3, h4: 4, h5: 5, h6: 6 };

/** Implicit ARIA role for common elements. Incomplete by design: this is a hint. */
const IMPLICIT_ROLES = {
  a: 'link',
  button: 'button',
  select: 'combobox',
  textarea: 'textbox',
  summary: 'button',
  dialog: 'dialog',
  table: 'table',
  ul: 'list',
  ol: 'list',
  li: 'listitem',
  nav: 'navigation',
  main: 'main',
  header: 'banner',
  footer: 'contentinfo',
  aside: 'complementary',
  form: 'form',
  img: 'img',
  p: 'paragraph',
};

/**
 * @param {Element} el
 * @returns {string}
 */
function tagOf(el) {
  return (el && el.tagName ? el.tagName : '').toLowerCase();
}

/**
 * Cheap "could this ever be visible" test that needs no layout: attribute and
 * inline-style only. Works in jsdom and short-circuits before any rect read.
 *
 * @param {Element} el
 * @returns {boolean}
 */
function cheaplyHidden(el) {
  if (!el || el.nodeType !== 1) return true;
  if (el.hasAttribute && el.hasAttribute('hidden')) return true;
  if (el.getAttribute && el.getAttribute('aria-hidden') === 'true') return true;
  if (el.getAttribute && el.getAttribute('aria-disabled') === 'true') return false; // still visible
  const style = el.style;
  if (style) {
    if (style.display === 'none') return true;
    if (style.visibility === 'hidden' || style.visibility === 'collapse') return true;
    if (style.opacity !== '' && Number(style.opacity) === 0) return true;
  }
  return false;
}

/**
 * Does this document have a layout engine at all?
 *
 * jsdom (and any pre-layout context) reports empty rects for every element, so
 * "no rects" must not be read as "invisible" there or the agent would see an
 * empty page. The probe is cached per document.
 *
 * @param {Element} el
 * @returns {boolean}
 */
const layoutCache = typeof WeakMap === 'function' ? new WeakMap() : null;

function documentHasLayout(el) {
  const doc = el && el.ownerDocument;
  if (!doc) return true;
  if (layoutCache && layoutCache.has(doc)) return layoutCache.get(doc);
  let has;
  try {
    const probe = doc.body || doc.documentElement;
    const rect = probe && typeof probe.getBoundingClientRect === 'function' ? probe.getBoundingClientRect() : null;
    has = Boolean(rect && (rect.width > 0 || rect.height > 0));
  } catch {
    has = true;
  }
  if (layoutCache) layoutCache.set(doc, has);
  return has;
}

/**
 * Is the element rendered and perceivable?
 *
 * checkVisibility() (Chrome 105+) is one call and honours display, visibility,
 * opacity and content-visibility. The fallback path is for older engines and
 * jsdom, where it degrades to a rect read.
 *
 * @param {Element} el
 * @returns {boolean}
 */
function isVisible(el) {
  if (cheaplyHidden(el)) return false;
  if (typeof el.checkVisibility === 'function') {
    try {
      return el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    } catch {
      /* fall through to rects */
    }
  }
  if (typeof el.getClientRects === 'function') {
    const rects = el.getClientRects();
    if (rects && rects.length > 0) return true;
  }
  if (typeof el.getBoundingClientRect === 'function') {
    const rect = el.getBoundingClientRect();
    if (rect && (rect.width > 0 || rect.height > 0)) return true;
  }
  // No layout information in this document: prefer recall over precision.
  return !documentHasLayout(el);
}

/**
 * Trim and bound a string for output.
 *
 * @param {string} value
 * @param {number} max
 * @returns {string}
 */
function clip(value, max) {
  const text = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  return text.length > max ? text.slice(0, max - 1) + '…' : text;
}

/**
 * The accessible name, in the order the spec prefers:
 * aria-label -> aria-labelledby -> associated <label> -> alt -> title -> text.
 *
 * @param {Element} el
 * @returns {string}
 */
function accessibleName(el) {
  if (!el || el.nodeType !== 1) return '';
  const ariaLabel = el.getAttribute && el.getAttribute('aria-label');
  if (ariaLabel && ariaLabel.trim()) return clip(ariaLabel, BUDGETS.maxNameChars);

  const labelledBy = el.getAttribute && el.getAttribute('aria-labelledby');
  if (labelledBy) {
    const doc = el.ownerDocument;
    const text = labelledBy
      .split(/\s+/)
      .map((id) => {
        const target = doc && doc.getElementById ? doc.getElementById(id) : null;
        return target ? target.textContent || '' : '';
      })
      .join(' ');
    if (text.trim()) return clip(text, BUDGETS.maxNameChars);
  }

  if (el.labels && el.labels.length > 0) {
    const text = Array.from(el.labels).map((label) => label.textContent || '').join(' ');
    if (text.trim()) return clip(text, BUDGETS.maxNameChars);
  }

  const alt = el.getAttribute && el.getAttribute('alt');
  if (alt && alt.trim()) return clip(alt, BUDGETS.maxNameChars);

  // Placeholder is a reasonable last resort for empty inputs.
  const placeholder = el.getAttribute && el.getAttribute('placeholder');
  const title = el.getAttribute && el.getAttribute('title');

  const text = clip(el.textContent || '', BUDGETS.maxNameChars);
  if (text) return text;
  if (placeholder && placeholder.trim()) return clip(placeholder, BUDGETS.maxNameChars);
  if (title && title.trim()) return clip(title, BUDGETS.maxNameChars);
  return '';
}

/**
 * Explicit role when present, else the implicit HTML role.
 *
 * @param {Element} el
 * @returns {string}
 */
function roleOf(el) {
  const explicit = el.getAttribute && el.getAttribute('role');
  if (explicit && explicit.trim()) return explicit.trim().split(/\s+/)[0].toLowerCase();
  const tag = tagOf(el);
  if (HEADING_TAGS[tag]) return 'heading';
  if (tag === 'a') return el.getAttribute('href') !== null ? 'link' : 'generic';
  if (tag === 'input') {
    const type = (el.getAttribute('type') || 'text').toLowerCase();
    if (type === 'checkbox') return 'checkbox';
    if (type === 'radio') return 'radio';
    if (type === 'submit' || type === 'button' || type === 'reset' || type === 'image') return 'button';
    if (type === 'search') return 'searchbox';
    if (type === 'hidden') return 'hidden';
    return 'textbox';
  }
  return IMPLICIT_ROLES[tag] || 'generic';
}

/**
 * Should this element get a ref?
 *
 * `ctx.styleReads` bounds getComputedStyle calls: once exhausted, the cursor
 * heuristic is skipped and only structural signals count. That keeps a huge
 * page bounded while still catching `<div role="button">` and `<li onclick>`.
 *
 * @param {Element} el
 * @param {{styleReads: {count: number}}} ctx
 * @returns {boolean}
 */
function isInteractive(el, ctx) {
  const tag = tagOf(el);
  const role = roleOf(el);
  if (WIDGET_ROLES.has(role)) return true;
  if (tag === 'input') return (el.getAttribute('type') || 'text').toLowerCase() !== 'hidden';
  if (tag === 'a') return el.getAttribute('href') !== null && role === 'link';
  if (tag === 'button' || tag === 'select' || tag === 'textarea' || tag === 'summary') return true;
  if (el.getAttribute && el.getAttribute('contenteditable') === 'true') return true;
  const tabindex = el.getAttribute && el.getAttribute('tabindex');
  if (tabindex !== null && tabindex !== undefined && Number(tabindex) >= 0) return true;
  if (el.getAttribute && el.getAttribute('onclick')) return true;

  // Last resort: cursor:pointer on a leaf-ish node. Bounded.
  if (!ctx || !ctx.styleReads || ctx.styleReads.count < BUDGETS.maxStyleReads) {
    const view = el.ownerDocument && el.ownerDocument.defaultView;
    if (view && typeof view.getComputedStyle === 'function') {
      if (ctx && ctx.styleReads) ctx.styleReads.count++;
      try {
        const style = view.getComputedStyle(el);
        if (style && style.cursor === 'pointer' && isLeafish(el)) return true;
      } catch {
        /* jsdom/cssom can throw on exotic values */
      }
    }
  }
  return false;
}

/**
 * A node with no interactive descendants of its own: the "clickable leaf".
 *
 * @param {Element} el
 * @returns {boolean}
 */
function isLeafish(el) {
  if (!el.children) return true;
  for (const child of el.children) {
    if (WIDGET_ROLES.has(roleOf(child))) return false;
    if (/^(a|button|input|select|textarea|summary)$/.test(tagOf(child))) return false;
  }
  return true;
}

/**
 * Role-specific state worth showing the model.
 *
 * @param {Element} el
 * @param {string} role
 * @returns {Record<string, string>|undefined}
 */
function stateOf(el, role) {
  const state = {};
  const attr = (name) => (el.getAttribute ? el.getAttribute(name) : null);

  if (role === 'checkbox' || role === 'radio' || role === 'switch' || role === 'menuitemcheckbox') {
    const checked = attr('aria-checked');
    if (checked !== null) state.checked = checked;
    else if (el.checked !== undefined) state.checked = String(Boolean(el.checked));
  }
  const expanded = attr('aria-expanded');
  if (expanded !== null) state.expanded = expanded;
  const selected = attr('aria-selected');
  if (selected !== null) state.selected = selected;
  const pressed = attr('aria-pressed');
  if (pressed !== null) state.pressed = pressed;
  if (el.disabled === true || attr('disabled') !== null || attr('aria-disabled') === 'true') state.disabled = 'true';
  const required = attr('required');
  if (required !== null || attr('aria-required') === 'true') state.required = 'true';
  const invalid = attr('aria-invalid');
  if (invalid !== null && invalid !== 'false') state.invalid = invalid;
  if (role === 'heading') {
    const level = headingLevel(el);
    if (level) state.level = String(level);
  }
  return Object.keys(state).length > 0 ? state : undefined;
}

/**
 * @param {Element} el
 * @returns {number}
 */
function headingLevel(el) {
  const tag = tagOf(el);
  if (HEADING_TAGS[tag]) return HEADING_TAGS[tag];
  const aria = el.getAttribute && el.getAttribute('aria-level');
  const level = Number(aria);
  return Number.isFinite(level) && level >= 1 && level <= 6 ? level : 0;
}

/**
 * Current value for form controls.
 *
 * A `<select>` reports the SELECTED option label, not the first option - a
 * known gap in some indexers that makes dropdown state unreadable.
 *
 * @param {Element} el
 * @param {string} role
 * @returns {string|undefined}
 */
function controlValue(el, role) {
  const tag = tagOf(el);
  if (tag === 'select') {
    const selected = el.options && el.selectedIndex >= 0 ? el.options[el.selectedIndex] : null;
    return selected ? clip(selected.textContent || selected.value || '', BUDGETS.maxNameChars) : undefined;
  }
  if (tag === 'input') {
    const type = (el.getAttribute('type') || 'text').toLowerCase();
    if (type === 'password') return el.value ? '••••••' : undefined;
    if (type === 'checkbox' || type === 'radio') return undefined;
    return el.value ? clip(el.value, BUDGETS.maxNameChars) : undefined;
  }
  if (tag === 'textarea') return el.value ? clip(el.value, BUDGETS.maxNameChars) : undefined;
  if (role === 'textbox' && el.getAttribute && el.getAttribute('contenteditable') === 'true') {
    const text = clip(el.textContent || '', BUDGETS.maxNameChars);
    return text || undefined;
  }
  return undefined;
}

/**
 * Which shadow root (if any) an element lives in, relative to the top document.
 *
 * @param {Element} el
 * @returns {'open'|'closed'|undefined}
 */
function shadowKind(el) {
  const root = el.getRootNode ? el.getRootNode() : null;
  if (!root || !root.host) return undefined;
  // An open root is reachable from its host; a closed one is not enumerable and
  // must be reported as a gap rather than silently dropped.
  const host = root.host;
  return host.shadowRoot === root ? 'open' : 'closed';
}

/**
 * Collect interactive elements in document order.
 *
 * @param {Document|Element} root
 * @param {{maxNodes?: number, maxRefs?: number, maxMillis?: number}} [options]
 * @returns {{entries: Array<{el: Element, role: string, name: string, tag: string, state?: Record<string,string>, value?: string, shadow?: string, level?: number}>, visited: number, truncated: boolean, gaps: string[]}}
 */
function collectInteractive(root, options = {}) {
  const maxNodes = options.maxNodes || BUDGETS.maxNodes;
  const maxRefs = options.maxRefs || BUDGETS.maxRefs;
  const deadline = nowMs() + (options.maxMillis || BUDGETS.maxMillis);

  const entries = [];
  const gaps = [];
  const ctx = { styleReads: { count: 0 } };
  let visited = 0;
  let truncated = false;
  let frames = 0;

  const start = root.nodeType === 9 ? root.documentElement || root.body : root;
  if (!start) return { entries, visited, truncated, gaps };

  const stack = [{ el: start, parent: null }];
  while (stack.length > 0) {
    if (visited >= maxNodes || entries.length >= maxRefs || nowMs() > deadline) {
      truncated = true;
      break;
    }
    const frame = stack.pop();
    const el = frame.el;
    if (!el || el.nodeType !== 1) continue;
    visited++;

    // Entry slot inherited from the nearest indexed ancestor (or null). The
    // element's own children inherit the slot this element ends up owning, so a
    // card + button pair collapses onto the leaf in place.
    let slot = frame.parent;

    const tag = tagOf(el);
    if (tag === 'iframe' || tag === 'frame') frames++;
    if (READ_SKIP_TAGS.has(tag)) continue;

    if (el.shadowRoot) {
      for (const child of Array.from(el.shadowRoot.children || [])) stack.push({ el: child, parent: slot });
    }

    if (cheaplyHidden(el)) continue;

    const role = roleOf(el);
    if (isVisible(el)) {
      const interactive = isInteractive(el, ctx);
      const landmark = LANDMARK_ROLES.has(role);
      if (interactive || landmark) {
        const name = accessibleName(el);
        // No ancestor/descendant collapsing: a listbox and its options are both
        // actionable, and a card wrapping a button may be the real click target.
        // The ref budget is what keeps the snapshot small.
        if (interactive || name !== '') {
          entries.push(makeEntry(el, role, name));
          slot = entries.length - 1;
        }
      }
    }

    // Push children in reverse so the pop order is document order.
    const kids = el.children || [];
    for (let i = kids.length - 1; i >= 0; i--) stack.push({ el: kids[i], parent: slot });
  }

  if (frames > 0) gaps.push(`${frames} iframe(s) not traversed; cross-origin frames need their own grant.`);
  if (truncated) {
    gaps.push(`budget hit after ${visited} nodes / ${entries.length} refs.`);
  }

  return { entries, visited, truncated, gaps };

  function makeEntry(el, role, name) {
    const entry = { el, role, name, tag: tagOf(el), interactive: isInteractive(el, ctx) };
    const state = stateOf(el, role);
    if (state) entry.state = state;
    const value = controlValue(el, role);
    if (value !== undefined) entry.value = value;
    const shadow = shadowKind(el);
    if (shadow) entry.shadow = shadow;
    const level = headingLevel(el);
    if (level) entry.level = level;
    return entry;
  }
}



/**
 * @returns {number}
 */
function nowMs() {
  return typeof Date !== 'undefined' && typeof Date.now === 'function' ? Date.now() : 0;
}

/* ------------------------------------------------------------------------- *
 * Read view
 * ------------------------------------------------------------------------- */

/**
 * Markdown for the page's main content.
 *
 * @param {Document|Element} root
 * @param {{maxChars?: number, maxNodes?: number, maxMillis?: number, includeLinks?: boolean, format?: 'markdown'|'text'}} [options]
 * @returns {{markdown: string, totalChars: number, truncated: boolean, nodes: number}}
 */
function readPage(root, options = {}) {
  const maxChars = Math.min(options.maxChars || BUDGETS.maxChars, BUDGETS.hardMaxChars);
  const maxNodes = options.maxNodes || BUDGETS.maxNodes;
  const deadline = nowMs() + (options.maxMillis || BUDGETS.maxMillis);
  const format = options.format === 'text' ? 'text' : 'markdown';
  const doc = root.ownerDocument || root;

  const scope = pickRoot(doc, root);
  if (!scope) return { markdown: '', totalChars: 0, truncated: false, nodes: 0 };

  const out = [];
  let nodes = 0;
  let truncated = false;

  const walk = (el, depth) => {
    if (!el || el.nodeType !== 1 || truncated) return;
    if (nodes >= maxNodes || nowMs() > deadline) {
      truncated = true;
      return;
    }
    nodes++;

    const tag = tagOf(el);
    if (READ_SKIP_TAGS.has(tag)) return;
    if (READ_BOILERPLATE_TAGS.has(tag) && el !== scope) return;
    if (cheaplyHidden(el)) return;
    if (isBoilerplateNamed(el) && el !== scope) return;

    if (tag === 'img') {
      const src = el.getAttribute('src') || '';
      const alt = clip(el.getAttribute('alt') || '', 100);
      if (format === 'markdown' && (alt || src)) out.push(`![${alt}](${clip(src, BUDGETS.maxLinkHrefChars)})`);
      else if (alt) out.push(alt);
      return;
    }

    if (tag === 'br') {
      out.push('\n');
      return;
    }

    if (tag === 'pre') {
      const code = (el.textContent || '').replace(/\s+$/, '');
      out.push('\n```\n' + code + '\n```\n');
      nodes += 1;
      return;
    }

    if (tag === 'code' && tagOf(el.parentElement) !== 'pre') {
      const code = el.textContent || '';
      if (code.trim()) out.push(format === 'markdown' ? '`' + clip(code, 400) + '`' : code);
      return;
    }

    if (tag === 'table') {
      out.push(readTable(el, format));
      return;
    }

    if (HEADING_TAGS[tag]) {
      const text = clip(ownText(el), 400);
      if (text) out.push('\n' + '#'.repeat(HEADING_TAGS[tag]) + ' ' + text + '\n');
      return;
    }

    if (tag === 'a' && el.getAttribute('href') !== null) {
      const text = clip(el.textContent || '', BUDGETS.maxNameChars);
      const href = el.getAttribute('href') || '';
      if (!text && !options.includeLinks) return;
      if (format === 'markdown' && options.includeLinks !== false && href && !href.startsWith('javascript:')) {
        out.push(`[${text || href}](${clip(href, BUDGETS.maxLinkHrefChars)})`);
      } else if (text) {
        out.push(text);
      }
      return;
    }

    if (tag === 'li') {
      const text = clip(ownText(el), 1000);
      if (text) out.push('\n- ' + text);
      return;
    }

    if (tag === 'p' || tag === 'td' || tag === 'th' || tag === 'blockquote' || tag === 'figcaption') {
      // Leaf-ish blocks own their text; emit it here and stop, or every nested
      // span would re-emit its parent's text one level down.
      const text = clip(ownText(el), 2000);
      if (text) out.push('\n' + text + '\n');
      return;
    }

    if (tag === 'div' || tag === 'section' || tag === 'article' || tag === 'main' || tag === 'body' || tag === 'center') {
      // Containers only emit text that no child element owns (bare text nodes),
      // then descend: otherwise sibling blocks would duplicate each other.
      const direct = directText(el);
      if (direct) out.push('\n' + direct + '\n');
    }

    for (const child of Array.from(el.children || [])) walk(child, depth + 1);
  };

  walk(scope, 0);

  let markdown = out
    .join('')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  const totalChars = markdown.length;
  if (totalChars > maxChars) {
    markdown = markdown.slice(0, maxChars).replace(/\s+\S*$/, '');
    truncated = true;
  }

  return { markdown, totalChars, truncated, nodes };
}

/**
 * Choose the read scope: explicit selector/root, else the main landmark, else body.
 *
 * @param {Document} doc
 * @param {Document|Element} root
 * @returns {Element|null}
 */
function pickRoot(doc, root) {
  if (root && root.nodeType === 1) return root;
  if (doc && doc.querySelector) {
    const main = doc.querySelector('main, [role="main"], article');
    if (main) return main;
    return doc.body || doc.documentElement;
  }
  return null;
}

/**
 * Text that belongs to this element rather than its element children.
 *
 * @param {Element} el
 * @returns {string}
 */
function ownText(el) {
  let text = '';
  const kids = el.childNodes || [];
  for (const node of kids) {
    if (node.nodeType === 3) text += node.nodeValue || '';
  }
  const bare = text.replace(/\s+/g, ' ').trim();
  if (bare) return bare;
  // Elements whose content is wrapped in inline spans still need their text.
  let nested = '';
  for (const child of el.children || []) {
    if (READ_SKIP_TAGS.has(tagOf(child))) continue;
    nested += ' ' + (child.textContent || '');
  }
  return nested.replace(/\s+/g, ' ').trim();
}

/**
 * Text directly owned by a container (text nodes only, no child textContent).
 * Used to avoid emitting a container's whole subtree text and then emitting it
 * again for each child.
 *
 * @param {Element} el
 * @returns {string}
 */
function directText(el) {
  let text = '';
  for (const node of el.childNodes || []) {
    if (node.nodeType === 3) text += node.nodeValue || '';
  }
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Is this element page chrome (nav/menu/footer/ads) by name?
 *
 * @param {Element} el
 * @returns {boolean}
 */
function isBoilerplateNamed(el) {
  const id = (el.getAttribute && el.getAttribute('id')) || '';
  const cls = (el.getAttribute && el.getAttribute('class')) || '';
  const role = (el.getAttribute && el.getAttribute('role')) || '';
  if (role === 'navigation' || role === 'banner' || role === 'contentinfo' || role === 'complementary' || role === 'search') return true;
  return BOILERPLATE_NAME.test(id) || BOILERPLATE_NAME.test(cls) || BOILERPLATE_NAME.test(role);
}

/**
 * A table as pipe rows, marking the selected option state of form cells.
 *
 * @param {Element} table
 * @param {'markdown'|'text'} format
 * @returns {string}
 */
function readTable(table, format) {
  const rows = table.querySelectorAll ? table.querySelectorAll('tr') : [];
  if (!rows || rows.length === 0) return '';
  const lines = [];
  let width = 0;
  for (let i = 0; i < rows.length; i++) {
    const cells = Array.from(rows[i].children || []).filter((cell) => /^(td|th)$/.test(tagOf(cell)));
    if (cells.length === 0) continue;
    width = Math.max(width, cells.length);
    const values = cells.map((cell) => {
      // Replace a control with its value first: <select> textContent is every
      // option concatenated ("ab"), which is not what a reader sees.
      const control = cell.querySelector && cell.querySelector('select, input, textarea');
      const controlText = control ? (controlValue(control, roleOf(control)) || '') : '';
      const raw = control && controlText
        ? controlText
        : (cell.textContent || '').replace(/\s+/g, ' ').trim();
      // A <select> without an explicit selected attribute still has a selected
      // option (the first one); querySelector() cannot see that.
      const liveSelect = cell.querySelector && cell.querySelector('select');
      const liveSelected = liveSelect && liveSelect.selectedIndex >= 0 ? liveSelect.options[liveSelect.selectedIndex] : null;
      const selected = liveSelected || (cell.querySelector && cell.querySelector('[aria-selected="true"]'));
      const marked = selected ? `*${raw}` : raw;
      return clip(marked, BUDGETS.maxTableCellChars).replace(/\|/g, '\\|');
    });
    lines.push(values);
    if (i === 0 && format === 'markdown') {
      lines.push(new Array(values.length).fill('---'));
    }
  }
  if (lines.length === 0) return '';
  if (format === 'text') return '\n' + lines.map((cells) => cells.join('\t')).join('\n') + '\n';
  return '\n' + lines.map((cells) => '| ' + cells.join(' | ') + ' |').join('\n') + '\n';
}

/* ------------------------------------------------------------------------- *
 * Ref store
 * ------------------------------------------------------------------------- */

/**
 * A ref store: opaque handles bound to elements, invalidated by a generation
 * counter.
 *
 * Refs are the only targeting vocabulary the model gets, so staleness must be
 * explicit: `resolve()` returns null for a ref from an older generation and the
 * caller answers `stale_ref` rather than acting on whatever is there now.
 *
 * @returns {{
 *   assign: (entries: Array<{el: Element}>) => Array<object>,
 *   resolve: (ref: string) => Element|null,
 *   generation: () => number,
 *   bump: () => number,
 *   size: () => number,
 *   clear: () => void
 * }}
 */
function createRefStore() {
  let generation = 0;
  let refs = [];
  let byRef = new Map();
  let weak = typeof WeakMap === 'function' ? new WeakMap() : null;

  return {
    assign(entries) {
      refs = [];
      byRef = new Map();
      if (weak) weak = new WeakMap();
      for (let i = 0; i < entries.length; i++) {
        const el = entries[i].el;
        if (!el) continue;
        const ref = 'e' + (i + 1);
        byRef.set(ref, { el, generation });
        if (weak) weak.set(el, ref);
        refs.push(ref);
      }
      return byRef;
    },
    resolve(ref) {
      const hit = byRef.get(String(ref));
      if (!hit) return null;
      // `isConnected` catches the element being detached and re-rendered, which
      // would otherwise let a stale ref act on a detached node.
      if (hit.el && hit.el.isConnected === false) return null;
      return hit.el;
    },
    generation() {
      return generation;
    },
    bump() {
      generation++;
      return generation;
    },
    size() {
      return refs.length;
    },
    clear() {
      refs = [];
      byRef = new Map();
      if (weak) weak = new WeakMap();
    },
  };
}

/** Public surface, also exposed for the jsdom tests. */
const api = {
  BUDGETS,
  WIDGET_ROLES,
  LANDMARK_ROLES,
  READ_SKIP_TAGS,
  READ_BOILERPLATE_TAGS,
  tagOf,
  cheaplyHidden,
  isVisible,
  clip,
  accessibleName,
  roleOf,
  isInteractive,
  isLeafish,
  stateOf,
  headingLevel,
  controlValue,
  shadowKind,
  collectInteractive,
  readPage,
  readTable,
  pickRoot,
  ownText,
  isBoilerplateNamed,
  createRefStore,
  nowMs,
};

if (typeof self !== 'undefined') self.TimepassAgentLib = api;
if (typeof module !== 'undefined') module.exports = api;
