import type { BrowserDriver } from '../driver/driver.interface.js';
import type {
  PageActInput,
  PageActResult,
  PageAttachInput,
  PageAttachResult,
  PageCapabilitiesResult,
  PageConsoleInput,
  PageConsoleResult,
  PageError,
  PageErrorCode,
  PageEvalInput,
  PageEvalResult,
  PageFail,
  PageNavInput,
  PageNavResult,
  PageNetInput,
  PageNetResult,
  PageOpenInput,
  PageOpenResult,
  PageReadInput,
  PageReadResult,
  PageReply,
  PageSnapshotResult,
  PageTabsInput,
  PageTabsResult,
} from './types.js';

/** Action names owned by the universal browser client. */
export type PageActionName =
  | 'page_read'
  | 'page_snapshot'
  | 'page_act'
  | 'page_open'
  | 'page_nav'
  | 'page_tabs'
  | 'page_attach'
  | 'page_detach'
  | 'page_eval'
  | 'page_net'
  | 'page_console'
  | 'page_capabilities';

/**
 * Raised for every non-ok `page_*` reply, carrying the typed code so callers
 * can branch (`err.code === 'permission_required'`) instead of matching text.
 */
export class PageActionError extends Error {
  readonly code: PageErrorCode;
  readonly origin?: string;
  readonly pattern?: string;
  readonly hint?: string;

  constructor(action: string, error: PageError) {
    super(`[${action}] ${error.code}: ${error.message}${error.hint ? ` — ${error.hint}` : ''}`);
    this.name = 'PageActionError';
    this.code = error.code;
    this.origin = error.origin;
    this.pattern = error.pattern;
    this.hint = error.hint;
  }
}

/**
 * Legacy Gemini-era replies occasionally answer `{success: true, response: ...}`
 * without the typed envelope. `null` means "not a page_* reply shape".
 */
function asReply<T>(data: unknown): PageReply<T> | null {
  if (!data || typeof data !== 'object') return null;
  const candidate = data as Record<string, unknown>;
  if (typeof candidate.ok === 'boolean') return candidate as unknown as PageReply<T>;
  return null;
}

/**
 * Typed facade over `BrowserDriver.executeAction` for universal site control.
 *
 * It is deliberately thin: no retries, no tab bookkeeping, no Gemini coupling.
 * Everything that needs browser state is a `page_*` action handled by the
 * extension, so the same client works over the WS bridge and the dsh plugin.
 */
export class BrowserClient {
  private readonly driver: BrowserDriver;

  constructor(driver: BrowserDriver) {
    this.driver = driver;
  }

  /** Raw escape hatch: dispatch any `page_*` action. */
  async call<T>(action: PageActionName, payload: Record<string, unknown> = {}, timeoutMs?: number): Promise<T> {
    const res = await this.driver.executeAction<unknown>({ action, payload, timeoutMs });
    if (!res.success) {
      // Transport/protocol failure (no extension, WS drop, driver timeout).
      throw new PageActionError(action, {
        code: 'timeout',
        message: res.error || 'The extension did not answer.',
        hint: 'Check that the Timepass extension is loaded and connected.',
      });
    }
    const reply = asReply<T>(res.data);
    if (reply && reply.ok === false) {
      throw new PageActionError(action, (reply as PageFail).error);
    }
    if (!reply) {
      // Pre-typed builds answered with the bare payload; accept it so the
      // client keeps working during the U0→U2 rollout.
      return res.data as T;
    }
    return (reply as { ok: true; data: T }).data;
  }

  /* ---- read / snapshot ---- */

  read(input: PageReadInput = {}): Promise<PageReadResult> {
    return this.call<PageReadResult>('page_read', { ...input }, 30000);
  }

  snapshot(input: { tabId?: number; selector?: string; maxRefs?: number; maxNodes?: number } = {}): Promise<PageSnapshotResult> {
    return this.call<PageSnapshotResult>('page_snapshot', { ...input }, 30000);
  }

  /* ---- act ---- */

  act(input: PageActInput): Promise<PageActResult> {
    return this.call<PageActResult>('page_act', { ...input }, input.timeoutMs);
  }

  click(target: { ref?: string; selector?: string; tabId?: number; strategy?: PageActInput['strategy'] }): Promise<PageActResult> {
    return this.act({ action: 'click', ...target });
  }

  type(target: { text: string; ref?: string; selector?: string; tabId?: number; strategy?: PageActInput['strategy'] }): Promise<PageActResult> {
    return this.act({ action: 'type', ...target });
  }

  press(target: { key: string; ref?: string; selector?: string; tabId?: number }): Promise<PageActResult> {
    return this.act({ action: 'press', ...target });
  }

  scroll(target: { dy?: number; ref?: string; selector?: string; tabId?: number } = {}): Promise<PageActResult> {
    return this.act({ action: 'scroll', ...target });
  }

  select(target: { option: string; ref?: string; selector?: string; tabId?: number }): Promise<PageActResult> {
    return this.act({ action: 'select', text: target.option, ref: target.ref, selector: target.selector, tabId: target.tabId });
  }

  hover(target: { ref?: string; selector?: string; tabId?: number }): Promise<PageActResult> {
    return this.act({ action: 'hover', ...target });
  }

  wait(target: { selector?: string; text?: string; tabId?: number; timeoutMs?: number }): Promise<PageActResult> {
    // `wait` reuses the act pipeline: page-side polling with a page-side budget.
    return this.act({ action: 'wait', ...target });
  }

  /* ---- navigation & tabs ---- */

  open(input: PageOpenInput): Promise<PageOpenResult> {
    return this.call<PageOpenResult>('page_open', { ...input }, 60000);
  }

  nav(input: PageNavInput): Promise<PageNavResult> {
    return this.call<PageNavResult>('page_nav', { ...input }, 60000);
  }

  tabs(input: PageTabsInput = {}): Promise<PageTabsResult> {
    return this.call<PageTabsResult>('page_tabs', { ...input });
  }

  attach(input: PageAttachInput = {}): Promise<PageAttachResult> {
    return this.call<PageAttachResult>('page_attach', { ...input }, 60000);
  }

  detach(tabId?: number): Promise<PageAttachResult> {
    return this.call<PageAttachResult>('page_detach', { tabId });
  }

  /* ---- eval / net / console / capabilities ---- */

  eval(input: PageEvalInput): Promise<PageEvalResult> {
    return this.call<PageEvalResult>('page_eval', { ...input }, 30000);
  }

  net(input: PageNetInput = {}): Promise<PageNetResult> {
    return this.call<PageNetResult>('page_net', { ...input });
  }

  console(input: PageConsoleInput = {}): Promise<PageConsoleResult> {
    return this.call<PageConsoleResult>('page_console', { ...input });
  }

  capabilities(): Promise<PageCapabilitiesResult> {
    return this.call<PageCapabilitiesResult>('page_capabilities', {});
  }
}
