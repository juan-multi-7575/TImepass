# Universal Site Control — Manual Checklist

Run before any release that touches `extension/agent*.js`, `extension/cdp.js`,
`extension/permissions.js`, `extension/tab-registry.js` or `extension/background.js`
`page_*` code. Automated coverage lives in the vitest suites; this file covers what
jsdom cannot: real layout, real CSP, real Chrome permission prompts.

Setup: `chrome://extensions` → Developer mode → **Load unpacked** → `timepass/extension`.
Start the bridge with `node dist/cli.js site status` (or an MCP server) in a terminal.

The CLI is the interface under test; the popup and the side panel are only there
for the one-time grant click and for inspection, so every row below is phrased
as a command wherever a command exists.

## 1. Fresh profile, feature flag off

| Step | Expect |
|---|---|
| `timepass site status` | `universal mode: off`, tiers `(none)`, only `https://gemini.google.com` granted |
| `timepass site read` | `Error (not_implemented)` with the popup hint |
| `timepass ask "hi"` | unchanged Gemini behaviour, no warning about site control |

## 2. Grant flow

The green path is the CLI, and the only click in it is a grant from the toolbar popup:

| Step | Expect |
|---|---|
| `timepass site open https://example.com` with nothing granted | `Error (permission_required)` naming the origin and "extension icon → Allow this site" |
| Focus the example.com tab, click the toolbar icon, click **Allow this site** | Chrome prompt appears *once*, then the popup reports the grant |
| Re-run the same `site open` | works; no second prompt |
| Prompt **Block** instead | popup says Chrome declined; the CLI keeps returning `permission_required`, no nagging |
| `chrome://extensions` → revoke the site | next `site read` returns `permission_required` again |
| Click **Allow all sites** | single wildcard prompt; `site status` shows the origin |
| Turn **Universal site control** off in the popup | stray grants are revoked; `site_*` answers `not_implemented` again |
| Open the side panel (optional) | toggle, grant list and tab list agree with the popup |

The side panel is not needed for any of the above; it exists for the durable
tab list and log while you switch tabs. Its grant buttons must behave the same
if used instead (same one-prompt-per-origin rule).

## 3. Read / snapshot fidelity

Run on 8 representative sites: a docs site, a news article, a React SPA, a form-heavy
app (login + select + checkboxes), a canvas/WebGL page, an iframe-heavy embed page,
an infinite-scroll list, and one page behind Cloudflare.

| Check | Expect |
|---|---|
| `site read` | Markdown with headings, lists, tables; no cookie banner, nav or footer |
| `site read --chars 500` then `--page <next>` | contiguous pages, no repeated block, final page reports no continuation |
| `site snapshot` | ≤ 300 refs, each with a role and (usually) a name |
| Pagination "2…9" links | present as `[ref=eN] link "2"` — 1-char text is kept |
| `<select>` in a snapshot | `value` is the SELECTED option, not the first |
| Password field in a snapshot | `value` reads `••••••` |
| Big SPA page | snapshot completes; a `gap:`/`truncated` note is printed when budgets hit |
| Canvas page | snapshot returns the canvas' controls; `site act click` may need `strategy: pointer` |
| Cross-origin iframe | a `gap:` line names the iframe; no silent omission |

## 4. Acting

| Step | Expect |
|---|---|
| `site act click --ref eN` on a normal button | `tier=dom changed=true` |
| Same on a canvas/hit-test widget | first attempt `changed=false`, automatic `tier=pointer changed=true` |
| `site act type --ref eN "text"` into a React input | value visible, no React warning in the console |
| Type into Quill/ProseMirror editor | text inserted via `insertText`, formatting preserved as plain text |
| `site act press Enter` / `ArrowDown` | page reacts (form submits / list moves) |
| `site act select --ref eN "CA"` | option selected, `change` fired |
| `site act wait --selector ".loaded"` | returns once the node appears; `timeout` error when it does not |
| Snapshot, change the page (click something else), act on the **old** ref | `Error (stale_ref)` telling you to re-snapshot — never a wrong-element click |
| `strategy: 'cdp'` click | yellow debugger banner appears briefly, then disappears; `native=true` |
| DevTools open on that tab, `strategy: 'cdp'` | `debugger_unavailable` with the DevTools hint; `dom` tier still works |

## 5. Tabs and navigation

| Step | Expect |
|---|---|
| `site tabs all` | every tab listed with `attached`/`no-grant` marks |
| `timepass site attach <id>` then `site read` | reads that tab |
| `site detach` | attached list empties; actions now `tab_not_attached` |
| `site open <url>` twice | second call reuses the agent tab, no tab pile-up |
| `site open --new-tab` | a second tab, both attached, both in the 🤖 Timepass Agent group |
| Close an attached tab, then act on it | `tab_not_attached`, registry pruned (visible in `site tabs`) |
| `site open https://example.com` while on an ungranted site | `permission_required`, no tab created |
| `site nav` to an ungranted origin | `permission_required` for the destination |

## 6. Blocked surfaces

Each must refuse **once**, with no retry loop:

`chrome://settings`, `chrome-extension://<id>/panel.html`, the Web Store,
`view-source:https://example.com`, a direct `.pdf`, `about:blank`.

## 7. Hostile pages

| Page | Expect |
|---|---|
| Cloudflare challenge | `blocked` (challenge detected), no solving attempts |
| Login wall | `login_required`, no form-filling attempts |
| Page with `script-src 'self'` | `site eval --world main` returns `csp_blocked`; default isolated eval works |
| Strict-CSP page, `site read` | works (isolated world is not subject to page CSP) |
| Page that logs heavily | no console flood on the bridge; rate limit holds |
| Same page opened twice | one agent instance, non-enumerable guard global, no double handlers |

## 8. Regression: Gemini path untouched

| Step | Expect |
|---|---|
| `timepass ask "2+2"` | answer, as before |
| `timepass stream "count to 5"` | streaming deltas |
| `timepass capture-response markdown` | file written |
| Tab group | Gemini tab still in 🤖 Timepass Gemini, agent tabs in 🤖 Timepass Agent |
| `timepass tab-list` | Gemini tabs only, as before |

## 9. Service-worker resilience

| Step | Expect |
|---|---|
| Wait ~60 s idle (worker terminates), then `site read` | works again; attached set survived in `chrome.storage.session` |
| Same for a CDP action | re-attaches; if the session survived, it is adopted without a banner |
| Kill Chrome with tabs attached, reopen | attached set empty (session storage), no phantom tabs |

## 10. Performance spot-check

In DevTools → Performance, record a `site snapshot` on a 3,000-node page:

- no single task over 50 ms attributable to the extension
- no `getComputedStyle` calls beyond the style-read budget (check via a breakpoint)
- no `MutationObserver` still connected 1 s after the action returns

Then read the recorded series instead of eyeballing it
(`page_capabilities` with `{ debug: true }` in an MCP session, or the bridge
console):

```
metrics: { page_snapshot: { count: 12, p50: 240, p95: 620, max: 810 }, ... }
```

- `p95` for `page_snapshot` on ordinary pages well under the 1500 ms budget
- `page_read` p95 under ~500 ms
- `page_act` p95 under ~800 ms; a `cdp` action is allowed to be slower (attach/detach)
- a series with fewer than 5 samples is not evidence — keep browsing before judging
