# Timepass - Standalone Gemini Web Automation CLI & SDK

Timepass bridges local terminal execution and scripts with Google Gemini
(`gemini.google.com`) running inside your active Chrome session. It uses a
custom Manifest V3 Chrome extension and a local WebSocket server to achieve
stealth control, remote logging, and browser state synchronization.

Runtime dependencies: `ws` (WebSocket bridge) and `@modelcontextprotocol/sdk`
(MCP server). The extension itself is dependency-free vanilla JS.

---

## Features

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
│   ├── background.js              # Service worker, WS client, tabs/cookies/uploads, watchdog
│   ├── content.js                 # Typing, send-button discovery, response observer
│   └── answer-root.js             # Pure helper: which element holds the whole answer
├── src/
│   ├── index.ts                   # Public API exports
│   ├── cli.ts                     # Executable CLI program
│   ├── adapter/                   # GeminiAdapter facade (ask/stream/observe/…)
│   ├── driver/                    # ExtensionDriver (ws server) + CdpDriver (stub)
│   ├── mcp/                       # MCP stdio server (7 tools)
│   └── components/                # Registry + DOM helpers (public SDK surface)
├── dsh-plugin/                    # Cordis/dsh skill + gemini_* tools over the same bridge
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
   - Keep a `gemini.google.com` tab open; the extension connects to the local
     bridge on `ws://127.0.0.1:9876` and starts working as soon as the CLI (or
     MCP/dsh process) is running.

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
| `--help`, `-h`, `help` | Show usage |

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

Tools: `browser_ask`, `browser_observe` (waits for the current response to
finish, without typing), `browser_dom_snapshot` (honours `maxDepth`),
`browser_screenshot` (full data URL), `browser_navigate` (reuses the open
Gemini tab), `browser_tabs`, `browser_history`.

The MCP server keeps running even when the extension has not connected yet
and logs a clear notice; tools start working the moment it connects.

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

## dsh-plugin

`dsh-plugin/` exposes the same bridge as `gemini_*` tools for the dsh/Cordis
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
npm test                 # vitest (97 tests)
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
  for (`gemini.google.com`).
