// Timepass Gemini Extension - Background Service Worker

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