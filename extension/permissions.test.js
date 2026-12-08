import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

// The extension is plain classic scripts with no module system; load the file
// the way Chrome would and capture its `module.exports` shim.
const source = readFileSync(new URL('./permissions.js', import.meta.url), 'utf8');
const mod = { exports: {} };
new Function('module', 'exports', 'self', source)(mod, mod.exports, mod.exports);
const {
  surfaceRefusal,
  patternFor,
  originOf,
  isAllowed,
  permissionRequired,
  reconcileGrants,
  gate,
  grantTargetFor,
  isUniversalEnabled,
  notEnabled,
  FLAG_KEY,
} = mod.exports;

describe('surfaceRefusal', () => {
  it.each([
    'chrome://extensions',
    'chrome-extension://abc/options.html',
    'devtools://devtools/bundled/inspector.html',
    'view-source:https://example.com',
    'about:blank',
    'data:text/html,hi',
    'blob:https://example.com/123',
  ])('refuses %s as an unsupported surface', (url) => {
    expect(surfaceRefusal(url)).toMatchObject({ code: 'unsupported_surface' });
  });

  it('refuses the Web Store by policy', () => {
    expect(surfaceRefusal('https://chromewebstore.google.com/detail/x')).toMatchObject({ code: 'unsupported_surface' });
  });

  it('refuses direct PDF documents', () => {
    expect(surfaceRefusal('https://example.com/doc.pdf')).toMatchObject({ code: 'unsupported_surface' });
  });

  it('accepts normal http(s) pages, including query strings that mention .pdf', () => {
    expect(surfaceRefusal('https://example.com/a?file=x.pdf')).toBeNull();
    expect(surfaceRefusal('http://localhost:3000/app')).toBeNull();
  });

  it('reports a non-URL as invalid_payload', () => {
    expect(surfaceRefusal('not a url')).toMatchObject({ code: 'invalid_payload' });
  });
});

describe('patternFor / originOf', () => {
  it('narrows to scheme + host, never a wildcard sibling domain', () => {
    // Match patterns carry no port: this grant covers every port on the host.
    expect(patternFor('https://sub.example.com:8443/a/b?c=1#d')).toBe('https://sub.example.com/*');
    expect(patternFor('https://other.com/a')).toBe('https://other.com/*');
  });

  it('refuses to build a pattern for a non-http scheme', () => {
    expect(patternFor('ftp://example.com')).toBeNull();
    expect(patternFor('chrome://settings')).toBeNull();
  });

  it('keys grants by scheme + host, ignoring the port like match patterns do', () => {
    expect(originOf('https://example.com:8443/a')).toBe('https://example.com');
    expect(originOf('https://example.com:443/a')).toBe('https://example.com');
    expect(originOf('http://localhost:3000/x')).toBe('http://localhost');
    expect(originOf('ftp://example.com')).toBeNull();
  });
});

describe('isAllowed / gate', () => {
  const state = { granted: ['https://a.test'], requiredOrigins: ['https://gemini.google.com'] };

  it('allows required and granted origins and nothing else', () => {
    expect(isAllowed('https://gemini.google.com/app', state)).toBe(true);
    expect(isAllowed('https://a.test/x', state)).toBe(true);
    expect(isAllowed('https://b.test/x', state)).toBe(false);
  });

  it('honours the explicit allow-all switch', () => {
    expect(isAllowed('https://b.test/x', { ...state, allowAll: true })).toBe(true);
  });

  it('returns a typed permission_required payload with the pattern to request', () => {
    const result = gate('https://b.test/deep/path', state);
    expect(result.allowed).toBe(false);
    expect(result.reply).toMatchObject({
      ok: false,
      error: { code: 'permission_required', origin: 'https://b.test', pattern: 'https://b.test/*' },
    });
    // The hint must name a surface the user actually has in front of them: the
    // toolbar popup, which is where the one-click grant lives.
    expect(result.reply.error.hint).toContain('extension icon');
    expect(result.reply.error.hint).toContain('Allow this site');
  });

  it('refuses an unsupported surface before asking for a grant', () => {
    const result = gate('chrome://settings', { allowAll: true });
    expect(result.allowed).toBe(false);
    expect(result.reply.error.code).toBe('unsupported_surface');
  });

  it('exposes the grant target for the extension UI prompt', () => {
    expect(grantTargetFor('https://b.test/x')).toEqual({ origin: 'https://b.test', pattern: 'https://b.test/*' });
  });

  it('permissionRequired never invents an origin for an unparsable URL', () => {
    expect(permissionRequired('nope').error).toMatchObject({ code: 'permission_required' });
    expect(permissionRequired('nope').error.origin).toBeUndefined();
  });
});

describe('reconcileGrants', () => {
  it('adds what Chrome holds and we forgot, and drops what it revoked', () => {
    const result = reconcileGrants(['https://a.test', 'https://gone.test'], ['https://a.test/*', 'https://new.test/*']);
    expect(result.granted.sort()).toEqual(['https://a.test', 'https://new.test']);
    expect(result.added).toEqual(['https://new.test']);
    expect(result.dropped).toEqual(['https://gone.test']);
  });

  it('tolerates an empty or missing held list', () => {
    expect(reconcileGrants(['https://a.test'], undefined)).toMatchObject({ granted: [], dropped: ['https://a.test'] });
    expect(reconcileGrants(undefined, undefined)).toMatchObject({ granted: [], added: [], dropped: [] });
  });
});

describe('feature flag', () => {
  it('is off unless storage holds a literal true', () => {
    expect(FLAG_KEY).toBe('universalEnabled');
    expect(isUniversalEnabled({})).toBe(false);
    expect(isUniversalEnabled({ universalEnabled: 'true' })).toBe(false);
    expect(isUniversalEnabled({ universalEnabled: 1 })).toBe(false);
    expect(isUniversalEnabled({ universalEnabled: true })).toBe(true);
    expect(isUniversalEnabled(null)).toBe(false);
  });

  it('answers page_* with a not_implemented reply while off', () => {
    expect(notEnabled()).toMatchObject({ ok: false, error: { code: 'not_implemented' } });
  });
});
