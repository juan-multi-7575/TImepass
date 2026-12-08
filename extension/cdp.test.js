import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('./cdp.js', import.meta.url), 'utf8');
const mod = { exports: {} };
new Function('module', 'exports', 'self', source)(mod, mod.exports, mod.exports);
const { PROTOCOL_VERSION, isAttachableUrl, classifyDebuggerError, keyDescriptor, clickCommands, typeCommands, keyCommands, isDetachedError } = mod.exports;

describe('isAttachableUrl', () => {
  it.each([
    'chrome://settings',
    'chrome-extension://abc/panel.html',
    'devtools://devtools/bundled/inspector.html',
    'view-source:https://example.com',
    'about:blank',
    'https://chromewebstore.google.com/detail/x',
  ])('refuses %s', (url) => expect(isAttachableUrl(url)).toBe(false));

  it('accepts ordinary pages', () => {
    expect(isAttachableUrl('https://example.com/a')).toBe(true);
    expect(isAttachableUrl('http://localhost:3000/')).toBe(true);
  });

  it('refuses a missing url', () => {
    expect(isAttachableUrl('')).toBe(false);
  });
});

describe('classifyDebuggerError', () => {
  it('maps a busy tab to debugger_unavailable with a DevTools hint', () => {
    expect(classifyDebuggerError('Another debugger is already attached to the tab with id: 12')).toMatchObject({
      code: 'debugger_unavailable',
      hint: expect.stringContaining('DevTools'),
    });
  });

  it('maps a lost session to debugger_unavailable', () => {
    expect(classifyDebuggerError('Debugger is not attached to the tab with id: 9')).toMatchObject({ code: 'debugger_unavailable' });
  });

  it('maps an access refusal to permission_required', () => {
    expect(classifyDebuggerError('Cannot access contents of the page')).toMatchObject({ code: 'permission_required' });
  });

  it('maps a closed tab to tab_not_attached', () => {
    expect(classifyDebuggerError('No tab with given id: 4')).toMatchObject({ code: 'tab_not_attached' });
  });

  it('falls back to unsupported_surface for anything else', () => {
    expect(classifyDebuggerError('weird failure').code).toBe('unsupported_surface');
  });
});

describe('keyDescriptor', () => {
  it('describes named keys', () => {
    expect(keyDescriptor('Enter')).toMatchObject({ code: 'Enter', keyCode: 13, text: '\r' });
    expect(keyDescriptor('Tab')).toMatchObject({ code: 'Tab', keyCode: 9 });
    expect(keyDescriptor('Escape')).toMatchObject({ keyCode: 27 });
    expect(keyDescriptor(' ')).toMatchObject({ code: 'Space', keyCode: 32 });
  });

  it('describes single characters', () => {
    expect(keyDescriptor('a')).toMatchObject({ code: 'KeyA', keyCode: 65, text: 'a' });
    expect(keyDescriptor('7')).toMatchObject({ keyCode: 55, text: '7' });
  });
});

describe('command builders', () => {
  it('emits move + press + release for a click, at integer coordinates', () => {
    const commands = clickCommands({ x: 10.6, y: 20.2 });
    expect(commands.map((c) => c.params.type)).toEqual(['mouseMoved', 'mousePressed', 'mouseReleased']);
    expect(commands[1].params).toMatchObject({ x: 11, y: 20, button: 'left', clickCount: 1 });
  });

  it('supports right and middle buttons', () => {
    expect(clickCommands({ x: 0, y: 0, button: 'right' })[1].params.button).toBe('right');
    expect(clickCommands({ x: 0, y: 0, button: 'middle' })[1].params.button).toBe('middle');
  });

  it('types one keyDown/keyUp pair per character with the text field set', () => {
    const commands = typeCommands('hi');
    expect(commands).toHaveLength(4);
    expect(commands[0].params).toMatchObject({ type: 'keyDown', key: 'h', text: 'h', windowsVirtualKeyCode: 72 });
    expect(commands[1].params.type).toBe('keyUp');
  });

  it('emits a char event for Enter so pages see input, not just keydown', () => {
    const commands = keyCommands('Enter');
    expect(commands.map((c) => c.params.type)).toEqual(['keyDown', 'char', 'keyUp']);
    expect(commands[1].params.text).toBe('\r');
  });

  it('uses rawKeyDown for keys with no text', () => {
    expect(keyCommands('Tab')[0].params.type).toBe('rawKeyDown');
  });
});

describe('isDetachedError', () => {
  it('recognises the ways a session disappears', () => {
    expect(isDetachedError('Debugger is not attached to the tab with id: 3')).toBe(true);
    expect(isDetachedError('No tab with given id: 3')).toBe(true);
    expect(isDetachedError('everything is fine')).toBe(false);
  });

  it('exposes the protocol version chrome.debugger expects', () => {
    expect(PROTOCOL_VERSION).toBe('1.3');
  });
});
