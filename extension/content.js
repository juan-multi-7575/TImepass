// Timepass Gemini Extension - Content Script (gemini.google.com)

// ===== ONE-TIME SETUP (guarded against re-injection) =====
if (!window.__timepass_content_loaded) {
  window.__timepass_content_loaded = true;

  // Remote console log interceptor with rate limiting
  const originalLog = console.log;
  const originalWarn = console.warn;
  const originalError = console.error;
  const originalInfo = console.info;

  const LOG_RATE_LIMIT = 20;
  let logCount = 0;
  let logWindowStart = Date.now();
  let logDropped = 0;

  function sendRemoteLog(level, args) {
    try {
      const now = Date.now();
      if (now - logWindowStart >= 1000) {
      if (logDropped > 0) {
        try {
          chrome.runtime.sendMessage({
            type: "extension_log",
            source: "content",
            level: "warn",
            text: "[Timepass] Dropped " + logDropped + " logs due to rate limit"
          });
        } catch { /* ignore */ }
      }
        logCount = 0;
        logDropped = 0;
        logWindowStart = now;
      }

      if (logCount >= LOG_RATE_LIMIT) {
        logDropped++;
        return;
      }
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

      chrome.runtime.sendMessage({
        type: "extension_log",
        source: "content",
        level: level,
        text: text
      });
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

  window.addEventListener("error", (event) => {
    sendRemoteLog("error", [`Unhandled error: ${event.message} at ${event.filename}:${event.lineno}:${event.colno}`]);
  });

  window.addEventListener("unhandledrejection", (event) => {
    sendRemoteLog("error", [`Unhandled rejection: ${event.reason}`]);
  });

  console.log("[Timepass Content Script] Loaded on gemini.google.com");
}

// ===== ALWAYS-ON FUNCTIONALITY (runs on every injection) =====

if (!window.__timepass_activeMutationObserver) {
  window.__timepass_activeMutationObserver = null;
}

// --- Completion signals -----------------------------------------------------
// Gemini swaps the composer send button for a stop button while a turn is in
// flight and restores it when the turn ends. That toggle is the authoritative
// "the response is finished" signal: a settle timer cannot tell a real pause
// from a frozen page, but this can.
const SEND_WRAP_SELECTORS = 'gem-icon-button.send-button, .send-button';
const SEND_BTN_SELECTORS = 'gem-icon-button.send-button button, .send-button button';

function isGenerating() {
  // 1) The send button usually keeps its wrapper while the icon swaps to a
  //    stop glyph, so check the icon name on the wrapper first.
  const wrap = document.querySelector(SEND_WRAP_SELECTORS);
  if (wrap) {
    const icon = wrap.querySelector('[data-mat-icon-name]');
    if (icon && /stop/i.test(icon.getAttribute('data-mat-icon-name') || '')) return true;
  }
  // 2) A visible explicit stop control in the composer. Exact labels keep this
  //    from false-positiving on unrelated icons elsewhere in the document.
  const stop = document.querySelector(
    'button[aria-label="Stop response"], button[aria-label="Stop generating"], button[aria-label="Stop"]'
  );
  if (stop && stop.offsetParent !== null) return true;
  // 3) A disabled send button means the turn still owns the composer.
  const send = document.querySelector(SEND_BTN_SELECTORS);
  if (send && send.getAttribute('aria-disabled') === 'true') return true;
  return false;
}

// Text alone is not a render signal: the same characters can be re-laid-out
// while nodes mutate underneath (KaTeX swapping in math, syntax highlighting,
// lazy images). Fingerprint the node count too, so "finished" means the DOM
// itself settled and not merely that the string stopped growing.
function renderFingerprint(el) {
  if (!el) return '';
  const text = (el.textContent || '').trim();
  return el.querySelectorAll('*').length + ':' + text;
}

// Liveness beacon for the service worker. A slow-but-alive page keeps emitting
// this; a tab whose main thread is blocked goes completely silent, and that
// silence is the only reliable way to tell the two apart from outside the tab.
let lastBeatAt = 0;
function beat(extra) {
  const now = Date.now();
  if (now - lastBeatAt < 2000) return;
  lastBeatAt = now;
  try {
    chrome.runtime.sendMessage(Object.assign({ type: 'turn_heartbeat', ts: now }, extra || {}));
  } catch {
    /* worker asleep; the watchdog simply sees an older beat */
  }
}

function readAnswerText(root) {
  const api = (typeof globalThis !== 'undefined' && globalThis.__timepassAnswer) || null;
  if (api) return api.readAnswerText(root);
  return root ? (root.textContent || '').trim().replace(/^Gemini said\s*/i, '').trim() : '';
}

// Observe a selected Gemini response, without falling back to unrelated page text.
async function observeResponse(config = {}) {
  const {
    responseSelector = 'response-container',
    responseSelectorStrategy = 'last',
    errorSelectors = ["[role='alert']", "[class*='error']"],
    settleMs = 3000,
    timeoutMs = 60000,
    pollMs = 600,
    preSendContainers = null,
    observeCurrent = false
  } = config;


  function resolveNarrowEl() {
    const all = document.querySelectorAll(responseSelector);
    if (all.length === 0) return null;
    return responseSelectorStrategy === 'last' ? all[all.length - 1] : all[0];
  }

  // Pin the container created *after* send. Resolving it once at start-up
  // silently polls the previous turn whenever the chat already had an answer,
  // which returns the old reply; and on a fresh chat the new container may not
  // exist yet, which dropped us to the weaker broad path.
  const preSend = preSendContainers || new Set(document.querySelectorAll(responseSelector));
  // One budget for the whole turn, not one per phase. The broad phase used to
  // start a fresh `timeoutMs` after the narrow phase had already spent up to
  // 45s, so a turn could occupy the page for nearly twice `timeoutMs` — long
  // after the caller had given up waiting and stopped listening. The caller
  // treats `timeoutMs` as the total, so the page has to treat it the same way.
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  const narrowDeadline = deadline;
  const STABLE_SAMPLES = Math.max(3, Math.ceil(settleMs / pollMs));
  const STALL_GAP_MS = Math.max(1500, pollMs * 3);

  let pinned = observeCurrent ? resolveNarrowEl() : null;
  let lastFp = null;
  let lastText = '';
  let stableSamples = 0;
  let lastPollAt = 0;
  let sawGenerating = false;
  let maxGap = 0;

  function pinTarget() {
    const all = Array.from(document.querySelectorAll(responseSelector));
    // Only a container that did not exist before we sent is a candidate.
    // Falling back to a pre-send container here would hand back the previous
    // turn's answer as if it were the reply to this prompt.
    if (pinned && !pinned.isConnected) {
      throw new Error('Pinned response was replaced; cannot safely identify the same turn');
    }
    const fresh = observeCurrent ? null : all.find(el => !preSend.has(el));
    if (!pinned && fresh) pinned = fresh;
    return pinned;
  }

  while (Date.now() < narrowDeadline) {
    await new Promise(r => setTimeout(r, pollMs));

    // A gap wider than the poll interval means the page was blocked and we
    // observed nothing during it, so it must not count as evidence that the
    // output stopped changing.
    const now = Date.now();
    const gap = lastPollAt ? now - lastPollAt : 0;
    if (gap > maxGap) maxGap = gap;
    lastPollAt = now;

    const el = pinTarget();
    const text = el ? (el.textContent || '').trim().replace(/^Gemini said\s*/i, '').trim() : '';
    const generating = isGenerating();
    if (generating) sawGenerating = true;

    if (text && text.length > lastText.length) {
      const delta = text.slice(lastText.length);
      lastText = text;
      try { chrome.runtime.sendMessage({ type: "stream_delta", delta, accumulatedText: text }); } catch (err) { console.warn('[Timepass] Failed to relay stream delta:', err); }
    }

    const fp = renderFingerprint(el);
    beat({ textLen: text.length, generating, gap });
    if (fp && fp === lastFp) {
      stableSamples = gap > STALL_GAP_MS ? 0 : stableSamples + 1;
    } else {
      stableSamples = 0;
    }
    lastFp = fp;

    // The stop button must have cleared. If it never appeared at all the signal
    // is unverified (Google markup drift), so wait longer rather than less.
    const required = sawGenerating ? STABLE_SAMPLES : STABLE_SAMPLES * 2;
    if (text && !generating && stableSamples >= required) {
      for (const sel of errorSelectors) {
        const e = el.querySelector(sel);
        if (e && e.innerText && e.innerText.trim()) throw new Error('Gemini error: ' + e.innerText.trim());
      }
      // Re-read after declaring done so the caller gets the freshest render
      // rather than the text captured when stability was first noticed.
      const finalText = (el.textContent || '').trim().replace(/^Gemini said\s*/i, '').trim();
      console.log('[Timepass] narrow done via', sawGenerating ? 'stop-button' : 'sample-count', '| stable', stableSamples, '| maxGap', maxGap, '| len', finalText.length);
      try { chrome.runtime.sendMessage({ type: "turn_complete", text: finalText, partial: false, chatId: window.location.href }); } catch (err) { console.warn('[Timepass] Failed to relay turn completion:', err); }
      return { text: finalText, partial: false, reason: sawGenerating ? 'stop-button' : 'sample-count' };
    }
  }

  // Never substitute the previous answer or unrelated page text for a turn
  // whose response container was not observed.
  const text = pinned && pinned.isConnected ? readAnswerText(pinned) : '';
  if (!text) throw new Error('Timeout waiting for the selected Gemini response');
  try { chrome.runtime.sendMessage({ type: "turn_complete", text, partial: true, reason: 'timeout', chatId: window.location.href }); } catch (err) { console.warn('[Timepass] Failed to relay turn completion:', err); }
  return { text, partial: true, reason: 'timeout' };
}

// Re-read the answer that Gemini already saved, used after the service worker
// reloads a frozen tab. Nothing is re-asked: the conversation is re-rendered
// from the server, so this returns the full response even though the live
// stream was cut off. Waits for the page to finish hydrating before trusting it.
async function recoverLastResponse(timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  const pollMs = 500;
  const STABLE_SAMPLES = 6;
  let pinned = null;
  let lastFp = null;
  let stableSamples = 0;

  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, pollMs));
    const all = document.querySelectorAll('response-container');
    if (all.length) pinned = all[all.length - 1];

    const text = pinned ? (pinned.textContent || '').trim().replace(/^Gemini said\s*/i, '').trim() : '';
    // No stream_delta here on purpose: the adapter appends deltas to whatever it
    // already collected before the freeze, so replaying the whole answer as a
    // delta would concatenate the partial text with the full one. The complete
    // text is delivered once, in turn_complete.

    const fp = renderFingerprint(pinned);
    if (fp && fp === lastFp) stableSamples += 1;
    else stableSamples = 0;
    lastFp = fp;
    beat({ textLen: text.length, generating: isGenerating(), recovering: true });

    // A freshly reloaded page usually has no stop button, but if Gemini shows
    // the turn is still running, keep waiting rather than returning a
    // half-rendered answer.
    if (text && stableSamples >= STABLE_SAMPLES && !isGenerating()) {
      const finalText = (pinned.textContent || '').trim().replace(/^Gemini said\s*/i, '').trim();
      console.log('[Timepass] recovered saved response | stable', stableSamples, '| len', finalText.length);
      try { chrome.runtime.sendMessage({ type: "turn_complete", text: finalText, recovered: true, partial: false, chatId: window.location.href }); } catch (err) { console.warn('[Timepass] Failed to relay recovered turn completion:', err); }
      return finalText;
    }
  }
  throw new Error('Reloaded the tab but the saved response never finished rendering.');
}

function RefMap() {
  this.elements = new Map();
}
RefMap.prototype.assign = function (map) {
  this.elements = new Map(map);
};
RefMap.prototype.resolve = function (index) {
  return this.elements.get(index) || null;
};
RefMap.prototype.resolveCenter = function (index) {
  const el = this.resolve(index);
  if (!el) return null;
  const rect = el.getBoundingClientRect();
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
};
RefMap.prototype.invalidate = function () {
  this.elements.clear();
};

function timepassCleanAttrs(element) {
  const attrs = {};
  for (let i = 0; i < element.attributes.length; i++) {
    const value = element.attributes[i].value.trim();
    if (value) attrs[element.attributes[i].name] = value;
  }
  return attrs;
}
function timepassTextOf(element) {
  const t = (element.textContent || '').trim();
  return t.length ? t : null;
}
function timepassRootOf(element) {
  const doc = element.ownerDocument;
  return (doc && doc.documentElement) || element;
}
function timepassElementToDict(element, root) {
  const chain = [];
  let cur = element;
  while (cur && cur !== root) {
    chain.push(cur.tagName.toLowerCase());
    cur = cur.parentElement;
  }
  if (cur === root) chain.push(root.tagName.toLowerCase());
  chain.reverse();
  const parentEl = element.parentElement;
  let parent = null;
  if (parentEl) {
    parent = {
      tag: parentEl.tagName.toLowerCase(),
      cleanedAttributes: timepassCleanAttrs(parentEl),
      text: timepassTextOf(parentEl)
    };
  }
  const siblings = [];
  if (parentEl) {
    for (let i = 0; i < parentEl.children.length; i++) {
      if (parentEl.children[i] !== element) siblings.push(parentEl.children[i].tagName.toLowerCase());
    }
  }
  const children = [];
  for (let i = 0; i < element.children.length; i++) {
    children.push(element.children[i].tagName.toLowerCase());
  }
  return {
    tag: element.tagName.toLowerCase(),
    cleanedAttributes: timepassCleanAttrs(element),
    text: timepassTextOf(element),
    tagPath: chain,
    parent,
    siblings,
    children
  };
}
function timepassSeqRatio(a, b) {
  const A = Array.isArray(a) ? a.map(String) : a == null ? [] : Array.from(String(a));
  const B = Array.isArray(b) ? b.map(String) : b == null ? [] : Array.from(String(b));
  if (A.length === 0 && B.length === 0) return 1;
  if (A.length === 0 || B.length === 0) return 0;
  if (A.length * B.length > 40000) {
    const freq = new Map();
    for (const token of A) freq.set(token, (freq.get(token) || 0) + 1);
    let common = 0;
    for (const token of B) {
      const count = freq.get(token);
      if (count) {
        common++;
        freq.set(token, count - 1);
      }
    }
    return (2 * common) / (A.length + B.length);
  }
  const dp = new Array(B.length + 1).fill(0);
  for (let i = 0; i < A.length; i++) {
    let prev = 0;
    for (let j = 0; j < B.length; j++) {
      const temp = dp[j + 1];
      if (A[i] === B[j]) dp[j + 1] = prev + 1;
      else dp[j + 1] = Math.max(dp[j], dp[j + 1]);
      prev = temp;
    }
  }
  return (2 * dp[B.length]) / (A.length + B.length);
}
function timepassDictRatio(d1, d2) {
  const k1 = Object.keys(d1);
  const k2 = Object.keys(d2);
  return timepassSeqRatio(k1, k2) * 0.5 + timepassSeqRatio(k1.map((k) => d1[k]), k2.map((k) => d2[k])) * 0.5;
}
function timepassSimilarityScore(original, node, root) {
  const data = timepassElementToDict(node, root);
  let score = 0;
  let checks = 0;
  score += original.tag === data.tag ? 1 : 0;
  checks++;
  if (original.text) {
    score += timepassSeqRatio(original.text, data.text || '');
    checks++;
  }
  score += timepassDictRatio(original.cleanedAttributes, data.cleanedAttributes);
  checks++;
  for (const attrib of ['class', 'id', 'href', 'src']) {
    const value = original.cleanedAttributes[attrib];
    if (value) {
      score += timepassSeqRatio(value, data.cleanedAttributes[attrib] || '');
      checks++;
    }
  }
  score += timepassSeqRatio(original.tagPath, data.tagPath);
  checks++;
  if (original.parent) {
    if (data.parent) {
      score += timepassSeqRatio(original.parent.tag, data.parent.tag);
      checks++;
      score += timepassDictRatio(original.parent.cleanedAttributes, data.parent.cleanedAttributes);
      checks++;
      if (original.parent.text) {
        score += timepassSeqRatio(original.parent.text, data.parent.text || '');
        checks++;
      }
    }
  }
  if (original.siblings.length) {
    score += timepassSeqRatio(original.siblings, data.siblings);
    checks++;
  }
  return checks ? score / checks : 0;
}

function AdaptiveStore() {
  this.domain = (window.location && window.location.hostname) || 'global';
}
AdaptiveStore.prototype.key = function (identifier) {
  return 'timepass:adaptive:' + this.domain + ':' + identifier;
};
AdaptiveStore.prototype.save = function (identifier, element) {
  if (!element) return;
  try {
    const data = timepassElementToDict(element, timepassRootOf(element));
    localStorage.setItem(this.key(identifier), JSON.stringify(data));
  } catch {
    return;
  }
};
AdaptiveStore.prototype.retrieve = function (identifier) {
  try {
    const raw = localStorage.getItem(this.key(identifier));
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
};
AdaptiveStore.prototype.relocate = function (fingerprint, root, threshold) {
  if (!fingerprint || !root) return null;
  const t = threshold || 0.6;
  const nodes = [root].concat(Array.from(root.querySelectorAll('*')));
  let best = null;
  let bestScore = -1;
  for (const node of nodes) {
    const score = timepassSimilarityScore(fingerprint, node, root);
    if (score > bestScore) {
      bestScore = score;
      best = node;
    }
  }
  return bestScore >= t ? best : null;
};

function ElementResolver(refMap, adaptive) {
  this.refMap = refMap;
  this.adaptive = adaptive || null;
}
ElementResolver.prototype.resolveFromSelectors = function (selectors) {
  for (const selector of selectors) {
    let el;
    try {
      el = document.querySelector(selector);
    } catch {
      continue;
    }
    if (el && (el.offsetParent !== null || el.getClientRects().length)) return el;
  }
  return null;
};
ElementResolver.prototype.resolveAdaptive = function (root) {
  if (!this.adaptive) return null;
  const fp = this.adaptive.retrieve('promptInput');
  return fp ? this.adaptive.relocate(fp, root) : null;
};

if (!window.__timepass_refMap) window.__timepass_refMap = new RefMap();
if (!window.__timepass_adaptiveStore) window.__timepass_adaptiveStore = new AdaptiveStore();
if (!window.__timepass_resolver) window.__timepass_resolver = new ElementResolver(window.__timepass_refMap, window.__timepass_adaptiveStore);

function findInputEditor() {
  const selectors = [
    "rich-textarea .ql-editor",
    "rich-textarea [contenteditable='true']",
    "[placeholder='Ask Gemini']",
    "textarea[placeholder*='Ask']",
    "div[contenteditable='true'][data-placeholder*='Ask']",
    "[aria-label*='Ask Gemini']",
    "[aria-label*='Prompt']",
    "div[role='textbox']",
    "rich-textarea > div > p",
    "div[contenteditable='true']"
  ];
  const editor = window.__timepass_resolver.resolveFromSelectors(selectors);
  if (editor) {
    window.__timepass_adaptiveStore.save('promptInput', editor);
    return editor;
  }
  const healed = window.__timepass_resolver.resolveAdaptive(document.body);
  if (healed) {
    window.__timepass_adaptiveStore.save('promptInput', healed);
    return healed;
  }
  return null;
}

// Typing simulation — handles both contenteditable and textarea/input
function simulateTyping(element, text, deadline = Infinity) {
  return new Promise((resolve, reject) => {
    let current = element;
    current.focus();
    current.click();
    const readEditor = el => (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') ? el.value : (el.textContent || '');
    const existing = readEditor(current);
    if (existing && existing.trim() !== 'Ask Gemini') {
      reject(new Error('Prompt editor contains an existing draft; refusing to overwrite or append to it.'));
      return;
    }
    // Clear placeholder content
    if (current.tagName === 'TEXTAREA' || current.tagName === 'INPUT') {
      current.value = '';
      current.dispatchEvent(new Event('input', { bubbles: true }));
    } else {
      // contenteditable: ensure empty
      if (current.innerText && current.innerText.trim() === 'Ask Gemini') current.textContent = '';
    }
    // Prefer native insertion for editors that accept it. If unsupported and
    // nothing changed, retain the conservative chunked fallback. A partial or
    // unexpected mutation is an error, never a reason to insert the prompt twice.
    if (current.isConnected && typeof document.execCommand === 'function') {
      try { document.execCommand('insertText', false, text); } catch { /* use fallback if unchanged */ }
      if (current.isConnected) {
        const inserted = readEditor(current);
        if (inserted === text) { resolve(); return; }
        if (inserted) {
          reject(new Error('Native prompt insertion did not match the requested text; refusing to send.'));
          return;
        }
      }
    }
    const chunkSize = 15;
    let i = 0;
    // Gemini rebuilds the composer while it takes focus, so the node captured
    // before typing is routinely stale a few keystrokes in. That used to abort
    // the whole turn even though the prompt was perfectly typeable — only our
    // handle on the box was out of date. Re-locate it and carry on.
    let relocations = 0;
    const MAX_RELOCATIONS = 5;
    const interval = setInterval(() => {
      beat({ typing: true });
      if (Date.now() >= deadline) {
        clearInterval(interval);
        reject(new Error('Timeout while inserting prompt'));
        return;
      }
      if (!current.isConnected) {
        relocations++;
        if (relocations > MAX_RELOCATIONS) {
          clearInterval(interval);
          reject(new Error('Input editor kept being replaced while typing the prompt.'));
          return;
        }
        const fresh = findInputEditor();
        // No editor yet: wait for the next tick rather than giving up.
        if (!fresh) return;
        current = fresh;
        const restored = readEditor(current);
        if (!text.startsWith(restored)) {
          clearInterval(interval);
          reject(new Error('Replacement editor contains unexpected text; refusing to send.'));
          return;
        }
        i = restored.length;
        return;
      }
      if (i >= text.length) {
        clearInterval(interval);
        if (readEditor(current) !== text) {
          reject(new Error('Prompt verification failed; refusing to send.'));
          return;
        }
        resolve();
        return;
      }
      let end = Math.min(i + chunkSize, text.length);
      // Never dispatch half of a UTF-16 surrogate pair as a separate input.
      if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]) && /[\uDC00-\uDFFF]/.test(text[end])) end++;
      const chunk = text.slice(i, end);
      if (current.tagName === 'TEXTAREA' || current.tagName === 'INPUT') {
        current.value += chunk;
      } else {
        current.textContent += chunk;
      }
      current.dispatchEvent(new InputEvent("input", { bubbles: true, data: chunk, inputType: "insertText" }));
      i += chunk.length;
    }, 30);
  });
}

// Find the Gemini "Send" button using the same tiered selectors as click_send
function findSendButton() {
  const selectors = [
    'gem-icon-button.send-button button',
    '.send-button button',
    'gem-icon-button.send-button',
    '.send-button',
    'button[aria-label*="Send"]',
    'button[aria-label*="send"]',
    'button[mattooltip*="Send"]',
    'button[aria-label*="Submit"]',
    'button[aria-label*="Generate"]'
  ];

  for (const sel of selectors) {
    const btn = document.querySelector(sel);
    if (!btn) continue;
    // Skip disabled send buttons — Gemini disables Send while a turn is
    // still generating; clicking one is a silent no-op that looks like success.
    const disabled =
      btn.disabled === true ||
      btn.getAttribute("aria-disabled") === "true" ||
      (btn.closest && btn.closest("[aria-disabled='true'], [disabled]")) ||
      (btn.matches && btn.matches(":disabled"));
    if (!disabled) return btn;
  }
  return null;
}

// Read conversation history from the Gemini sidebar (best-effort, resilient)
function readHistory() {
  try {
    const items = [];
    const seen = new Set();
    const sidebar = document.querySelector('aside, [class*="sidebar"], [class*="history-pane"]');
    const links = sidebar ? sidebar.querySelectorAll('a[href*="/app/"]') : [];
    for (const link of links) {
      const url = link.href;
      const title = (link.textContent || "").trim();
      if (!url || seen.has(url)) continue;
      if (!title && url.endsWith("/app")) continue;
      seen.add(url);
      items.push({ title: title || url, url });
    }
    return { success: true, history: items };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

// Select a conversation from the Gemini sidebar by title or url
function selectHistory(target) {
  const title = (target && target.title || "").trim().toLowerCase();
  const url = target && target.url;
  const sidebar = document.querySelector('aside, [class*="sidebar"], [class*="history-pane"]');
  const links = sidebar ? sidebar.querySelectorAll('a[href*="/app/"]') : [];
  for (const link of links) {
    const matchTitle = title && (link.textContent || "").trim().toLowerCase().includes(title);
    const matchUrl = url && link.href === url;
    if (matchTitle || matchUrl) {
      link.click();
      return { success: true, url: link.href };
    }
  }
  return { success: false, error: "History item not found: " + (title || url || "(no target)") };
}

// Chrome message handler (registered only once per page load)
if (!window.__timepass_listener_registered) {
  window.__timepass_listener_registered = true;

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    const { action, payload } = message || {};

    // Live path used by the adapter: type the prompt then click Send.
    if (action === "inject_and_send") {
      (async () => {
        const text = (payload && (payload.prompt || payload.text)) || "";
        const editor = findInputEditor();
        if (!editor) {
          sendResponse({ success: false, error: "Input editor not found" });
          return;
        }
        if (!text) {
          sendResponse({ success: false, error: "Missing payload.prompt" });
          return;
        }

        try {
          // Model switch disabled for iterative stability — re-enable after broad observer passes
          // const rawModel = payload && (payload.model || payload.modelId);
          const deadline = Date.now() + (payload?.timeoutMs || 60000);
          await simulateTyping(editor, text, deadline);
          const btn = findSendButton();
          if (!btn) throw new Error("Send button not found or disabled after typing");
          const preSendContainers = new Set(document.querySelectorAll("response-container"));
          btn.click();

          // Wait for response completion (copy button signal)
          const outcome = await observeResponse({
            settleMs: payload?.settleMs || 3000,
            timeoutMs: Math.max(1, deadline - Date.now()),
            preSendContainers
          });

          sendResponse({
            success: true,
            turnComplete: true,
            text: outcome.text,
            partial: outcome.partial === true,
            chatId: window.location.href
          });
        } catch (err) {
          sendResponse({ success: false, error: err.message });
        }
      })();
      return true; // keep message channel open for async
    }

    // Recovery path: the service worker reloads a frozen tab and asks the page
    // to re-read the response Gemini already saved, instead of re-asking.
    if (action === "recover_last_response") {
      (async () => {
        try {
          const text = await recoverLastResponse((payload && payload.timeoutMs) || 45000);
          sendResponse({ success: true, recovered: true, text, chatId: window.location.href });
        } catch (err) {
          sendResponse({ success: false, recovered: true, error: err.message });
        }
      })();
      return true; // keep message channel open for async
    }

    // Observe the CURRENT response until it stabilises, without typing.
    // Powers the MCP browser_observe tool (read-only watch, never sends).
    if (action === "observe_response") {
      (async () => {
        try {
          const outcome = await observeResponse({
            settleMs: (payload && payload.settleMs) || 3000,
            timeoutMs: (payload && payload.timeoutMs) || 60000,
            observeCurrent: true
          });
          sendResponse({
            success: true,
            text: outcome.text,
            partial: outcome.partial === true,
            chatId: window.location.href
          });
        } catch (err) {
          sendResponse({ success: false, error: err.message });
        }
      })();
      return true; // keep message channel open for async
    }

    if (action === "read_history") {
      sendResponse(readHistory());
      return;
    }

    if (action === "select_history") {
      sendResponse(selectHistory(payload));
      return;
    }

    if (action === "capture_response") {
      try {
        // Only Gemini's own response container is accepted; never export the
        // entire page or an arbitrary selector by accident.
        const all = document.querySelectorAll('response-container');
        const root = all[all.length - 1];
        if (!root) throw new Error('No Gemini response container found');
        const api = globalThis.__timepassRichResponse;
        if (!api) throw new Error('Rich response capture helper is unavailable; reload the extension');
        const result = api.capture(root, { baseUrl: window.location.href });
        result.chatId = window.location.href;
        result.generating = isGenerating();
        if (result.generating) result.warnings.push('Gemini is still generating; this capture may be incomplete.');
        else result.warnings.push('Completion status is unverified for this on-demand capture.');
        sendResponse({ success: true, result });
      } catch (err) {
        sendResponse({ success: false, error: err.message });
      }
      return;
    }

    if (action === "dom_dump") {
      // The service worker forwards dom_dump to the page (see handleServerMessage
      // in background.js). serializeSubtree is declared at module scope below,
      // and the adapter reads this reply from its `result` field.
      sendResponse({
        success: true,
        result: serializeSubtree(payload?.selector, { maxDepth: payload?.maxDepth })
      });
      return;
    }

    if (action === "type_prompt") {
      const editor = findInputEditor();
      if (!editor) {
        sendResponse({ success: false, error: "Input editor not found" });
        return;
      }
      if (!payload || !payload.text) {
        sendResponse({ success: false, error: "Missing payload.text" });
        return;
      }
      simulateTyping(editor, payload.text).then(() => {
        sendResponse({ success: true });
      }).catch((err) => {
        sendResponse({ success: false, error: err.message });
      });
      return true; // keep message channel open for async
    }

    if (action === "click_send") {
      const button = findSendButton();

      if (!button) {
        sendResponse({ success: false, error: "Send button not found" });
        return;
      }

      button.click();
      sendResponse({ success: true });
    }

    if (action === "get_status") {
      sendResponse({
        success: true,
        url: window.location.href,
        hasInput: !!findInputEditor()
      });
    }

    if (action === "click_button") {
      try {
        const btn = document.querySelector(payload.selector);
        if (!btn) {
          sendResponse({ success: false, error: "Button not found: " + payload.selector });
          return;
        }
        btn.click();
        sendResponse({ success: true, result: "clicked" });
      } catch (err) {
        sendResponse({ success: false, error: err.message });
      }
    }

    if (action === "get_page_info") {
      sendResponse({
        success: true,
        url: window.location.href,
        title: document.title,
        fileInputs: document.querySelectorAll("input[type='file']").length,
        dropzones: document.querySelectorAll("[xapfileselectordropzone]").length,
        buttons: document.querySelectorAll("button").length
      });
    }

    // Fallback: any unhandled action must still respond with an object
    sendResponse({ success: false, error: "Unknown action: " + action });
    return;
  });
}

// DOM Subtree Serializer
function serializeSubtree(rootSelector, opts = {}) {
  const MAX_DEPTH = opts.maxDepth || 10;

  function walk(el, depth) {
    if (!el || depth > MAX_DEPTH) return null;

  const node = {
    tag: el.tagName?.toLowerCase() || "",
    className: el.className || "",
    attributes: {},
    children: [],
    visible: el.offsetParent !== null || el.tagName === "BODY",
    rect: el.getBoundingClientRect ? {
      x: el.getBoundingClientRect().x,
      y: el.getBoundingClientRect().y,
      width: el.getBoundingClientRect().width,
      height: el.getBoundingClientRect().height
    } : null
  };

    if (el.attributes) {
      for (const attr of el.attributes) {
        node.attributes[attr.name] = attr.value;
      }
    }

    if ("value" in el) node.value = el.value;
    if ("checked" in el) node.checked = el.checked;

    if (depth < MAX_DEPTH) {
      for (const child of el.children) {
        const s = walk(child, depth + 1);
        if (s) node.children.push(s);
      }
      if (el.shadowRoot) {
        node.shadowRoot = [...el.shadowRoot.children]
          .map(c => walk(c, depth + 1)).filter(Boolean);
      }
    }
    return node;
  }

  const root = rootSelector ? document.querySelector(rootSelector) : document.body;
  if (!root) return { ok: false, error: `Selector matched nothing: ${rootSelector}` };
  return { ok: true, url: location.href, title: document.title, tree: walk(root, 0) };
}
