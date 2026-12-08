# Universal Site Control — Research Findings

**Date:** 2026-12-08
**Question:** can timepass open *almost any* site, read its content/DOM, click, type and
navigate — quickly, and without clashing with the page or with other extensions?
**Answer:** yes, but only with a strict lazy-injection architecture. Every "just inject
everywhere" shortcut fails on one of five hard constraints below.

---

## 0. TL;DR — the five hard constraints

| # | Constraint | Consequence for the design |
|---|---|---|
| C1 | Host access is **per-origin and user-gestured**; `permissions.request()` cannot be called from a service worker | Universal support ⇒ `optional_host_permissions: ["*://*/*"]` + a popup/side-panel grant flow. Never a static `<all_urls>` content script. |
| C2 | `chrome.debugger` allows **one client per tab** (DevTools counts) and shows an un-hideable yellow banner | CDP is an *optional tier*, attach-per-action, detach immediately. DOM tier must be the default and must work alone. |
| C3 | A static content script on every page is the main source of clashes (CSP, globals, observers, DOM edits) | Inject **on demand** into *attached* tabs only. No page monkey-patching, no persistent DOM nodes, refs in a `WeakMap`. |
| C4 | `getComputedStyle` per node forces style/layout recalc and blocks the renderer | Visibility must come from `checkVisibility()` + `getClientRects()`; style reads only on a bounded candidate set. |
| C5 | MV3 service workers die after ~30 s idle | Conversation/session state lives in the **tab** (warm agent) or `chrome.storage.session`, never only in the SW. |

Everything else in this document is detail behind those five.

---

## 1. Permission model — "almost all sites"

MV3 splits permissions into `permissions` (APIs) and `host_permissions` (origins).
Chrome 114+ also honours `optional_host_permissions`, which are **not** shown at install
time and are granted at runtime.

Rules that bite:

- `chrome.permissions.request()` **must run inside a user gesture**, and the gesture is
  consumed by the first `await`. It must also be reachable from a foreground surface —
  toolbar popup, side panel, options page, or a context menu/action handler — *not* from the
  service worker. Chrome ≥112 throws `This function must be called during a user gesture`
  when called from a timer, an alarm, or an `onMessage` handler.
- Declaring `optional_host_permissions: ["*://*/*"]` is what makes it legal to later
  request `https://example.com/*`. Requesting an origin that no declared pattern covers
  is rejected outright.
- The popup **closes while the Chrome prompt is open** on most versions. Any "grant then
  run" flow must therefore put the *work* in the service worker (or side panel), which the
  popup messages after the grant resolves.
- `activeTab` is a cheaper alternative but dies on navigation/tab switch, so it cannot
  back a multi-step agent loop.

**Decision:** one wildcard optional grant, requested per-origin, with a persisted
`grantedOrigins` set. An "allow all sites" switch requests the wildcard once.

---

## 2. Where the code runs

| Option | Sees page DOM | Chrome APIs | Page CSP applies | Page can detect/interfere |
|---|---|---|---|---|
| Static content script (`content_scripts` + `<all_urls>`) | yes | `runtime`, `storage` | no | injection always visible, bloats every page load |
| `chrome.scripting.executeScript`, `world: ISOLATED` | yes | `runtime`, `storage` | **no** (own world) | only via DOM changes |
| `chrome.scripting.executeScript`, `world: MAIN` | yes + page globals | no (`chrome` is the page's stub) | **yes** | fully |
| CDP `Runtime.evaluate` via `chrome.debugger` | yes + page globals | n/a | **no** | banner visible, one client only |

Two conclusions:

1. **ISOLATED world is the default.** It shares the DOM but not the JS heap, so the page
   cannot read or patch our state, our code is not blocked by `script-src` / Trusted Types
   policies, and we do not pollute `window`.
2. `MAIN` world is needed *only* for reading page-owned globals (e.g. `window.__NEXT_DATA__`,
   React DevTools hooks) and should be an explicit, audited `eval` tool — not the base layer.

### Static vs on-demand injection (speed)

`executeScript` with `func` costs a round trip plus V8 context setup: ~10–40 ms cold on a
loaded tab, versus ~1–3 ms for `tabs.sendMessage()` to an already-warm content script.
For an agent loop of 10–30 calls per task, that difference is the whole latency budget.

**Decision (two-tier page agent):**

- **Cold tier** — `chrome.scripting.executeScript({ func: readPage })` for one-shot reads
  and for the first action on a tab. Nothing persists. This is what makes "open almost any
  site" possible *without* declaring host access in the manifest at install time.
- **Warm tier** — after an attach, inject the agent file once into that tab
  (`executeScript({ files: ['agent.js'] })` or `registerContentScripts` for the granted
  origin) and talk over `tabs.sendMessage` thereafter. Guarded by a single non-enumerable
  global so double-injection is a no-op. Detach removes nothing from the page — the script
  simply idles with all observers disconnected.

---

## 3. What to send to the model (this is the real design decision)

Per-site hardcoded selectors (today's Gemini approach) do not generalise. Three candidate
representations, benchmarked publicly on read/act accuracy and token cost:

| Representation | READ acc. | ACT acc. | Tokens (ex. table) | Fails on |
|---|---|---|---|---|
| Raw HTML | 92 % | 79 % | 5,094 | size |
| Markdown | 80 % | 70 % | 1,992 | interaction |
| Accessibility tree | 88 % | 83 % | 2,708 | iframes, closed shadow roots |
| Indexed interactive DOM (browser-use) | 86 % | **97 %** | **1,965** | 1-char text nodes, `<select>` state |
| Pruned DOM + AXTree (Stagehand) | **96 %** | **97 %** | 3,196 | token cost |

Sources: Stagehand's 1,440-call evaluation and browser-use's serializer internals.

Notable failure modes to design against:

- The pure AX tree **cannot see iframes or closed shadow roots** (0/21 on those calls).
- browser-use's serializer **drops text nodes of length ≤ 1**, so pagination links "2…9"
  render as empty `<a />`, and it lists `<select>` options **without marking the selected
  one**.
- An element detector that only honours `isTopElement(node)` **misses everything outside
  the viewport**, so "read the page" and "click the footer link" need different scopes.

**Decision:** two representations, not one.

- `browser_read` → **Markdown/text** of the pruned main content. Cheap, complete, right
  for "summarise this page". Prune `script/style/svg/nav/footer/aside/[aria-hidden=true]`,
  rank blocks by text density, keep tables as tables.
- `browser_snapshot` → **indexed interactive DOM** (`[ref=e12]`) with role + accessible
  name + state. Cheap enough (≈40 refs on a typical page) and the highest act accuracy.
  Refs are the *only* targeting mechanism exposed to the model, exactly like Playwright MCP;
  a stale ref must **fail loudly** ("ref e12 is not on the current page, re-snapshot"),
  never silently click a different element.

Ref assignment rules learned from browser-use / Playwright MCP:

- Interactive = native controls (`a[href]`, `button`, `input`, `select`, `textarea`,
  `[contenteditable]`) **or** `role` in the widget set **or** `tabindex >= 0` **or**
  non-null `onclick` **or** `cursor: pointer` on a leaf.
- Deduplicate nested hits (a `<button>` inside a clickable card yields one ref, on the leaf).
- Include the accessible name from `aria-label` → `aria-labelledby` → associated `<label>`
  → `alt` → `title` → trimmed text, in that order.
- Refs live in a `WeakMap<Element, ref>` + an ordered array with a **generation counter**;
  a navigation or a >N-node mutation bumps the generation and invalidates old refs.

---

## 4. Input fidelity vs clash avoidance

The Gemini path already does the right thing for text: `document.execCommand('insertText')`
with a `beforeinput`/`InputEvent` fallback, which is what Quill and every major editor obey.
Clicks are the harder half.

| Technique | `isTrusted` | Needs debugger | Notes |
|---|---|---|---|
| `element.click()` | false | no | cheapest; works for most React/Vue handlers, fails on `isTrusted` checks |
| synthetic `pointerdown/mousedown/mouseup/click` at centre | false | no | needed for canvas maps, drag libraries, hit-test-based UIs |
| CDP `Input.dispatchMouseEvent` | **true** | **yes** | real event; required for some anti-bot / WebGL UIs; yellow banner |

**Decision:** a `clickStrategy` ladder — `dom` (default, `element.click()`) →
`pointer` (full sequence at the element centre) → `cdp` (trusted, only if the caller asks).
The response reports which tier actually ran (`native: false/true`), so an agent can tell
"clicked" from "claimed to click".

Clash rules that came out of the research, all cheap and all mandatory:

- **Never patch page functions.** No `console`, `fetch`, `XMLHttpRequest`, `Promise`
  monkey-patching outside `gemini.google.com`. The existing remote-log interceptor in
  `extension/content.js` is fine for one dedicated tab; it is not fine injected into
  arbitrary origins (CSP reports + observable `console.log.toString()`).
- **No leftover DOM.** No `data-timepass-target` attributes on third-party pages (the
  current file-upload path does this on Gemini — acceptable there, not universal). Refs
  stay in a `WeakMap`. Any highlight overlay lives in a closed shadow root on a single
  container with a random id, and is removed on detach.
- **No focus/scroll theft.** `el.focus({ preventScroll: true })`; scroll only when asked.
- **No always-on observers.** `MutationObserver` only while waiting for a condition, then
  `disconnect()`. `requestIdleCallback` for any batch work.
- **Stay inside attached tabs.** Control is refused for any tab the user did not attach
  (except tabs the agent opened itself). This is the pattern proven by `dsh-browser-bridge`
  and it is the only thing that makes "drives your real browser" acceptable.
- **Respect blocked surfaces.** `chrome://*`, `chrome-extension://*`, the Web Store, the
  PDF viewer, `view-source:`, and `file://` (unless the user enabled file access) are not
  scriptable — return a typed error, do not retry forever.
- **Cross-origin iframes** need their own host grant and their own `executeScript`
  `frameId`; closed shadow roots need `DOM.getDocument({ pierce: true })`, i.e. the CDP
  tier only. Both must be *reported as gaps* rather than silently omitted.

---

## 5. CDP tier — powerful and expensive

`chrome.debugger` gives `Runtime.evaluate`, `Input.dispatch*`, `Page.printToPDF`,
`Page.captureScreenshot`, `Page.handleJavaScriptDialog`, `DOM.setFileInputFiles`,
`Accessibility.getFullAXTree` — i.e. everything the DOM tier cannot do. Costs:

- **One client per tab.** If the user has DevTools open, or another debugger extension is
  attached, `attach()` fails with *"Another debugger is already attached"* and there is no
  API that tells you who holds it. The robust probe is: in-memory attached set → try
  `Runtime.enable` (succeeds only for the owning client) → `getTargets()` → fresh attach.
- `getTargets()[].attached` counts *every* client, so treating it as "we are attached" is a
  known bug (the extension then calls `sendCommand` and gets
  *"Debugger is not attached to the tab with id: N"*).
- The session can survive a service-worker restart while in-memory state does not.
- Attach is rejected on `chrome://`, `devtools://`, `about:`, `view-source:`, and the Web Store.
- A full-page navigation can fire `onDetach`, so re-attach is required.

**Decision:** CDP is a per-action ladder rung, never a background attachment. Attach,
run one command, detach. The yellow banner is then visible for tens of milliseconds, which
is the best available compromise; an explicit `keepAttached` flag exists for workflows that
need a sustained session and says so in the response.

---

## 6. Speed budget

Targets derived from the numbers above, for a warm attached tab:

| Operation | Page-side work | Budget p50 | Budget p95 |
|---|---|---|---|
| `read` (Markdown, content-scoped) | walk + prune, no style reads | 25 ms | 80 ms |
| `snapshot` (≤ 300 refs) | walk, `checkVisibility` + rects | 35 ms | 120 ms |
| `click` / `type` (warm) | 1 event dispatch | 8 ms | 30 ms |
| bridge round trip | `tabs.sendMessage` | 2 ms | 10 ms |
| `open` (new tab → first snapshot) | navigate + ready handshake | 900 ms | 3 s |
| `cdp` rung (attach + 1 command + detach) | banner + 1 command | 120 ms | 400 ms |

Rules that make those reachable:

1. Warm agent — avoid `executeScript` per call.
2. `checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })` (Chrome 105+) plus
   `getClientRects().length`; **never** `getComputedStyle` in a full-tree walk. Where a
   cursor check is unavoidable, do it on the ≤ 300 *candidates*, not on all nodes.
3. Hard node budget (default 5,000 visited, 300 refs) plus `truncated: true` in the reply.
   A page that blows the budget degrades visibly instead of hanging.
4. Character budget on `read` (default 20 k, hard cap 100 k) with an explicit truncation
   marker and continuation offset, so a huge page is paginated rather than rejected.
5. Readiness = `webNavigation.onCompleted` **or** `DOMContentLoaded` + 2 animation frames
   + 150 ms of mutation quiescence, with the existing `settleMs`/`timeoutMs` knobs. No fixed
   `sleep(1500)` anywhere (the current `file_upload` path pays exactly that cost).
6. Parallelism is per tab, serialised within a tab: one in-flight action per tab, many tabs
   in flight. That is also the main clash-avoidance property.

---

## 7. Prior art, and what to copy

| Project | Mechanism | Copy | Don't copy |
|---|---|---|---|
| Playwright MCP | ARIA snapshot + `[ref=eN]`, refs resolved at action time, stale ref ⇒ explicit error | ref model, fail-loud staleness, "action returns fresh snapshot" | AX-tree-only blindness to iframes/closed shadow roots |
| browser-use | indexed interactive DOM, `backendNodeId` map, per-document element caps | 97 % act accuracy, nested-hit dedupe, per-document budget | ~1-char text drop, unmarked `<select>`, `isTopElement` viewport filter |
| Stagehand | pruned DOM ∪ AX tree, `observe()` plans N actions, replay without inference | prune-then-merge, scoped snapshots (`locator`), batch planning | 1.7× token cost of the indexed DOM for the same accuracy |
| `dsh-browser-bridge` | MV3 side panel + loopback WS, **explicit attached-tab set**, control flag off by default, page origins rejected on the WS handshake, auto-attach only for tabs opened *by* an attached tab | the whole safety model; per-action debugger attach | CDP-only (banner on every click), no DOM fallback |
| This repo (Gemini path) | real-profile stealth, tab-group isolation, freeze watchdog, `insertText` typing | typing strategy, watchdog, tab group, bridge auth | per-site hardcoded selectors as the only targeting path |

---

## 8. Risks

| Risk | Severity | Mitigation |
|---|---|---|
| Wildcard host grant is a big trust ask; Web Store review friction | High | Optional, per-origin by default, never installed silently; "allow all" is an explicit switch; no install-time warning |
| Sites treat automation as abuse (Cloudflare, login walls) | High | Never auto-solve a challenge; detect, report `blocked`/`login_required`, hand back to the user |
| Yellow debugger banner surprises users | Med | Attach-per-action; documented; DOM tier is the default |
| A warm agent leaks memory / keeps the SW awake | Med | Node/char budgets, observers disconnected on idle, agent self-evicts after N idle minutes |
| Ref staleness produces wrong clicks | High | Generation counter, explicit stale error, snapshot-after-action convention |
| Manifest change breaks existing Gemini flow | High | New hosts go in `optional_host_permissions`; `gemini.google.com` stays a required host; universal mode is opt-in and off by default |

---

## 9. Sources

- Chrome MV3 optional permissions and the user-gesture rule —
  <https://mv3-extension.com/manifest-v3-architecture-extension-lifecycle/store-submission-permissions-compliance/requesting-optional-permissions-at-runtime/>,
  <https://developer.chrome.com/docs/extensions/reference/api/permissions>
- Isolated vs MAIN world, and what each can reach —
  <https://developer.chrome.com/docs/extensions/reference/api/scripting#type-ExecutionWorld>,
  <https://developer.chrome.com/docs/extensions/develop/concepts/content-scripts>
- Representation benchmark (READ/ACT accuracy, tokens) —
  <https://www.stagehand.dev/blog/html-vs-markdown-vs-accessibility-tree-llm>
- Playwright MCP snapshots and refs — <https://playwright.dev/mcp/snapshots>
- browser-use interactive-element detection and 1-character/`<select>` caveats —
  <https://deepwiki.com/browser-use/browser-use/5.3-interactive-element-detection>,
  <https://github.com/browser-use/browser-use/pull/5471>
- `getComputedStyle`-in-a-walk main-thread cost — <https://github.com/browser-use/browser-use/pull/6042>
- `chrome.debugger` single-client rule, banner, and ownership probe —
  <https://dev.to/solasamuel/i-built-a-chrome-extension-that-explains-your-console-errors-in-plain-english-o33>,
  <https://github.com/shanewas/edge-agent-bridge/issues/12>
- Attached-tab / control-flag safety model —
  <https://github.com/pizza2024/dsh-browser-bridge>
- MV3 service-worker lifetime — `docs/research/05-extension-performance.md` in this repo
