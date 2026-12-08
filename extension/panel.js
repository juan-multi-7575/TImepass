// Timepass side panel controller.
//
// The panel exists for one reason: chrome.permissions.request() must be called
// inside a user gesture from a foreground extension page, and the popup closes
// under the Chrome prompt. The side panel stays open, so it is the durable
// surface for "grant then run".
//
// Rule enforced below: the permissions.request() call is the FIRST await-free
// statement in each click handler. Anything async before it consumes the user
// gesture and Chrome rejects the request.

/* global TimepassPermissions */

const { surfaceRefusal, patternFor, originOf, reconcileGrants } = TimepassPermissions;

const el = (id) => document.getElementById(id);

function showError(node, message) {
  if (!node) return;
  if (!message) {
    node.classList.add('hidden');
    node.textContent = '';
    return;
  }
  node.classList.remove('hidden');
  node.textContent = message;
}

function originList(patterns) {
  return reconcileGrants(
    [],
    patterns.map((pattern) => pattern.replace(/\*$/, '')),
  ).granted;
}

async function currentTab() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tab || null;
}

async function refreshConnection() {
  const { status, lastError } = await chrome.storage.local.get(['status', 'lastError']);
  const badge = el('bridge-badge');
  const text = el('bridge-status');
  if (status === 'connected') {
    badge.classList.add('active');
    text.textContent = 'Connected to the local bridge';
  } else if (status === 'offline') {
    badge.classList.remove('active');
    text.textContent = 'Bridge offline (start the timepass CLI or MCP server)';
  } else {
    badge.classList.remove('active');
    text.textContent = 'Disconnected';
  }
  showError(el('bridge-error'), lastError ? String(lastError) : '');
}

async function refreshFlag() {
  const items = await chrome.storage.local.get(['universalEnabled']);
  el('universal-toggle').checked = items.universalEnabled === true;
}

async function refreshGrants() {
  const all = await chrome.permissions.getAll();
  const optional = (all.origins || []).filter((pattern) => !pattern.includes('gemini.google.com'));
  const known = originList(optional);
  const list = el('granted-list');
  list.innerHTML = '';

  if (known.length === 0) {
    const li = document.createElement('li');
    li.className = 'muted';
    li.textContent = 'No sites granted yet.';
    list.append(li);
    return;
  }

  for (const origin of known.sort()) {
    const li = document.createElement('li');
    const label = document.createElement('span');
    label.textContent = origin;
    const revoke = document.createElement('button');
    revoke.textContent = 'Revoke';
    revoke.addEventListener('click', async () => {
      await chrome.permissions.remove({ origins: [`${origin}/*`] });
      refreshGrants();
      refreshTabs();
    });
    li.append(label, revoke);
    list.append(li);
  }
}

async function refreshTabs() {
  const [tabs, stored] = await Promise.all([
    chrome.tabs.query({}),
    chrome.storage.session.get(['agentTabs']),
  ]);
  const attached = new Set((stored.agentTabs && stored.agentTabs.attached) || []);
  const all = await chrome.permissions.getAll();
  const granted = new Set(originList(all.origins || []));

  const list = el('tab-list');
  list.innerHTML = '';

  const relevant = tabs.filter((tab) => tab.url && /^https?:/.test(tab.url));
  if (relevant.length === 0) {
    list.innerHTML = '<li class="muted">No scriptable tabs open.</li>';
    return;
  }

  for (const tab of relevant.slice(0, 40)) {
    const li = document.createElement('li');
    const info = document.createElement('span');
    const isAttached = attached.has(tab.id);
    const isGranted = granted.has(originOf(tab.url));
    info.textContent = `${isAttached ? '✓ ' : ''}${tab.title || tab.url}${isGranted ? '' : ' (no grant)'}`;
    info.title = tab.url;

    const button = document.createElement('button');
    button.textContent = isAttached ? 'Detach' : 'Attach';
    button.addEventListener('click', async () => {
      const message = isAttached
        ? { type: 'agent_detach', tabId: tab.id }
        : { type: 'agent_attach', tabId: tab.id };
      await chrome.runtime.sendMessage(message).catch(() => undefined);
      refreshTabs();
    });

    li.append(info, button);
    list.append(li);
  }
}

/* ---- handlers ---------------------------------------------------------- */

el('universal-toggle').addEventListener('change', async (event) => {
  const enabled = event.target.checked;
  await chrome.storage.local.set({ universalEnabled: enabled });
  // Turning the flag off must not leave stray grants behind.
  if (!enabled) {
    const all = await chrome.permissions.getAll();
    const optional = (all.origins || []).filter((pattern) => !pattern.includes('gemini.google.com'));
    if (optional.length > 0) await chrome.permissions.remove({ origins: optional });
  }
  refreshGrants();
});

el('grant-site').addEventListener('click', async () => {
  showError(el('grant-result'), '');
  const tab = await currentTab();
  const url = tab && tab.url ? tab.url : '';
  const refusal = surfaceRefusal(url);
  if (refusal) {
    showError(el('grant-result'), `${refusal.code}: ${refusal.message}`);
    return;
  }
  const pattern = patternFor(url);
  if (!pattern) {
    showError(el('grant-result'), 'This tab has no grantable origin.');
    return;
  }
  // No await before request(): the click gesture must still be live.
  const granted = await chrome.permissions.request({ origins: [pattern] });
  if (!granted) {
    showError(el('grant-result'), `Chrome declined access to ${pattern}. Try again from this button.`);
    return;
  }
  await chrome.storage.local.set({ universalEnabled: true });
  el('universal-toggle').checked = true;
  refreshGrants();
  refreshTabs();
});

el('grant-all').addEventListener('click', async () => {
  showError(el('grant-result'), '');
  const granted = await chrome.permissions.request({ origins: ['*://*/*'] });
  if (!granted) {
    showError(el('grant-result'), 'Chrome declined access to all sites. Per-site grants still work.');
    return;
  }
  await chrome.storage.local.set({ universalEnabled: true, allowAllSites: true });
  el('universal-toggle').checked = true;
  refreshGrants();
  refreshTabs();
});

el('refresh-tabs').addEventListener('click', () => {
  refreshTabs();
  refreshGrants();
  refreshConnection();
});

el('detach-all').addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'agent_detach' }).catch(() => undefined);
  refreshTabs();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && Object.keys(changes).length > 0) {
    refreshConnection();
    refreshFlag();
  }
});

(async function init() {
  el('version').textContent = 'v' + chrome.runtime.getManifest().version;
  await Promise.all([refreshConnection(), refreshFlag(), refreshGrants(), refreshTabs()]);
})();
