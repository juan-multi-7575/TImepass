// Timepass Universal Agent - CDP tier (chrome.debugger)
//
// CDP is the only way to produce *trusted* input, read closed shadow roots,
// handle JS dialogs, print PDFs and set file inputs on arbitrary sites. It is
// also the most intrusive: Chrome shows an un-hideable "started debugging this
// browser" banner while attached, allows exactly one client per tab (DevTools
// counts as one), and gives no API to find out who holds the tab.
//
// Therefore: attach -> run one command -> detach. Never a background
// attachment. Ownership is probed with Runtime.enable(), which succeeds only
// for the client that owns the session - `chrome.debugger.getTargets()` reports
// `attached: true` for *any* client, so treating it as "we are attached" is the
// classic bug this file avoids.

'use strict';

/** CDP protocol version spoken by chrome.debugger. */
const PROTOCOL_VERSION = '1.3';

/** Commands that fail on restricted targets regardless of attach. */
const RESTRICTED_URL = /^(chrome|chrome-extension|chrome-untrusted|devtools|edge|about|view-source):/i;

/**
 * Is this URL attachable at all? Checked before touching chrome.debugger so a
 * restricted page produces a typed refusal instead of a generic attach error.
 *
 * @param {string} url
 * @returns {boolean}
 */
function isAttachableUrl(url) {
  if (!url) return false;
  if (RESTRICTED_URL.test(url)) return false;
  if (url.startsWith('https://chromewebstore.google.com')) return false;
  if (url.startsWith('https://chrome.google.com/webstore')) return false;
  return true;
}

/**
 * Reasons a CDP call can fail, mapped onto the protocol's error codes.
 *
 * @param {string} message
 * @returns {{code: string, message: string, hint?: string}}
 */
function classifyDebuggerError(message) {
  const text = String(message || '');
  if (/Another debugger is already attached|Cannot attach/i.test(text)) {
    return {
      code: 'debugger_unavailable',
      message: text,
      hint: 'Close DevTools on this tab (F12) or detach the other automation extension, then retry.',
    };
  }
  if (/not attached/i.test(text)) {
    return {
      code: 'debugger_unavailable',
      message: text,
      hint: 'The debugger session was lost (navigation or worker restart). The next call re-attaches.',
    };
  }
  if (/Cannot access|Cannot access contents|permission/i.test(text)) {
    return {
      code: 'permission_required',
      message: text,
      hint: 'Grant this origin first: click the Timepass extension icon, then "Allow this site".',
    };
  }
  if (/No tab with given id|No tab with id/i.test(text)) {
    return { code: 'tab_not_attached', message: text };
  }
  return { code: 'unsupported_surface', message: text };
}

/**
 * Key descriptor for Input.dispatchKeyEvent.
 *
 * `type` is 'keyDown' | 'keyUp'; a single character also needs 'char' and the
 * `text` field or the page sees a keydown with no resulting input.
 *
 * @param {string} key
 * @returns {{key: string, code: string, keyCode: number, text?: string}}
 */
function keyDescriptor(key) {
  const named = {
    Enter: { code: 'Enter', keyCode: 13, text: '\r' },
    Tab: { code: 'Tab', keyCode: 9 },
    Escape: { code: 'Escape', keyCode: 27 },
    Backspace: { code: 'Backspace', keyCode: 8 },
    Delete: { code: 'Delete', keyCode: 46 },
    ArrowUp: { code: 'ArrowUp', keyCode: 38 },
    ArrowDown: { code: 'ArrowDown', keyCode: 40 },
    ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
    ArrowRight: { code: 'ArrowRight', keyCode: 39 },
    Home: { code: 'Home', keyCode: 36 },
    End: { code: 'End', keyCode: 35 },
    PageUp: { code: 'PageUp', keyCode: 33 },
    PageDown: { code: 'PageDown', keyCode: 34 },
    ' ': { code: 'Space', keyCode: 32, text: ' ' },
  };
  if (named[key]) return { key, ...named[key] };
  if (key && key.length === 1) {
    const upper = key.toUpperCase();
    return {
      key,
      code: /^[A-Z]$/.test(upper) ? 'Key' + upper : key,
      keyCode: upper.charCodeAt(0),
      text: key,
    };
  }
  return { key, code: key, keyCode: 0 };
}

/**
 * Mouse event sequence for a click at a point.
 *
 * @param {{x: number, y: number, button?: string, clickCount?: number}} point
 * @returns {Array<{method: string, params: object}>}
 */
function clickCommands(point) {
  const button = point.button || 'left';
  const clickCount = point.clickCount || 1;
  const base = { x: Math.round(point.x), y: Math.round(point.y), button, clickCount, buttons: 1 };
  return [
    { method: 'Input.dispatchMouseEvent', params: { type: 'mouseMoved', x: base.x, y: base.y, button: 'none', buttons: 0 } },
    { method: 'Input.dispatchMouseEvent', params: { ...base, type: 'mousePressed' } },
    { method: 'Input.dispatchMouseEvent', params: { ...base, type: 'mouseReleased', buttons: 0 } },
  ];
}

/**
 * Type text one character at a time (trusted key + char events).
 *
 * @param {string} text
 * @returns {Array<{method: string, params: object}>}
 */
function typeCommands(text) {
  const commands = [];
  for (const char of String(text)) {
    const desc = keyDescriptor(char);
    commands.push({
      method: 'Input.dispatchKeyEvent',
      params: {
        type: 'keyDown',
        key: desc.key,
        code: desc.code,
        windowsVirtualKeyCode: desc.keyCode,
        nativeVirtualKeyCode: desc.keyCode,
        text: desc.text || char,
      },
    });
    commands.push({
      method: 'Input.dispatchKeyEvent',
      params: {
        type: 'keyUp',
        key: desc.key,
        code: desc.code,
        windowsVirtualKeyCode: desc.keyCode,
        nativeVirtualKeyCode: desc.keyCode,
      },
    });
  }
  return commands;
}

/**
 * Build the CDP parameter set for a named key press.
 *
 * @param {string} key
 * @returns {Array<{method: string, params: object}>}
 */
function keyCommands(key) {
  const desc = keyDescriptor(key);
  const common = {
    key: desc.key,
    code: desc.code,
    windowsVirtualKeyCode: desc.keyCode,
    nativeVirtualKeyCode: desc.keyCode,
  };
  const commands = [{ method: 'Input.dispatchKeyEvent', params: { ...common, type: desc.text ? 'keyDown' : 'rawKeyDown' } }];
  if (desc.text) {
    commands.push({ method: 'Input.dispatchKeyEvent', params: { ...common, type: 'char', text: desc.text } });
  }
  commands.push({ method: 'Input.dispatchKeyEvent', params: { ...common, type: 'keyUp' } });
  return commands;
}

/**
 * Does this error mean "the session we thought we had is gone"?
 *
 * @param {string} message
 * @returns {boolean}
 */
function isDetachedError(message) {
  return /not attached|Detached|Target closed|No tab with/i.test(String(message || ''));
}

module.exports = {
  PROTOCOL_VERSION,
  isAttachableUrl,
  classifyDebuggerError,
  keyDescriptor,
  clickCommands,
  typeCommands,
  keyCommands,
  isDetachedError,
};

if (typeof self !== 'undefined') self.TimepassCdp = module.exports;
