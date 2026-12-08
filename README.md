# Timepass - drive your real Chrome from the terminal

Timepass lets a local CLI/agent drive the Chrome you are already logged into:
open a page on almost any site, read its content as Markdown, click, type,
navigate — plus a first-class path for Google Gemini chat
(`gemini.google.com`) that streams answers, uploads files and captures rich
responses.

It works through two small, dependency-free pieces:

- a Manifest V3 extension in your real profile (no guest browser, no bot-shaped
  Chromium), and
- a local WebSocket bridge (`ws://127.0.0.1:9876`) that the CLI drives.

The **CLI is the main interface** — an agent runs `timepass site …` and the
extension does the work. MCP and the dsh plugin are optional wrappers over the
same bridge, and the extension's own UI is only needed for the one-off
permission click.

Runtime dependencies: `ws` (WebSocket bridge) and `@modelcontextprotocol/sdk`
(MCP server). The extension itself is dependency-free vanilla JS.

---

## Features

- **Any site, read-only first**: `timepass site open <url>` then `timepass site read` returns the page as pruned Markdown — the fast path for "what does this page say".
- **Act on almost any site**: `site snapshot` gives every interactive element a `[ref=eN]` handle; `site click --ref`, `type`, `press` and `nav` use it. Falls back from DOM events to real pointer input to trusted CDP input when a page needs it.
- **Opt-in, per site**: nothing is scriptable until you grant that origin once in the extension (one click, from the CLI's own hint). The flag ships off.
- **Stealth Automation**: Avoids Chromium guest tabs and bot detection by automating your real active Chrome profile.
- **Streaming Responses**: `stream` prints tokens as Gemini generates them.
- **Partial-answer labelling**: A turn that hits its observer timeout is reported with `partial: true` instead of silently looking complete.
- **Remote Console Redirection**: Directs all service worker and content script logs, warnings, errors, and unhandled window exceptions directly to your CLI terminal.
- **Screenshot Capturing**: Activates the Gemini tab, captures a PNG of the viewport, then restores your previous window state and focus.
- **CSP-Safe DOM Inspection**: Generates computed-style-inclusive JSON subtree outlines of targeted element tags without violating Content Security Policies.
- **Cookie Synchronization**: Backs up and restores active browser cookies (including HttpOnly and Secure flags) to disk JSON files. Restores validate the backup *before* touching existing cookies and keep a rollback copy in extension storage.
- **File Upload**: Injects local files (text, images, PDFs, CSVs) directly into the Gemini prompt editor via the Chrome debugger API.
- **Freeze Recovery**: A watchdog in the service worker detects a wedged Gemini tab (heartbeat silence), reloads it, and recovers the answer Gemini already saved.

---

## Directory Layout

```
timepass/
├── package.json                   # Node package (bin: timepass -> dist/cli.js)
├── tsconfig.json                  # Editor/typecheck config (includes tests)
├── tsconfig.build.json            # Build config (excludes tests)
├── README.md                      # This documentation
├── extension/                     # Chrome MV3 Extension (load unpacked)
│   ├── manifest.json              # Permissions narrowed to gemini.google.com + localhost bridge
│   ├── background.js              # Service worker: WS client, page_* dispatch, tabs/cookies/uploads, watchdog
│   ├── agent.js / agent-lib.js    # On-demand page agent: snapshot, Markdown read, act ladder
│   ├── permissions.js             # Host-grant gate + typed refusals (pure functions)
│   ├── tab-registry.js            # Which tabs the agent may touch
│   ├── cdp.js                     # Pure CDP helpers for the trusted-input tier
│   ├── content.js                 # Gemini: typing, send-button discovery, response observer
│   └── answer-root.js             # Pure helper: which element holds the whole answer
├── src/
│   ├── index.ts                   # Public API exports
│   ├── cli.ts                     # Executable CLI program (main interface)
│   ├── browser/                   # Typed page_* client: read/snapshot/act/nav/tabs/eval
│   ├── adapter/                   # GeminiAdapter facade (ask/stream/observe/…)
│   ├── driver/                    # ExtensionDriver (ws server) + CdpDriver (stub)
│   ├── mcp/                       # MCP stdio server (7 tools)
│   └── components/                # Registry + DOM helpers (public SDK surface)
├── dsh-plugin/                    # Optional: cordis/dsh tools over the same bridge
└── docs/                          # ADRs and planning documents
```

---

## Setup & Installation

1. **Build the CLI & SDK**:
   ```bash
   cd timepass
   npm install
   npm run build
   ```

2. **Load the Chrome Extension**:
   - Open Chrome and navigate to `chrome://extensions/`.
   - Enable **Developer mode** (toggle in top right).
   - Click **Load unpacked** (top left) and choose the `/timepass/extension/` folder.
   - The extension connects to the local bridge on `ws://127.0.0.1:9876` as
     soon as the CLI is running, and reconnects on its own after a restart.
   - A `gemini.google.com` tab is only needed for the Gemini commands; `site`
     commands work on whatever page they are pointed at, once that site is
     granted (see [Any site](#any-site-the-site-commands)).

---

## CLI Usage

After `npm run build`, run the installed binary:

```bash
npx timepass <command>          # or: node dist/cli.js <command>
```

During development, without building:

```bash
npm run cli -- <command>        # tsx src/cli.ts <command>
```

`timepass --help` prints the full command list. Unknown commands print usage
and exit non-zero.

### Global options

| Flag | Meaning |
|---|---|
| `--model <flash\|pro\|thinking>` | Gemini model variant (default `flash`; validated) |
| `--new-chat` | Navigate to a fresh conversation before asking |
| `--timeout <ms>` | Turn budget in milliseconds (default `60000`) |
| `--ref <eN>` | Element ref from `site snapshot` (site commands) |
| `--selector <css>` | CSS selector instead of a ref (site commands) |
| `--chars <n>` | Character budget for `site read` (default `20000`) |
| `--page <n>` | Continuation offset for `site read` |
| `--new-tab` | Open in a fresh tab instead of reusing the agent tab |
| `--help`, `-h`, `help` | Show usage |

### Any site (the `site` commands)

This is the part that is not Gemini-specific: the extension reads and acts on
almost any `http(s)` page, and the CLI is how you drive it.

```bash
npx timepass site status                        # flag, tiers, attached tabs, grants
npx timepass site open https://news.ycombinator.com
npx timepass site read                          # the page as Markdown
npx timepass site read --chars 4000 --page 4000 # continue a long page
npx timepass site snapshot                      # [ref=e1] link "Hacker News", …
npx timepass site click --ref e12               # or --selector "a.morelink"
npx timepass site type --ref e3 "query"
npx timepass site press Enter
npx timepass site nav https://example.com/docs   # navigate (destination is gated too)
npx timepass site eval "document.title"          # JS in the isolated world
npx timepass site tabs all                       # attach + grant state per tab
npx timepass site detach
```

`read` gets the content; `snapshot` gets the structure. Refs (`e1…eN`) come from
the latest snapshot and go stale when the page changes — the command then fails
with `stale_ref` instead of clicking the wrong element. Every action reports the
tier it used (`dom`, `pointer`, or `cdp` for trusted input) and whether the page
actually changed, so a click that did nothing is visible instead of assumed.

What it does not do: solve captchas, log in for you, or script `chrome://` pages,
the Web Store, or a raw PDF — those return a typed refusal (`blocked`,
`login_required`, `unsupported_surface`) rather than a retry loop.

### 1. Send Prompts
- **Stream Response** (real-time token output):
  ```bash
  npx timepass stream "Explain Shor's algorithm in one sentence."
  ```
- **Static Output** (print response once complete):
  ```bash
  npx timepass ask --model pro "What is the capital of France?"
  ```
*Both commands save the complete generated output to `./response.md` (in your
current directory) and print it to stdout. If the observer timed out, a
`partial` warning is printed to stderr.*

### 2. Capture Viewport Screenshot
```bash
npx timepass screenshot
```
*Focuses the Gemini tab, captures the viewport, saves `./screenshot.png`, then
restores your previous window state and focus.*

### 3. Dump DOM Subtree
```bash
npx timepass dom-dump "rich-textarea"
```
*Prints the element tree and saves it to `./dom-tree.json`.*

### Capture a rich response

After Gemini has produced an answer, capture the latest `response-container`:

```bash
npx timepass capture-response                # response-capture.json (default)
npx timepass capture-response markdown      # response-capture.md
npx timepass capture-response html answer.html
npx timepass capture-response pdf answer.pdf
npx timepass capture-response text answer.txt
```

The SDK exposes `adapter.captureResponse()` (JSON outline, text, HTML,
Markdown, warnings) and `adapter.captureResponsePdf()` (PDF buffer and
warnings). The MCP `browser_capture_response` tool accepts `json`, `html`,
`markdown`, `text`, or `pdf`; PDF is an embedded MCP resource. Reload the
extension after updating its files. These captures use the latest Gemini
response, not an arbitrary web page, and report whether generation appears to
be in progress. On-demand completion is **not verified**; wait for a completed
turn first. Do not start another turn while capturing the previous answer.

HTML is a sanitized reconstruction with a restrictive CSP, not raw Gemini
HTML. Markdown is reconstructed, not the original source; TeX is preserved
when exposed in MathML annotations. When original TeX is unavailable, math
falls back to visible/MathML text and a warning. Images are represented by alt
text and are not downloaded. Custom widgets, closed shadow roots, styling,
code highlighting and complex layouts may be lost; warnings are best-effort,
not a guarantee that every loss is detected. PDF uses Chrome's debugger to
print the sanitized HTML in a temporary tab, then detaches and closes the tab;
it may differ visually from Gemini. PDF printing and live Gemini compatibility
require validation in a real Chrome session. Large captures fail explicitly at
the configured limits instead of silently truncating. Treat exported files as
sensitive conversation data.

For an opt-in timing/smoke check against a logged-in Chrome session, run
`npm run build` and then `node scripts/gemini-smoke.mjs` to capture the
current response. Add `--pdf` to test PDF printing, or `--send "your prompt"`
to submit one new turn and report time to first delta and completion. This
reports timings and counts rather than response contents; it is not a benchmark
or proof of correctness. A `--send` run does submit that prompt to Gemini.

The legacy `ask` and `stream` commands still write their plain-text result to
`response.md` for compatibility; use `capture-response markdown` for
reconstructed Markdown.

### 4. Backup & Restore Cookies
- **Backup**:
  ```bash
  npx timepass cookies-get gemini.google.com
  ```
  *Saves active cookies to `./cookies.json` (created with mode `600` — it
  contains session secrets).*
- **Restore**:
  ```bash
  npx timepass cookies-restore gemini.google.com cookies.json
  ```
  *Validates every cookie, backs up the current jar to extension storage,
  then wipes and restores from the file. A failed restore rolls back.*

### 5. Programmatic File Upload
```bash
npx timepass file-upload test.txt
```
*Injects the file into the Gemini composer. `ask-with-files <query> <file...>`
uploads first, then asks.*

### 6. History & Tabs
```bash
npx timepass history                 # list conversations (also writes ./history.json)
npx timepass tab-list                # list open tabs
npx timepass tab-create https://gemini.google.com/app
```

---

## MCP Server

```bash
npx tsx src/mcp/index.ts   # stdio transport; register in your MCP client
```

*Optional.* Use it if your agent speaks MCP instead of running the CLI.

Tools: `browser_ask`, `browser_observe` (waits for the current response to
finish, without typing), `browser_dom_snapshot` (honours `maxDepth`),
`browser_capture_response` (rich formats), `browser_screenshot` (full data URL), `browser_navigate` (reuses the open
Gemini tab), `browser_tabs`, `browser_history`.

Site tools ride the same server: `browser_site_open/read/snapshot/act/nav/tabs/
attach/detach/eval/net/console` (see `src/mcp/tools.ts`). The MCP server keeps
running even when the extension has not connected yet and logs a clear notice;
tools start working the moment it connects.

---

## Bridge authentication (optional)

By default anyone on the machine can connect to `ws://127.0.0.1:9876`.
Web-page origins (CSWSH) are always rejected; Node clients (no Origin) and
the extension are allowed.

To additionally require a shared secret:

```bash
# Terminal running the CLI/MCP/dsh process:
TIMEPASS_WS_TOKEN=some-long-random-string npx timepass ask "hi"
```

```js
// In the extension service worker console (chrome://extensions -> service worker):
chrome.storage.local.set({ timepassWsToken: 'some-long-random-string' });
```

Both sides must carry the same token or the extension's connection is
refused (with a log line saying so).

---

## dsh-plugin (optional)

*A side option, not the main path.* `dsh-plugin/` exposes the same bridge as `gemini_*` tools for the dsh/Cordis
harness, with a lazy shared connection, pure unit-tested helpers, and opt-in
cookie tools (`enableCookieTools: false` by default). Its ask timeout default
(120s) is honoured end-to-end: the driver waits for the configured budget plus
a 15s grace period.

```bash
npm run dsh:check        # typecheck the plugin
npm run dsh:scratch      # manual driver scratch harness
```

---

## Development

```bash
npm run typecheck        # tsc --noEmit (src + tests)
npm run lint             # eslint: extension/, src/, dsh-plugin/src/
npm test                 # vitest unit and DOM-fixture tests
npm run build            # tsc -p tsconfig.build.json (tests excluded)
npm run dsh:check        # dsh-plugin tsconfig
```

CI (`.github/workflows/ci.yml`) runs all of the above on every push/PR and
fails if compiled test files ever leak into `dist/` again.

---

## Known limitations

- The CDP driver (`CdpDriver`) is an intentional throwing stub — the
  extension driver is the supported path.
- `simulateTyping` uses plain-text insertion; rich-text/IME prompts may lose
  formatting (tracked in `OVERALL-REVIEW.md`).
- Cookie tools can only see cookies for hosts the extension has permission
  for (`gemini.google.com`, plus any site you granted).
- Site control needs a one-time per-origin grant, and the permission prompt can
  only be shown from the extension's own UI (popup or panel) — Chrome does not
  allow the CLI to trigger it. `site status` prints exactly which origin is
  missing and the button to press.
- Drives one tab per action; there is no multi-tab orchestration yet.
- Auth walls, captchas and cross-origin iframes are reported (`login_required`,
  `blocked`, a `gap:` line) rather than worked around.
- `page_net` / `page_console` return an honest empty list: network and console
  capture need the debugger held open, which this design avoids.

---

## Design docs: universal site control

The design (research, ADR and phased plan) behind the `site` commands. Phases
U0–U6 are implemented; universal mode stays flagged off by default:

| Document | Contents |
|---|---|
| [`docs/research/09-universal-site-control.md`](docs/research/09-universal-site-control.md) | Hard constraints (permission gestures, single-debugger-per-tab, SW lifetime), representation benchmarks, prior art, risk table |
| [`docs/adr/0004-universal-browser-agent.md`](docs/adr/0004-universal-browser-agent.md) | The decision: opt-in per-origin grants, DOM-first with `pointer`/`cdp` tiers, one warm on-demand agent per attached tab, `[ref=eN]` targeting |
| [`docs/plans/2026-12-08-universal-site-control.md`](docs/plans/2026-12-08-universal-site-control.md) | Phases U0–U6 (~10.5 d), wire protocol (`page_*`), test matrix, definition of done |

What shipped: the isolated-world page agent (`agent.js`, `agent-lib.js`), the
host-grant gate (`permissions.js`), the attached-tab registry
(`tab-registry.js`), the CDP tier (`cdp.js`), typed `page_*` routing in
`background.js`, the `timepass site` CLI, `browser_site_*` MCP tools, optional
`site_*` dsh tools, latency metrics, and `npm run pack:extension`.

The manual check-list (real permission prompts, canvas pages, iframes, CSP,
debugger conflicts) is
[`docs/testing/universal-checklist.md`](docs/testing/universal-checklist.md).
