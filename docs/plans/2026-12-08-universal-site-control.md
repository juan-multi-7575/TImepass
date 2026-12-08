# Universal Site Control — Implementation Plan

**Date:** 2026-12-08
**Branch:** `arena/2f0301dc-timepass`
**ADR:** `docs/adr/0004-universal-browser-agent.md` · **Research:** `docs/research/09-universal-site-control.md`
**Goal:** open almost any site, read content + DOM, click, type, navigate — fast, and without
clashing with pages or other extensions.

---

## 0. Non-goals

- Solving CAPTCHAs or bypassing login walls. Detect and report (`blocked`, `login_required`).
- A separate automation profile/browser. The whole point is the user's real, logged-in Chrome.
- Full rich-text fidelity in typing (unchanged from the existing non-goal).
- `file://`, `chrome://`, `view-source:`, Web Store, PDF viewer. Typed refusal, no retries.
- Replacing the Gemini component registry. It stays as the Gemini specialisation.

---

## 1. Target architecture

```
                       ┌──────────────────────────── extension/background.js ───────────────────────────┐
 MCP / CLI / dsh  ──ws──▶  router  ──▶ permission gate ──▶ tab registry ──▶ tier dispatch               │
   browser_* tools        (typed)     (grantedOrigins)    (attached tabs)   │                            │
                       └─────────────────────────────────────────────────── │ ───────────────────────────┘
                                                                             │
                            ┌────────────────────────────────────────────────┴───────────────┐
                            ▼                                                                ▼
              tier: dom / pointer  (default)                                   tier: cdp (opt-in)
        chrome.scripting.executeScript({func})  ← cold                      chrome.debugger.attach
        chrome.tabs.sendMessage({action})       ← warm                      → 1 command → detach
                            │
                            ▼
                   extension/agent.js  (ISOLATED world, per attached tab)
                   refs(WeakMap+generation) · snapshot · read · act · wait
```

### Wire protocol (additive; existing Gemini actions untouched)

All new actions carry `action`, `payload`, and reply `{success, response}` exactly like today,
so `ExtensionDriver.executeAction` works unchanged.

| action | payload | response |
|---|---|---|
| `page_read` | `{tabId, selector?, maxChars?, offset?, includeLinks?, format?: 'markdown'\|'text'}` | `{ok, title, url, markdown, chars, truncated, offset, tier}` |
| `page_snapshot` | `{tabId, selector?, maxRefs?, maxNodes?, includeText?, viewportOnly?}` | `{ok, url, title, refs: [{ref, role, name, tag, state, value?}], truncated, generation}` |
| `page_act` | `{tabId, action: click\|type\|press\|scroll\|hover\|focus\|select\|wait, ref?, selector?, text?, key?, option?, strategy?, timeoutMs?}` | `{ok, tier, native, url, changed, generation, error?}` |
| `page_open` | `{url, newTab?, group?, waitUntil?: 'dom'\|'load'\|'network-idle', settleMs?}` | `{ok, tabId, url, title, status, tier}` |
| `page_nav` | `{tabId, url?\|back?\|forward?\|reload?}` | `{ok, tabId, url, title}` |
| `page_tabs` | `{scope: 'attached'\|'all'\|'mine'}` | `{tabs: [{id, url, title, attached, mine, status, group}]}` |
| `page_attach` | `{tabId?, url?, auto?: boolean}` | `{ok, attached: number[]}` |
| `page_detach` | `{tabId?}` | `{ok, attached: number[]}` |
| `page_eval` | `{tabId, expression, world: 'isolated'\|'main', awaitPromise?}` | `{ok, value, cspBlocked?}` |
| `page_net` | `{tabId, limit?}` | `{requests: [{url, method, status, type, ms}]}` |
| `page_console` | `{tabId, limit?}` | `{messages: [{level, text, at}]}` |
| `page_capabilities` | `{}` | `{grantedOrigins, attachedTabs, cdpAvailable, version}` |

Protocol rules:

- `page_*` never silently falls back to the Gemini tab. Missing `tabId` ⇒ the **active**
  attached tab, else `tab_not_attached`.
- Every error is `{ok: false, code, message, origin?, hint?}` with `code ∈ {permission_required,
  tab_not_attached, stale_ref, unsupported_surface, blocked, login_required, debugger_unavailable,
  csp_blocked, timeout, truncated, invalid_payload}`.
- Budgets are enforced **page-side** as well as driver-side, so a wedged page returns
  `truncated` instead of hitting the 60 s + 15 s driver ceiling.

---

## 2. Phases

Each phase keeps the five-command bar green (`typecheck`, `lint`, `test`, `build`, `dsh:check`).

### U0 — Skeleton & protocol types (0.5 d)

| File | Change |
|---|---|
| `src/browser/types.ts` (new) | `PageAction`, `PageSnapshot`, `PageRef`, `PageErrorCode`, `PageResult<T>` |
| `src/browser/client.ts` (new) | `BrowserClient` over `BrowserDriver.executeAction` — typed wrappers for the `page_*` actions |
| `src/driver/driver.interface.ts` | extend `ActionMap` (from W4.1) with the `page_*` entries |
| `src/mcp/tools.ts` | register `browser_open`, `browser_read`, `browser_snapshot`, `browser_act`, `browser_nav`, `browser_site_tabs`, `browser_eval`, `browser_net`, `browser_console` |
| `src/index.ts` | export `BrowserClient` + types |

**Acceptance:** types compile, MCP `ListTools` shows the new tools, no behaviour change.

### U1 — Permission gate (0.5–1 d)

| File | Change |
|---|---|
| `extension/manifest.json` | add `optional_host_permissions: ["*://*/*"]`; keep `gemini.google.com` required; add `sidePanel`, `webNavigation` |
| `extension/permissions.js` (new) | `grantedOrigins` set in `chrome.storage.session`, `patternFor(url)`, `hasAccess(url)`, `onRemoved` reconciliation |
| `extension/background.js` | `ensureAccess(url)` before every `page_*`; on miss reply `permission_required` and `chrome.runtime.sendMessage({type:'open_grant_ui', origin})` |
| `extension/popup.html` + `popup.js` (split out) | "Allow this site" (current tab), "Allow all sites", granted-origin list with revoke. `permissions.request` is the **first** statement in the click handler |
| `extension/sidepanel.html` (new) | persistent surface for grant-then-run (the popup closes under the prompt) |

**Acceptance:** on a fresh profile `browser_read` against `https://example.com` returns
`permission_required`; one popup click grants; the same call then succeeds. Revoking via
`chrome://extensions` flips the next call back to `permission_required`.

### U2 — Page agent: snapshot + read (2–3 d) ← the core

| File | Change |
|---|---|
| `extension/agent.js` (new, classic script, ISOLATED world) | `snapshot()`, `read()`, `act()`, `wait()`; ref map; budgets; no idle observers |
| `extension/agent-lib.js` (new) | pure helpers: `isVisible` (`checkVisibility` + rects), `accessibleName`, `roleOf`, `isInteractive`, `pruneForRead`, `toMarkdown` |
| `extension/agent.test.js` (new) | jsdom suites for the pure helpers, mirroring the existing `extension/*.test.js` style |

Implementation notes:

- **Visibility:** `el.checkVisibility({checkOpacity:true, checkVisibilityCSS:true}) &&
  el.getClientRects().length > 0`. `getComputedStyle` **only** on candidates that need a
  `cursor`/`opacity` decision, capped at `MAX_STYLE_READS = 150`.
- **Refs:** `ref = "e" + n`; `WeakMap<Element,string>` for identity, ordered `Array<Element>`
  for resolution, `generation` counter. Bump on `popstate`, on soft-navigation detection
  (`location.href` change vs last snapshot), and when a mutation burst exceeds
  `REF_MUTATION_BUDGET`. Stale ref ⇒ `{code:'stale_ref'}`.
- **Nesting:** walk with an explicit stack; when a node is interactive, still descend to find
  its interactive descendants, but drop the ancestor ref if a descendant covers ≥ 90 % of its
  rect and carries its own name (fixes the browser-use double-index problem).
- **Read:** clone-free walk of `main, [role=main], article, body` minus
  `script,style,noscript,svg,iframe,nav,footer,aside,form[hidden],[aria-hidden=true]`;
  `<pre>`/`<code>` fenced, `<table>` → pipe rows (selected `<option>` marked `*`),
  `<img>` → `![alt](src)` (src capped), headings → `#`, list items → `-`.
  Text density ranking prunes boilerplate below 3 % of total characters.
- **Budgets:** `MAX_NODES = 5000`, `MAX_REFS = 300`, `MAX_CHARS = 20000` (hard 100000),
  `MAX_MILLIS = 1500` wall clock — any breach sets `truncated: true` **and completes**.

**Acceptance (jsdom):** snapshot on a synthetic 3 000-node page with 250 interactive elements
finishes under 150 ms in the `vitest` benchmark, returns ≤ 300 refs, dedupes nested hits,
marks the selected `<option>`, keeps 1-character link text, and reports `truncated` when the
node budget is hit. Read on the same page returns Markdown containing every heading and table
row and no `<script>` text.

### U3 — Tier dispatch: click / type / press / scroll (2 d)

| File | Change |
|---|---|
| `extension/background.js` | `injectAgent(tabId)` (cold `executeScript({func})` → warm `executeScript({files})`), `dispatchPage(tabId, msg)`, per-tab in-flight mutex |
| `extension/agent.js` | `act()` ladder: `dom` → `pointer`; `type` uses `insertText` (reuse the Gemini `simulateTyping` logic, extracted); `press` (Enter/Tab/Escape/arrows via `KeyboardEvent` with proper key/code/keyCode); `scroll` (`scrollIntoView({block:'center'})` or delta); `select` (set `value` + dispatch `input`/`change`) |
| `extension/cdp.js` (new) | `isReallyAttached` ownership probe, `withDebugger(tabId, fn)` attach→run→detach, `click(x,y)`, `key`, `insertText`, `eval`, `getFullAXTree`, `printToPDF`, `setFileInputFiles`, `handleJavaScriptDialog` |
| `extension/agent-lib.js` | `clickLadder(el)` returning `{tier, native, changed}` — `changed` = a mutation or navigation observed within 250 ms |
| `src/browser/client.ts` | `click`, `type`, `press`, `scroll`, `select`, `waitFor`, `eval`, `net`, `console` |

**Acceptance:** a jsdom suite proves `dom` runs first and `pointer` follows only when the
first produced no mutation; a `MutationObserver`-based `changed` flag is asserted. Manual
check on a canvas-heavy page (e.g. a map) shows `pointer` succeeding where `.click()` failed,
and `cdp` forced via `strategy: 'cdp'` yields `native: true`.

### U4 — Navigation, tabs, readiness (1 d)

| File | Change |
|---|---|
| `extension/background.js` | `page_open` (create/reuse tab, optional group `🤖 Timepass Agent`, `waitUntil`), `page_nav` (goto/back/forward/reload), `page_tabs`, `page_attach`/`page_detach`, auto-attach for agent-opened tabs, `tabs.onRemoved` cleanup |
| `extension/agent.js` | readiness handshake: `DOMContentLoaded` → 2 × `requestAnimationFrame` → 150 ms mutation quiescence, capped by `settleMs` |
| `src/cli.ts` | `site open <url>`, `site read [--selector] [--chars]`, `site snapshot`, `site click --ref/--selector`, `site type --ref "text"`, `site tabs`, `site grant <origin>` |
| `dsh-plugin/src/tools.js` | mirror the tools as `site_*` (thin wrappers over the same bridge) |

**Acceptance:** `timepass site open https://example.com` then `site read` prints Markdown
without touching any Gemini tab; opening a second URL reuses an attached tab unless `newTab`;
closing an attached tab is reported as `tab_not_attached` on the next action, not a crash.

### U5 — Robustness matrix (1–2 d)

| Case | Required behaviour |
|---|---|
| DevTools open on the tab | CDP rung replies `debugger_unavailable`; DOM rung still works |
| SW restart mid-task | attached set + granted origins rehydrate from `chrome.storage.session`; warm agent re-injected on demand |
| Cross-origin iframe | snapshot lists the frame and its origin; `page_*` with `frameId` needs a grant for that origin, else `permission_required` |
| Closed shadow root | snapshot marks `shadow: 'closed'`; only `cdp` can read it (`DOM.getDocument({pierce:true})`), otherwise `unsupported_surface` |
| Cloudflare / login wall | detect challenge or password field + no interactive content ⇒ `blocked` / `login_required`, no retries |
| `chrome://`, Web Store, PDF, `view-source:` | `unsupported_surface`, single attempt |
| Tab discarded / frozen | wake via `tabs.reload` only if the page has no unsaved state (report first), else `timeout` |
| Huge page (>5 000 nodes) | `truncated: true`, `read` paginates by `offset` |
| Double injection | non-enumerable guard global, second inject is a no-op |
| Agent tab group | agent tabs in `🤖 Timepass Agent`, never mixed with the Gemini group |

**Acceptance:** each row has a test (jsdom where possible, a scripted manual checklist
otherwise) and a `docs/testing/universal-checklist.md` entry.

### U6 — Docs, packaging, metrics (1 d) — DONE

| File | Change |
|---|---|
| `README.md` | new "Universal site control" section: permission model, tools, tiers, limits |
| `extension/popup.html` | show granted origins, attached tabs, `lastError`, CDP toggle |
| `docs/testing/universal-checklist.md` (new) | the U5 matrix as a runnable list |
| `package.json` | `npm run pack:extension` (zip `extension/`), `files` whitelist |
| telemetry | `performance.mark`-based p50/p95 for `read`/`snapshot`/`act`, surfaced in `page_capabilities` behind a debug flag |

---

## 3. Sequencing & effort

```
U0  0.5 d   protocol + MCP surface          (no behaviour change, safe to land first)
U1  1   d   permission gate + popup/side panel
U2  3   d   agent: snapshot + read          ← the core; land behind a feature flag
U3  2   d   tiers: act + cdp.js
U4  1   d   nav / tabs / CLI / dsh
U5  2   d   robustness matrix
U6  1   d   docs, packaging, metrics
        ────
        ~10.5 d
```

Dependency rule: **U2 before U3** (act needs refs), **U1 before U2** (agent must not run on an
ungranted origin), **U0 before everything**. U4/U5 can overlap U3.

Feature flag: `chrome.storage.local.universalEnabled` (default `false`). While off, `page_*`
replies `unsupported_surface: 'universal mode disabled'` and the Gemini path is byte-for-byte
unchanged.

---

## 4. Test matrix

| Layer | Tool | What |
|---|---|---|
| pure helpers (`agent-lib.js`) | vitest + jsdom | visibility, accessible name, role, interactivity, markdown, budgets |
| agent (in-page) | vitest + jsdom, `chrome.runtime.onMessage` harness (as `content-interaction.test.js` does) | snapshot/read/act round trips, stale refs, truncation |
| permission gate | vitest + fake `chrome.permissions` | grant/revoke/rehydrate, `permission_required` |
| tier dispatch | vitest + fake `chrome.scripting`/`chrome.debugger` | cold→warm, mutex, `debugger_unavailable` |
| wire protocol | existing `dsh-plugin/scratch/fake-extension.mjs` (W5.1) | full `page_*` round trip over the real WS |
| end-to-end | manual checklist | the U5 matrix on 8 representative sites (SPA, docs, form-heavy, canvas, Cloudflare, iframe-heavy, infinite scroll, login wall) |

Performance gates (p50, warm tab, CI benchmark on jsdom — indicative only):
`read ≤ 40 ms`, `snapshot ≤ 60 ms`, `act ≤ 10 ms` on a 3 000-node synthetic page.

---

## 5. Risks and mitigations

| Risk | Mitigation |
|---|---|
| Wildcard grant scares users / store review | per-origin default, "allow all" explicit, no install warning, docs page explaining exactly what is read |
| Gemini regression | required host unchanged, `content.js` untouched by U0–U4, feature flag off by default |
| Agent inflates every page | warm tier only on attached tabs; self-evicts after 5 idle minutes |
| Ref staleness → wrong click | generation counter, `changed` flag, snapshot-after-act convention documented |
| Debugger fights DevTools | ownership probe (`Runtime.enable`), `debugger_unavailable` surfaced verbatim, DOM tier always available |
| Time-budget overshoot on pathological pages | page-side wall clock + node/char budgets, `truncated` instead of timeout |
| Scope creep into full agent planning | out of scope: this plan ships primitives (`read`/`snapshot`/`act`/`nav`), not an LLM loop |

---

## 6. Definition of done

1. `npm run typecheck && npm run lint && npm test && npm run build && npm run dsh:check` green.
2. `timepass site open https://example.com && timepass site read` works on a fresh profile
   after exactly one grant click.
3. `timepass site snapshot` on a real SPA returns ≤ 300 refs and every ref resolves until the
   page changes, after which a stale ref fails with `stale_ref`.
4. Gemini CLI/MCP/dsh flows behave identically with universal mode off (regression suite).
5. The U5 matrix is complete in `docs/testing/universal-checklist.md` and passing on the 8
   representative sites.
6. README documents the permission model, the three tiers, and the known gaps
   (cross-origin iframes, closed shadow roots, blocked surfaces).
