// Timepass Universal Agent - attached-tab registry
//
// "The agent may only act on tabs the user attached, plus tabs the agent
// opened itself." That single rule is what makes driving a real, logged-in
// browser profile acceptable, and it is enforced here rather than in the page
// agent so a bug in injected code cannot widen the blast radius.
//
// The set survives MV3 service-worker termination by living in
// chrome.storage.session (cleared when Chrome exits, never synced).

'use strict';

/** Storage key holding `{attached: number[], mine: number[], auto: boolean}`. */
const STORAGE_KEY = 'agentTabs';

/** @typedef {{attached: number[], mine: number[], auto: boolean}} TabState */

/** @returns {TabState} */
function emptyState() {
  return { attached: [], mine: [], auto: false };
}

/**
 * Normalise whatever came out of storage into a usable state.
 * Never throws: a corrupt record must not brick the agent.
 *
 * @param {unknown} raw
 * @returns {TabState}
 */
function normalizeState(raw) {
  if (!raw || typeof raw !== 'object') return emptyState();
  const source = /** @type {Record<string, unknown>} */ (raw);
  const attached = Array.isArray(source.attached) ? source.attached.filter(isTabId) : [];
  const mine = Array.isArray(source.mine) ? source.mine.filter(isTabId) : [];
  return { attached: unique(attached), mine: unique(mine), auto: source.auto === true };
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isTabId(value) {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

/**
 * @param {number[]} values
 * @returns {number[]}
 */
function unique(values) {
  return [...new Set(values)];
}

/**
 * Attach tabs (and optionally mark them as agent-opened).
 *
 * @param {TabState} state
 * @param {number[]} tabIds
 * @param {{mine?: boolean}} [options]
 * @returns {TabState}
 */
function attach(state, tabIds, options = {}) {
  const ids = (tabIds || []).filter(isTabId);
  if (ids.length === 0) return state;
  const next = {
    attached: unique([...state.attached, ...ids]),
    mine: options.mine ? unique([...state.mine, ...ids]) : state.mine,
    auto: state.auto,
  };
  return next;
}

/**
 * Detach one tab (or all when `tabId` is omitted).
 *
 * A tab that is no longer attached is also no longer "mine": ownership only
 * matters for auto-attach and for cleanup, so it must not outlive attachment.
 *
 * @param {TabState} state
 * @param {number|undefined} tabId
 * @returns {TabState}
 */
function detach(state, tabId) {
  if (tabId === undefined) return { ...emptyState(), auto: state.auto };
  return {
    attached: state.attached.filter((id) => id !== tabId),
    mine: state.mine.filter((id) => id !== tabId),
    auto: state.auto,
  };
}

/**
 * Forget tabs Chrome has closed.
 *
 * @param {TabState} state
 * @param {Iterable<number>} openTabIds
 * @returns {TabState}
 */
function prune(state, openTabIds) {
  const open = new Set(openTabIds);
  return {
    attached: state.attached.filter((id) => open.has(id)),
    mine: state.mine.filter((id) => open.has(id)),
    auto: state.auto,
  };
}

/**
 * May the agent act on this tab?
 *
 * Tabs the agent opened are attached by construction, so `mine` is only
 * consulted for tabs that were attached by a person and later re-opened by
 * auto-attach; both paths end up in `attached`, so this stays a one-line check.
 *
 * @param {TabState} state
 * @param {number|undefined} tabId
 * @returns {boolean}
 */
function canAct(state, tabId) {
  if (tabId === undefined) return state.attached.length > 0;
  return isTabId(tabId) && state.attached.includes(tabId);
}

/**
 * Resolve the tab an action should target: the explicit id when given, else
 * the single attached tab, else nothing (the caller must ask the agent to
 * attach one rather than guessing).
 *
 * @param {TabState} state
 * @param {number|undefined} requested
 * @returns {{tabId: number} | {error: string, code: string}}
 */
function resolveTarget(state, requested) {
  if (isTabId(requested)) {
    if (!state.attached.includes(requested)) {
      return { code: 'tab_not_attached', error: `Tab ${requested} is not attached to the agent.` };
    }
    return { tabId: requested };
  }
  if (state.attached.length === 1) return { tabId: state.attached[0] };
  if (state.attached.length === 0) {
    return { code: 'tab_not_attached', error: 'No tab is attached. Open one with browser_site_open or attach an existing tab.' };
  }
  return { code: 'invalid_payload', error: `Several tabs are attached (${state.attached.join(', ')}); pass tabId explicitly.` };
}

/**
 * The typed refusal reply for a non-attached tab.
 *
 * @param {string} message
 * @returns {{ok: false, error: {code: string, message: string, hint: string}}}
 */
function notAttached(message) {
  return {
    ok: false,
    error: {
      code: 'tab_not_attached',
      message,
      hint: 'Attach the tab first (browser_site_attach) or open it with browser_site_open.',
    },
  };
}

self.TimepassTabRegistry = module.exports = {
  STORAGE_KEY,
  emptyState,
  normalizeState,
  attach,
  detach,
  prune,
  canAct,
  resolveTarget,
  notAttached,
};
