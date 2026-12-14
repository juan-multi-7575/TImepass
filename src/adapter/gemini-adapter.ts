import fs from 'fs';
import path from 'path';

import { BrowserDriver } from '../driver/driver.interface.js';
import { ExtensionDriver } from '../driver/extension-driver.js';
import { CdpDriver } from '../driver/cdp-driver.js';
import { ComponentRegistry } from '../components/registry.js';
import { BrowserClient } from '../browser/client.js';
import { GeminiOptions, GeminiResponse, GeminiRichResponse, StreamChunk } from './types.js';

/** Reply shape of the inject_and_send / recover_last_response actions. */
interface SendReply {
  success: boolean;
  turnComplete?: boolean;
  recovered?: boolean;
  text?: string;
  chatId?: string;
  partial?: boolean;
  error?: string;
}

const DEFAULT_CHAT_ID = 'https://gemini.google.com/app';

export class GeminiAdapter {
  private driver: BrowserDriver;
  private registry: ComponentRegistry;
  private defaultOptions: GeminiOptions;
  private browserClient: BrowserClient | null = null;

  constructor(options: GeminiOptions = {}) {
    this.defaultOptions = {
      driver: 'extension',
      model: 'flash',
      timeoutMs: 60000,
      maxRetries: 2,
      ...options
    };

    if (this.defaultOptions.driver === 'cdp') {
      this.driver = new CdpDriver();
    } else {
      this.driver = new ExtensionDriver();
    }

    this.registry = new ComponentRegistry();
  }

  /**
   * Register a custom component handler. Extension point kept for API
   * compatibility; the live ask path is driven by the content script.
   */
  public registerComponent(handler: any): void {
    this.registry.register(handler);
  }

  async connect(): Promise<void> {
    await this.driver.connect();
  }

  /**
   * Typed universal-site-control client over the same bridge.
   *
   * Exposed as a method rather than a public field so the driver stays an
   * implementation detail: callers get `page_*` semantics, not `executeAction`.
   */
  browser(): BrowserClient {
    if (!this.browserClient) this.browserClient = new BrowserClient(this.driver);
    return this.browserClient;
  }

  /**
   * Send a prompt and wait for the finished answer.
   *
   * Settles from whichever arrives first — the action reply or the
   * `turn_complete` event — and propagates the `partial` flag so a timed-out
   * answer is never mistaken for a complete one.
   */
  async ask(prompt: string, options?: GeminiOptions): Promise<GeminiResponse> {
    return this.stream(prompt, options);
  }

  /**
   * Like ask(), but additionally forwards each `stream_delta` to
   * `options.onChunk` as it arrives. Listeners are registered before the
   * action is dispatched so deltas emitted during startup are not lost, and
   * are removed as soon as the turn settles.
   */
  async stream(prompt: string, options?: GeminiOptions): Promise<GeminiResponse> {
    const opts = { ...this.defaultOptions, ...options };

    const payload: Record<string, unknown> = { prompt, model: opts.model, timeoutMs: opts.timeoutMs };
    if (opts.newChat) {
      payload.url = DEFAULT_CHAT_ID;
    }

    let settled = false;
    let accumulated = '';
    let resolveDone!: (response: GeminiResponse) => void;
    let rejectDone!: (error: Error) => void;
    const done = new Promise<GeminiResponse>((resolve, reject) => {
      resolveDone = resolve;
      rejectDone = reject;
    });

    const canEvents = typeof (this.driver as any).onEvent === 'function';
    const canUnsubscribe = typeof (this.driver as any).offEvent === 'function';

    const cleanup = () => {
      if (!canEvents || !canUnsubscribe) return;
      (this.driver as any).offEvent('stream_delta', onDelta);
      (this.driver as any).offEvent('turn_complete', onComplete);
    };

    const finish = (response: GeminiResponse) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolveDone(response);
    };

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectDone(error);
    };

    const onDelta = (data: any) => {
      if (settled) return;
      const delta = typeof data?.delta === 'string' ? data.delta : '';
      accumulated += delta;
      if (opts.onChunk) {
        opts.onChunk({ delta, accumulatedText: accumulated } satisfies StreamChunk);
      }
    };

    const onComplete = (data: any) => {
      if (settled) return;
      finish({
        chatId: data?.chatId || DEFAULT_CHAT_ID,
        text: data?.text || accumulated,
        images: [],
        partial: data?.partial === true,
      });
    };

    // Subscribe BEFORE dispatching: FakeDriver-style relays emit deltas and
    // turn_complete synchronously while the action is still in flight.
    if (canEvents) {
      (this.driver as any).onEvent('stream_delta', onDelta);
      (this.driver as any).onEvent('turn_complete', onComplete);
    }

    // The action reply and the event stream race; first settle wins and the
    // loser is inert (guarded by `settled` plus the listener cleanup).
    this.driver.executeAction<SendReply>({
      action: 'inject_and_send',
      payload,
      timeoutMs: opts.timeoutMs,
    }).then(
      (res) => {
        if (settled) return;
        const reply = res.data;
        if (res.success && reply && reply.success && (reply.turnComplete || reply.recovered)) {
          finish({
            chatId: reply.chatId || DEFAULT_CHAT_ID,
            text: reply.text || accumulated,
            images: [],
            partial: reply.partial === true,
          });
        } else {
          fail(new Error(res.error || (reply && reply.error) || 'Failed to get Gemini response.'));
        }
      },
      (err) => fail(err instanceof Error ? err : new Error(String(err))),
    );

    return done;
  }

  /**
   * Observe the current response until it stabilises, without typing.
   * Powers the MCP `browser_observe` tool.
   */
  async observe(options?: { timeoutMs?: number; settleMs?: number }): Promise<{ text: string; partial: boolean; chatId: string }> {
    const res = await this.driver.executeAction<{ success: boolean; text?: string; partial?: boolean; chatId?: string; error?: string }>({
      action: 'observe_response',
      timeoutMs: options?.timeoutMs ?? this.defaultOptions.timeoutMs,
      payload: {
        timeoutMs: options?.timeoutMs ?? this.defaultOptions.timeoutMs,
        settleMs: options?.settleMs,
      },
    });

    if (res.success && res.data && res.data.success) {
      return {
        text: res.data.text || '',
        partial: res.data.partial === true,
        chatId: res.data.chatId || DEFAULT_CHAT_ID,
      };
    }
    throw new Error(res.error || (res.data ? res.data.error : null) || 'Failed to observe response.');
  }

  /** Navigate the Gemini tab to `url`, creating it if needed. */
  async navigate(url: string): Promise<{ tabId: number; url?: string }> {
    const res = await this.driver.executeAction<{ tabId: number; url?: string }>({
      action: 'tab_navigate',
      payload: { url },
    });
    if (res.success && res.data && res.data.tabId) return res.data;
    throw new Error(res.error || 'Failed to navigate tab.');
  }

  async listHistory(): Promise<{ title: string; url: string }[]> {
    const res = await this.driver.executeAction<{ success: boolean; history?: { title: string; url: string }[]; error?: string }>({
      action: 'read_history'
    });

    if (res.success && res.data && res.data.success) {
      return res.data.history || [];
    }
    const errMsg = res.error || (res.data ? res.data.error : null) || 'Failed to read history from Gemini sidebar.';
    throw new Error(errMsg);
  }

  async selectHistory(target: { title?: string; url?: string }): Promise<{ success: boolean; url?: string }> {
    const res = await this.driver.executeAction<{ success: boolean; url?: string; error?: string }>({
      action: 'select_history',
      payload: target as any
    });

    if (res.success && res.data && res.data.success) {
      return { success: true, url: res.data.url };
    }
    const errMsg = res.error || (res.data ? res.data.error : null) || 'Failed to select conversation from Gemini sidebar.';
    throw new Error(errMsg);
  }

  async captureScreenshot(): Promise<string> {
    const res = await this.driver.executeAction<{ dataUrl: string }>({
      action: 'capture_screenshot'
    });

    if (res.success && res.data) {
      return res.data.dataUrl;
    }
    throw new Error(res.error || 'Failed to capture screenshot from active tab.');
  }

  async dumpDom(selector?: string, maxDepth?: number): Promise<any> {
    const res = await this.driver.executeAction<any>({
      action: 'dom_dump',
      payload: { selector, maxDepth }
    });

    if (res.success && res.data) {
      // The content script wraps the outline in `{ success, result }`; older
      // builds replied with the outline itself. Unwrap when present, otherwise
      // pass the payload through instead of returning undefined.
      const data = res.data;
      if (data && typeof data === 'object' && 'result' in data) {
        return data.result;
      }
      return data;
    }
    throw new Error(res.error || 'Failed to dump DOM subtree.');
  }

  /** Capture the latest Gemini response without sending another prompt. */
  async captureResponse(): Promise<GeminiRichResponse> {
    const res = await this.driver.executeAction<{ success: boolean; result?: GeminiRichResponse; error?: string }>({
      action: 'capture_response',
    });
    if (res.success && res.data?.success && res.data.result) return res.data.result;
    throw new Error(res.error || res.data?.error || 'Failed to capture Gemini response.');
  }

  /** Print a sanitized capture in an isolated temporary Chrome tab. */
  async captureResponsePdf(): Promise<{ pdf: Buffer; warnings: string[] }> {
    const res = await this.driver.executeAction<{ data?: string; warnings?: string[] }>({ action: 'capture_response_pdf', timeoutMs: 30000 });
    if (res.success && res.data?.data) return { pdf: Buffer.from(res.data.data, 'base64'), warnings: res.data.warnings || [] };
    throw new Error(res.error || 'Failed to print Gemini response as PDF.');
  }

  async getCookies(domain: string): Promise<any[]> {
    const res = await this.driver.executeAction<{ cookies: any[] }>({
      action: 'cookies:get',
      payload: { domain } as any
    });

    if (res.success && res.data) {
      return res.data.cookies;
    }
    throw new Error(res.error || `Failed to read cookies for domain ${domain}.`);
  }

  async restoreCookies(domain: string, cookies: any[]): Promise<void> {
    const res = await this.driver.executeAction<{ ok: boolean }>({
      action: 'cookies:restore',
      payload: { domain, cookies } as any
    });

    if (res.success && res.data && res.data.ok) {
      return;
    }
    throw new Error(res.error || `Failed to restore cookies for domain ${domain}.`);
  }

  async uploadFile(file: { filePath: string }): Promise<void> {
    const res = await this.driver.executeAction<{ success: boolean; error?: string }>({
      action: 'file_upload',
      payload: file as any
    });

    if (res.success && res.data && res.data.success) {
      return;
    }
    throw new Error(res.error || (res.data ? res.data.error : null) || 'Failed to upload file to Gemini.');
  }

  async uploadFiles(files: string[], options?: GeminiOptions): Promise<void> {
    if (!files || files.length === 0) {
      throw new Error('uploadFiles requires a non-empty list of file paths.');
    }
    const opts = { ...this.defaultOptions, ...options };
    const payload: any = { filePaths: files, timeoutMs: opts.timeoutMs };
    if (opts.newChat) {
      payload.url = DEFAULT_CHAT_ID;
    }
    const res = await this.driver.executeAction<{ success: boolean; error?: string }>({
      action: 'file_upload',
      payload
    });

    if (res.success && res.data && res.data.success) {
      return;
    }
    throw new Error(res.error || (res.data ? res.data.error : null) || 'Failed to upload files to Gemini.');
  }

  async askWithFiles(query: string, files: string[], options?: GeminiOptions): Promise<GeminiResponse> {
    if (!files || files.length === 0) {
      throw new Error('askWithFiles requires at least one file path.');
    }
    if (!query || !query.trim()) {
      throw new Error('askWithFiles requires a non-empty query string.');
    }

    const opts = { ...this.defaultOptions, ...options };

    // Upload sequentially; each upload reply is the verification (the
    // extension errors loudly when no file input can be found), so there is
    // no separate post-hoc check that could only ever pass.
    for (const filePath of files) {
      const absolutePath = path.resolve(filePath);
      if (!fs.existsSync(absolutePath)) {
        throw new Error(`File not found: ${absolutePath}`);
      }

      const uploadPayload: any = { filePaths: [absolutePath], timeoutMs: opts.timeoutMs };
      if (opts.newChat) {
        uploadPayload.url = DEFAULT_CHAT_ID;
      }

      const uploadRes = await this.driver.executeAction<{ success: boolean; error?: string }>({
        action: 'file_upload',
        payload: uploadPayload
      });

      if (!uploadRes.success || !uploadRes.data?.success) {
        throw new Error(uploadRes.error || (uploadRes.data?.error) || `Failed to upload file: ${absolutePath}`);
      }
    }

    return this.ask(query, options);
  }

  async listTabs(): Promise<any[]> {
    const res = await this.driver.executeAction<any>({ action: 'tab_list' });
    if (res.success && res.data && res.data.tabs) return res.data.tabs;
    throw new Error(res.error || 'Failed to list tabs.');
  }

  async createTab(url: string): Promise<any> {
    const res = await this.driver.executeAction<any>({ action: 'tab_create', payload: { url } });
    if (res.success && res.data && res.data.tabId) return res.data;
    throw new Error(res.error || 'Failed to create tab.');
  }

  async closeTab(tabId: number): Promise<void> {
    const res = await this.driver.executeAction<any>({ action: 'tab_close', payload: { tabId } });
    if (!res.success) throw new Error(res.error || 'Failed to close tab.');
  }

  async switchTab(tabId: number): Promise<void> {
    const res = await this.driver.executeAction<any>({ action: 'tab_switch', payload: { tabId } });
    if (!res.success) throw new Error(res.error || 'Failed to switch tab.');
  }

  async listGroups(): Promise<any[]> {
    const res = await this.driver.executeAction<any>({ action: 'tab_group_list' });
    if (res.success && res.data && res.data.groups) return res.data.groups;
    throw new Error(res.error || 'Failed to list groups.');
  }

  async clickButton(selector: string): Promise<any> {
    const res = await this.driver.executeAction<any>({
      action: 'click_button',
      payload: { selector }
    });
    if (res.success && res.data) return res.data;
    throw new Error(res.error || 'Failed to click button.');
  }

  async getPageInfo(): Promise<any> {
    const res = await this.driver.executeAction<any>({ action: 'get_page_info' });
    if (res.success && res.data) return res.data;
    throw new Error(res.error || 'Failed to get page info.');
  }

  async close(): Promise<void> {
    await this.driver.close();
  }
}
