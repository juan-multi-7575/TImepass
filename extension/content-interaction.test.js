import { describe, it, expect, afterEach, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';

const sources = ['answer-root.js', 'rich-response.js', 'content.js'].map(name => readFileSync(new URL(`./${name}`, import.meta.url), 'utf8'));
let dom;
afterEach(() => { dom?.window.close(); vi.useRealTimers(); });

function setup() {
  dom = new JSDOM('<!doctype html><body><rich-textarea><div class="ql-editor" contenteditable="true"></div></rich-textarea><button class="send-button">Send</button><response-container>Old answer</response-container></body>', { url: 'https://gemini.google.com/app/old', runScripts: 'outside-only' });
  const w = dom.window;
  w.Date = Date;
  Object.defineProperty(w.HTMLElement.prototype, 'getClientRects', { value: () => [{}] });
  let listener;
  w.chrome = { runtime: { sendMessage: vi.fn(), onMessage: { addListener: fn => { listener = fn; } } } };
  w.console.log = vi.fn(); w.console.warn = vi.fn(); w.console.error = vi.fn(); w.console.info = vi.fn();
  sources.forEach(source => w.eval(source));
  return {
    w,
    call(action, payload = {}) { return new Promise(resolve => listener({ action, payload }, {}, resolve)); }
  };
}

describe('live Gemini content interaction', () => {
  it('observes the already present answer without waiting for a new turn', async () => {
    vi.useFakeTimers();
    const { call } = setup();
    const result = call('observe_response', { timeoutMs: 10000, settleMs: 1 });
    await vi.advanceTimersByTimeAsync(5000);
    expect(await result).toMatchObject({ success: true, text: 'Old answer', partial: false });
  });

  it('captures a response created synchronously by the send click', async () => {
    vi.useFakeTimers();
    const { call, w } = setup();
    w.document.querySelector('.send-button').addEventListener('click', () => {
      const response = w.document.createElement('response-container');
      response.textContent = 'Fresh answer';
      w.document.body.appendChild(response);
    });
    const pending = call('inject_and_send', { prompt: 'Hi 🌏\nthere', timeoutMs: 10000, settleMs: 1 });
    await vi.advanceTimersByTimeAsync(5000);
    expect(await pending).toMatchObject({ success: true, text: 'Fresh answer', partial: false });
    expect(w.document.querySelector('.ql-editor').textContent).toBe('Hi 🌏\nthere');
  });

  it('uses a single verified native insertion when the editor supports it', async () => {
    vi.useFakeTimers();
    const { call, w } = setup();
    w.document.execCommand = vi.fn((_command, _ui, text) => {
      w.document.querySelector('.ql-editor').textContent = text;
      return true;
    });
    const result = await call('type_prompt', { text: 'x'.repeat(1000) });
    expect(result.success).toBe(true);
    expect(w.document.execCommand).toHaveBeenCalledTimes(1);
    expect(w.document.querySelector('.ql-editor').textContent).toHaveLength(1000);
  });

  it('does not retry a native insertion that changed the editor incorrectly', async () => {
    const { call, w } = setup();
    w.document.execCommand = () => { w.document.querySelector('.ql-editor').textContent = 'wrong'; return true; };
    const result = await call('type_prompt', { text: 'Hello' });
    expect(result).toMatchObject({ success: false, error: expect.stringMatching(/did not match/) });
  });

  it('checks a replacement editor prefix before resuming fallback insertion', async () => {
    vi.useFakeTimers();
    const { call, w } = setup();
    const old = w.document.querySelector('.ql-editor');
    old.addEventListener('input', () => {
      const replacement = w.document.createElement('div');
      replacement.className = 'ql-editor';
      replacement.textContent = 'unrelated draft';
      old.replaceWith(replacement);
    }, { once: true });
    const pending = call('type_prompt', { text: 'a'.repeat(30) });
    await vi.advanceTimersByTimeAsync(200);
    expect(await pending).toMatchObject({ success: false, error: expect.stringMatching(/unexpected text/) });
    expect(w.document.querySelector('.ql-editor').textContent).toBe('unrelated draft');
  });

  it('does not split a surrogate pair across fallback input events', async () => {
    vi.useFakeTimers();
    const { call, w } = setup();
    const chunks = [];
    w.document.querySelector('.ql-editor').addEventListener('input', event => { if (event.data) chunks.push(event.data); });
    const text = 'x'.repeat(14) + '🌏' + 'end';
    const pending = call('type_prompt', { text });
    await vi.advanceTimersByTimeAsync(300);
    expect(await pending).toMatchObject({ success: true });
    expect(chunks[0]).toBe('x'.repeat(14) + '🌏');
    expect(chunks.join('')).toBe(text);
  });

  it('does not return the old answer when no new response arrives', async () => {
    vi.useFakeTimers();
    const { call } = setup();
    const pending = call('inject_and_send', { prompt: 'Hello', timeoutMs: 1000, settleMs: 1 });
    await vi.advanceTimersByTimeAsync(3000);
    expect(await pending).toMatchObject({ success: false, error: expect.stringMatching(/Timeout/) });
  });

  it('refuses to clobber an existing draft and fails when send is unavailable', async () => {
    vi.useFakeTimers();
    const { call, w } = setup();
    const editor = w.document.querySelector('.ql-editor');
    editor.textContent = 'my draft';
    expect(await call('inject_and_send', { prompt: 'Hello' })).toMatchObject({ success: false, error: expect.stringMatching(/draft/) });
    expect(editor.textContent).toBe('my draft');
    editor.textContent = '';
    w.document.querySelector('.send-button').remove();
    const pending = call('inject_and_send', { prompt: 'Hello' });
    await vi.advanceTimersByTimeAsync(100);
    expect(await pending).toMatchObject({ success: false, error: expect.stringMatching(/Send button/) });
  });

  it('captures only the latest response and reports on-demand status', async () => {
    const { call, w } = setup();
    const response = w.document.createElement('response-container');
    response.innerHTML = '<p>New <strong>answer</strong></p>';
    w.document.body.appendChild(response);
    const result = await call('capture_response');
    expect(result.success).toBe(true);
    expect(result.result.markdown).toContain('**answer**');
    expect(result.result.markdown).not.toContain('Old answer');
    expect(result.result.warnings.join(' ')).toContain('unverified');
  });
});
