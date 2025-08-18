// background.js (MV3 service worker) — IE mode–aware

self.addEventListener('activate', event => {
  // Turn off nav-preload so no orphaned promise ever fires
  event.waitUntil(
    (async () => {
      if (self.registration.navigationPreload) {
        try {
          await self.registration.navigationPreload.disable();
          console.log('❌ Navigation preload disabled');
        } catch (e) {
          console.warn('Could not disable nav-preload', e);
        }
      }
    })()
  );
});

// SETTINGS
const DEFAULT_SETTINGS = {
  enforceLevel: 'subdomain', // 'subdomain' or 'domain'
  behavior: 'reuse-update',  // 'reuse-update' or 'focus-only'
  ignorePinned: true,        // if true, pinned tabs are exempt
  whitelist: []              // array of host strings (e.g., "mail.google.com" or "google.com")
};

// In-memory mapping: key -> tabId. Key includes incognito scope.
const domainMap = new Map();
// Track navigations we initiated to avoid re-entrancy issues (existing tab updates).
const suppressedNavigations = new Set();

// Utilities: Storage
async function loadSettings() {
  return new Promise((resolve) => {
    chrome.storage.sync.get(DEFAULT_SETTINGS, (res) => {
      resolve({ ...DEFAULT_SETTINGS, ...res });
    });
  });
}

async function saveSettings(partial) {
  return new Promise((resolve) => {
    chrome.storage.sync.set(partial, resolve);
  });
}

// Utilities: Domain parsing
function getHostFromUrl(url) {
  try {
    const u = new URL(url);
    if (u.protocol === 'http:' || u.protocol === 'https:') {
      return u.hostname.toLowerCase();
    }
    return null;
  } catch {
    return null;
  }
}

// Minimal PSL support. For true robustness, keep subdomain mode as default.
const MULTIPART_TLDS = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk',
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au',
  'co.in', 'net.in', 'org.in', 'gov.in', 'ac.in', 'res.in',
  'com.br', 'net.br', 'org.br', 'gov.br',
  'co.jp', 'ne.jp', 'or.jp', 'go.jp', 'ac.jp',
  'co.nz', 'org.nz', 'net.nz', 'govt.nz'
]);

function getRegistrableDomain(host) {
  if (!host) return null;
  const parts = host.split('.');
  if (parts.length <= 2) return host;

  const last2 = parts.slice(-2).join('.');
  const last3 = parts.slice(-3).join('.');
  if (MULTIPART_TLDS.has(last2)) {
    return last3;
  }
  return last2;
}

function buildKey(host, enforceLevel, incognito) {
  const scope = incognito ? 'i' : 'n';
  if (enforceLevel === 'domain') {
    const reg = getRegistrableDomain(host);
    return reg ? `${scope}|${reg}` : null;
  } else {
    return `${scope}|${host}`;
  }
}

function normalizeHostInput(input) {
  if (!input) return null;
  let s = input.trim().toLowerCase();
  if (!s) return null;
  if (s.includes('://')) {
    try { s = new URL(s).hostname.toLowerCase(); } catch {}
  }
  s = s.replace(/\/+$/g, '').replace(/\.+$/g, '');
  s = s.replace(/^\*\.\s*/g, '').replace(/^\*\./, '');
  return s || null;
}

// Whitelist
function isWhitelisted(settings, host, enforceLevel) {
  if (!host) return false;
  const wl = settings.whitelist.map((w) => w.toLowerCase());
  if (enforceLevel === 'subdomain') {
    return wl.includes(host);
  } else {
    const reg = getRegistrableDomain(host);
    return reg ? wl.includes(reg) || wl.includes(host) : wl.includes(host);
  }
}

// Tab helpers
async function getTab(tabId) {
  try {
    return await chrome.tabs.get(tabId);
  } catch {
    return null;
  }
}

async function focusTab(tabId) {
  const tab = await getTab(tabId);
  if (!tab) return;
  try {
    await chrome.windows.update(tab.windowId, { focused: true });
    await chrome.tabs.update(tab.id, { active: true });
  } catch {}
}

async function closeTab(tabId) {
  try {
    await chrome.tabs.remove(tabId);
  } catch {}
}

async function updateTabUrl(tabId, url) {
  try {
    suppressedNavigations.add(tabId);
    await chrome.tabs.update(tabId, { url });
  } catch {
  } finally {
    setTimeout(() => suppressedNavigations.delete(tabId), 1000);
  }
}

// Find an existing tracked tab for the key. If domainMap lacks entry, fallback search.
async function findExistingTabForKey(key, excludeTabId) {
  const mappedId = domainMap.get(key);
  if (mappedId && mappedId !== excludeTabId) {
    const t = await getTab(mappedId);
    if (t) return t;
    domainMap.delete(key);
  }

  const [scope] = key.split('|');
  const incognito = scope === 'i';
  const all = await chrome.tabs.query({});

  // Compute candidates whose subdomain key OR registrable-domain key matches
  const candidates = all.filter((t) => {
    if (!!t.incognito !== incognito) return false;
    const url = t.url || t.pendingUrl;
    if (!url) return false;
    const h = getHostFromUrl(url);
    if (!h) return false;
    const kSub = buildKey(h, 'subdomain', t.incognito);
    const kDom = buildKey(h, 'domain', t.incognito);
    return kSub === key || kDom === key;
  });

  if (candidates.length === 0) return null;

  // Choose primary: pinned first, then lowest id
  candidates.sort((a, b) => {
    const aPinned = a.pinned ? 0 : 1;
    const bPinned = b.pinned ? 0 : 1;
    if (aPinned !== bPinned) return aPinned - bPinned;
    return a.id - b.id;
  });
  const primary = candidates[0];
  domainMap.set(key, primary.id);
  return primary;
}

// Core enforcement on a given tabId and URL
async function enforceSingleTab(tabId, url) {
  const tab = await getTab(tabId);
  if (!tab) return;
  const settings = await loadSettings();

  const host = getHostFromUrl(url);
  if (!host) return; // ignore non-http(s)

  if (settings.ignorePinned && tab.pinned) return;
  if (!isWhitelisted(settings, host, settings.enforceLevel)) return;

  const key = buildKey(host, settings.enforceLevel, tab.incognito);
  if (!key) return;

  // Skip navigations we initiated on this tab
  if (suppressedNavigations.has(tabId)) return;

  const mappedId = domainMap.get(key);
  if (!mappedId || mappedId === tabId) {
    domainMap.set(key, tabId);
    return;
  }

  const existing = await findExistingTabForKey(key, tabId);
  if (!existing) {
    domainMap.set(key, tabId);
    return;
  }

  if (settings.behavior === 'reuse-update') {
    await updateTabUrl(existing.id, url);
    await focusTab(existing.id);
    await closeTab(tabId);
    domainMap.set(key, existing.id);
  } else {
    await focusTab(existing.id);
    await closeTab(tabId);
    domainMap.set(key, existing.id);
  }
}

// Immediately rebuild the domainMap on every cold start
(async () => {
  console.log('🛠️ SW cold start – rebuilding tab mappings…');
  try {
    await rebuildAndEnforceAll();
    console.log('✅ Rebuild complete');
  } catch (e) {
    console.error('❌ Error during rebuild:', e);
  }
})();

// Event handlers

// 1) Early: catch brand-new tabs (pendingUrl captures opener->IE mode transitions)
chrome.tabs.onCreated.addListener(async (tab) => {
  const earlyUrl = tab.pendingUrl || tab.url;
  if (earlyUrl) {
    await enforceSingleTab(tab.id, earlyUrl);
  }
});

// 2) Before navigate: fires even when later committed in a different engine
chrome.webNavigation.onBeforeNavigate.addListener(async (details) => {
  if (details.frameId !== 0) return;
  await enforceSingleTab(details.tabId, details.url);
}, { url: [] });

// 3) Committed: normal Chromium commits (kept for standard cases)
chrome.webNavigation.onCommitted.addListener(async (details) => {
  if (details.frameId !== 0) return;
  await enforceSingleTab(details.tabId, details.url);
}, { url: [] });

// 4) Updated: URL changes that might not emit navigation events (engine swaps, IE mode)
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (changeInfo.url) {
    await enforceSingleTab(tabId, changeInfo.url);
  } else if (changeInfo.pendingUrl) {
    await enforceSingleTab(tabId, changeInfo.pendingUrl);
  }
});

// 5) Tab replaced: transfer “ownership” when a tab ID is swapped (common with prerender/IE mode)
function transferOwnership(oldId, newId) {
  for (const [key, id] of domainMap) {
    if (id === oldId) {
      domainMap.set(key, newId);
    }
  }
}

chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) => {
  transferOwnership(removedTabId, addedTabId);
});

if (chrome.webNavigation.onTabReplaced) {
  chrome.webNavigation.onTabReplaced.addListener((details) => {
    transferOwnership(details.replacedTabId, details.tabId);
  });
}

// 6) Cleanup on close
chrome.tabs.onRemoved.addListener(async (tabId) => {
  for (const [key, id] of domainMap) {
    if (id === tabId) {
      domainMap.delete(key);
      const promoted = await findExistingTabForKey(key, tabId);
      if (promoted) {
        domainMap.set(key, promoted.id);
      }
    }
  }
});


// Optional: on startup, scan and enforce policy to remove duplicates
async function rebuildAndEnforceAll() {
  const settings = await loadSettings();
  const all = await chrome.tabs.query({});
  const groups = new Map();

  for (const t of all) {
    const url = t.url || t.pendingUrl;
    if (!url) continue;
    const host = getHostFromUrl(url);
    if (!host) continue;
    if (settings.ignorePinned && t.pinned) continue;
    if (isWhitelisted(settings, host, settings.enforceLevel)) continue;
    const key = buildKey(host, settings.enforceLevel, t.incognito);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(t);
  }

  for (const [key, tabs] of groups) {
    tabs.sort((a, b) => {
      const aPinned = a.pinned ? 0 : 1;
      const bPinned = b.pinned ? 0 : 1;
      if (aPinned !== bPinned) return aPinned - bPinned;
      return a.id - b.id;
    });
    const primary = tabs[0];
    domainMap.set(key, primary.id);

    const duplicates = tabs.slice(1);
    for (const dup of duplicates) {
      await closeTab(dup.id);
    }
  }
}

chrome.runtime.onInstalled.addListener(() => {
  rebuildAndEnforceAll();
});
chrome.runtime.onStartup.addListener(() => {
  rebuildAndEnforceAll();
});
