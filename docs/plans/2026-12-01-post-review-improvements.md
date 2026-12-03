# Timepass Improvements Plan — post-OVERALL-REVIEW

**Date:** 2026-12-01
**Context:** `OVERALL-REVIEW.md` scored the repo 4.5/10 (1 Critical, 8 High, ~14 Medium, ~10 Low).
All P0 items and the feasible P1 items were fixed the same day; this plan covers
what remains and what to build next. It supersedes the open items of
`docs/plans/2026-09-17-timepass-improvements.md` (several of which landed with
this fix round: `getMimeType`, `RetryHandler`, `connect()` semantics,
`innerHTML`, the CDP false-success stub, `--timeout`).

---

## 0. Baseline after the fix round (2026-12-01)

| Check | Status |
|---|---|
| `npm run typecheck` | ✅ clean |
| `npm run lint` (extension + src + dsh-plugin) | ✅ 0 problems |
| `npm test` | ✅ 97/97 |
| `npm run build` | ✅ tests excluded from `dist/` (enforced in CI) |
| `npm run dsh:check` | ✅ |
| `npm audit` | ✅ 0 vulnerabilities (SDK → 1.32.2, vitest → 5, vite added) |
| Git index | ✅ 2,270 artifacts untracked (`node_modules`, `dist`, session dumps, analysis trees); `.gitignore` extended |

**Findings register status:** C1, H1–H9 (all), M1–M10, M12–M14, L1–L4, L7–L10
fixed. **Open:** M11 (DOM-logic duplication), L5 (size caps), L6 (rich-text
typing), plus all P2 polish items below.

---

## W1 — Reliability & correctness (highest value, mostly small)

Goal: eliminate the remaining ways a turn can silently misbehave.

| # | Task | Finding | Size |
|---|---|---|---|
| 1.1 | **Replace `textContent +=` typing with `document.execCommand('insertText')` (fallback: `beforeinput`/`InputEvent` with `inputType: 'insertText'`)** in `extension/content.js` `simulateTyping`. Keep the existing chunking, resume-index, and relocation logic; only change how each chunk enters the editor. Validate against Quill (`rich-textarea`), plain `textarea`, and IME composition. | L6, §6.7 | M |
| 1.2 | **Poll-for-input instead of fixed 1.5s sleeps** in `file_upload` steps 6/9 (`extension/background.js`): poll `Runtime.evaluate` every 200ms up to 5s for the menu/input to appear. Cuts the happy-path upload latency by ~1s and the failure path stays bounded. | §6.6, §7 | S |
| 1.3 | **Validate `tabId`** on `tab_close`/`tab_switch`: reject `NaN`/`≤ 0` with a structured error instead of an unhandled rejection; answer `chrome.tabs.get` failures with "no such tab". | §5.2 | S |
| 1.4 | **Reconnect-storm guard**: gate `connectWebSocket()` behind a single in-flight promise so overlapping `setInterval` + backoff timers cannot stack probes/sockets (`extension/background.js:76-140`). | §6.6 | S |
| 1.5 | **Trim tab URL/status from WS error payloads** (keep full detail in the service-worker console). | §5.2 | S |
| 1.6 | **Size caps**: `readJsonFile` rejects > 10 MB before `JSON.parse` (`dsh-plugin/src/lib/artifacts.js`); `serializeSubtree` gets a node budget (e.g. 20k nodes → `truncated: true` marker) alongside the existing depth cap. | L5 | S |
| 1.7 | **`model`/`modelId` ambiguity**: drop `modelId` from `GeminiOptions` (or alias it explicitly) and document that model switching is currently a no-op in `content.js` — either wire the switch back up or stop advertising `--model` as functional. | prior plan, §6.1 | S |

**Acceptance:** existing suite green; new unit tests for 1.3/1.6; manual typing
checklist (below) run for 1.1.

---

## W2 — Performance budgets

Goal: stop the observer/scorer from janking long conversations.

| # | Task | Detail | Size |
|---|---|---|---|
| 2.1 | **Cap `DomReader.snapshot()`**: hard node budget (e.g. 3,000) + style-read budget already exists (`MAX_STYLE_READS_PER_SNAPSHOT`); record `truncated` so the differ can degrade instead of lie. | `extension/content.js` | M |
| 2.2 | **Broad-phase poll interval**: 600ms → 1s after the first stable second (adaptive, not fixed), trading negligible latency for ~40% fewer snapshots on long turns. | `extension/content.js` | S |
| 2.3 | **`AdaptiveStore.relocate()` candidate cap**: score at most N (e.g. 500) highest-visibility candidates instead of every document node; LCS DP stays but over a bounded set. | `src/components/adaptive/store.ts` + content twin | M |
| 2.4 | **Measure first**: add a lightweight `performance.mark` around snapshot/relocate and surface p95 in `extension_log` during a soak run, so 2.1–2.3 are validated rather than guessed. | §7 | S |

**Acceptance:** a 50-message conversation soak shows no >50ms main-thread task
attributable to Timepass during typing; observer still detects completion on
the standard fixtures.

---

## W3 — Extension architecture (the M11 project)

Goal: one source of truth for DOM logic; `content.js` stops being a 1,176-line
monolith that shadows `src/components/*`.

**Prerequisite:** the extension currently loads plain JS with no build step.
Introduce a minimal bundle step (esbuild is already in the tree via vitest;
promote it to a direct devDependency):

```
src/shared/dom/…   (TS: scoreNode, resolver, adaptive store, serialize)
       │  esbuild --format=iife
extension/generated/content.js   (committed or built in CI — decide via ADR)
extension/content.js             (thin: wiring, observer, typing)
```

Sequence:
1. **ADR** (docs/adr/0004-shared-dom-module.md): bundler choice, whether
   `extension/generated/` is committed (load-unpacked UX) or built by
   `npm run build` (CI enforces freshness).
2. Move `scoreNode`/`DomReader`/`AdaptiveStore` into `src/shared/` as TS with
   the existing unit tests; re-export for `src/components` consumers.
3. Delete the JS twins in `content.js`; keep the observer (narrow/broad
   phases) in content.js — it is the best-tested, most Gemini-specific code
   and should stay close to the page.
4. Add a CI step: `npm run build:extension` + diff check (if generated files
   are committed).

**Acceptance:** `grep -c scoreNode extension/` finds one definition; answer-root
+ dom-service + adaptive suites pass against the shared module; a manual
end-to-end ask still works.

**Size:** L (2–4 days). **Blocks:** nothing; do after W1/W2 so the move doesn't
churn twice.

---

## W4 — API & typing hygiene

| # | Task | Detail | Size |
|---|---|---|---|
| 4.1 | **Replace `as any` (≈30 sites in `src/`)** with the real action-payload/response types; introduce `ActionMap` (action name → payload/response pair) so `executeAction<'inject_and_send'>` is typed end-to-end. This also types `stream_delta`/`turn_complete` events. | `src/driver/driver.interface.ts` | M |
| 4.2 | **`registerComponent(handler: any)`** → generic `registerComponent<T extends ComponentHandler>(handler: T)`. Decide the registry's fate (see 4.4). | §6.1 | S |
| 4.3 | **Merge `uploadFiles` vs `askWithFiles`**: one internal `_upload(paths)` used by both; `askWithFiles` = upload + `ask`. Removes the payload-shape drift (`filePaths` array vs sequential singles). | §6.1 | S |
| 4.4 | **Registry: wire or deprecate.** The class stays (public export), but decide: (a) deprecate in JSDoc + removal major, or (b) give it a real job — e.g. MCP tool handlers register through it. Pick one in the next minor; don't leave it half-alive. | M10 remainder | S (decision) |
| 4.5 | **`stealth-patcher.ts` fate**: zero importers since the CDP rewrite. Either delete it with the CDP story (4.6) or park it under `src/driver/cdp/` with a README line saying it's for the future CDP driver. | hygiene | S |
| 4.6 | **CDP driver decision (ADR):** implement minimal CDP dispatch (Puppeteer-protocol over `chrome.debugger`) **or** remove `CdpDriver` from public exports in the next major. The throwing stub is honest; carrying it forever isn't. | H5 aftermath | S (decision) |

---

## W5 — Testing

| # | Task | Detail | Size |
|---|---|---|---|
| 5.1 | **Integration test: wire `dsh-plugin/scratch/fake-extension.mjs` into vitest** — start `ExtensionDriver`, connect the fake extension, assert a full ask round-trip incl. `stream_delta`/`turn_complete` relays and the timeout path. This is the only test that exercises the real WS wire. | P1 #19 | M |
| 5.2 | **background.js handler tests**: extract pure decision helpers (`normalizeGeminiUrl`, cookie validation, activeTurn guard predicate) into `extension/lib/` (importable by vitest) and cover them; leave side-effecting chrome calls thin. | coverage gap | M |
| 5.3 | **Coverage thresholds**: add `@vitest/coverage-v8`; start with *report-only* to establish the baseline, then ratchet `lines` (e.g. start at measured −5%) so coverage can only slip so far. | P1 #18 remainder | S |
| 5.4 | **Manual E2E checklist** (docs): fresh-profile load, ask/stream/observe/screenshot/upload/cookies-restore, freeze-recovery drill (kill the tab mid-turn), `--new-chat` navigation, `TIMEPASS_WS_TOKEN` handshake. Run before each release. | release gate | S |
| 5.5 | **Race coverage for the new guard**: concurrent `inject_and_send` rejection (M8) and late `turn_complete` after reply-clears-arm — currently exercised only indirectly. | regression guard | S |

---

## W6 — DX, docs, release

| # | Task | Detail | Size |
|---|---|---|---|
| 6.1 | **Popup upgrade** (`extension/popup.html`): show `lastError`, a connect/disconnect toggle (set `timepassWsToken` + force reconnect), tab list, and a light theme. Today it's dark-only status text and `lastError` is stored but never shown. | §3.2, W7 | M |
| 6.2 | **TTY-aware output**: gate ANSI on `process.stdout.isTTY` (the driver's colour helper already exists; make CLI errors/tables respect NO_COLOR). | §3.2 | S |
| 6.3 | **`adapter-loader.js` order**: try `dist/index.js` first when `tsx` is absent (detect via `process.execArgv`/`import.meta` try/catch), keeping source-first only under tsx — removes the confusing first-failure in packaged harnesses. | §6.8 | S |
| 6.4 | **Release engineering**: `npm pack` dry-run in CI, extension zip script (`npm run pack:extension`), CHANGELOG.md + semver policy, `files` whitelist in package.json (ship `dist/`, `extension/`, README — not docs/plans or analysis trees). | missing | M |
| 6.5 | **CONTRIBUTING.md**: the five-command bar (typecheck/lint/test/build/dsh:check), how to load the extension, how to run the fake-extension harness. | missing | S |
| 6.6 | **Archive `CODE-REVIEW.md`** into `docs/history/` with a header pointing at `OVERALL-REVIEW.md` — two living review docs invite drift. | hygiene | S |
| 6.7 | **Async I/O in CLI** (`writeFileSync` → `await fs.promises`): correctness-neutral; only worth it if6.4 adds a programmatic API on top. | §3.2 | S (defer) |

---

## W7 — Security follow-ups

| # | Task | Detail | Size |
|---|---|---|---|
| 7.1 | **Token UX**: today `TIMEPASS_WS_TOKEN` requires pasting into the service-worker console. Add a popup field that writes `chrome.storage.local.timepassWsToken` and reconnects (pairs with 6.1). | H4 remainder | M |
| 7.2 | **WS message limits**: cap inbound payload size (e.g. 1 MB) and per-second message rate in `ExtensionDriver` — the extension already rate-limits logs; the server side doesn't limit anything. | defense in depth | S |
| 7.3 | **Cookie domain scoping**: document (done in README) + consider refusing `cookies-restore` for hosts outside `host_permissions` with an explicit error instead of a partial wipe. | M1 aftermath | S |
| 7.4 | **Dependabot** for npm + GitHub Actions; CI already fails on `npm ci` with a stale lockfile. | supply chain | S |

---

## Recommended sequencing

```
Week 1   W1 (1.1–1.7) + W6.5 + W6.6        ← small, high-value, no deps
Week 2   W5.1 + W5.2 + W5.5                ← lock in today's fixes with tests
Week 3   W2 + W4.1–4.3                     ← perf + types while tests hold the line
Week 4+  W3 (ADR → shared module → delete twins)   ← the one big refactor
Backlog  W6.1/7.1 (popup+token), W6.4 (release), W4.4/4.6 (decisions), W7.2–7.4
```

Rules of thumb:
- **Nothing in W3 lands without W5.1** — the integration test is the safety net
  for moving DOM code.
- **Decisions (4.4, 4.6) are cheap now, expensive later** — schedule them even
  if the code work slips.
- **Every workstream keeps the five-command bar green**; CI enforces it.

---

## Out of scope (explicit non-goals)

- **Multi-browser support** (Firefox/Safari): MV3 divergence + no `chrome.debugger`
  equivalent — revisit only if the CDP driver (4.6) lands.
- **Cloud/remote bridge**: the whole design assumes localhost trust; a remote
  mode needs auth, TLS, and a threat model rewrite.
- **Replacing the observer with Gemini API polling**: defeats the product premise
  (real browser session, real stealth profile).
- **Full rich-text fidelity in typing** (formatting preservation): 1.1 targets
  correct *plain-text* insertion + IME; preserving markdown structure inside
  Quill is a separate project.

---

## Verification bar (applies to every PR in this plan)

```bash
npm run typecheck && npm run lint && npm test && npm run build && npm run dsh:check
find dist -name '*.test.*' | grep -q . && exit 1   # CI does this for you
```
