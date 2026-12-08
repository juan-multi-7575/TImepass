/**
 * Wire types for universal site control (`page_*` actions).
 *
 * These are additive to the Gemini action set: every `page_*` action travels
 * over the same WebSocket bridge with the same `{id, action, payload}` /
 * `{id, success, response}` envelope, so `ExtensionDriver.executeAction` keeps
 * working unchanged.
 *
 * Design notes (see docs/adr/0004-universal-browser-agent.md):
 * - Errors are typed, never free-form, so an agent can branch on them.
 * - Budgets are enforced page-side as well as driver-side; a breach reports
 *   `truncated` and still completes instead of timing out.
 * - A reply states which execution tier actually ran (`dom`, `pointer`, `cdp`).
 */

/** Execution tier that actually performed an action. */
export type PageTier = 'dom' | 'pointer' | 'cdp';

/** Cold path = one-shot `scripting.executeScript`; warm = injected page agent. */
export type PageAgentMode = 'cold' | 'warm';

/**
 * Typed failure codes. Callers branch on these instead of parsing messages.
 *
 * - `permission_required`  origin not granted yet; needs a user-gesture grant
 * - `tab_not_attached`     the tab is not in the attached set (control refused)
 * - `stale_ref`            ref came from an older snapshot generation
 * - `unsupported_surface`  chrome://, Web Store, PDF viewer, restricted scheme
 * - `blocked`              bot challenge / interstitial detected
 * - `login_required`       auth wall detected
 * - `debugger_unavailable` chrome.debugger could not attach (DevTools owns it)
 * - `csp_blocked`          page CSP refused a MAIN-world eval
 * - `timeout`              page-side wall clock elapsed with no result
 * - `truncated`            budget hit; the payload is partial but valid
 * - `invalid_payload`      caller error
 * - `not_implemented`      feature flag off or phase not built yet
 */
export type PageErrorCode =
  | 'permission_required'
  | 'tab_not_attached'
  | 'stale_ref'
  | 'unsupported_surface'
  | 'blocked'
  | 'login_required'
  | 'debugger_unavailable'
  | 'csp_blocked'
  | 'timeout'
  | 'truncated'
  | 'invalid_payload'
  | 'not_implemented';

export interface PageError {
  code: PageErrorCode;
  message: string;
  /** Origin the error refers to (for `permission_required`). */
  origin?: string;
  /** Match pattern to request, e.g. `https://example.com/*`. */
  pattern?: string;
  /** Human-readable next step. */
  hint?: string;
}

/** Successful page reply envelope as produced by the extension. */
export interface PageOk<T> {
  ok: true;
  data: T;
  tier?: PageTier;
  mode?: PageAgentMode;
  /** Wall-clock cost of the page-side work. */
  ms?: number;
}

/** Failed page reply envelope as produced by the extension. */
export interface PageFail {
  ok: false;
  error: PageError;
  tier?: PageTier;
  mode?: PageAgentMode;
}

export type PageReply<T> = PageOk<T> | PageFail;

/* ------------------------------------------------------------------------- *
 * Read
 * ------------------------------------------------------------------------- */

export type ReadFormat = 'markdown' | 'text';

export interface PageReadInput {
  tabId?: number;
  /** CSS selector scoping the read; defaults to the page's main content. */
  selector?: string;
  format?: ReadFormat;
  /** Character budget, default 20000, hard-capped at 100000. */
  maxChars?: number;
  /** Continuation offset from a previous truncated read. */
  offset?: number;
  /** Append a `[text](href)` link list after the body. */
  includeLinks?: boolean;
}

export interface PageReadResult {
  url: string;
  title: string;
  markdown: string;
  /** Characters in `markdown`. */
  chars: number;
  /** Total characters available from `offset`. */
  totalChars: number;
  /** Offset to pass to the next call, or null when complete. */
  nextOffset: number | null;
  truncated: boolean;
  format: ReadFormat;
}

/* ------------------------------------------------------------------------- *
 * Snapshot
 * ------------------------------------------------------------------------- */

export interface PageRef {
  /** Opaque handle, `e12`. Valid only in this snapshot's generation. */
  ref: string;
  role: string;
  /** Accessible name (may be empty for unnamed widgets). */
  name: string;
  tag: string;
  /** Role-specific state, e.g. `{ checked: 'true', disabled: 'true' }`. */
  state?: Record<string, string>;
  /** Current value for inputs, textareas and selects. */
  value?: string;
  /** Visible text for non-interactive landmarks (headings, paragraphs). */
  text?: string;
  disabled?: boolean;
  /** True when the element lives in a shadow root (open or closed). */
  shadow?: 'open' | 'closed';
  /** True when the element is inside an iframe. */
  frame?: boolean;
  /** 1-based heading level, for `role === 'heading'`. */
  level?: number;
}

export interface PageSnapshotResult {
  url: string;
  title: string;
  refs: PageRef[];
  /** Nodes visited while building the snapshot. */
  visited: number;
  /** Generation counter; refs from an older generation are stale. */
  generation: number;
  truncated: boolean;
  /** Non-fatal gaps: cross-origin frames, closed shadow roots. */
  gaps?: string[];
}

/* ------------------------------------------------------------------------- *
 * Act
 * ------------------------------------------------------------------------- */

export type PageActionKind =
  | 'click'
  | 'type'
  | 'press'
  | 'scroll'
  | 'hover'
  | 'focus'
  | 'select'
  | 'wait';

/** Input ladder for pointer-ish actions. */
export type ActStrategy = 'auto' | 'dom' | 'pointer' | 'cdp';

export interface PageActInput {
  tabId?: number;
  action: PageActionKind;
  /** Preferred target: a ref from the latest snapshot. */
  ref?: string;
  /** Fallback target: a CSS selector the caller already knows. */
  selector?: string;
  /** Text for `type`, key for `press`, option value/label for `select`. */
  text?: string;
  key?: string;
  /** Scroll delta in CSS pixels (default one viewport). */
  dy?: number;
  /** Wait for this long after the action before reporting `changed`. */
  settleMs?: number;
  strategy?: ActStrategy;
  /** Clicks to perform (default 1). */
  count?: number;
  timeoutMs?: number;
}

export interface PageActResult {
  action: PageActionKind;
  /** Tier that actually ran. */
  tier: PageTier;
  /** True when the event was a trusted CDP input, false for DOM/synthetic. */
  native: boolean;
  url: string;
  /** A DOM mutation or navigation was observed after the action. */
  changed: boolean;
  generation: number;
  /** Set when the action was applied but the caller should re-snapshot. */
  staleAfter?: boolean;
}

/* ------------------------------------------------------------------------- *
 * Navigation & tabs
 * ------------------------------------------------------------------------- */

export type WaitUntil = 'dom' | 'load' | 'network-idle';

export interface PageOpenInput {
  url: string;
  newTab?: boolean;
  /** Add the tab to the `🤖 Timepass Agent` group (default true). */
  group?: boolean;
  waitUntil?: WaitUntil;
  settleMs?: number;
  /** Attach the tab to the agent-controlled set (default true). */
  attach?: boolean;
}

export interface PageOpenResult {
  tabId: number;
  url: string;
  title: string;
  status: string;
  readyMs: number;
  attached: boolean;
}

export type PageNavKind = 'goto' | 'back' | 'forward' | 'reload';

export interface PageNavInput {
  tabId?: number;
  kind?: PageNavKind;
  url?: string;
  waitUntil?: WaitUntil;
}

export interface PageNavResult {
  tabId: number;
  url: string;
  title: string;
  status: string;
}

export type PageTabsScope = 'attached' | 'all' | 'mine';

export interface PageTabInfo {
  id: number;
  url: string;
  title: string;
  status: string;
  active: boolean;
  windowId: number;
  groupId: number;
  groupName: string | null;
  attached: boolean;
  mine: boolean;
  /** Whether the extension currently holds a host grant for this origin. */
  granted: boolean;
}

export interface PageTabsInput {
  scope?: PageTabsScope;
}

export interface PageTabsResult {
  tabs: PageTabInfo[];
}

export interface PageAttachInput {
  tabId?: number;
  /** Attach by opening this URL instead of attaching an existing tab. */
  url?: string;
  /** Follow tabs opened by an attached tab (`target="_blank"`). */
  auto?: boolean;
}

export interface PageAttachResult {
  attached: number[];
}

/* ------------------------------------------------------------------------- *
 * Eval / net / console / capabilities
 * ------------------------------------------------------------------------- */

export type EvalWorld = 'isolated' | 'main';

export interface PageEvalInput {
  tabId?: number;
  expression: string;
  world?: EvalWorld;
  awaitPromise?: boolean;
}

export interface PageEvalResult {
  value: unknown;
  world: EvalWorld;
  /** Set when the page CSP refused a MAIN-world evaluation. */
  cspBlocked?: boolean;
}

export interface PageNetInput {
  tabId?: number;
  limit?: number;
}

export interface PageNetEntry {
  url: string;
  method: string;
  status: number | null;
  type: string;
  ms: number | null;
}

export interface PageNetResult {
  requests: PageNetEntry[];
}

export interface PageConsoleInput {
  tabId?: number;
  limit?: number;
}

export interface PageConsoleEntry {
  level: 'log' | 'info' | 'warn' | 'error' | 'debug';
  text: string;
  at: number;
}

export interface PageConsoleResult {
  messages: PageConsoleEntry[];
}

export interface PageCapabilitiesResult {
  /** Feature flag state; false means `page_*` replies `not_implemented`. */
  universalEnabled: boolean;
  version: string;
  grantedOrigins: string[];
  attachedTabs: number[];
  cdpAvailable: boolean;
  tiers: PageTier[];
  budgets: {
    maxNodes: number;
    maxRefs: number;
    maxChars: number;
    maxMillis: number;
  };
}
