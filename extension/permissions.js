// Timepass Universal Agent - host permission gate
//
// Universal site control is opt-in per origin. The manifest declares
// `optional_host_permissions: ["*://*/*"]`, so any http(s) origin CAN be
// requested at runtime, but nothing is granted until the user clicks "Allow"
// in the extension UI - the toolbar popup, or the side panel - because
// permissions.request() must run inside a user gesture from a foreground
// extension page, never from this service worker.
//
// This file is the decision layer: pure functions plus a thin bridge to
// chrome.permissions. It answers "may the agent touch this URL?" and produces
// the typed `permission_required` payload when the answer is no.

'use strict';

/** Origins that can never be scripted or granted. */
const BLOCKED_PROTOCOLS = new Set([
  'chrome:',
  'chrome-extension:',
  'chrome-untrusted:',
  'devtools:',
  'edge:',
  'about:',
  'view-source:',
  'data:',
  'blob:',
  'filesystem:',
]);

/** Origins that are scriptable but that we refuse to automate on purpose. */
const BLOCKED_HOSTS = new Set([
  'chromewebstore.google.com',
  'chrome.google.com',
  'microsoftedge.microsoft.com',
]);

/** Extra permissions the universal agent needs alongside `host_permissions`. */
const REQUIRED_API_PERMISSIONS = ['scripting', 'tabs', 'storage'];

/**
 * Return a typed refusal for a URL that must never be touched, or null when
 * the URL is a candidate for a host grant.
 *
 * @param {string} url
 * @returns {{code: string, message: string, hint?: string}|null}
 */
function surfaceRefusal(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return { code: 'invalid_payload', message: `Not a URL: ${url}` };
  }

  if (BLOCKED_PROTOCOLS.has(parsed.protocol)) {
    return {
      code: 'unsupported_surface',
      message: `${parsed.protocol} pages cannot be scripted by an extension.`,
      hint: 'Open a normal http(s) page; browser settings/UIs and extension pages are out of scope.',
    };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      code: 'unsupported_surface',
      message: `Unsupported scheme: ${parsed.protocol}`,
      hint: 'Only http(s) origins can be granted.',
    };
  }

  if (BLOCKED_HOSTS.has(parsed.hostname)) {
    return {
      code: 'unsupported_surface',
      message: `${parsed.hostname} blocks extension automation by policy.`,
      hint: 'The Chrome Web Store and Edge Add-ons refuse script injection.',
    };
  }

  // A direct PDF load is rendered by the PDF viewer, not a scriptable page.
  if (/\.pdf$/i.test(parsed.pathname)) {
    return {
      code: 'unsupported_surface',
      message: 'PDF documents are rendered by the built-in viewer and are not scriptable.',
      hint: 'Fetch the PDF separately, or open an HTML page that embeds it.',
    };
  }

  return null;
}

/**
 * Turn a URL into the narrowest match pattern that covers it.
 *
 * `https://example.com/a/b?c=1#d` -> `https://example.com/*`
 * Wildcard subdomains are NOT assumed: granting one origin must not silently
 * grant every sibling, so the exact host is used.
 *
 * @param {string} url
 * @returns {string|null}
 */
function patternFor(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (!parsed.hostname) return null;
  return `${parsed.protocol}//${parsed.hostname}/*`;
}

/**
 * The key used for both the granted set and match patterns: scheme + host.
 *
 * Chrome match patterns have no port component - `https://example.com/*`
 * matches every port on that host - so including the port here would let the
 * gate deny an origin Chrome actually granted (`localhost:3000` vs `localhost`
 * is the common case). Host-level granularity is therefore the contract, and
 * it is stated in the ADR so it is never mistaken for per-port isolation.
 *
 * @param {string} url
 * @returns {string|null}
 */
function originOf(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  return `${parsed.protocol}//${parsed.hostname}`;
}

/**
 * Should this URL be reachable without asking again?
 *
 * `requiredOrigins` are declared in the manifest's required `host_permissions`
 * (today: gemini.google.com) and never need a grant.
 *
 * @param {string} url
 * @param {{granted?: Iterable<string>, requiredOrigins?: Iterable<string>, allowAll?: boolean}} state
 * @returns {boolean}
 */
function isAllowed(url, state = {}) {
  const origin = originOf(url);
  if (!origin) return false;
  const required = new Set(state.requiredOrigins || []);
  if (required.has(origin)) return true;
  if (state.allowAll === true) return true;
  const granted = new Set(state.granted || []);
  return granted.has(origin);
}

/**
 * Build the typed `permission_required` payload for a refusal.
 *
 * The `pattern` field is what the extension UI (popup or side panel) passes to
 * `chrome.permissions.request({origins: [pattern]})`.
 *
 * @param {string} url
 * @returns {{ok: false, error: {code: string, message: string, origin?: string, pattern?: string, hint?: string}}}
 */
function permissionRequired(url) {
  const origin = originOf(url);
  const pattern = patternFor(url);
  return {
    ok: false,
    error: {
      code: 'permission_required',
      message: `The agent has no host access for ${origin || url}.`,
      origin: origin || undefined,
      pattern: pattern || undefined,
      hint:
        'Click the Timepass extension icon and press "Allow this site" (or "Allow all sites"). ' +
        'Grants are per origin and can be revoked from chrome://extensions.',
    },
  };
}

/**
 * Reconcile the remembered granted set with what Chrome actually holds.
 *
 * Chrome can revoke a host permission behind our back (the user turns it off
 * on chrome://extensions), so the remembered set is only a cache. Anything
 * Chrome reports as held and we do not remember is added (the user may have
 * granted it via the popup while the worker was asleep); anything we
 * remember that Chrome no longer holds is dropped.
 *
 * @param {string[]} remembered - origin strings, e.g. ["https://a.test"]
 * @param {string[]} heldPatterns - match patterns Chrome reports, e.g. ["https://a.test/*"]
 * @returns {{granted: string[], added: string[], dropped: string[]}}
 */
function reconcileGrants(remembered, heldPatterns) {
  const held = new Set();
  for (const pattern of heldPatterns || []) {
    const origin = originOf(String(pattern).replace(/\*$/, ''));
    if (origin) held.add(origin);
  }
  const rememberedSet = new Set(remembered || []);
  const added = [...held].filter((origin) => !rememberedSet.has(origin));
  const dropped = [...rememberedSet].filter((origin) => !held.has(origin));
  return { granted: [...held], added, dropped };
}

/**
 * Decide the state of a page_* call before any tab is touched.
 *
 * Order matters: unsupported surfaces are refused first (no point asking for a
 * grant on chrome://), then the grant check. Feature-flag state is the
 * caller's job - this function never reads storage.
 *
 * @param {string} url
 * @param {{granted?: Iterable<string>, requiredOrigins?: Iterable<string>, allowAll?: boolean}} state
 * @returns {{allowed: true} | {allowed: false, reply: object}}
 */
function gate(url, state = {}) {
  const refusal = surfaceRefusal(url);
  if (refusal) return { allowed: false, reply: { ok: false, error: refusal } };
  if (isAllowed(url, state)) return { allowed: true };
  return { allowed: false, reply: permissionRequired(url) };
}

/**
 * The origins the universal agent needs a grant for, given a tab URL.
 * Kept separate from `gate` so the extension UI can show a precise prompt.
 *
 * @param {string} url
 * @returns {{origin: string|null, pattern: string|null}}
 */
function grantTargetFor(url) {
  return { origin: originOf(url), pattern: patternFor(url) };
}

/* ------------------------------------------------------------------------- *
 * Feature flag
 * ------------------------------------------------------------------------- */

/** Storage key for the universal-mode switch (default OFF). */
const FLAG_KEY = 'universalEnabled';

/**
 * Is universal site control switched on?
 *
 * Off by default: with the flag off, every `page_*` action answers
 * `not_implemented` and the Gemini path is byte-for-byte unchanged.
 *
 * @param {Record<string, unknown>} items - result of chrome.storage.local.get
 * @returns {boolean}
 */
function isUniversalEnabled(items) {
  return Boolean(items && items[FLAG_KEY] === true);
}

/** The typed reply for a `page_*` action while the flag is off. */
function notEnabled() {
  return {
    ok: false,
    error: {
      code: 'not_implemented',
      message: 'Universal site control is disabled.',
      hint: 'Click the Timepass extension icon, tick "Universal site control", then press "Allow this site".',
    },
  };
}

self.TimepassPermissions = module.exports = {
  FLAG_KEY,
  isUniversalEnabled,
  notEnabled,
  BLOCKED_PROTOCOLS,
  BLOCKED_HOSTS,
  REQUIRED_API_PERMISSIONS,
  surfaceRefusal,
  patternFor,
  originOf,
  isAllowed,
  permissionRequired,
  reconcileGrants,
  gate,
  grantTargetFor,
};
