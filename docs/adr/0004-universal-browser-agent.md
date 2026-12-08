# ADR 0004: Universal Browser Agent (DOM-first, CDP-optional, on-demand injection)

- **Status:** Accepted (implemented in phases U0–U6; universal mode ships flagged off)
- **Date:** 2026-12-08
- **Supersedes scope of:** `docs/PLAN-v1-gemini-scope.md` §1 ("Control scope TODAY = Gemini only")
- **Related:** ADR-0001 (dual driver), ADR-0002 (registry + tab group), ADR-0003 (stealth tiers),
  `docs/research/09-universal-site-control.md`

## Context

At the time of this decision timepass injected exactly one content script, for
`https://gemini.google.com/*`, and every adapter action was Gemini-shaped (`inject_and_send`, `response-container`,
`rich-textarea`). The product goal has widened: agents should be able to **open almost any
site, read its content and DOM, click, type and navigate**, quickly, and without breaking
pages or fighting other extensions.

Three facts force the architecture:

1. Broad host access cannot be installed silently. `chrome.permissions.request()` requires a
   user gesture and must be called from a foreground extension page — never the service
   worker — so universal access is an **optional, runtime-granted** capability.
2. `chrome.debugger` (CDP) allows **one client per tab**, shows a permanent yellow banner
   while attached, and fails on tabs where DevTools or another automation extension is
   attached. It therefore cannot be the substrate.
3. A static `<all_urls>` content script is simultaneously the slowest (parsed on every page
   load) and the most clashing (page CSP reports, globals, observers, DOM edits) option.

## Decision

Adopt a **universal browser agent** layered on the existing bridge, with four decisions:

### D1 — Capability is opt-in, per origin

```jsonc
"permissions": ["tabs", "scripting", "storage", "tabGroups", "activeTab", "cookies",
                "debugger", "sidePanel", "webNavigation"],
"host_permissions": ["https://gemini.google.com/*", "http://127.0.0.1:9876/*"],
"optional_host_permissions": ["*://*/*"],
"side_panel": { "default_path": "sidepanel.html" }
```

- `gemini.google.com` stays a **required** host, so existing behaviour and the install-time
  contract are unchanged.
- Every other origin is granted at first use: the service worker returns a typed
  `permission_required` error carrying the origin, and the **toolbar popup** performs
  `permissions.request({origins: [pattern]})` inside the click handler (no `await` before it).
  The origin is read when the popup opens, so the gesture is not spent on `tabs.query()`.
  On grant the popup writes the flag to `storage.local` and the service worker does the work
  — the popup may have closed by then.
- The popup is the primary grant surface because that is the one click a CLI user already
  knows how to make: the CLI's `permission_required` failure names the icon and the button.
  The **side panel** (`"permissions": ["sidePanel"]` + `"side_panel": {"default_path":
  "sidepanel.html"}`, Chrome 114+) stays available as the durable surface — it keeps the
  grant list, the tab attach/detach list and a running log while you switch tabs, and it does
  not vanish under the prompt. It is an *optional* view, not a required step: nothing in the
  CLI workflow needs it. `sidePanel.open()` itself needs a gesture, so it is wired to the
  popup, never to `alarms`.
- Granted origins are mirrored to `chrome.storage.session` (not `local`) so the set never
  outlives the browser session, plus a `chrome.permissions.onRemoved` listener to keep it
  honest.
- "Allow all sites" is an explicit, documented switch; it is never the default.

### D2 — Three execution tiers, DOM first

| Tier | Mechanism | Used for |
|---|---|---|
| `dom` (default) | ISOLATED-world script via `scripting.executeScript` / warm `tabs.sendMessage` | read, snapshot, click (`.click()`), type (`insertText`), scroll, key, select |
| `pointer` | full synthetic `pointerdown→mousedown→pointerup→mouseup→click` at element centre, inside the same DOM tier | UIs that hit-test, canvas widgets, libraries that ignore `.click()` |
| `cdp` (opt-in) | `chrome.debugger` attach → one command → detach | trusted input, PDF/print, JS dialogs, closed shadow roots, `DOM.setFileInputFiles` on non-Gemini sites, full AX tree |

The reply to every action states the tier that actually ran (`tier`, `native`), so a caller
can distinguish a real native click from a DOM click. `cdp` failures **never** downgrade
silently to `dom` while reporting success; they either downgrade and set `native: false` or
fail with `debugger_unavailable`.

### D3 — One warm page agent per attached tab, nothing else

- Actions target **attached tabs only** (plus tabs the agent itself opened, which are
  auto-attached). Unattached tabs are refused with `tab_not_attached` — this is the
  safety property that makes driving a real profile acceptable.
- Cold path: `scripting.executeScript({ func })` — no manifest entry needed, one-shot.
- Warm path: the agent file is injected once (guarded by
  `Object.defineProperty(window, …, {enumerable: false})`) and then driven by
  `chrome.tabs.sendMessage`. It keeps **no** observers when idle, **no** DOM mutations
  outside an explicit `highlight` call, and **no** page-function patches.
- The agent self-evicts (disconnects) after 5 idle minutes; detach also clears its state.

### D4 — Refs, not selectors, are the model-facing handle

- `browser_snapshot` returns an **indexed interactive DOM** (`[ref=e12] role "name" state`),
  bounded (default 300 refs / 5 000 visited nodes) with `truncated` surfaced.
- `browser_read` returns **Markdown of pruned main content**, bounded by characters, with a
  continuation offset. It is the cheap, high-recall read; the snapshot is the precise act view.
- Refs live in a `WeakMap` + ordered array + **generation counter**. Any navigation, or a
  mutation burst beyond a threshold, bumps the generation; a stale ref returns
  `stale_ref` ("re-snapshot") and never resolves to a different element.
- CSS selectors remain accepted (`browser_click {selector}`) for callers that already know the
  page, but the documented happy path is read → snapshot → act-by-ref.

## Consequences

**Positive**

- Works on essentially any non-restricted site without an install-time permission wall.
- Gemini behaviour is untouched: same required host, same content script, same tools.
- Default path is CSP-proof, page-invisible, and fast (no debugger round trip).
- Failure modes become explicit: `permission_required`, `tab_not_attached`, `stale_ref`,
  `blocked`, `debugger_unavailable`, `truncated`, `unsupported_surface`.
- Multi-tab parallelism becomes natural: one in-flight action per tab, many tabs at once.

**Negative / accepted**

- A wildcard optional grant still asks for a big permission; the UX must explain it.
- The warm agent costs ~15–25 KB of parsed JS per attached tab, and must be revoked cleanly.
- The CDP tier is visibly intrusive (banner) and cannot be hidden.
- Closed shadow roots and cross-origin iframes remain partial: cross-origin frames need their
  own origin grant and `frameId` targeting; closed roots need the CDP tier. Both are reported
  as gaps rather than silently dropped.
- Adds a second targeting vocabulary (refs) next to the existing Gemini component handlers;
  the registry stays as the Gemini specialisation, not as the universal path.

## Alternatives rejected

| Alternative | Why rejected |
|---|---|
| `<all_urls>` static content script | Install-time warning, parsed on every page load, maximum clash surface, still needs `permissions` for the same origins in practice |
| `activeTab` only | Access dies on navigation/tab switch; cannot back a multi-step agent loop |
| CDP-only (like `dsh-browser-bridge`) | Yellow banner on every interaction, one-client-per-tab conflicts with DevTools, no graceful degradation |
| Make `CdpDriver` the universal driver | `chrome.debugger` is extension-scoped; a Playwright/CDP-port driver needs a separate browser instance and loses the logged-in real profile |
| Send raw HTML to the model | 30–100 k tokens per step, worse act accuracy than an indexed interactive DOM |
| Accessibility-tree-only snapshots | 0/21 accuracy on iframes and closed shadow roots after pruning to semantic nodes |
| Per-site adapter for every domain | Does not scale past a handful of sites; that is the thing being replaced |

## Implementation

See `docs/plans/2026-12-08-universal-site-control.md` (phases U0–U6, acceptance criteria, and
the test matrix). Nothing in this ADR changes the Gemini path until U3 lands.
