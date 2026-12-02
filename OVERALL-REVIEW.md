# Timepass — Overall App, Code & All-Dimensions Review

**Date:** 2026-12-01 · **Branch:** `arena/71138087-timepass` (from `20251dd`) · **Scope:** `src/` (TS SDK/CLI/MCP), `extension/` (MV3), `dsh-plugin/` (Cordis), repo hygiene, docs, deps
**Method:** full read of every source file (~6,373 lines), plus live verification: `tsc --noEmit`, `npm run build`, `npm test`, `npm run lint`, `npm audit`, `npm ls`, `git ls-files`, targeted greps. Findings marked **verified** were reproduced at runtime; the rest are statically traced.
**Supersedes:** `CODE-REVIEW.md` (which claimed 83/83 tests green and no `.gitignore` — both now stale; see §12).

---

## 1. Executive summary

Timepass is a genuinely clever idea executed with uneven discipline. The core insight — drive Gemini inside the user's *real* Chrome profile via a small MV3 extension + local WebSocket bridge, instead of fighting bot detection with headless automation — is sound and, in places, implemented with real care (freeze watchdog, stop-button completion signal, answer-root extraction, partial-answer labelling). The `dsh-plugin` library code is the best-written part of the repo.

But the repo is currently **not shippable**: the build is broken, 11 of 97 tests fail, the MCP server cannot even compile (missing dependency), the CLI silently succeeds on unknown commands, `--new-chat` does not work, the CDP driver lies about success, and **2,164 files under `node_modules/` plus live cookie/session artifacts are committed to git**. The WebSocket bridge has no authentication, and the extension requests `<all_urls>` + `debugger` + `cookies` — a combination that turns any local-process compromise into full profile compromise.

| Dimension | Score /10 | One-line verdict |
|---|---|---|
| Product / feature completeness | 6 | Core ask/stream/screenshot/cookies/upload work; model switch, streaming, `--new-chat`, CDP, MCP observe are stubbed or broken |
| Architecture | 6 | Clean adapter/driver seam on paper; in practice dead registry, stub CDP, single-socket bottleneck |
| Code quality / maintainability | 5 | Excellent pure modules (`answer-root.js`, `dsh-plugin/lib/`) buried in monoliths + duplication + `any` abuse |
| Security | 3 | Unauthenticated WS bridge, over-broad manifest, plaintext cookies in repo, `innerHTML` injection |
| Performance | 5 | Sensible caps in the right places; polling + full-DOM scoring + sleeps will jank on large chats |
| Reliability / error handling | 4 | Freeze recovery is a highlight; timeouts disagree across layers; silent failures everywhere |
| Testing | 5 | Good unit coverage of pure logic; zero coverage of CLI/MCP/CDP/background/content; 11 tests currently red |
| UX / DX | 4 | Help lies, unknown commands "succeed", screenshot hijacks the window, no `--timeout` flag |
| Docs | 6 | ADRs + plans are good; README is stale and over-claims ("zero-dependency") |
| Repo hygiene / DevOps | 2 | `node_modules` + `dist` + secrets committed; no CI; no coverage gate; lint covers only `extension/` |
| **Overall** | **4.5** | **Strong concept, fragile execution. Fix P0s before any release or sharing.** |

**Counts:** 1 Critical (repo/secrets), 8 High, ~14 Medium, ~10 Low. Full register in §11; fix order in §13.

---

## 2. What the app is (architecture at a glance)

```
CLI (src/cli.ts) ─┐
MCP server (src/mcp/) ─┼─► GeminiAdapter (src/adapter/gemini-adapter.ts)
dsh-plugin tools ─┘              │  BrowserDriver interface
                                 ▼
                    ExtensionDriver (WS *server* :9876)   CdpDriver (stub)
                                 │  JSON {id, action, payload}
                                 ▼
                    extension/background.js (service worker)
                                 │  chrome.tabs.sendMessage / chrome.debugger
                                 ▼
                    extension/content.js (gemini.google.com only)
                                 │  DOM typing, send-click, response observer
                                 ▼
                    Gemini web UI (response-container, rich-textarea, …)
```

- **Node side:** `GeminiAdapter` is a thin facade — every method builds an `{action, payload}` and awaits `driver.executeAction()`. `ExtensionDriver` runs a `ws` server, holds one `clientSocket`, correlates replies by `id`, and forwards `stream_delta` / `turn_complete` / `extension_log` events.
- **Extension side:** `background.js` owns tabs, tab groups, screenshots, cookies, file upload (via `chrome.debugger` + `DOM.setFileInputFiles`), and a freeze watchdog. `content.js` owns typing simulation, send-button discovery, and the two-phase (narrow → broad) response observer. `answer-root.js` is a small, pure, testable helper for picking the element that holds a whole answer.
- **Satellites:** MCP server (`src/mcp/`) exposes 8 tools over stdio; `dsh-plugin/` exposes the same bridge as Cordis `gemini_*` tools with a lazy, shared bridge (`bridge.js`) and pure helpers (`lib/`).

**What works well:** the narrow→broad observer (stop-button signal + DOM-diff fallback), the freeze watchdog (silence = freeze, not slowness), the `ASYNC_ACTIONS` no-redispatch guard in `background.js`, `timeoutOutcome` partial labelling in `answer-root.js`, and the dsh-plugin's lazy shared bridge with actionable error rewriting.

---

## 3. App / product review

### 3.1 Feature completeness

| Feature | Status | Evidence |
|---|---|---|
| `ask` / `stream` | ⚠️ Half-broken | `cli.ts:258-274` calls `adapter.ask(..., {onChunk})`, but `gemini-adapter.ts:63-91` **ignores `onChunk` entirely** and never subscribes to `stream_delta`. "Streaming" is actually a blocking wait. Tests expect an `adapter.stream()` method that **does not exist** (see §8). |
| `--model flash/pro/thinking` | ❌ No-op | Adapter sends `model` in payload; `content.js` has the model switch **commented out** ("disabled for iterative stability"). CLI accepts any string via `as any` (`cli.ts:56`) with no validation — a typo is silently ignored. |
| `--new-chat` | ❌ Broken | Adapter sets `payload.url = 'https://gemini.google.com/app'` (`gemini-adapter.ts:67`); `getOrCreateGeminiTab` only uses `targetUrl` when *creating* a tab (`background.js:134-157`). If a Gemini tab exists (the normal case), nothing navigates — the prompt lands in the **existing conversation**. Silent context contamination. |
| Screenshot | ⚠️ Works, hostile | Maximizes + focuses the user's window and never restores it (`background.js:268-276`). No way to capture without stealing focus. |
| DOM dump | ⚠️ Works | `serializeSubtree` is solid, but no size cap and `maxDepth` from MCP is never forwarded (§6). |
| Cookies backup/restore | ⚠️ Works, dangerous | Dumps *all* cookies incl. session tokens to plaintext `cookies.json` in repo root; restore wipes the domain first, then sets — no validation of the replacement (§5). |
| File upload | ⚠️ Fragile | 200+ lines of copy-pasted shadow-DOM search (×3) + `chrome.debugger` attach/detach with no `finally` (§6). |
| History read/select | ✅ Works | Best-effort sidebar scrape; reasonable. |
| Tabs / groups | ⚠️ Gemini-only | `tab_list` filters to `gemini.google.com/*`; `tab-switch` works but screenshot still hijacks. |
| MCP `browser_observe` | ❌ Fake | Advertised as "observe until complete"; implementation returns `getPageInfo()` (`mcp/tools.ts:28-32`). |
| CDP driver | ❌ Stub that lies | `executeAction` returns `{success: true, data: undefined}` for *every* action (`cdp-driver.ts:18-21`). Any `driver:'cdp'` caller gets false success with empty data. |
| `test-upload` CLI command | ❌ Advertised, missing | Listed in `--help` (`cli.ts:23`); no handler exists — falls through to the `else` branch and writes an **empty** `response.md`, exiting 0. |

### 3.2 UX / DX issues

- **Unknown commands succeed silently.** The final `else` (`cli.ts:241-276`) treats *any* unrecognized command as `ask`/`stream` with `prompt = argument` (possibly `undefined`), writes an empty `response.md`, and exits 0. `timepass test-upload`, `timepass askk "..."`, `timepass --help` all "succeed" with no output. This is the single most user-hostile bug in the CLI.
- **Help lies.** `test-upload` doesn't exist; `--new-chat` "applies to ask-files" (no such command); README says `npx tsx src/cli.ts` while `package.json` defines a `bin` (`dist/cli.js`) that is never mentioned.
- **No `--timeout` flag**, yet error text and dsh-plugin docs reference one. Users cannot tune the 60s budget that governs every ask.
- **Sync I/O everywhere** (`writeFileSync`, `readFileSync`, `existsSync` ×11 in `cli.ts` + adapter). Fine for a CLI, but `cookies-restore` reads the whole file synchronously with no size cap.
- **Extension popup** (`popup.html`) is status-only: no connect/disconnect action, no tab list, no error detail (`lastError` is stored but never shown). Dark-only, no keyboard/labels.
- **No TTY/color detection** — ANSI codes are emitted unconditionally (`extension-driver.ts:36-44`).

---

## 4. Architecture review

**Strengths.** The `BrowserDriver` seam (`driver.interface.ts`) is the right abstraction. `answer-root.js` extracted for testability is exactly how browser code should be structured. The dsh-plugin's one-bridge-per-fiber rule correctly models "the browser is a single shared resource."

**Problems.**

1. **Dead abstraction layers.** `GeminiAdapter` constructs a `ComponentRegistry` with 5 handlers and a `RetryHandler` (`gemini-adapter.ts:41-51`) — and then **never uses either**. Every method goes straight to `driver.executeAction`. `registry`/`retryHandler` are write-only. ~765 lines under `src/components/` (prompt-input, send-button, model-picker, image-uploader, response-streamer, element-resolver, adaptive store, ref-map) are either dead or duplicated in `content.js` (see §7). The ADR-0001 "dual-driver" promise is half-kept: `CdpDriver` is a 28-line stub.
2. **Single-socket bottleneck.** `ExtensionDriver` holds exactly one `clientSocket`; a second extension connection silently overwrites the first (`extension-driver.ts:22`). No queue, no backpressure, no multi-client support — so CLI + MCP + dsh-plugin cannot share a bridge; they fight over port 9876 (the dsh-plugin even has a dedicated error message for this). The plan doc (`docs/PLAN-v1-gemini-scope.md`) already flags window-per-session isolation as deferred v2 — correct, but it means the current design is single-user-single-process only.
3. **Timeout incoherence.** Four different budgets govern one ask: adapter default 60s, driver hardcoded 60s, content `timeoutMs` 60s (narrow 45s + broad remainder), dsh-plugin default **120s**. The dsh-plugin's 120s can never be honored because the driver abandons the request at 60s (§6). The freeze watchdog adds a fifth timeline (20s silence + 45s recovery) that can itself exceed the caller's budget.
4. **No reconnect on the Node side.** `ExtensionDriver.connect()` resolves after 10s even if the extension never connects (`extension-driver.ts:73-79`), and `executeAction` then fails with "not connected" — or worse, if the socket drops mid-turn, pending requests hang until the 60s timer. The extension reconnects with backoff; the server does not.
5. **God files.** `content.js` (1,146 lines) and `background.js` (794) each own 5+ responsibilities. `dsh-plugin/src/tools.js` (1,038) is the same. These are the files where every bug in §6 lives.

---

## 5. Security review

### 5.1 Critical / High

| # | Severity | Finding | Location |
|---|---|---|---|
| S1 | **Critical** | **Live session artifacts committed to git.** `cookies.json` (with `COMPASS` token-like values), `history.json`, `screenshot.png`, `.timepass/screenshots/*.png` are tracked; **2,164 `node_modules/` files and `dist/` are tracked**. `.gitignore` exists but does not list `cookies.json`/`screenshot.png`/`history.json`/`dom-tree.json`/`.timepass/` — and gitignore cannot untrack already-committed files. Next `cookies-get` on a logged-in session commits `__Secure-1PSID` session tokens. | repo root, `git ls-files` (verified) |
| S2 | **High** | **Unauthenticated WebSocket bridge.** `new WebSocketServer({port: 9876})` with no `verifyClient`, no token, no Origin check. Any local process can connect and issue `cookies:get` (exfiltrate session cookies), `tab_close`, `click_button` (arbitrary selector click), or `file_upload` (read arbitrary local files into Gemini). Any website can also attempt CSWSH to `ws://127.0.0.1:9876` from the victim's browser. | `extension-driver.ts:18`, `background.js:105` |
| S3 | **High** | **Over-broad manifest.** `host_permissions: ["<all_urls>"]` + `debugger` + `cookies` + `scripting` + `tabs`. Content scripts only run on `gemini.google.com`, so `<all_urls>` is unnecessary; `debugger` (file upload) is the most powerful permission Chrome offers and shows a persistent infobar. `contextMenus` is declared but unused. | `extension/manifest.json:4-18` |
| S4 | **High** | **Cookie backup written world-readable.** `writeArtifact` uses default `0644`; cookie backups land in `.timepass/transcripts/` (also tracked). Should be `0600` and gitignored. | `dsh-plugin/src/lib/artifacts.js:20` |
| S5 | **High** | **`innerHTML = text` injection.** `PromptInputHandler.execute` assigns user prompt text via `innerHTML` (`prompt-input.ts:30`). Local-only, but a prompt containing HTML/JS is parsed as markup in the page context. Use `textContent`. | `src/components/prompt-input.ts:30` |
| S6 | **High** | **Unvalidated arbitrary actions.** `click_button` accepts any CSS selector from the WS client and clicks it; `tab_create` accepts any URL; `file_upload` accepts any absolute path. Combined with S2, any local process gets full browser control. | `background.js` (`click_button`, `tab_create`, `file_upload`) |

### 5.2 Medium / Low

- **Cookie restore deletes before validating** (`background.js:773-794`): wipes the domain's cookies, then sets from payload with no schema check — a malformed backup leaves the user logged out with no recovery.
- **Error messages leak tab URL/status** to the WS client (`background.js` catch block) — low risk locally, but worth trimming.
- **No input validation on `tabId`** (`tab_close`/`tab_switch` accept any number; `tab_close` with `0`/`NaN` throws an unhandled rejection).
- **Dependency vulnerabilities** (§9): MCP SDK (high), `body-parser` (high), `cross-spawn` (critical, Windows), `brace-expansion` (high). `npm audit fix` available for most.
- **Positive:** log rate-limiting (20/s) in both extension files prevents log-flood DoS; `click_button` does validate non-empty selector; dsh-plugin cookie tools are **opt-in** (`enableCookieTools: false` default) — good default.

---

## 6. Code review (per module)

### 6.1 `src/adapter/gemini-adapter.ts` (287 lines)

- **`ask()` drops `partial` and `images`.** Content script returns `{partial, text, chatId}`; adapter returns only `{chatId, text, images: []}` (`:83-87`). A timed-out partial answer is indistinguishable from a complete one — the exact failure `timeoutOutcome` was designed to prevent. Tests catch this (2 failing).
- **`dumpDom()` doesn't handle the unwrapped outline.** Returns `res.data.result`; when the driver replies with the outline directly, returns `undefined` (1 failing test). One-line fix: `return res.data.result ?? res.data`.
- **`onChunk` ignored; no `stream()` method.** `GeminiOptions.onChunk` is dead. The adapter never calls `driver.onEvent('stream_delta', …)`, so even if the driver forwarded deltas, nothing consumes them. CLI `stream` is a blocking `ask` with a callback that never fires.
- **`registerComponent(handler: any)`** — untyped public API; `any` abuse throughout (20+ `as any` / `: any` in `src/`).
- **`askWithFiles` verification checks the wrong thing.** It verifies `fileInputs > 0` via `get_page_info`, but the file input exists *before* upload (it's the hidden input). The check cannot fail, so a failed upload is only caught by the upload reply itself. (Pre-existing finding #6 in `CODE-REVIEW.md`, still open.)
- **`uploadFiles` vs `askWithFiles` duplication** — two paths, one action, subtly different payloads (`filePaths` vs sequential single uploads).

### 6.2 `src/driver/extension-driver.ts` (128 lines)

- **Hardcoded 60s timeout ignores the caller.** `executeAction` always times out at 60,000ms (`:107`), regardless of `payload.timeoutMs`. Tests expect budget+grace semantics (3 failing). A 120s dsh-plugin ask is abandoned at 60s; a 1s ask hangs for 60s.
- **Timer never cleared.** The `setTimeout` handle is discarded; every action leaves a 60s timer alive. Long-lived MCP/dsh processes accumulate timers (memory + prevents clean exit — finding #13 in old review, still open).
- **`connect()` resolves on timeout even with no client** (`:73-79`). Callers cannot distinguish "connected" from "gave up waiting." `adapter.connect()` then succeeds, and the first action fails opaquely.
- **No `offEvent`.** Tests call `driver.offEvent(...)` (FakeDriver implements it); the real driver doesn't. Listener leaks are unfixable by callers.
- **Single `clientSocket`, no reconnect, no ping/pong handling** (pings are ignored, not answered).

### 6.3 `src/driver/cdp-driver.ts` + `stealth-patcher.ts`

- `CdpDriver` is a **false-success stub**: `connect()` logs and resolves; `executeAction` returns `{success: true, data: undefined}`. This is worse than throwing — every adapter method will either return `undefined` data or throw a confusing downstream error. `getStealthScripts()` is never called anywhere. Either implement CDP or make the stub throw `NotImplementedError`.

### 6.4 `src/cli.ts` (302 lines)

- **Unknown command → silent success** (§3.2). Must validate against a command set and exit 1 with usage.
- **`ask-with-files` parses flags as file paths.** `args.slice(2)` includes `--model`, `pro`, `--new-chat` as "files" (`:224`). `timepass ask-with-files "q" f.txt --model pro` tries to upload files named `--model` and `pro`. Must filter `--*` and consume `--model <value>`.
- **`getMimeType()` is dead code** (defined `:289`, never called). `file-upload` doesn't use it — the extension reads files via `DOM.setFileInputFiles` with absolute paths, so MIME is irrelevant.
- **`model` unvalidated** (`as any`, `:56`). `--model banana` is accepted and silently ignored (model switch disabled anyway).
- **No `--timeout` flag** despite docs/error text referencing it.
- **Sync I/O** (§3.2) + `process.exit()` inside `try` (bypasses `adapter.close()` cleanup on the success path? Actually `close()` is awaited before `exit(0)` — fine — but `exit()` inside `try` skips `finally`-style guarantees; prefer `return` + exit code).

### 6.5 `src/mcp/` (server + tools)

- **Cannot build.** `@modelcontextprotocol/sdk` is declared but **not installed** (`npm ls`: UNMET DEPENDENCY; `node_modules/@modelcontextprotocol` missing). `tsc` fails on all three imports. The MCP server has never run in this checkout.
- **`browser_observe` is fake** (§3.1). **`browser_dom_snapshot` ignores `maxDepth`** (advertised in schema, never forwarded). **`browser_navigate` just creates a tab** (no navigation of existing tab). **`browser_screenshot` truncates the data URL** to 120 chars — useless to a caller.
- **Server swallows connect failure** (`server.ts:7`: `.catch(() => {})`) and never closes the adapter — port 9876 leaks for the process lifetime.
- **No input validation** on any tool (`args.query as string` etc.). An empty query reaches the browser.

### 6.6 `extension/background.js` (794 lines)

- **File upload: 200 lines, triple copy-paste, no `finally`.** The shadow-DOM search function is pasted 3×; `debuggerAttached` is tracked manually and detached on each success path, but any throw between `attach` and `detach` relies on the outer catch — which detaches `{tabId: tab.id}` (correct) but the success paths detach `debuggee` (same thing) — fragile and hard to reason about. Extract one `findFileInput(debuggee)` helper + `try/finally`.
- **Reconnect storm risk.** `setInterval(2000)` + `setTimeout(backoff)` can stack multiple `connectWebSocket()` calls; `connectWebSocket` guards on `ws.readyState` but the pre-flight `fetch` probe (800ms) is async — two intervals can both pass the guard before either sets `ws`. Duplicate sockets; stale `onclose` sets `ws = null` only if `ws === socket` (good) but `onerror` unconditionally sets status disconnected.
- **Single global `activeTurn`.** Concurrent `inject_and_send` calls clobber each other; the freeze watchdog will reload the wrong tab. No queue.
- **Screenshot hijack** (§3.1). Also `captureVisibleTab` requires the window focused — the 200ms sleep is a race.
- **Cookie restore deletes first** (§5.2).
- **Positive:** `ASYNC_ACTIONS` guard, `sendMessageWithRetry` re-injection ordering (`answer-root.js` before `content.js`), freeze watchdog design, log rate limiting.

### 6.7 `extension/content.js` (1,146 lines)

- **Monolith + duplication.** `DomReader`/`scoreNode`/`DomDiffer`/`CompletionHeuristic`/`ResponseExtractor` duplicate `src/components/dom-service.ts` + `element-resolver.ts` + `adaptive/store.ts` logic in JS. Two implementations of the same scoring will drift (they already differ subtly: `scoreNode` in content.js takes `(el, rect)`, in dom-service.ts takes `(node)`).
- **`simulateTyping` uses `textContent += chunk`.** Destroys rich-text structure, breaks IME/composition, doesn't handle Quill's internal model. Works "well enough" for plain text; will corrupt formatted prompts. The relocation logic (5 retries, resume index) is good.
- **`findSendButton` doesn't check disabled.** Clicking a disabled send button is a no-op that looks like success; the observer then waits the full timeout.
- **Observer is the best code in the extension** — narrow phase with pinned container + stop-button signal, broad phase with DOM-diff + copy-signal + gap-aware stability. The comments explaining *why* (pinning, single budget, gap ≠ stability) are excellent. Keep this pattern; just split the file.
- **Performance:** `DomReader.snapshot()` walks up to 5,000 nodes + up to 2,000 `getComputedStyle` calls every 600ms. On a long chat this is a jank source. `AdaptiveStore.relocate()` scores *every* document node synchronously with LCS DP — O(n·m) on the main thread during typing.
- **Positive:** heartbeat/beat throttling, `renderFingerprint` (text + node count), gap-aware `stableRun` reset, labelled partial timeouts.

### 6.8 `dsh-plugin/` (1,700 lines)

- **Best-written code in the repo.** `lib/` (paths, text, tree, session, artifacts) is pure, JSDoc'd, and unit-tested (58 tests, all green). `bridge.js` lazy-connect + shared in-flight connect + actionable error rewriting is exactly right.
- **Timeout default 120s exceeds the driver's 60s cap** (`config.js:38` vs `extension-driver.ts:107`). Long answers are abandoned at 60s and the plugin reports a timeout the user didn't configure. Must align (fix driver first, then this).
- **Cookie artifacts `0644`** (§5.1 S4). `readJsonFile` has no size cap (a huge backup is read fully into memory).
- **`adapter-loader.js` prefers `src/index.ts`** (requires tsx runtime) over `dist/index.js`. In a packaged harness without tsx, the first candidate fails with a confusing import error before falling back. Prefer `dist/` first, or check for tsx availability.
- **`tools.js` (1,038 lines)** is a god file; the `gemini_*` tool definitions + command + status rendering could split. `requireText`/`requireList` validation is good.

---

## 7. Performance review

| Area | Finding | Impact |
|---|---|---|
| `content.js` polling | `snapshot()` every 600ms: TreeWalker over ≤5,000 nodes + ≤2,000 `getComputedStyle` + `innerText` layout thrash | Jank on long chats; battery. Mitigate: snapshot only the pinned container in narrow phase (already done), throttle broad phase to 1s, cache computed styles. |
| `AdaptiveStore.relocate()` | Scores every node with LCS DP (`timepassSeqRatio`) synchronously | Main-thread freeze on large DOMs during typing. Mitigate: sample candidates (visible + clickable only), cap at ~500 nodes, or move to idle callback. |
| File upload | Two `1500ms` sleeps + debugger round-trips per attempt; up to 11 steps | ~3s minimum even on the happy path. Mitigate: poll for the input with backoff instead of fixed sleeps. |
| `serializeSubtree` | No node cap; depth 10 on a full page can be MBs of JSON over WS | WS message blowup; `dom-tree.json` in repo root suggests real dumps. Add node cap (e.g. 10k) + truncation flag. |
| CLI sync I/O | `writeFileSync` of full DOM/screenshot/cookies | Blocks event loop; fine for CLI, but screenshot base64 decode + write of a 378KB PNG is synchronous. Use async. |
| Log forwarding | 20/s cap is good; but `JSON.stringify` of arbitrary objects per log line | Minor CPU. Fine. |
| `DomDiffer.diff` | Builds a `Map` of all nodes every poll | O(n) per poll; acceptable given caps. |

No benchmarks, no profiling data, no performance budgets in the repo. The caps that exist (5,000 nodes / 2,000 style reads / 40k chars / 20 logs/s) show the author thought about bounds — good instinct, just incomplete.

---

## 8. Testing review

**Verified state:** `npm test` → **86 passed / 11 failed (97 total)**. `tsc --noEmit` → **10 errors**. `npm run build` → **fails** (same errors). `npm run lint` → clean (but only covers `extension/`).

### 8.1 What the 11 failures mean

The tests are **ahead of the implementation** — they describe features that were removed or never landed:

| Failure | Cause |
|---|---|
| 5× `adapter.stream is not a function` | Tests expect `GeminiAdapter.stream()` with `onChunk` + event racing; implementation has no `stream()` method. |
| 2× `partial` flag missing | Tests expect `ask()` to propagate `partial: true/false`; implementation drops it. |
| 1× `dumpDom` unwrapped outline | Tests expect fallback to `res.data` when `result` is absent; implementation returns `undefined`. |
| 3× driver timeout semantics | Tests expect budget+grace (e.g. 120s caller → ~135s driver timeout); implementation hardcodes 60s. |

This is a **test-implementation drift** situation. Either the implementation regressed (stream/partial/timeout were removed) or the tests were written aspirationally and never made green. Either way, **the build cannot succeed while tests are in `src/`** because `tsconfig.json` includes `src/**/*` with no test exclusion — `tsc` compiles `*.test.ts` into `dist/` (verified: `dist/` contains `*.test.js`). Fix: exclude tests from build (`"exclude": ["**/*.test.ts"]`) and implement the missing features (they're all small: `stream()` is ~40 lines, `partial` is 2 lines, `dumpDom` fallback is 1 line, driver timeout is ~5 lines).

### 8.2 Coverage gaps

| Area | Tests | Verdict |
|---|---|---|
| `extension/answer-root.js` | 16 | ✅ Excellent — pure, well-tested |
| `dsh-plugin/lib/*` | 58 | ✅ Excellent |
| `src/components/dom-service`, `registry` | 5 | ⚠️ Trivial (one happy-path each) |
| `src/adapter`, `src/driver` | 18 (11 failing) | ⚠️ Tests exist but implementation drifted |
| `src/cli.ts`, `src/mcp/*`, `cdp-driver`, `retry-handler`, `model-picker`, `prompt-input`, `element-resolver`, `adaptive/store` | 0 | ❌ Untested |
| `extension/background.js`, `content.js` | 0 (except answer-root) | ❌ Untested — the two largest, buggiest files have no tests |
| `dsh-plugin/src/bridge.js`, `tools.js`, `config.js` | 0 | ❌ Untested (only `lib/` is) |

**No coverage thresholds, no CI, no `--coverage` in `vitest.config.ts`.** The `eslint` script only lints `extension/`; `src/` (TS) and `dsh-plugin/` (JS) have no lint. Two eslint configs coexist (`.eslintrc.cjs` legacy + `eslint.config.cjs` flat) — the legacy one is dead weight.

### 8.3 Test quality notes

- Fake timers + `advanceTimersByTimeAsync` in driver/adapter tests are well-written and pin real race conditions (late reply, stale `turn_complete` clobber). This is good test design — the implementation just needs to catch up.
- `FakeDriver` in adapter tests implements `offEvent`, which the real driver lacks — the fake is *better* than the real thing. Align them.
- No integration/e2e tests (would need a fake extension WS client — `dsh-plugin/scratch/fake-extension.mjs` already exists for this; wire it into vitest).

---

## 9. Dependency / supply-chain review

**Verified:** `npm ls` → `UNMET DEPENDENCY @modelcontextprotocol/sdk@^1.30.0`. `npm audit` → 1 critical, 4+ high, several moderate.

| Package | Issue | Fix |
|---|---|---|
| `@modelcontextprotocol/sdk@1.30.0` | Declared, **not installed**; 6 high-severity advisories (session fixation, memory exhaustion, token confusion) | `npm install` (or remove MCP if unused); upgrade to latest |
| `ws@8.21.3` | No known criticals; used for the bridge | Keep; add `verifyClient` (S2) |
| `vitest@2.1.9` | Moderate (mocker path traversal, code injection) | Upgrade to vitest 5 (breaking) or pin |
| `body-parser`, `cross-spawn`, `brace-expansion` (transitive) | High/critical DoS + Windows command injection | `npm audit fix` |
| `typescript@5.9.3`, `tsx`, `eslint@10` | Current | Keep |
| `dsh-plugin` peerDeps (`@deepseek-ai/cordis` etc.) | `*` ranges — unpinned, uninstalled in this repo | Pin or document; `dsh:check` passes only because `checkJs: false` |

**README claims "zero-dependency"** — false. Runtime deps are `ws` + `@modelcontextprotocol/sdk` (devDeps: TS, tsx, vitest, eslint). Either fix the claim or the deps.

---

## 10. Docs review

| Doc | Verdict |
|---|---|
| `README.md` | ⚠️ Stale. "Zero-dependency" false; `npx tsx` vs `bin` confusion; no MCP/dsh-plugin mention; no `--new-chat` bug warning; no extension-load troubleshooting; documents `file-upload` but not `ask-with-files`/`tab-*`/`click-button`/`get-page-info`. |
| `CODE-REVIEW.md` | ✅ Excellent review, now stale. Claims 83/83 green (now 86/97), no `.gitignore` (now exists but insufficient), and several findings since fixed (`ASYNC_ACTIONS`, partial labelling in content.js, `answer-root.js` extraction). Needs an update or archive note. |
| `docs/adr/0001-0003` | ✅ Good ADRs. ADR-0001 promises dual-driver; CDP is a stub — ADR should note the gap. |
| `docs/PLAN-v1-gemini-scope.md`, `PLAN-integration-picks.md` | ✅ Thoughtful scoping; correctly defers tab-registry/window-isolation to v2. |
| `docs/queries/`, `docs/research/` | ✅ Useful investigation notes. |
| `dsh-plugin/README.md`, `skill/*.md` | ✅ Good. |
| `analysis-reports/`, `analysis-repos/` | ❌ Cloned third-party repos + reports committed to the repo (bloat; `analysis-repos/` is excluded from vitest but still tracked). Move to a separate location or gitignore. |
| Inline comments | ✅ Outstanding in `content.js` observer + `answer-root.js` + `bridge.js` — they explain *why*, not *what*. Best practice; keep. |

---

## 11. Consolidated findings register

### Critical
| # | Finding | Location |
|---|---|---|
| C1 | `node_modules/` (2,164 files), `dist/`, `cookies.json`, `history.json`, `screenshot.png`, `.timepass/` tracked in git; `.gitignore` doesn't cover session artifacts | repo root (verified) |

### High
| # | Finding | Location |
|---|---|---|
| H1 | Build broken: 10 `tsc` errors (`stream` missing ×6, MCP SDK missing ×4); tests compiled into `dist/` | `src/adapter/gemini-adapter.test.ts`, `src/mcp/server.ts`, `tsconfig.json` (verified) |
| H2 | 11/97 tests failing (stream/partial/dumpDom/driver-timeout drift) | `src/adapter/gemini-adapter.test.ts`, `src/driver/extension-driver.test.ts` (verified) |
| H3 | `--new-chat` silent no-op (prompt lands in existing conversation) | `extension/background.js:134-157` |
| H4 | Unauthenticated WS bridge (any local process / CSWSH gets full browser control) | `src/driver/extension-driver.ts:18` |
| H5 | `CdpDriver` false-success stub (`{success:true, data:undefined}` for everything) | `src/driver/cdp-driver.ts:18-21` |
| H6 | Unknown CLI commands exit 0 with empty `response.md` | `src/cli.ts:241-276` |
| H7 | `ask()` drops `partial` flag; `onChunk` dead; no `stream()` method | `src/adapter/gemini-adapter.ts:63-91` |
| H8 | Driver hardcoded 60s timeout ignores caller `timeoutMs`; timer never cleared | `src/driver/extension-driver.ts:99-110` |

### Medium
| # | Finding | Location |
|---|---|---|
| M1 | Over-broad manifest (`<all_urls>`, unused `contextMenus`) | `extension/manifest.json` |
| M2 | Cookie artifacts `0644` + tracked | `dsh-plugin/src/lib/artifacts.js:20` |
| M3 | `innerHTML = text` injection | `src/components/prompt-input.ts:30` |
| M4 | `ask-with-files` parses `--model pro` as file paths | `src/cli.ts:224` |
| M5 | MCP `browser_observe` fake; `maxDepth` ignored; screenshot truncated | `src/mcp/tools.ts` |
| M6 | MCP server swallows connect error, leaks port 9876 | `src/mcp/server.ts:7` |
| M7 | File upload triple copy-paste, no `finally` on debugger detach | `extension/background.js:295-540` |
| M8 | Single global `activeTurn` (concurrent asks clobber) | `extension/background.js:679+` |
| M9 | `connect()` resolves after 10s with no client (silent failure) | `src/driver/extension-driver.ts:73-79` |
| M10 | Dead registry + retry handler (~765 lines write-only) | `src/adapter/gemini-adapter.ts:41-51` |
| M11 | Duplicated DOM logic: `content.js` vs `src/components/*` (drift risk) | `extension/content.js` vs `src/components/` |
| M12 | dsh-plugin 120s default > driver 60s cap (long answers dropped) | `dsh-plugin/src/config.js:38` |
| M13 | Cookie restore deletes before validating | `extension/background.js:773-794` |
| M14 | Screenshot hijacks window, never restores | `extension/background.js:268-276` |

### Low
| # | Finding | Location |
|---|---|---|
| L1 | `getMimeType()` dead code | `src/cli.ts:289` |
| L2 | `test-upload` advertised, not implemented | `src/cli.ts:23` |
| L3 | No `--timeout` flag; `model` unvalidated (`as any`) | `src/cli.ts:54-56` |
| L4 | `offEvent` missing on real driver (fake has it) | `src/driver/extension-driver.ts` |
| L5 | No size cap on `serializeSubtree` / `readJsonFile` | `extension/content.js:1102`, `dsh-plugin/src/lib/artifacts.js` |
| L6 | `simulateTyping` via `textContent +=` (breaks rich text/IME) | `extension/content.js:843+` |
| L7 | `findSendButton` doesn't check disabled | `extension/content.js` |
| L8 | Two eslint configs; lint covers only `extension/` | `.eslintrc.cjs`, `eslint.config.cjs` |
| L9 | README "zero-dependency" false; stale usage | `README.md:3` |
| L10 | `analysis-repos/` + `analysis-reports/` committed (bloat) | repo root |

---

## 12. What changed since `CODE-REVIEW.md`

**Fixed since that review:** `.gitignore` added (but insufficient — see C1); `ASYNC_ACTIONS` no-redispatch guard landed; `answer-root.js` extracted + tested; partial labelling landed in `content.js`/`answer-root.js` (but **not** propagated through `gemini-adapter.ts` — H7); dsh-plugin `lib/` + bridge rewritten to a high standard; `session` preflight tool added.

**Still open from that review:** `--new-chat` no-op (H3), 60s cap (H8), `askWithFiles` verification (M-register), MCP fake observe (M5), cookie restore order (M13), dead code (M10), manifest breadth (M1), README drift (L9). **New since:** build/test breakage (H1/H2), MCP missing dep (H1), CLI silent success (H6), CDP false-success (H5) — these are regressions or newly surfaced by running the toolchain.

---

## 13. Prioritized fix roadmap

### P0 — before any release / sharing (days)
1. **Untrack secrets & build artifacts.** `git rm --cached -r node_modules dist cookies.json history.json screenshot.png dom-tree.json response.md .timepass analysis-repos analysis-reports`; extend `.gitignore` to cover all of them; rotate Gemini session if any real token was ever captured. (C1, M2)
2. **Fix the build.** Exclude `**/*.test.ts` from `tsconfig.json` build; `npm install` the MCP SDK (or remove `src/mcp/` if unused); fix the 10 `tsc` errors. (H1)
3. **Make tests green.** Implement `GeminiAdapter.stream()` (subscribe to `stream_delta`/`turn_complete`, race with action reply), propagate `partial` in `ask()`, add `dumpDom` fallback, implement budget+grace timeout in `ExtensionDriver` + clear the timer. (H2, H7, H8)
4. **Fix `--new-chat`.** Navigate existing tab to `targetUrl` when it differs, then `waitTabLoaded` before typing. (H3)
5. **Authenticate the bridge.** Shared secret token (extension reads from `chrome.storage`, CLI from env/file) + `verifyClient` Origin check; reject non-`chrome-extension://` origins. (H4)
6. **CLI: reject unknown commands** with usage + exit 1; filter `--*` flags in `ask-with-files`; validate `--model`. (H6, M4, L3)
7. **CDP stub must throw.** `throw new Error('CdpDriver not implemented')` instead of false success. (H5)
8. **Cookie artifacts `0600`** + gitignore. (M2)

### P1 — next iteration (1–2 weeks)
9. Narrow manifest to `gemini.google.com` host permission; drop unused `contextMenus`. (M1)
10. `textContent` instead of `innerHTML` in `PromptInputHandler`. (M3)
11. Implement MCP `browser_observe` for real (or remove the tool); forward `maxDepth`; return full screenshot or a path. (M5)
12. Extract file-upload helper + `try/finally` debugger detach. (M7)
13. Queue `activeTurn` (or reject concurrent asks with a clear error). (M8)
14. `connect()` should reject (not resolve) when no client connects in 10s. (M9)
15. Delete or wire the dead registry/retry layer; deduplicate `content.js` vs `src/components/*` (single source of truth for `scoreNode`/resolver/store). (M10, M11)
16. Align dsh-plugin timeout default with the (fixed) driver budget. (M12)
17. Validate cookie backup *before* wiping; keep a `.bak`. (M13)
18. Add CI (`.github/workflows`): `tsc`, `eslint` (all dirs), `vitest --coverage` with thresholds; remove legacy `.eslintrc.cjs`. (L8)
19. Wire `dsh-plugin/scratch/fake-extension.mjs` into vitest as an integration test for adapter+driver. (§8.3)

### P2 — polish
20. Screenshot: capture without maximizing (offscreen `captureVisibleTab` on the Gemini window, or restore prior window state). (M14)
21. Performance: cap `relocate()` candidates, poll broad phase at 1s, poll-for-input instead of fixed 1.5s sleeps, cap `serializeSubtree` nodes. (§7)
22. Typing: use `document.execCommand('insertText')` / InputEvent composition instead of `textContent +=`. (L6)
23. Check disabled in `findSendButton`. (L7)
24. Rewrite README (deps, `bin` usage, MCP/dsh-plugin, troubleshooting, known limitations). (L9)
25. `npm audit fix` + upgrade vitest; pin dsh-plugin peerDeps. (§9)
26. Remove `getMimeType` dead code, implement or remove `test-upload`, add `--timeout` flag. (L1, L2, L3)

---

## 14. Appendix — verified runtime evidence (2026-12-01)

```
$ npm run typecheck   → 10 errors (stream ×6, MCP SDK ×4)   [build also fails]
$ npm test            → 86 passed / 11 failed (97 total)     [8 adapter + 3 driver]
$ npm run lint        → clean (extension/ only)
$ npm ls              → UNMET DEPENDENCY @modelcontextprotocol/sdk@^1.30.0
$ npm audit           → 1 critical (cross-spawn), 4+ high (MCP SDK, body-parser, brace-expansion…)
$ git ls-files | grep -c node_modules → 2164 tracked files
$ git ls-files | grep cookies/history/screenshot → cookies.json, history.json, screenshot.png tracked
$ grep WebSocketServer src/driver/extension-driver.ts → no verifyClient/auth/Origin
$ grep "success: true" src/driver/cdp-driver.ts → stub returns false success
$ grep onChunk src/adapter/gemini-adapter.ts → declared in types, never consumed
```

*Review generated from a full read of the tree at `20251dd` on branch `arena/71138087-timepass`. Line numbers refer to that commit.*
