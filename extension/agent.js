// Timepass Universal Agent - in-page driver (ISOLATED world)
//
// Injected on demand into an attached tab only. It owns:
//   - the ref store and its generation counter (staleness must be explicit)
//   - the act ladder (dom -> pointer -> cdp hand-off) and the changed-detection
//     that decides whether the next rung is worth trying
//   - the budgeted snapshot/read surface backed by agent-lib.js
//
// Deliberately NOT owned here: chrome.* privileged calls (the service worker
// does those), and any page patching. Nothing is written to the DOM, no global
// is created on `window`, and no observer runs while the agent is idle.
//
// Guard: a single non-enumerable global makes double injection a no-op.

'use strict';

(function () {
  if (Object.prototype.hasOwnProperty.call(globalThis, '__timepassAgent')) return;

  // Best-effort: report a navigation that happened between snapshots even when
  // nobody asks for a new snapshot (the ref generation depends on it).
  const LIB = globalThis.TimepassAgentLib;
  if (!LIB) {
    // The lib is injected first by the service worker; fail loudly rather than
    // half-working with an empty helper object.
    console.error('[Timepass Agent] agent-lib.js was not injected first.');
    return;
  }

  const refStore = LIB.createRefStore();
  let lastSnapshotAt = 0;
  /** URL that produced the current ref generation. */
  let snapshotUrl = location.href;
  /** Tabs the user is expected to see changed after an action. */
  const ACT_SETTLE_MS = 250;

  const api = {
    snapshot,
    read,
    act,
    wait,
    press: pressKey,
    typeText: typeIntoTarget,
    scrollBy,
    selectOption,
    ping,
    rectOf,
    focusRef,
  };

  defineHidden(globalThis, '__timepassAgent', { version: 1, api });

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    const action = message && message.action;
    if (typeof action !== 'string' || action.indexOf('agent_') !== 0) return undefined;

    (async () => {
      try {
        switch (action) {
          case 'agent_ping':
            sendResponse({ ok: true, data: api.ping() });
            return;
          case 'agent_snapshot':
            sendResponse({ ok: true, data: await api.snapshot(message.payload || {}) });
            return;
          case 'agent_read':
            sendResponse({ ok: true, data: await api.read(message.payload || {}) });
            return;
          case 'agent_act':
            sendResponse({ ok: true, data: await api.act(message.payload || {}) });
            return;
          case 'agent_rect':
            sendResponse({ ok: true, data: api.rectOf(message.payload || {}) });
            return;
          case 'agent_focus':
            sendResponse({ ok: true, data: api.focusRef(message.payload || {}) });
            return;
          case 'agent_eval': {
            const expression = message.payload && message.payload.expression;
            if (typeof expression !== 'string') {
              sendResponse({ ok: false, error: { code: 'invalid_payload', message: 'agent_eval needs an expression.' } });
              return;
            }
            // Isolated world: not subject to the page CSP. `new Function` is
            // allowed here, unlike a MAIN-world eval on a strict-CSP page.
            const value = await new Function('return (' + expression + ')')();
            sendResponse({ ok: true, data: { value: value === undefined ? null : value, world: 'isolated' } });
            return;
          }
          default:
            sendResponse({ ok: false, error: { code: 'invalid_payload', message: 'Unknown agent action: ' + action } });
        }
      } catch (err) {
        sendResponse({
          ok: false,
          error: { code: err && err.code ? err.code : 'timeout', message: (err && err.message) || String(err) },
        });
      }
    })();
    return true; // async reply
  });

  /* ----------------------------------------------------------------------- *
   * Snapshot
   * ----------------------------------------------------------------------- */

  async function snapshot(payload) {
    const started = LIB.nowMs ? LIB.nowMs() : Date.now();
    const scope = resolveScope(payload.selector);
    if (!scope) {
      throw typed('invalid_payload', `Selector matched nothing: ${payload.selector}`);
    }

    // A generation bump invalidates every ref the model holds. Cheap check:
    // a different URL since the last snapshot means the document changed.
    if (location.href !== snapshotUrl) {
      refStore.bump();
      snapshotUrl = location.href;
      refStore.clear();
    }

    const collected = LIB.collectInteractive(scope, {
      maxNodes: payload.maxNodes,
      maxRefs: payload.maxRefs,
    });

    refStore.assign(collected.entries);
    lastSnapshotAt = Date.now();

    // Soft navigations (SPA route changes) do not reload the document; detect
    // them the next time someone reads the URL rather than polling.
    const generation = refStore.generation();

    return {
      url: location.href,
      title: document.title,
      refs: collected.entries.map((entry, index) => serializeEntry(entry, 'e' + (index + 1))),
      visited: collected.visited,
      generation,
      truncated: collected.truncated,
      gaps: collected.gaps,
      ms: (LIB.nowMs ? LIB.nowMs() : Date.now()) - started,
    };
  }

  /* ----------------------------------------------------------------------- *
   * Read
   * ----------------------------------------------------------------------- */

  async function read(payload) {
    const started = Date.now();
    const offset = Number.isFinite(payload.offset) && payload.offset > 0 ? payload.offset : 0;
    const scope = payload.selector ? resolveScope(payload.selector) : document;
    if (!scope) throw typed('invalid_payload', `Selector matched nothing: ${payload.selector}`);

    // When a continuation offset is given, the render budget is the page
    // budget PLUS the skipped region, otherwise every page would be empty once
    // offset passes maxChars.
    const pageBudget = Math.min(Number(payload.maxChars) || 20000, 100000);
    const result = LIB.readPage(scope, {
      maxChars: offset + pageBudget,
      includeLinks: payload.includeLinks !== false,
      format: payload.format,
    });

    // Offset is applied after rendering so totalChars stays stable between
    // consecutive calls; pagination is a slice, not a second traversal.
    const sliced = result.markdown.slice(offset);
    const chars = sliced.length;
    const nextOffset = offset + chars < result.totalChars ? offset + chars : null;

    return {
      url: location.href,
      title: document.title,
      markdown: sliced,
      chars,
      totalChars: result.totalChars,
      nextOffset,
      truncated: result.truncated || nextOffset !== null,
      format: payload.format === 'text' ? 'text' : 'markdown',
      ms: Date.now() - started,
    };
  }

  /* ----------------------------------------------------------------------- *
   * Act
   * ----------------------------------------------------------------------- */

  async function act(payload) {
    const action = payload.action;
    if (!action) throw typed('invalid_payload', 'page_act requires an action.');

    // `wait` and `scroll` target the page, not an element: waiting for a
    // selector that does not exist yet is their whole purpose, so they must not
    // go through resolveTarget (which rejects an absent selector).
    if (action === 'wait') return wait(payload);
    if (action === 'scroll') return scrollBy(payload);

    const target = resolveTarget(payload);

    switch (action) {
      case 'click':
        return clickTarget(target, payload);
      case 'type':
        return typeIntoTarget(target, payload);
      case 'press':
        return pressKey(target, payload);
      case 'hover':
        return hoverTarget(target, payload);
      case 'focus':
        return focusTarget(target, payload);
      case 'select':
        return selectOption(target, payload);
      default:
        throw typed('invalid_payload', 'Unsupported action: ' + action);
    }
  }

  function resolveTarget(payload) {
    if (payload.ref) {
      const el = refStore.resolve(payload.ref);
      if (!el) {
        throw typed(
          'stale_ref',
          `Ref ${payload.ref} is not on the current page. Take a new snapshot; refs are only valid for the snapshot that issued them.`,
        );
      }
      return el;
    }
    if (payload.selector) {
      const el = document.querySelector(payload.selector);
      if (!el) throw typed('invalid_payload', `Selector matched nothing: ${payload.selector}`);
      return el;
    }
    return null; // page-level targets (scroll, wait) need none
  }

  async function clickTarget(el, payload) {
    if (!el) throw typed('invalid_payload', 'click needs a ref or a selector.');
    const strategy = payload.strategy || 'auto';
    const count = Math.max(1, Math.min(Number(payload.count) || 1, 5));

    const script = () => {
      for (let i = 0; i < count; i++) el.click();
    };
    const pointer = () => dispatchPointerSequence(el, count);

    const ladder = strategy === 'auto' ? [
      { tier: 'dom', run: script, native: false },
      { tier: 'pointer', run: pointer, native: false },
    ] : strategy === 'pointer'
      ? [{ tier: 'pointer', run: pointer, native: false }]
      : [{ tier: 'dom', run: script, native: false }];

    for (const rung of ladder) {
      revealElement(el);
      const before = observeChanges();
      rung.run();
      const changed = await before.settle(payload.settleMs);
      if (!changed && strategy === 'auto' && rung.tier === 'dom') continue;
      return actResult('click', rung.tier, rung.native, changed);
    }

    // Everything failed to move the page: report the last attempt honestly.
    return actResult('click', ladder[ladder.length - 1].tier, false, false, 'staleAfter');
  }

  async function typeIntoTarget(el, payload) {
    if (!el) throw typed('invalid_payload', 'type needs a ref or a selector.');
    const text = String(payload.text == null ? '' : payload.text);
    const before = observeChanges();
    revealElement(el);
    focusElement(el);
    replaceEditableText(el, text);
    const changed = await before.settle(payload.settleMs);
    // Typing changes a value, not necessarily the DOM tree; report true when
    // the control's own value matches, so agreement is not misread as failure.
    return actResult('type', 'dom', false, changed || editableValue(el) === text);
  }

  async function pressKey(el, payload) {
    const key = payload.key || payload.text;
    if (!key) throw typed('invalid_payload', 'press needs a key.');
    if (el) focusElement(el);
    const before = observeChanges();
    dispatchKey(el || document.activeElement || document.body, key);
    const changed = await before.settle(payload.settleMs);
    return actResult('press', 'dom', false, changed);
  }

  async function scrollBy(payload) {
    const dy = Number.isFinite(payload.dy)
      ? payload.dy
      : window.innerHeight * 0.9;
    const before = observeChanges();
    window.scrollBy({ top: dy, left: 0, behavior: 'instant' in window ? 'instant' : 'auto' });
    const changed = await before.settle(payload.settleMs);
    // A scroll always "works"; changed reflects new content appearing.
    return actResult('scroll', 'dom', false, changed);
  }

  async function hoverTarget(el, payload) {
    if (!el) throw typed('invalid_payload', 'hover needs a ref or a selector.');
    const before = observeChanges();
    revealElement(el);
    dispatchHover(el);
    const changed = await before.settle(payload.settleMs);
    return actResult('hover', 'pointer', false, changed);
  }

  async function focusTarget(el, payload) {
    if (!el) throw typed('invalid_payload', 'focus needs a ref or a selector.');
    focusElement(el);
    const changed = await observeChanges().settle(payload.settleMs);
    return actResult('focus', 'dom', false, changed);
  }

  async function selectOption(el, payload) {
    if (!el) throw typed('invalid_payload', 'select needs a ref or a selector.');
    const wanted = String(payload.text == null ? '' : payload.text);
    const before = observeChanges();

    if (LIB.tagOf(el) === 'select') {
      const options = Array.from(el.options || []);
      const match = options.find((option) => option.value === wanted) ||
        options.find((option) => (option.textContent || '').trim() === wanted) ||
        options.find((option) => (option.textContent || '').toLowerCase().includes(wanted.toLowerCase()));
      if (!match) throw typed('invalid_payload', `No option matching "${wanted}" in this <select>.`);
      el.value = match.value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    } else {
      // Custom listbox: click the option element inside the widget.
      const option = Array.from(el.querySelectorAll('[role="option"], option, li')).find((node) => {
        const label = LIB.accessibleName(node) || (node.textContent || '').trim();
        return label === wanted || label.toLowerCase().includes(wanted.toLowerCase());
      });
      if (!option) throw typed('invalid_payload', `No option matching "${wanted}" inside this widget.`);
      option.click();
    }

    const changed = await before.settle(payload.settleMs);
    return actResult('select', 'dom', false, changed);
  }

  async function wait(payload) {
    const timeoutMs = Math.max(100, Math.min(Number(payload.timeoutMs) || 5000, 60000));
    const deadline = Date.now() + timeoutMs;
    const selector = payload.selector;
    if (!selector) throw typed('invalid_payload', 'wait needs a selector.');

    let found = false;
    while (Date.now() < deadline) {
      if (document.querySelector(selector)) {
        found = true;
        break;
      }
      await sleep(100);
    }
    if (!found) throw typed('timeout', `Nothing matched "${selector}" within ${timeoutMs}ms.`);
    return actResult('wait', 'dom', false, true);
  }

  /* ----------------------------------------------------------------------- *
   * DOM input primitives
   * ----------------------------------------------------------------------- */

  /** Scroll an element into view. jsdom has no layout and no scrollIntoView. */
  function revealElement(el) {
    try {
      if (el && typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'center', inline: 'center' });
    } catch {
      /* not scrollable / no layout engine */
    }
  }

  function focusElement(el) {
    try {
      el.focus({ preventScroll: true });
    } catch {
      try { el.focus(); } catch { /* not focusable */ }
    }
  }

  /**
   * Put `text` into a control the way a user would.
   *
   * `execCommand('insertText')` is what rich editors (Quill, ProseMirror,
   * Lexical) actually observe; the beforeinput/InputEvent path is the fallback
   * when no editing command is available.
   */
  function replaceEditableText(el, text) {
    const tag = LIB.tagOf(el);
    const isFormField = tag === 'input' || tag === 'textarea';

    if (el.getAttribute && el.getAttribute('contenteditable') === 'true') {
      selectAll(el);
      if (insertText(text)) return;
      el.textContent = text;
      emitInput(el, text);
      return;
    }

    if (isFormField) {
      setNativeValue(el, text);
      emitInput(el, text);
      return;
    }

    // Some frameworks put the editor on a nested node.
    const nested = el.querySelector && el.querySelector('[contenteditable="true"], textarea, input');
    if (nested) {
      replaceEditableText(nested, text);
      return;
    }
    insertText(text);
  }

  function insertText(text) {
    try {
      if (document.execCommand && document.execCommand('insertText', false, text)) return true;
    } catch {
      /* blocked or unsupported */
    }
    return false;
  }

  function selectAll(el) {
    try {
      const range = document.createRange();
      range.selectNodeContents(el);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    } catch {
      /* selection unsupported */
    }
  }

  /** Assign through the native setter so React's value tracker notices. */
  function setNativeValue(el, value) {
    const view = el.ownerDocument && el.ownerDocument.defaultView;
    const proto = el.tagName === 'TEXTAREA'
      ? view && view.HTMLTextAreaElement && view.HTMLTextAreaElement.prototype
      : view && view.HTMLInputElement && view.HTMLInputElement.prototype;
    const descriptor = proto && Object.getOwnPropertyDescriptor(proto, 'value');
    if (descriptor && descriptor.set) descriptor.set.call(el, value);
    else el.value = value;
  }

  function emitInput(el, text) {
    el.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'insertText', data: text }));
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function dispatchPointerSequence(el, count) {
    const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 };
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const view = el.ownerDocument && el.ownerDocument.defaultView ? el.ownerDocument.defaultView : window;

    for (let i = 0; i < count; i++) {
      const init = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, button: 0, buttons: 1, view };
      el.dispatchEvent(new view.PointerEvent('pointerdown', { ...init, pointerType: 'mouse', isPrimary: true }));
      el.dispatchEvent(new view.MouseEvent('mousedown', init));
      el.dispatchEvent(new view.PointerEvent('pointerup', { ...init, buttons: 0, pointerType: 'mouse', isPrimary: true }));
      el.dispatchEvent(new view.MouseEvent('mouseup', { ...init, buttons: 0 }));
      el.dispatchEvent(new view.MouseEvent('click', { ...init, buttons: 0, detail: i + 1 }));
      if (i === 1) el.dispatchEvent(new view.MouseEvent('dblclick', { ...init, buttons: 0, detail: 2 }));
    }
  }

  function dispatchHover(el) {
    const view = el.ownerDocument && el.ownerDocument.defaultView ? el.ownerDocument.defaultView : window;
    const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 };
    const init = { bubbles: true, cancelable: true, composed: true, clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2, view };
    el.dispatchEvent(new view.PointerEvent('pointerover', { ...init, pointerType: 'mouse' }));
    el.dispatchEvent(new view.MouseEvent('mouseover', init));
    el.dispatchEvent(new view.MouseEvent('mousemove', init));
    el.dispatchEvent(new view.MouseEvent('mouseenter', { ...init, bubbles: false }));
  }

  const KEY_CODES = {
    Enter: 13, Tab: 9, Escape: 27, ' ': 32, Backspace: 8, Delete: 46,
    ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39,
    Home: 36, End: 35, PageUp: 33, PageDown: 34,
  };

  function dispatchKey(el, key) {
    const code = KEY_CODES[key] || (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0);
    const init = {
      key,
      code: KEY_CODES[key] ? key : 'Key' + key.toUpperCase(),
      bubbles: true,
      cancelable: true,
      composed: true,
      keyCode: code,
      which: code,
      charCode: key.length === 1 ? key.charCodeAt(0) : 0,
    };
    el.dispatchEvent(new KeyboardEvent('keydown', init));
    if (key.length === 1) el.dispatchEvent(new KeyboardEvent('keypress', init));
    el.dispatchEvent(new KeyboardEvent('keyup', init));
  }

  function editableValue(el) {
    if (!el) return '';
    if (el.value !== undefined) return String(el.value);
    return (el.textContent || '').trim();
  }

  /* ----------------------------------------------------------------------- *
   * Change detection
   * ----------------------------------------------------------------------- */

  /**
   * Watch for the effects of an action: a caller-chosen settle window plus a
   * capped wait for the page to stop mutating.
   *
   * Resolves true on any DOM mutation or URL change inside the window. The
   * observer is disconnected on both paths, so an idle agent holds no observer.
   */
  function observeChanges() {
    const startUrl = location.href;
    let mutated = false;
    let observer = null;
    try {
      observer = new MutationObserver((records) => {
        for (const record of records) {
          if (record.type === 'childList' || record.type === 'attributes' || record.type === 'characterData') {
            mutated = true;
            return;
          }
        }
      });
      observer.observe(document.documentElement || document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        characterData: true,
      });
    } catch {
      observer = null;
    }

    return {
      settle: async (settleMs) => {
        const windowMs = Math.max(0, Math.min(Number(settleMs) || ACT_SETTLE_MS, 5000));
        await sleep(windowMs);
        if (observer) observer.disconnect();
        return mutated || location.href !== startUrl;
      },
    };
  }

  /* ----------------------------------------------------------------------- *
   * Helpers
   * ----------------------------------------------------------------------- */

  function actResult(action, tier, native, changed, extra) {
    // Any DOM change may invalidate the refs the model holds, so bump the
    // generation on the next read of it rather than on every mutation.
    if (changed && location.href !== snapshotUrl) refStore.bump();
    const out = {
      action,
      tier,
      native,
      url: location.href,
      changed: Boolean(changed),
      generation: refStore.generation(),
    };
    if (extra === 'staleAfter') out.staleAfter = true;
    return out;
  }

  function serializeEntry(entry, ref) {
    const out = {
      ref,
      role: entry.role,
      name: entry.name,
      tag: entry.tag,
    };
    if (entry.state) out.state = entry.state;
    if (entry.value !== undefined) out.value = entry.value;
    if (entry.shadow) out.shadow = entry.shadow;
    if (entry.level) out.level = entry.level;
    return out;
  }

  function resolveScope(selector) {
    if (!selector) return document.body || document.documentElement;
    return document.querySelector(selector);
  }

  /**
   * Viewport centre of a ref, for the CDP tier to dispatch a trusted click.
   * Refs stay resolvable across tiers because the ref store lives here.
   */
  function rectOf(payload) {
    const el = payload.ref ? refStore.resolve(payload.ref) : payload.selector ? document.querySelector(payload.selector) : null;
    if (!el) {
      throw typed('stale_ref', `Ref ${payload.ref || payload.selector} is not on the current page. Take a new snapshot.`);
    }
    const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 };
    return {
      x: rect.left + rect.width / 2,
      y: rect.top + rect.height / 2,
      width: rect.width,
      height: rect.height,
      inViewport: rect.top >= 0 && rect.left >= 0 && rect.bottom <= (window.innerHeight || 0) + 1 && rect.right <= (window.innerWidth || 0) + 1,
    };
  }

  /** Focus a ref (or selector) so CDP keystrokes land in it. */
  function focusRef(payload) {
    const el = payload.ref ? refStore.resolve(payload.ref) : payload.selector ? document.querySelector(payload.selector) : null;
    if (!el) return { focused: false };
    revealElement(el);
    focusElement(el);
    return { focused: document.activeElement === el };
  }

  function ping() {
    return {
      url: location.href,
      title: document.title,
      refs: refStore.size(),
      generation: refStore.generation(),
      lastSnapshotAt,
      readyState: document.readyState,
    };
  }

  function typed(code, message) {
    const error = new Error(message);
    error.code = code;
    return error;
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function defineHidden(target, name, value) {
    try {
      Object.defineProperty(target, name, { value, enumerable: false, configurable: true, writable: false });
    } catch {
      target[name] = value;
    }
  }
})();
