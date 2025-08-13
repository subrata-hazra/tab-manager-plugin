// options.js
const DEFAULT_SETTINGS = {
  enforceLevel: 'domain',
  behavior: 'reuse-update',
  ignorePinned: true,
  whitelist: []
};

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

function loadSettings() {
  return new Promise((resolve) => {
    chrome.storage.sync.get(DEFAULT_SETTINGS, (res) => {
      resolve({ ...DEFAULT_SETTINGS, ...res });
    });
  });
}

function saveSettings(partial) {
  return new Promise((resolve) => {
    chrome.storage.sync.set(partial, resolve);
  });
}

function renderWhitelist(list) {
  const ul = document.getElementById('whitelist');
  ul.innerHTML = '';

  if (!list || list.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'subtle';
    empty.textContent = 'No whitelist entries yet.';
    ul.appendChild(empty);
    return;
  }

  list.forEach((host) => {
    const li = document.createElement('li');

    const span = document.createElement('span');
    span.className = 'host';
    span.textContent = host;

    const btn = document.createElement('button');
    btn.textContent = 'Remove';
    btn.addEventListener('click', async () => {
      const settings = await loadSettings();
      const updated = settings.whitelist.filter((h) => h !== host);
      await saveSettings({ whitelist: updated });
      renderWhitelist(updated);
      flashStatus('Removed.');
    });

    li.appendChild(span);
    li.appendChild(btn);
    ul.appendChild(li);
  });
}

function flashStatus(msg) {
  const el = document.getElementById('status');
  el.textContent = msg;
  setTimeout(() => (el.textContent = ''), 1500);
}

async function init() {
  const settings = await loadSettings();

  // Enforce level
  document.querySelectorAll('input[name="enforceLevel"]').forEach((el) => {
    el.checked = el.value === settings.enforceLevel;
    el.addEventListener('change', () => {
      settings.enforceLevel = el.value;
    });
  });

  // Behavior
  document.querySelectorAll('input[name="behavior"]').forEach((el) => {
    el.checked = el.value === settings.behavior;
    el.addEventListener('change', () => {
      settings.behavior = el.value;
    });
  });

  // Ignore pinned
  const ignorePinned = document.getElementById('ignorePinned');
  ignorePinned.checked = settings.ignorePinned;
  ignorePinned.addEventListener('change', () => {
    settings.ignorePinned = ignorePinned.checked;
  });

  // Whitelist
  renderWhitelist(settings.whitelist);

  const input = document.getElementById('whitelistInput');
  const addBtn = document.getElementById('addBtn');
  addBtn.addEventListener('click', async () => {
    const normalized = normalizeHostInput(input.value);
    if (!normalized) {
      flashStatus('Enter a valid domain or subdomain.');
      return;
    }
    const current = (await loadSettings()).whitelist;
    if (current.includes(normalized)) {
      flashStatus('Already whitelisted.');
      return;
    }
    const updated = [...current, normalized].sort();
    await saveSettings({ whitelist: updated });
    renderWhitelist(updated);
    input.value = '';
    flashStatus('Added.');
  });

  // Save button
  document.getElementById('saveBtn').addEventListener('click', async () => {
    await saveSettings({
      enforceLevel: settings.enforceLevel,
      behavior: settings.behavior,
      ignorePinned: settings.ignorePinned
    });
    flashStatus('Saved.');
  });
}

document.addEventListener('DOMContentLoaded', init);