// Timepass Gemini Extension - Background Service Worker

// Universal-agent helpers. MV3 service workers may use importScripts for
// classic scripts; both files are dependency-free decision layers.
importScripts("permissions.js", "tab-registry.js", "cdp.js", "metrics.js");

const TP_PERMISSIONS = self.TimepassPermissions;
const TP_TABS = self.TimepassTabRegistry;
const TP_CDP = self.TimepassCdp;
const TP_METRICS = self.TP_METRICS;

let ws = null;
let reconnectAttempts = 0;
const MAX_BACKOFF_MS = 30000; // 30s max

// Remote console log interceptor for background service worker
(() => {
  const originalLog = console.log;
  const originalWarn = console.warn;
  const originalError = console.error;
  const originalInfo = console.info;

  const LOG_RATE_LIMIT = 20;
  let logCount = 0;
  let logWindowStart = Date.now();

  function sendRemoteLog(level, args) {
    try {
      const now = Date.now();
      if (now - logWindowStart >= 1000) {
        logCount = 0;
        logWindowStart = now;
      }

      if (logCount >= LOG_RATE_LIMIT) return;
      logCount++;

      const text = args.map(arg => {
        if (typeof arg === "object") {
          try {
            return JSON.stringify(arg);
          } catch {
            return String(arg);
          }
        }
        return String(arg);
      }).join(" ");

      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({
          type: "extension_log",
          source: "background",
          level: level,
          text: text
        }));
      }
    } catch {
      // Ignore remote log failures
    }
  }

  console.log = (...args) => {
    originalLog.apply(console, args);
    sendRemoteLog("log", args);
  };
  console.info = (...args) => {
    originalInfo.apply(console, args);
    sendRemoteLog("info", args);
  };
  console.warn = (...args) => {
    originalWarn.apply(console, args);
    sendRemoteLog("warn", args);
  };
  console.error = (...args) => {
    originalError.apply(console, args);
    sendRemoteLog("error", args);
  };
})();
const WS_PORT = 9876;
const TAB_GROUP_TITLE = "🤖 Timepass Gemini";
const TAB_GROUP_COLOR = "purple";

// Maintain WebSocket connection to timepass server
async function connectWebSocket() {
  if (ws) {
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      return;
    }
    ws = null;
  }

  // Pre-flight check: Probe localhost port silently to check if timepass server is running
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 800);
    await fetch(`http://127.0.0.1:${WS_PORT}`, { mode: "no-cors", signal: controller.signal });
    clearTimeout(timer);
  } catch {
    // Server is offline; set status silently without throwing extension error
    chrome.storage.local.set({ status: "offline" });
    return;
  }

  // Server is active; establish WebSocket connection. When the server was
  // started with TIMEPASS_WS_TOKEN it requires the same shared secret on the
  // URL — store it here (chrome.storage.local.timepassWsToken) to match.
  try {
    const { timepassWsToken } = await chrome.storage.local.get("timepassWsToken");
    const wsUrl = timepassWsToken
      ? `ws://127.0.0.1:${WS_PORT}?token=${encodeURIComponent(timepassWsToken)}`
      : `ws://127.0.0.1:${WS_PORT}`;
    const socket = new WebSocket(wsUrl);

    socket.onopen = () => {
      console.log("[Timepass MV3] Connected to local timepass WebSocket server.");
      reconnectAttempts = 0;
      chrome.storage.local.set({ status: "connected", lastConnected: Date.now() });
    };

    socket.onmessage = async (event) => {
      try {
        const message = JSON.parse(event.data);
        await handleServerMessage(message);
      } catch (err) {
        console.error("[Timepass MV3] Error parsing message:", err);
      }
    };

    socket.onerror = () => {
      chrome.storage.local.set({ status: "disconnected" });
    };

    socket.onclose = () => {
      chrome.storage.local.set({ status: "disconnected" });
      if (ws === socket) {
        ws = null;
      }
    };

    ws = socket;
  } catch (err) {
    const errMsg = err && err.message ? err.message : String(err);
    chrome.storage.local.set({ status: "disconnected", lastError: errMsg });
    ws = null;
  }
}

// Ensure Gemini tab exists and is in the "Timepass Gemini" Tab Group
async function getOrCreateGeminiTab(targetUrl) {
  // Query existing Gemini tabs
  const tabs = await chrome.tabs.query({ url: "https://gemini.google.com/*" });
  let tab = tabs[0];

  if (!tab) {
    // Create new pinned background tab
    tab = await chrome.tabs.create({ url: targetUrl || "https://gemini.google.com/app", active: false, pinned: true });
    tab = await waitTabLoaded(tab.id);
  } else {
    // An explicit target URL means the caller wants THAT conversation (e.g.
    // --new-chat asks for /app while the existing tab sits on an old chat
    // URL). Navigate instead of silently keeping the stale conversation.
    const wantsNavigation =
      targetUrl &&
      tab.url &&
      normalizeGeminiUrl(tab.url) !== normalizeGeminiUrl(targetUrl);

    if (wantsNavigation) {
      tab = await chrome.tabs.update(tab.id, { url: targetUrl, active: false });
      tab = await waitTabLoaded(tab.id);
    } else if (tab.discarded || tab.status === "loading") {
      // If background tab was discarded by Chrome, reload it to awake content.js
      if (tab.discarded) {
        await chrome.tabs.reload(tab.id);
      }
      tab = await waitTabLoaded(tab.id);
    }
  }

  // Ensure tab is in Tab Group
  await ensureTabGroup(tab.id);

  return tab;
}

// Strip query/fragment and trailing slash so /app, /app/ and /app?hl=en
// compare equal — used to decide whether --new-chat must re-navigate.
function normalizeGeminiUrl(url) {
  return (url || "").replace(/[?#].*$/, "").replace(/\/+$/, "");
}

// Wait for a tab to finish loading and commit URL
async function waitTabLoaded(tabId) {
  for (let i = 0; i < 40; i++) {
    const tab = await chrome.tabs.get(tabId);
    if (tab.status === "complete" && tab.url && tab.url.includes("gemini.google.com")) {
      return tab;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("Timeout waiting for Gemini tab to load and commit domain permissions.");
}

// Group tab into "🤖 Timepass Gemini" group
async function ensureTabGroup(tabId) {
  try {
    const existingGroups = await chrome.tabGroups.query({ title: TAB_GROUP_TITLE });
    let groupId;

    if (existingGroups.length > 0) {
      groupId = existingGroups[0].id;
      await chrome.tabs.group({ tabIds: [tabId], groupId });
    } else {
      groupId = await chrome.tabs.group({ tabIds: [tabId] });
      await chrome.tabGroups.update(groupId, {
        title: TAB_GROUP_TITLE,
        color: TAB_GROUP_COLOR,
        collapsed: false
      });
    }
  } catch (err) {
    console.log("[Timepass MV3] Tab group error:", err);
  }
}

// Actions whose content-script handler returns `true` and resolves asynchronously
// via sendResponse (e.g. inject_and_send awaits simulateTyping). For these we must
// send the message ONCE and await the async response — retrying on `undefined` would
// re-dispatch the action and spawn duplicate DOM operations (e.g. double typing).
const ASYNC_ACTIONS = new Set([
  "type_prompt",
  "inject_and_send",
  "click_send",
  "stream_response",
  "observe_response",
  "recover_last_response"
]);

// Helper to send message to tab with retry while content.js initializes
async function sendMessageWithRetry(tabId, message, maxRetries = 3) {
  const isAsync = ASYNC_ACTIONS.has(message && message.action);

  for (let i = 0; i < maxRetries; i++) {
    try {
      const res = await chrome.tabs.sendMessage(tabId, message);
      if (res !== undefined) {
        return res;
      }
      // Listener returned undefined. For async actions the response is delivered via
      // sendResponse on the still-open channel, so `chrome.tabs.sendMessage` already
      // resolved with the real value — reaching here means no handler responded.
      // Wait briefly (in case the listener is still initializing on first attempts)
      // but never re-dispatch an async action.
      if (i < maxRetries - 1 && !isAsync) {
        await new Promise(r => setTimeout(r, 300));
        continue;
      }
      // Final attempt (or async action): return a structured failure instead of throwing,
      // so the server relay reports a clean error rather than an undefined-retry crash.
      return {
        success: false,
        error: "Content script returned no response for action: " + (message && message.action)
      };
    } catch (err) {
      // Only re-inject on actual connection errors (no listener registered)
      const isConnectionError = err.message.includes("Could not establish connection") ||
                                err.message.includes("Receiving end does not exist") ||
                                err.message.includes("message channel closed");

      if (isConnectionError && i === 0) {
        console.warn("[Timepass MV3] Content script unreachable. Re-injecting...");

        // Reset the guard so re-injection registers the listener
        await chrome.scripting.executeScript({
          target: { tabId },
          func: () => { window.__timepass_listener_registered = false; }
        }).catch(() => { /* Ignore if context is completely gone */ });

        // Re-inject the script. The promise resolves ONLY after
        // the script (and its top-level onMessage listener) has executed.
        // answer-root.js must come first: content.js reads its helper off the
        // global, and injecting content.js alone would silently lose it.
        await chrome.scripting.executeScript({
          target: { tabId },
          files: ["answer-root.js", "rich-response.js", "content.js"]
        }).catch(() => { /* Ignore if re-injection fails */ });

        continue;
      }

      throw err;
    }
  }
  throw new Error("Max retries exceeded for tabId: " + tabId);
}

// Shared shadow-DOM file-input search for file_upload. Previously this
// expression was copy-pasted three times inside the handler; one definition
// keeps the three search steps in sync.
const FIND_FILE_INPUT_EXPR = `
  (function() {
    function search(root) {
      const inputs = root.querySelectorAll('input[type="file"]');
      if (inputs.length > 0) return inputs[0];
      const all = root.querySelectorAll('*');
      for (const el of all) {
        if (el.shadowRoot) {
          const found = search(el.shadowRoot);
          if (found) return found;
        }
      }
      return null;
    }
    const input = search(document);
    if (!input) return null;
    input.setAttribute('data-timepass-target', 'true');
    return 'found';
  })()
`;

// Handle action dispatch from server to content script
async function handleServerMessage(message) {
  const { id, action, payload } = message;
  let tab = null;

  try {
    // Universal site control is a separate, opt-in action family. It never
    // touches the Gemini tab code path below: the gate refuses ungranted
    // origins, the registry refuses unattached tabs, and with the feature flag
    // off every page_* action answers not_implemented.
    if (typeof action === "string" && action.startsWith("page_")) {
      await handlePageMessage(id, action, payload || {});
      return;
    }

    if (action === "capture_response_pdf") {
      // Print only HTML produced by our own sanitizer, never caller-provided HTML.
      const geminiTab = await getOrCreateGeminiTab();
      const capture = await sendMessageWithRetry(geminiTab.id, { id, action: "capture_response" });
      if (!capture || !capture.success || !capture.result?.html) {
        throw new Error(capture?.error || "Failed to capture response for PDF");
      }
      const dataUrl = "data:text/html;charset=utf-8," + encodeURIComponent(capture.result.html);
      if (dataUrl.length > 1500000) throw new Error("Response is too large for PDF rendering; HTML and Markdown remain available");
      let printTab = null;
      let attached = false;
      try {
        printTab = await chrome.tabs.create({ url: dataUrl, active: false });
        const deadline = Date.now() + 15000;
        let loaded = false;
        while (Date.now() < deadline) {
          const current = await chrome.tabs.get(printTab.id);
          if (current.status === "complete") { loaded = true; break; }
          await new Promise(resolve => setTimeout(resolve, 100));
        }
        if (!loaded) throw new Error("Timed out loading the temporary PDF page");
        const target = { tabId: printTab.id };
        await chrome.debugger.attach(target, "1.3");
        attached = true;
        const pdf = await chrome.debugger.sendCommand(target, "Page.printToPDF", { printBackground: true, preferCSSPageSize: true });
        if (!pdf?.data) throw new Error("Chrome returned an empty PDF");
        if (pdf.data.length > 20000000) throw new Error("PDF exceeds the transfer size limit");
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ id, success: true, response: { data: pdf.data, warnings: capture.result.warnings } }));
        }
      } finally {
        if (attached) await chrome.debugger.detach({ tabId: printTab.id }).catch(() => {});
        if (printTab?.id) await chrome.tabs.remove(printTab.id).catch(() => {});
      }
      return;
    }

    if (action === "capture_screenshot") {
      tab = await getOrCreateGeminiTab(payload?.url);

      // Capture needs the target window shown, but maximized+focused forever
      // hijacks the user's window. Remember the prior state, capture, then
      // put the user's focus/window back.
      const prevFocus = await chrome.windows.getLastFocused().catch(() => null);
      const win = await chrome.windows.get(tab.windowId).catch(() => null);
      const prevState = win && win.state ? win.state : "normal";

      try {
        if (prevState === "minimized") {
          await chrome.windows.update(tab.windowId, { state: "normal" });
        } else if (prevState !== "maximized") {
          await chrome.windows.update(tab.windowId, { state: "maximized" });
        }
        await chrome.windows.update(tab.windowId, { focused: true });
        await chrome.tabs.update(tab.id, { active: true });
        await new Promise((r) => setTimeout(r, 200));
        const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ id, success: true, response: { dataUrl } }));
        }
      } finally {
        // Restore the window we found (if it still exists) and hand focus
        // back to whatever window the user was in before.
        try {
          await chrome.windows.update(tab.windowId, { state: prevState });
        } catch { /* window gone — nothing to restore */ }
        if (prevFocus && prevFocus.id !== tab.windowId) {
          try {
            await chrome.windows.update(prevFocus.id, { focused: true });
          } catch { /* previous window gone */ }
        }
      }
      return;
    }

    if (action === "dom_dump") {
      tab = await getOrCreateGeminiTab(payload?.url);
      const response = await sendMessageWithRetry(tab.id, { id, action: "dom_dump", payload });
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ id, success: true, response }));
      }
      return;
    }

    if (action === "click_button") {
      tab = await getOrCreateGeminiTab(payload?.url);
      const { selector } = payload || {};
      if (!selector || typeof selector !== "string" || !selector.trim()) {
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ id, success: false, error: "Invalid payload.selector" }));
        }
        return;
      }
      const response = await sendMessageWithRetry(tab.id, { id, action, payload });
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ id, success: true, response }));
      }
      return;
    }

    if (action === "file_upload") {
      tab = await getOrCreateGeminiTab(payload?.url);
      const debuggee = { tabId: tab.id };
      let debuggerAttached = false;

      try {
        const filePaths = Array.isArray(payload.filePaths)
          ? payload.filePaths
          : (payload.filePath ? [payload.filePath] : []);
        if (filePaths.length === 0) {
          throw new Error('file_upload requires payload.filePath or payload.filePaths');
        }

        // Attach the debugger once; every exit path (success, failure, or
        // throw) detaches through the finally block below.
        try {
          await chrome.debugger.attach(debuggee, "1.3");
          debuggerAttached = true;
        } catch (attachErr) {
          throw new Error('Failed to attach debugger: ' + attachErr.message + '. Make sure Chrome DevTools is closed.', { cause: attachErr });
        }

        // Step 1: document root for nodeId lookups
        const { root } = await chrome.debugger.sendCommand(debuggee, "DOM.getDocument");

        // Step 2: light-DOM file input
        const { nodeId: lightDomNodeId } = await chrome.debugger.sendCommand(debuggee, "DOM.querySelector", {
          nodeId: root.nodeId,
          selector: 'input[type="file"]'
        });
        if (lightDomNodeId) {
          await chrome.debugger.sendCommand(debuggee, "DOM.setFileInputFiles", {
            files: filePaths,
            nodeId: lightDomNodeId
          });
          if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ id, success: true, response: { success: true, result: 'file uploaded (light DOM)' } }));
          }
          return;
        }

        // Step 3: shadow-DOM search via the shared expression
        const { result: shadowResult } = await chrome.debugger.sendCommand(debuggee, "Runtime.evaluate", {
          expression: FIND_FILE_INPUT_EXPR,
          returnByValue: true
        });
        if (shadowResult.value === 'found') {
          const { nodeId: shadowNodeId } = await chrome.debugger.sendCommand(debuggee, "DOM.querySelector", {
            nodeId: root.nodeId,
            selector: 'input[type="file"][data-timepass-target="true"]'
          });
          if (shadowNodeId) {
            await chrome.debugger.sendCommand(debuggee, "DOM.setFileInputFiles", {
              files: filePaths,
              nodeId: shadowNodeId
            });
            if (ws && ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ id, success: true, response: { success: true, result: 'file uploaded (shadow DOM)' } }));
            }
            return;
          }
        }

        // Step 4: click "Upload and tools" to reveal the input
        const { result: clickResult } = await chrome.debugger.sendCommand(debuggee, "Runtime.evaluate", {
          expression: `
            (function() {
              const btn = document.querySelector("button[aria-label='Upload and tools']");
              if (!btn) return 'button not found';
              btn.click();
              return 'clicked';
            })()
          `,
          returnByValue: true
        });
        if (clickResult.value !== 'clicked') {
          throw new Error('Upload button not found: ' + clickResult.value);
        }
        await new Promise(r => setTimeout(r, 1500));

        // Step 5: search again now that the menu is open
        const { result: afterClickResult } = await chrome.debugger.sendCommand(debuggee, "Runtime.evaluate", {
          expression: FIND_FILE_INPUT_EXPR,
          returnByValue: true
        });
        if (afterClickResult.value === 'found') {
          const { nodeId: afterClickNodeId } = await chrome.debugger.sendCommand(debuggee, "DOM.querySelector", {
            nodeId: root.nodeId,
            selector: 'input[type="file"][data-timepass-target="true"]'
          });
          if (afterClickNodeId) {
            await chrome.debugger.sendCommand(debuggee, "DOM.setFileInputFiles", {
              files: filePaths,
              nodeId: afterClickNodeId
            });
            if (ws && ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ id, success: true, response: { success: true, result: 'file uploaded (after click)' } }));
            }
            return;
          }
        }

        // Step 6: click the "Upload files" menu item as a last resort
        await chrome.debugger.sendCommand(debuggee, "Runtime.evaluate", {
          expression: `
            (function() {
              const items = document.querySelectorAll('[role="menuitem"], button, div, span, mat-list-item, a');
              for (const item of items) {
                const text = item.textContent.trim();
                if ((text === 'Upload files' || text === 'Upload from device') && item.offsetParent !== null) {
                  item.click();
                  return 'clicked: ' + text;
                }
              }
              return 'menu item not found';
            })()
          `,
          returnByValue: true
        });
        await new Promise(r => setTimeout(r, 1500));

        // Step 7: final search
        const { result: finalResult } = await chrome.debugger.sendCommand(debuggee, "Runtime.evaluate", {
          expression: FIND_FILE_INPUT_EXPR,
          returnByValue: true
        });
        if (finalResult.value !== 'found') {
          throw new Error('File input not found after all attempts (light DOM, shadow DOM, button click, menu click)');
        }

        const { nodeId: finalNodeId } = await chrome.debugger.sendCommand(debuggee, "DOM.querySelector", {
          nodeId: root.nodeId,
          selector: 'input[type="file"][data-timepass-target="true"]'
        });
        if (!finalNodeId) {
          throw new Error('Could not get nodeId for file input');
        }

        await chrome.debugger.sendCommand(debuggee, "DOM.setFileInputFiles", {
          files: filePaths,
          nodeId: finalNodeId
        });

        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ id, success: true, response: { success: true, result: 'file uploaded (final attempt)' } }));
        }
      } catch (err) {
        // Keep the adapter contract: outer success true, inner success false.
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ id, success: true, response: { success: false, error: err.message } }));
        }
      } finally {
        if (debuggerAttached) {
          try { await chrome.debugger.detach(debuggee); } catch { /* already detached */ }
        }
      }
      return;
    }

    if (action === "get_page_info") {
      tab = await getOrCreateGeminiTab(payload?.url);
      const response = await sendMessageWithRetry(tab.id, { id, action, payload });
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ id, success: true, response }));
      }
      return;
    }

    if (action === "cookies:get") {
      const data = await readCookiesForDomain(payload?.domain || "gemini.google.com");
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ id, success: true, response: { cookies: data } }));
      }
      return;
    }

    if (action === "tab_list") {
      const tabs = await chrome.tabs.query({ url: "https://gemini.google.com/*" });
      const groups = await chrome.tabGroups.query({});
      const result = tabs.map(t => ({
        id: t.id,
        url: t.url,
        title: t.title,
        active: t.active,
        pinned: t.pinned,
        status: t.status,
        groupId: t.groupId,
        groupName: groups.find(g => g.id === t.groupId)?.title || null,
      }));
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ id, success: true, response: { tabs: result } }));
      }
      return;
    }

    if (action === "tab_create") {
      const url = payload?.url || "https://gemini.google.com/app";
      const pinned = payload?.pinned !== false;
      const active = payload?.active === true;
      const tab = await chrome.tabs.create({ url, pinned, active });
      await ensureTabGroup(tab.id);
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ id, success: true, response: { tabId: tab.id, url: tab.url } }));
      }
      return;
    }

    // Navigate an existing Gemini tab (or create one) instead of always
    // spawning a fresh tab like tab_create — powers MCP browser_navigate.
    if (action === "tab_navigate") {
      const url = payload?.url;
      if (!url || typeof url !== "string") {
        throw new Error("tab_navigate requires payload.url");
      }
      const tabs = await chrome.tabs.query({ url: "https://gemini.google.com/*" });
      let navTab = tabs[0];
      if (navTab) {
        navTab = await chrome.tabs.update(navTab.id, { url, active: true });
      } else {
        navTab = await chrome.tabs.create({ url, active: true });
      }
      navTab = await waitTabLoaded(navTab.id).catch(() => navTab);
      await ensureTabGroup(navTab.id);
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ id, success: true, response: { tabId: navTab.id, url: navTab.url || url } }));
      }
      return;
    }

    if (action === "tab_close") {
      const tabId = payload?.tabId;
      if (!tabId) throw new Error("tab_close requires payload.tabId");
      await chrome.tabs.remove(tabId);
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ id, success: true, response: { closed: tabId } }));
      }
      return;
    }

    if (action === "tab_switch") {
      const tabId = payload?.tabId;
      if (!tabId) throw new Error("tab_switch requires payload.tabId");
      const tab = await chrome.tabs.get(tabId);
      await chrome.tabs.update(tabId, { active: true });
      await chrome.windows.update(tab.windowId, { focused: true });
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ id, success: true, response: { switched: tabId } }));
      }
      return;
    }

    if (action === "tab_group_list") {
      const groups = await chrome.tabGroups.query({});
      const result = groups.map(g => ({
        id: g.id,
        title: g.title,
        color: g.color,
        collapsed: g.collapsed,
      }));
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ id, success: true, response: { groups: result } }));
      }
      return;
    }

    if (action === "cookies:restore") {
      await writeCookies(payload?.domain || "gemini.google.com", payload?.cookies || []);
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ id, success: true, response: { ok: true } }));
      }
      return;
    }

    // One turn at a time: a second prompt while the first is still being
    // observed would race the composer and clobber activeTurn, leaving the
    // freeze watchdog watching the wrong turn.
    if (action === "inject_and_send" && activeTurn && !activeTurn.handled) {
      const waitingMs = Date.now() - activeTurn.startedAt;
      throw new Error(
        `A previous prompt is still awaiting a response (started ${waitingMs}ms ago). Wait for it to finish before sending another.`
      );
    }

    tab = await getOrCreateGeminiTab(payload?.url);

    // Arm the freeze watchdog for the live ask path. Only a confirmed freeze
    // (no heartbeat at all) triggers a reload, so a slow but healthy long
    // generation is never interrupted.
    if (action === "inject_and_send") {
      activeTurn = { id, tabId: tab.id, startedAt: Date.now(), lastBeatAt: Date.now(), handled: false };
    }

    // Send action to content script in the Gemini tab with retry
    const response = await sendMessageWithRetry(tab.id, { id, action, payload });

    // The reply means the turn is over even if the turn_complete event was
    // lost — never leave the guard armed on a stale turn.
    if (action === "inject_and_send" && activeTurn && activeTurn.id === id) {
      activeTurn = null;
    }

    // Send result back to server
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ id, success: true, response }));
    }
  } catch (err) {
    if (activeTurn && activeTurn.id === id) {
      activeTurn = null;
    }
    const tabDetails = tab ? `Tab URL: ${tab.url}, Status: ${tab.status}` : "No Tab found";
    console.error(`[Timepass MV3] Action dispatch error. ${tabDetails}. Details:`, err);
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ id, success: false, error: `${err.message} (${tabDetails})` }));
    }
  }
}

// Keep-alive heartbeat & auto-reconnect (with exponential backoff)
setInterval(() => {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: "ping", timestamp: Date.now() }));
    reconnectAttempts = 0;
  } else {
    const backoffMs = Math.min(2000 * Math.pow(2, reconnectAttempts), MAX_BACKOFF_MS);
    reconnectAttempts++;
    setTimeout(() => connectWebSocket(), backoffMs);
  }
}, 2000);

// --- Freeze recovery --------------------------------------------------------
// A tab whose main thread is blocked cannot heal itself: the content script
// that would notice is frozen along with the page. So the watchdog lives here,
// in a separate JS context that stays responsive, and decides from silence.
// Silence is the signal: a slow-but-alive page keeps beating, a frozen one
// cannot. Only a confirmed freeze reloads, so a long healthy answer is never
// interrupted.
const FREEZE_RELOAD_MS = 20000;

/** The turn currently being observed, or null when idle. */
let activeTurn = null;

// Side panel + popup control messages. These come from an extension page, not
// from a web page, so they are trusted by origin; they still never widen a
// grant on their own (the panel performs permissions.request under a gesture).
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message.type !== 'string') return undefined;

  if (message.type === 'agent_attach' || message.type === 'agent_detach') {
    (async () => {
      if (message.type === 'agent_attach') {
        const result = await attachPageTab({ tabId: message.tabId });
        sendResponse(result);
      } else {
        const state = await readTabState();
        const next = TP_TABS.detach(state, message.tabId);
        await writeTabState(next);
        sendResponse({ ok: true, data: { attached: next.attached } });
      }
    })().catch((err) => sendResponse({ ok: false, error: { code: 'invalid_payload', message: err.message } }));
    return true; // async response
  }

  if (message.type === 'agent_capabilities') {
    (async () => {
      const gate = await readGateState();
      const state = await readTabState();
      sendResponse({
        ok: true,
        data: {
          universalEnabled: gate.enabled,
          version: chrome.runtime.getManifest().version,
          grantedOrigins: gate.granted,
          attachedTabs: state.attached,
          cdpAvailable: Boolean(chrome.debugger),
        },
      });
    })();
    return true;
  }

  return undefined;
});

// Relays messages from content script back to server
chrome.runtime.onMessage.addListener((message, _sender, _sendResponse) => {
  // Liveness beacon: kept in the worker, never forwarded. A page that is slow
  // but alive keeps sending these; a tab with a blocked main thread goes
  // silent, and that silence is what the watchdog acts on.
  if (message.type === "turn_heartbeat") {
    if (activeTurn) activeTurn.lastBeatAt = Date.now();
    return;
  }
  if (message.type === "turn_complete") {
    activeTurn = null;
  }
  if (message.type === "stream_delta" || message.type === "turn_complete" || message.type === "extension_log") {
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify(message));
      } catch (err) {
        console.error("[Timepass MV3] Failed to relay message to server:", err);
      }
    }
  }
});

async function handleFreezeWatchdog() {
  if (!activeTurn || activeTurn.handled) return;
  if (Date.now() - activeTurn.lastBeatAt < FREEZE_RELOAD_MS) return;

  const turn = activeTurn;
  turn.handled = true;
  const silentFor = Date.now() - turn.lastBeatAt;
  console.warn(`[Timepass MV3] Gemini tab silent for ${silentFor}ms with a turn in flight; reloading to recover the saved response.`);

  try {
    await chrome.tabs.reload(turn.tabId);
    await waitTabLoaded(turn.tabId);
    // The conversation is re-rendered from the server, so the answer that was
    // already produced is recovered rather than re-asked.
    const res = await sendMessageWithRetry(turn.tabId, {
      action: "recover_last_response",
      payload: { timeoutMs: 45000 }
    });
    if (!res || res.success !== true) {
      throw new Error((res && res.error) || "recovery returned no response");
    }
    activeTurn = null;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({
        id: turn.id,
        success: true,
        response: { success: true, recovered: true, text: res.text, chatId: res.chatId }
      }));
    }
  } catch (err) {
    console.error("[Timepass MV3] Freeze recovery failed:", err);
    activeTurn = null;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({
        id: turn.id,
        success: false,
        error: `Tab froze and the saved response could not be recovered: ${err.message}`
      }));
    }
  }
}

setInterval(() => { handleFreezeWatchdog().catch(() => {}); }, 2000);

// Connect on worker start
connectWebSocket();


// Cookie Helper: Read cookies for domain
async function readCookiesForDomain(domain) {
  const cookies = await chrome.cookies.getAll({ domain });
  return cookies.map(c => ({
    name: c.name,
    value: c.value,
    domain: c.domain,
    path: c.path,
    secure: c.secure,
    httpOnly: c.httpOnly,
    sameSite: c.sameSite,
    expirationDate: c.expirationDate,
    session: c.session,
    host: `https://${c.domain.replace(/^\./, "")}${c.path}`
  }));
}

// Cookie Helper: Restore cookies
async function writeCookies(domain, payload) {
  if (!Array.isArray(payload) || payload.length === 0) {
    throw new Error(
      'cookies:restore requires a non-empty array in payload.cookies — refusing to wipe existing cookies.'
    );
  }

  // Validate EVERY cookie BEFORE touching the existing jar: a malformed
  // entry must not be able to destroy the cookies it fails to replace.
  payload.forEach((c, i) => {
    if (!c || typeof c !== "object") {
      throw new Error(`Invalid cookie at index ${i}: expected an object.`);
    }
    if (typeof c.name !== "string" || c.name === "") {
      throw new Error(`Invalid cookie at index ${i}: "name" must be a non-empty string.`);
    }
    if (typeof c.value !== "string") {
      throw new Error(`Invalid cookie at index ${i}: "value" must be a string.`);
    }
    if (typeof c.host !== "string" || !/^https?:\/\//.test(c.host)) {
      throw new Error(`Invalid cookie at index ${i}: "host" must be an http(s) URL (as exported by cookies-get).`);
    }
  });

  const existing = await chrome.cookies.getAll({ domain });

  // Single rolling backup per domain (storage.local), taken before the wipe,
  // so a failed write can be rolled back instead of leaving an empty jar.
  const backupKey = `cookieBackup:${domain}`;
  try {
    await chrome.storage.local.set({ [backupKey]: existing, [`cookieBackup:${domain}:savedAt`]: Date.now() });
  } catch (err) {
    console.warn("[Timepass MV3] Could not store cookie backup:", err);
  }

  await Promise.all(
    existing.map(c => chrome.cookies.remove({
      url: `https://${c.domain.replace(/^\./, "")}${c.path}`,
      name: c.name
    }))
  );

  const failures = [];
  for (const [i, c] of payload.entries()) {
    try {
      await chrome.cookies.set({
        url: c.host,
        name: c.name,
        value: c.value,
        domain: c.domain,
        path: c.path || "/",
        secure: c.secure,
        httpOnly: c.httpOnly,
        sameSite: c.sameSite,
        expirationDate: c.expirationDate
      });
    } catch (err) {
      failures.push(`#${i} ${c.name}: ${err.message}`);
    }
  }

  if (failures.length > 0) {
    // Roll back to the pre-wipe state from the backup.
    let restored = 0;
    for (const c of existing) {
      try {
        await chrome.cookies.set({
          url: `https://${c.domain.replace(/^\./, "")}${c.path}`,
          name: c.name,
          value: c.value,
          domain: c.domain,
          path: c.path,
          secure: c.secure,
          httpOnly: c.httpOnly,
          sameSite: c.sameSite,
          expirationDate: c.expirationDate
        });
        restored++;
      } catch { /* keep rolling back the rest */ }
    }
    throw new Error(
      `Failed to restore ${failures.length} cookie(s): ${failures.join("; ")}. ` +
      `Rolled back ${restored}/${existing.length} previous cookies from backup.`
    );
  }
}

// --- Universal site control (page_*) --------------------------------------
// Decision-only in this phase: feature flag, host grant, tab attachment and
// capability reporting are live; the page agent that performs read/snapshot/
// act lands in U2/U3, so those actions answer not_implemented for now instead
// of pretending to work.

/** Origins already covered by the manifest's required host_permissions. */
const REQUIRED_ORIGINS = ["https://gemini.google.com"];

/** Send one reply for an action id. */
function replyToServer(id, success, response, error) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  const envelope = success
    ? { id, success: true, response }
    : { id, success: false, error: typeof error === "string" ? error : (error && error.message) || "unknown error" };
  try {
    ws.send(JSON.stringify(envelope));
  } catch (err) {
    console.error("[Timepass MV3] Failed to send page reply:", err);
  }
}

/** Load the agent-tab registry from session storage. */
async function readTabState() {
  try {
    const stored = await chrome.storage.session.get(TP_TABS.STORAGE_KEY);
    return TP_TABS.normalizeState(stored && stored[TP_TABS.STORAGE_KEY]);
  } catch {
    return TP_TABS.emptyState();
  }
}

/** Persist the agent-tab registry. */
async function writeTabState(state) {
  try {
    await chrome.storage.session.set({ [TP_TABS.STORAGE_KEY]: state });
  } catch (err) {
    console.warn("[Timepass MV3] Could not persist agent tabs:", err);
  }
}

/** @returns {Promise<Record<string, number[]>>} The stored latency series. */
async function readMetrics() {
  try {
    const stored = await chrome.storage.session.get(TP_METRICS.STORAGE_KEY);
    const value = stored && stored[TP_METRICS.STORAGE_KEY];
    return value && typeof value === "object" ? value : {};
  } catch {
    return {};
  }
}

/**
 * Record how long one page operation took.
 *
 * Fire-and-forget by design: a metrics write must never delay or fail the action
 * it is measuring, so the reply is already on its way when this runs.
 *
 * @param {string} action - The page_* action name.
 * @param {number} started - Date.now() before the action.
 */
function noteDuration(action, started) {
  const elapsed = Date.now() - started;
  readMetrics()
    .then((store) => {
      const next = TP_METRICS.record(store, action, elapsed);
      return chrome.storage.session.set({ [TP_METRICS.STORAGE_KEY]: next });
    })
    .catch(() => {
      /* metrics are diagnostics, never load-bearing */
    });
}

/**
 * The origins the extension currently holds host permission for, as a set the
 * gate can use. chrome.permissions.getAll() also reports the required hosts,
 * so required and optional grants are filtered the same way.
 */
async function readGrantedOrigins() {
  try {
    const all = await chrome.permissions.getAll();
    const origins = (all.origins || [])
      .map((pattern) => TP_PERMISSIONS.originOf(String(pattern).replace(/\*$/, "")))
      .filter(Boolean);
    return [...new Set(origins)];
  } catch (err) {
    console.warn("[Timepass MV3] Could not read granted origins:", err);
    return [];
  }
}

/** Current gate state: feature flag + grants + required origins + allow-all. */
async function readGateState() {
  const local = await chrome.storage.local.get([TP_PERMISSIONS.FLAG_KEY, "allowAllSites"]);
  return {
    enabled: TP_PERMISSIONS.isUniversalEnabled(local),
    granted: await readGrantedOrigins(),
    requiredOrigins: REQUIRED_ORIGINS,
    allowAll: local.allowAllSites === true,
  };
}

/** Resolve a target tab for a page_* action, enforcing attachment. */
async function resolvePageTab(state, tabId) {
  const target = TP_TABS.resolveTarget(state, tabId);
  if (!target.tabId) {
    return { error: TP_TABS.notAttached(target.error), info: null };
  }
  try {
    const info = await chrome.tabs.get(target.tabId);
    return { error: null, info };
  } catch {
    // Chrome closed the tab behind our back: drop it from the registry so the
    // next call sees a consistent view instead of a phantom id.
    const pruned = TP_TABS.detach(state, target.tabId);
    await writeTabState(pruned);
    return { error: TP_TABS.notAttached(`Tab ${target.tabId} no longer exists.`), info: null };
  }
}

const PAGE_ACTIONS = new Set([
  "page_read",
  "page_snapshot",
  "page_act",
  "page_open",
  "page_nav",
  "page_tabs",
  "page_attach",
  "page_detach",
  "page_eval",
  "page_net",
  "page_console",
  "page_capabilities",
]);

async function handlePageMessage(id, action, payload) {
  // 1. Unknown action.
  if (!PAGE_ACTIONS.has(action)) {
    replyToServer(id, true, {
      ok: false,
      error: { code: "invalid_payload", message: `Unknown page action: ${action}` },
    });
    return;
  }

  // 2. Capabilities is always answerable so a caller can discover why the
  //    rest is refused, and so the CLI can print the exact state.
  if (action === "page_capabilities") {
    const gate = await readGateState();
    const state = await readTabState();
    // Latency series are for diagnosing "why is this site slow", so they are
    // only revealed when the operator asked for them.
    const debug = payload && payload.debug === true;
    const metrics = debug ? TP_METRICS.summarise(await readMetrics()) : undefined;
    replyToServer(id, true, {
      ok: true,
      data: {
        universalEnabled: gate.enabled,
        version: chrome.runtime.getManifest().version,
        grantedOrigins: gate.granted,
        attachedTabs: state.attached,
        cdpAvailable: Boolean(chrome.debugger),
        tiers: gate.enabled ? ["dom", "pointer", "cdp"] : [],
        budgets: { maxNodes: 5000, maxRefs: 300, maxChars: 20000, maxMillis: 1500 },
        ...(metrics ? { metrics } : {}),
      },
    });
    return;
  }

  // 3. Feature flag.
  const gate = await readGateState();
  if (!gate.enabled) {
    replyToServer(id, true, TP_PERMISSIONS.notEnabled());
    return;
  }

  // 4. Tab bookkeeping never needs host access: listing tabs is metadata.
  if (action === "page_tabs") {
    const tabs = await listPageTabs(payload.scope || "attached");
    replyToServer(id, true, { ok: true, data: { tabs } });
    return;
  }

  if (action === "page_attach") {
    const result = await attachPageTab(payload);
    replyToServer(id, true, result);
    return;
  }

  if (action === "page_detach") {
    const state = await readTabState();
    const next = TP_TABS.detach(state, payload.tabId);
    await writeTabState(next);
    replyToServer(id, true, { ok: true, data: { attached: next.attached } });
    return;
  }

  // 5. Everything else needs an attached tab AND a host grant for its origin.
  const state = await readTabState();

  if (action === "page_open") {
    const targetUrl = String(payload.url || "");
    const refusal = TP_PERMISSIONS.gate(targetUrl, gate);
    if (!refusal.allowed) {
      replyToServer(id, true, refusal.reply);
      return;
    }
    const started = Date.now();
    const reply = await openPageTab(payload, targetUrl);
    noteDuration(action, started);
    replyToServer(id, true, reply);
    return;
  }

  const { error, info } = await resolvePageTab(state, payload.tabId);
  if (error) {
    replyToServer(id, true, error);
    return;
  }

  const url = info.url || info.pendingUrl || "";
  const refusal = TP_PERMISSIONS.gate(url, gate);
  if (!refusal.allowed) {
    replyToServer(id, true, refusal.reply);
    return;
  }

  // page_nav with a target URL must gate the DESTINATION too, not just the
  // page it is leaving, or a granted site could be used to drive an ungranted one.
  if (action === "page_nav" && typeof payload.url === "string" && payload.url) {
    const destination = TP_PERMISSIONS.gate(payload.url, gate);
    if (!destination.allowed) {
      replyToServer(id, true, destination.reply);
      return;
    }
  }

  // 6. Hand the action to the page agent. `page_nav` cannot use the agent for
  //    the actual navigation (the document is replaced), so it is handled first.
  if (action === "page_nav") {
    replyToServer(id, true, await navigatePageTab(info, payload));
    return;
  }

  // 7. The explicit CDP rung: used for trusted input, closed shadow roots,
  //    dialogs and anything the DOM tier cannot reach. Attach -> run -> detach.
  if (action === "page_act" && payload && payload.strategy === "cdp") {
    const started = Date.now();
    const reply = await runCdpAct(info, payload);
    noteDuration(action, started);
    replyToServer(id, true, reply);
    return;
  }

  if (action === "page_eval") {
    const started = Date.now();
    const reply = await runEval(info, payload);
    noteDuration(action, started);
    replyToServer(id, true, reply);
    return;
  }

  if (action === "page_console") {
    // The page agent records console output only for tabs it is injected into;
    // there is no cheap cross-origin console buffer without the debugger, so
    // this reports an honest empty list rather than fabricating entries.
    replyToServer(id, true, {
      ok: true,
      data: { messages: [], notice: "Console capture requires the debugger tier; use page_eval for one-off queries." },
    });
    return;
  }

  if (action === "page_net") {
    replyToServer(id, true, {
      ok: true,
      data: { requests: [], notice: "Network capture requires the debugger tier (Network domain), which this phase does not attach persistently." },
    });
    return;
  }

  const started = Date.now();
  const agentReply = await dispatchToAgent(info.id, action, payload);
  noteDuration(action, started);
  replyToServer(id, true, agentReply);
}

/**
 * Run one CDP action, attaching only for the duration of that action.
 *
 * The ownership probe is `Runtime.enable`: it succeeds only for the client that
 * owns the session, which is the only reliable answer to "am I attached?".
 */
async function runCdpAct(info, payload) {
  if (info.url && !TP_CDP.isAttachableUrl(info.url)) {
    return {
      ok: false,
      error: {
        code: "unsupported_surface",
        message: `${info.url} cannot be attached by the debugger.`,
        hint: "Restricted pages (chrome://, the Web Store, the PDF viewer) are not scriptable.",
      },
    };
  }

  const started = Date.now();
  const debuggee = { tabId: info.id };
  let attached = false;

  try {
    const owned = await tryTakeOwnership(debuggee);
    if (!owned.ok) return { ok: false, error: owned.error };
    attached = owned.attached;

    const result = await performCdpAction(debuggee, info, payload);
    return { ok: true, data: result, tier: "cdp", native: true, ms: Date.now() - started };
  } catch (err) {
    return { ok: false, error: TP_CDP.classifyDebuggerError(err && err.message ? err.message : String(err)) };
  } finally {
    if (attached) {
      try {
        await chrome.debugger.detach(debuggee);
      } catch {
        /* already detached */
      }
    }
  }
}

/**
 * Attach, or adopt a session this worker already owns after a restart.
 *
 * @param {{tabId: number}} debuggee
 * @returns {Promise<{ok: true, attached: boolean} | {ok: false, error: object}>}
 */
async function tryTakeOwnership(debuggee) {
  const probe = await probeOwnership(debuggee);
  if (probe === "owned") return { ok: true, attached: false };

  try {
    // Runtime.enable is deliberately NOT sent after a successful attach: the
    // attach itself proves ownership, and the Runtime domain is only enabled
    // when an evaluation actually needs it.
    await chrome.debugger.attach(debuggee, TP_CDP.PROTOCOL_VERSION);
    return { ok: true, attached: true };
  } catch (err) {
    // Chrome may keep our session across a worker restart; probe once more
    // before reporting the tab as taken by somebody else.
    if ((await probeOwnership(debuggee)) === "owned") return { ok: true, attached: false };
    return { ok: false, error: TP_CDP.classifyDebuggerError(err.message) };
  }
}

/** 'owned' when sendCommand succeeds, 'foreign' when another client holds it. */
async function probeOwnership(debuggee) {
  try {
    await chrome.debugger.sendCommand(debuggee, "Runtime.enable");
    return "owned";
  } catch {
    return "foreign";
  }
}

/** Perform exactly one CDP action. */
async function performCdpAction(debuggee, info, payload) {
  const action = payload.action;
  const send = (method, params) => chrome.debugger.sendCommand(debuggee, method, params || {});

  if (action === "click") {
    const point = await elementCentre(debuggee, info, payload);
    for (const command of TP_CDP.clickCommands({ ...point, clickCount: payload.count || 1 })) {
      await send(command.method, command.params);
    }
    await settle(payload.settleMs);
    return actReply("click", info);
  }

  if (action === "type") {
    await focusTarget(debuggee, info, payload);
    for (const command of TP_CDP.typeCommands(payload.text == null ? "" : String(payload.text))) {
      await send(command.method, command.params);
    }
    await settle(payload.settleMs);
    return actReply("type", info);
  }

  if (action === "press") {
    await focusTarget(debuggee, info, payload);
    for (const command of TP_CDP.keyCommands(payload.key || payload.text || "Enter")) {
      await send(command.method, command.params);
    }
    await settle(payload.settleMs);
    return actReply("press", info);
  }

  if (action === "scroll") {
    const dy = Number.isFinite(payload.dy) ? payload.dy : 600;
    await send("Input.dispatchMouseEvent", { type: "mouseWheel", x: 0, y: 0, deltaX: 0, deltaY: dy });
    await settle(payload.settleMs);
    return actReply("scroll", info);
  }

  throw new Error(`CDP rung does not implement "${action}".`);
}
/**
 * Resolve a ref/selector to a viewport centre.
 *
 * Geometry is asked from the page agent, not from Runtime.evaluate: refs live in
 * the agent's isolated world, and a main-world expression cannot see them. This
 * keeps one ref vocabulary across the DOM and CDP tiers.
 */
async function elementCentre(debuggee, info, payload) {
  await ensureAgentInjected(info.id);
  let reply;
  try {
    reply = await chrome.tabs.sendMessage(info.id, { action: "agent_rect", payload });
  } catch (err) {
    throw new Error("Could not reach the page agent to measure the target: " + err.message, { cause: err });
  }
  if (!reply || !reply.ok) {
    const error = (reply && reply.error) || { code: "stale_ref", message: "Could not resolve the target element." };
    const wrapped = new Error(error.message);
    wrapped.code = error.code;
    throw wrapped;
  }
  const point = reply.data;
  if (!point || typeof point.x !== "number") throw new Error("Could not resolve the target element's position.");
  // A trusted click at an off-screen point hits nothing: scroll it in first.
  if (!point.inViewport) {
    await chrome.debugger.sendCommand(debuggee, "Runtime.evaluate", {
      expression: "window.scrollTo(0,0)",
      returnByValue: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    return elementCentre(debuggee, info, payload);
  }
  return { x: point.x, y: point.y };
}

/** Focus the target before typing, so keystrokes land in it. */
async function focusTarget(_debuggee, info, payload) {
  try {
    await chrome.tabs.sendMessage(info.id, { action: "agent_focus", payload });
  } catch {
    /* typing still works when a field already holds focus */
  }
}

/** Small settle window; CDP has no "wait for quiescence" primitive. */
function settle(settleMs) {
  const ms = Math.max(0, Math.min(Number(settleMs) || 150, 5000));
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Act reply in the same shape the DOM tier produces. */
function actReply(action, info) {
  return {
    action,
    tier: "cdp",
    native: true,
    url: info.url || "",
    changed: true,
    generation: 0,
  };
}

/**
 * page_eval: isolated world by default (CSP-proof), main world on request.
 *
 * A MAIN-world evaluation is subject to the page's own CSP, so an EvalError is
 * reported as `csp_blocked` rather than being swallowed.
 */
async function runEval(info, payload) {
  const expression = payload.expression;
  if (typeof expression !== "string" || !expression.trim()) {
    return { ok: false, error: { code: "invalid_payload", message: "page_eval requires an expression." } };
  }
  const world = payload.world === "main" ? "MAIN" : "ISOLATED";

  if (world === "ISOLATED") {
    // The agent already lives in the isolated world; ask it, so no debugger
    // banner is needed for the common case.
    try {
      const reply = await chrome.tabs.sendMessage(info.id, {
        action: "agent_eval",
        payload: { expression, awaitPromise: payload.awaitPromise !== false },
      });
      if (reply && reply.ok) return reply;
    } catch {
      /* fall through to the debugger path */
    }
  }

  const injected = await ensureAgentInjected(info.id);
  if (!injected.ok) return injected;

  try {
    const [{ result } = {}] = await chrome.scripting.executeScript({
      target: { tabId: info.id, allFrames: false },
      world,
      args: [expression],
      func: (source) => {
        return new Function("return (" + source + ")")();
      },
    });
    return { ok: true, data: { value: result === undefined ? null : result, world: world === "MAIN" ? "main" : "isolated" } };
  } catch (err) {
    const text = err && err.message ? err.message : String(err);
    if (/Content Security Policy|unsafe-eval/i.test(text)) {
      return {
        ok: false,
        error: {
          code: "csp_blocked",
          message: text,
          hint: "This page forbids eval; use world=isolated, which is not subject to the page CSP.",
        },
      };
    }
    return { ok: false, error: TP_CDP.classifyDebuggerError(text) };
  }
}

/** Map a page_* action to its in-page agent action. */
const AGENT_ACTION_FOR = {
  page_read: "agent_read",
  page_snapshot: "agent_snapshot",
  page_act: "agent_act",
};

/**
 * Inject the agent into an attached tab if needed, then forward the action.
 *
 * The warm path is one `tabs.sendMessage` (~1-3ms); the cold path pays an
 * `executeScript` (~10-40ms) once per tab and is what lets the agent work on
 * an arbitrary origin without a manifest content-script entry.
 */
async function dispatchToAgent(tabId, action, payload) {
  const agentAction = AGENT_ACTION_FOR[action];
  if (!agentAction) {
    return {
      ok: false,
      error: {
        code: "not_implemented",
        message: `${action} is not wired to the page agent yet.`,
      },
    };
  }

  const injected = await ensureAgentInjected(tabId);
  if (!injected.ok) return injected;

  try {
    const reply = await chrome.tabs.sendMessage(tabId, {
      action: agentAction,
      payload: stripTabId(payload),
    });
    return reply || {
      ok: false,
      error: { code: "timeout", message: "The page agent returned no reply." },
    };
  } catch (err) {
    // Most common cause: the document navigated between inject and dispatch,
    // taking the agent with it. Report it as such; the caller re-snapshots.
    return {
      ok: false,
      error: {
        code: "tab_not_attached",
        message: `The page agent is not running in tab ${tabId}: ${err.message}`,
        hint: "The tab may have navigated or been reloaded. Open it again with browser_site_open.",
      },
    };
  }
}

/** Drop transport-only fields before the payload reaches page code. */
function stripTabId(payload) {
  const copy = Object.assign({}, payload);
  delete copy.tabId;
  return copy;
}

/** Inject agent-lib.js then agent.js, unless the guard global is present. */
async function ensureAgentInjected(tabId) {
  const ready = await pingAgent(tabId);
  if (ready) return { ok: true };

  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: false },
      files: ["agent-lib.js", "agent.js"],
    });
  } catch (err) {
    return {
      ok: false,
      error: {
        code: "permission_required",
        message: `Cannot inject into tab ${tabId}: ${err.message}`,
        hint: "Click the Timepass extension icon -> \"Allow this site\" for this origin, then retry.",
      },
    };
  }

  if (await pingAgent(tabId)) return { ok: true };
  return {
    ok: false,
    error: {
      code: "unsupported_surface",
      message: "The page agent did not start in this tab.",
      hint: "Restricted pages (chrome://, the Web Store, PDF viewer) cannot be scripted.",
    },
  };
}

/** Is the agent alive in this tab? */
async function pingAgent(tabId) {
  try {
    const reply = await chrome.tabs.sendMessage(tabId, { action: "agent_ping" });
    return Boolean(reply && reply.ok);
  } catch {
    return false;
  }
}

/** Navigate an attached tab, then wait for readiness without fixed sleeps. */
async function navigatePageTab(info, payload) {
  const kind = payload.kind || (payload.url ? "goto" : "reload");
  try {
    if (kind === "back") await chrome.tabs.goBack(info.id);
    else if (kind === "forward") await chrome.tabs.goForward(info.id);
    else if (kind === "reload") await chrome.tabs.reload(info.id);
    else if (kind === "goto" && payload.url) await chrome.tabs.update(info.id, { url: String(payload.url) });
    else {
      return { ok: false, error: { code: "invalid_payload", message: "page_nav needs a url for goto." } };
    }
  } catch (err) {
    return { ok: false, error: { code: "invalid_payload", message: err.message } };
  }

  const ready = await waitForPageReady(info.id, payload.waitUntil || "dom", payload.settleMs);
  return {
    ok: true,
    data: { tabId: info.id, url: ready.url, title: ready.title, status: ready.status },
  };
}

/** List tabs with attach + grant state. */
async function listPageTabs(scope) {
  const state = await readTabState();
  const gate = await readGateState();
  const query = scope === "all" || scope === "mine" ? {} : { url: ["http://*/*", "https://*/*"] };
  const tabs = await chrome.tabs.query(query);
  const groups = await chrome.tabGroups.query({});

  return tabs
    .filter((tab) => {
      if (scope === "attached") return state.attached.includes(tab.id);
      if (scope === "mine") return state.mine.includes(tab.id);
      return true;
    })
    .map((tab) => ({
      id: tab.id,
      url: tab.url || tab.pendingUrl || "",
      title: tab.title || "",
      status: tab.status || "unknown",
      active: tab.active === true,
      windowId: tab.windowId,
      groupId: tab.groupId,
      groupName: groups.find((g) => g.id === tab.groupId)?.title || null,
      attached: state.attached.includes(tab.id),
      mine: state.mine.includes(tab.id),
      granted: TP_PERMISSIONS.isAllowed(tab.url || tab.pendingUrl || "", gate),
    }));
}

/** Attach an existing tab, or open+attach a URL. */
async function attachPageTab(payload) {
  const state = await readTabState();

  if (payload.auto === true) {
    const next = { ...state, auto: true };
    await writeTabState(next);
    return { ok: true, data: { attached: next.attached } };
  }

  if (payload.url) {
    const gate = await readGateState();
    const refusal = TP_PERMISSIONS.gate(String(payload.url), gate);
    if (!refusal.allowed) return refusal.reply;
    const opened = await openPageTab({ url: payload.url, group: true }, String(payload.url));
    return opened;
  }

  if (!payload.tabId) {
    return { ok: false, error: { code: "invalid_payload", message: "page_attach needs tabId or url." } };
  }

  let info;
  try {
    info = await chrome.tabs.get(payload.tabId);
  } catch {
    return TP_TABS.notAttached(`Tab ${payload.tabId} does not exist.`);
  }

  const gate = await readGateState();
  const refusal = TP_PERMISSIONS.gate(info.url || info.pendingUrl || "", gate);
  if (!refusal.allowed) return refusal.reply;

  const next = TP_TABS.attach(state, [payload.tabId]);
  await writeTabState(next);
  return { ok: true, data: { attached: next.attached } };
}

/** Open a URL in an agent tab (reusing an attached one unless newTab). */
async function openPageTab(payload, url) {
  const state = await readTabState();
  const targetUrl = String(url);

  let tab = null;
  if (payload.newTab !== true) {
    const reusable = state.attached.find((tabId) => state.mine.includes(tabId));
    if (reusable) {
      try {
        tab = await chrome.tabs.update(reusable, { url: targetUrl });
      } catch {
        tab = null;
      }
    }
  }
  if (!tab) {
    tab = await chrome.tabs.create({ url: targetUrl, active: payload.active === true });
  }

  if (payload.group !== false) {
    await ensureAgentTabGroup(tab.id);
  }

  const next = TP_TABS.attach(state, [tab.id], { mine: true });
  await writeTabState(next);

  const loaded = await waitForPageReady(tab.id, payload.waitUntil || "dom", payload.settleMs).catch(() => null);
  return {
    ok: true,
    data: {
      tabId: tab.id,
      url: (loaded && loaded.url) || tab.url || targetUrl,
      title: (loaded && loaded.title) || tab.title || "",
      status: (loaded && loaded.status) || tab.status || "loading",
      readyMs: loaded ? loaded.readyMs : 0,
      attached: true,
    },
  };
}

/** Wait for a tab to be usable without a fixed sleep. */
async function waitForPageReady(tabId, waitUntil, settleMs) {
  const started = Date.now();
  const budget = 30000;
  const wantComplete = waitUntil === "load" || waitUntil === "network-idle";

  while (Date.now() - started < budget) {
    const tab = await chrome.tabs.get(tabId);
    const ready = wantComplete ? tab.status === "complete" : tab.status !== undefined && tab.status !== "loading" ? true : false;
    if (ready) {
      const wait = typeof settleMs === "number" && settleMs > 0 ? Math.min(settleMs, 5000) : 150;
      await new Promise((resolve) => setTimeout(resolve, wait));
      const after = await chrome.tabs.get(tabId).catch(() => tab);
      return { url: after.url || tab.url, title: after.title || tab.title, status: after.status || tab.status, readyMs: Date.now() - started };
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const tab = await chrome.tabs.get(tabId).catch(() => ({ url: "", title: "", status: "timeout" }));
  return { url: tab.url || "", title: tab.title || "", status: tab.status || "timeout", readyMs: Date.now() - started };
}

/** Group agent tabs separately from the Gemini group. */
async function ensureAgentTabGroup(tabId) {
  const AGENT_GROUP_TITLE = "🤖 Timepass Agent";
  try {
    const existing = await chrome.tabGroups.query({ title: AGENT_GROUP_TITLE });
    if (existing.length > 0) {
      await chrome.tabs.group({ tabIds: [tabId], groupId: existing[0].id });
    } else {
      const groupId = await chrome.tabs.group({ tabIds: [tabId] });
      await chrome.tabGroups.update(groupId, { title: AGENT_GROUP_TITLE, color: "blue", collapsed: false });
    }
  } catch (err) {
    console.log("[Timepass MV3] Agent tab group error:", err);
  }
}

// Keep the registry honest when tabs close. The listener lives in the worker so
// it runs even while the popup/side panel are closed.
chrome.tabs.onRemoved.addListener(async (tabId) => {
  const state = await readTabState();
  if (!state.attached.includes(tabId) && !state.mine.includes(tabId)) return;
  await writeTabState(TP_TABS.detach(state, tabId));
});

// Re-enable the side panel's grant list whenever Chrome changes our grants.
chrome.permissions.onRemoved.addListener(async () => {
  const remembered = await readGrantedOrigins();
  console.log("[Timepass MV3] Host grants now:", remembered.join(", ") || "(none)");
});
