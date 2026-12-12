// Lightweight in-memory Chrome extension API mock for the website live preview.
// Synced by scripts/sync-site.mjs into website/preview/chrome-mock.js.
(function initSnipAskChromeMock() {
  const params = new URLSearchParams(window.location.search);
  const view = params.get('view') === 'settings' ? 'settings' : 'popup';
  document.documentElement.dataset.previewView = view;

  const SYNCABLE_KEYS = new Set([
    'enabledProviders',
    'enabledModels',
    'hiddenModels',
    'customSavedModels',
    'customModes',
    'selectedModel',
    'selectedMode',
    'customPrompt',
    'windowOpacity',
    'maxCompareWindows',
    'hideContextMenu',
    'groqKey',
    'geminiKey',
    'openaiKey',
    'openrouterKey',
    'ollamaHost',
    'snipaskKey',
    'deepseekKey',
    'cerebrasKey',
    'zaiKey',
    'moonshotKey',
    'metaKey'
  ]);

  const PROVIDER_KEY_MAP = {
    google: { key: 'geminiKey', demo: 'AIza••••••••••••••••demo' },
    openai: { key: 'openaiKey', demo: 'sk-••••••••••••••••demo' },
    openrouter: { key: 'openrouterKey', demo: 'sk-or-••••••••••••demo' },
    ollama: { key: 'ollamaHost', demo: 'http://localhost:11434' },
    snipask: { key: 'snipaskKey', demo: 'sa_live_••••••••••••demo' },
    deepseek: { key: 'deepseekKey', demo: 'sk-••••••••••••••••demo' },
    cerebras: { key: 'cerebrasKey', demo: 'csk-•••••••••••••••demo' },
    zai: { key: 'zaiKey', demo: 'zai-•••••••••••••••demo' },
    moonshot: { key: 'moonshotKey', demo: 'sk-••••••••••••••••demo' },
    meta: { key: 'metaKey', demo: 'meta-••••••••••••••demo' }
  };

  const memStore = {
    sponsorCache: {
      data: { active: false },
      fetchedAt: Date.now() + 86400000
    },
    guestInstanceId: 'snip-preview-demo',
    deviceFingerprint: 'preview-fingerprint',
    deviceFingerprintFallback: 'preview-fallback'
  };

  const autoDemoKeys = new Set();
  const storageListeners = new Set();

  function clone(val) {
    if (val === undefined || val === null || typeof val !== 'object') return val;
    try {
      return structuredClone(val);
    } catch {
      return JSON.parse(JSON.stringify(val));
    }
  }

  function showMockToast(message, type = 'success') {
    let toast = document.getElementById('snipAskToast');
    if (!toast) {
      toast = document.createElement('div');
      toast.id = 'snipAskToast';
      toast.className = 'sa-toast';
      toast.setAttribute('role', 'status');
      toast.setAttribute('aria-live', 'polite');
      document.body.appendChild(toast);
    }
    toast.textContent = message;
    toast.className = `sa-toast sa-toast-${type} visible`;
    clearTimeout(toast._mockTimer);
    toast._mockTimer = setTimeout(() => {
      toast.classList.remove('visible');
    }, 3000);
  }

  function emitSyncToParent(patch, removed) {
    if (Object.keys(patch).length === 0 && removed.length === 0) return;
    if (window.parent && window.parent !== window) {
      window.parent.postMessage(
        {
          type: 'SA_PREVIEW_STORAGE_SYNC',
          senderView: view,
          patch: clone(patch),
          removed: [...removed]
        },
        '*'
      );
    }
  }

  function resolveGetResult(keys) {
    const out = {};
    if (keys === null || keys === undefined) {
      for (const [k, v] of Object.entries(memStore)) {
        out[k] = clone(v);
      }
      return out;
    }
    if (typeof keys === 'string') {
      if (Object.prototype.hasOwnProperty.call(memStore, keys)) {
        out[keys] = clone(memStore[keys]);
      }
      return out;
    }
    if (Array.isArray(keys)) {
      for (const k of keys) {
        if (Object.prototype.hasOwnProperty.call(memStore, k)) {
          out[k] = clone(memStore[k]);
        }
      }
      return out;
    }
    if (typeof keys === 'object') {
      for (const [k, fallback] of Object.entries(keys)) {
        out[k] = Object.prototype.hasOwnProperty.call(memStore, k)
          ? clone(memStore[k])
          : clone(fallback);
      }
      return out;
    }
    return out;
  }

  function createStorageArea() {
    return {
      get(keys, cb) {
        const res = resolveGetResult(keys);
        if (typeof cb === 'function') {
          queueMicrotask(() => cb(res));
          return;
        }
        return Promise.resolve(res);
      },
      set(items, cb) {
        const patch = {};
        const removed = [];
        const changes = {};

        for (const [k, v] of Object.entries(items || {})) {
          const prev = memStore[k];
          memStore[k] = clone(v);
          if (Object.prototype.hasOwnProperty.call(PROVIDER_KEY_MAP, k)) {
            autoDemoKeys.delete(k);
          }
          if (Object.values(PROVIDER_KEY_MAP).some((m) => m.key === k)) {
            autoDemoKeys.delete(k);
          }
          if (SYNCABLE_KEYS.has(k)) {
            patch[k] = clone(v);
            changes[k] = { oldValue: prev, newValue: clone(v) };
          }
        }

        // When toggling a non-Groq provider in the preview, seed/clear a demo credential
        // so enabling a provider immediately reveals its models in the Popup iframe.
        if (items && items.enabledProviders && typeof items.enabledProviders === 'object') {
          for (const [providerId, info] of Object.entries(PROVIDER_KEY_MAP)) {
            const isOn = items.enabledProviders[providerId] === true;
            const currentVal = typeof memStore[info.key] === 'string' ? memStore[info.key].trim() : '';
            if (isOn && !currentVal) {
              memStore[info.key] = info.demo;
              autoDemoKeys.add(info.key);
              patch[info.key] = info.demo;
            } else if (!isOn && autoDemoKeys.has(info.key)) {
              delete memStore[info.key];
              autoDemoKeys.delete(info.key);
              removed.push(info.key);
            }
          }
        }

        emitSyncToParent(patch, removed);
        if (Object.keys(changes).length > 0) {
          for (const fn of storageListeners) {
            try { fn(changes, 'local'); } catch {}
          }
        }
        if (typeof cb === 'function') {
          queueMicrotask(() => cb());
          return;
        }
        return Promise.resolve();
      },
      remove(keys, cb) {
        const list = Array.isArray(keys) ? keys : [keys];
        const removed = [];
        for (const k of list) {
          if (Object.prototype.hasOwnProperty.call(memStore, k)) {
            delete memStore[k];
          }
          autoDemoKeys.delete(k);
          if (SYNCABLE_KEYS.has(k)) {
            removed.push(k);
          }
        }
        emitSyncToParent({}, removed);
        if (typeof cb === 'function') {
          queueMicrotask(() => cb());
          return;
        }
        return Promise.resolve();
      },
      setAccessLevel() {
        return Promise.resolve();
      }
    };
  }

  const localArea = createStorageArea();
  const syncArea = createStorageArea();

  window.chrome = {
    runtime: {
      id: 'preview-extension-id',
      getManifest() {
        return {
          version: window.__SA_MANIFEST_VERSION__ || '2.0.3',
          name: 'Snip & Ask - AI Screen Assistant'
        };
      },
      getURL(p) {
        return '../../' + String(p || '').replace(/^\//, '');
      },
      sendMessage(msg) {
        if (msg?.action === 'VALIDATE_CUSTOM_MODEL') {
          return Promise.resolve({ success: true, model: msg.model });
        }
        if (msg?.action === 'GET_REPORT_PREVIEW') {
          return Promise.resolve({
            success: true,
            preview: {
              extensionVersion: window.__SA_MANIFEST_VERSION__ || '2.0.3',
              authMode: 'guest',
              category: msg?.report?.category || 'bug',
              note: '(Preview diagnostic sample)'
            }
          });
        }
        if (msg?.action === 'REPORT_ERROR') {
          return Promise.resolve({ success: true });
        }
        return Promise.resolve({ success: true });
      }
    },
    storage: {
      local: localArea,
      sync: syncArea,
      onChanged: {
        addListener(fn) {
          if (typeof fn === 'function') storageListeners.add(fn);
        },
        removeListener(fn) {
          storageListeners.delete(fn);
        }
      }
    },
    tabs: {
      query() {
        return Promise.resolve([{ id: 1, url: 'https://example.com/' }]);
      },
      sendMessage(_tabId, msg) {
        if (msg?.action === 'START_SNIP') {
          const isExtract = msg.mode === 'ocr-copy';
          const modelSelectEl = document.getElementById('modelSelect');
          const modeSelectEl = document.getElementById('modeSelect');
          const selectedModel = msg.model || modelSelectEl?.value || memStore.selectedModel || 'groq:auto';
          const selectedMode = isExtract
            ? (modeSelectEl?.value || memStore.selectedMode || 'short')
            : (msg.mode || modeSelectEl?.value || memStore.selectedMode || 'short');
          const selectedModelLabel = modelSelectEl?.selectedOptions?.[0]?.textContent?.trim() || selectedModel;
          const selectedModeLabel = modeSelectEl?.selectedOptions?.[0]?.textContent?.trim() || selectedMode;
          const windowOpacity = memStore.windowOpacity !== undefined ? Number(memStore.windowOpacity) : 100;

          if (window.parent && window.parent !== window) {
            window.parent.postMessage(
              {
                type: 'SA_PREVIEW_START_SNIP',
                mode: isExtract ? 'extract' : 'snip',
                selectedModel,
                selectedModelLabel,
                selectedMode,
                selectedModeLabel,
                windowOpacity,
                customModes: clone(memStore.customModes || []),
                customPrompt: memStore.customPrompt || ''
              },
              '*'
            );
            return Promise.resolve({ ok: true });
          }

          const message = isExtract
            ? 'Preview mode: in Chrome, Snip Text captures a region and copies local OCR text to your clipboard.'
            : 'Preview mode: in Chrome, Snip Screen starts screen capture on your active tab.';
          showMockToast(message);
          return Promise.resolve({ ok: true });
        }
        return Promise.resolve({});
      },
      create({ url } = {}) {
        if (!url) return Promise.resolve({});
        if (url.includes('#pricing') && window.parent && window.parent !== window) {
          window.parent.postMessage({ type: 'SA_PREVIEW_NAVIGATE', hash: '#pricing' }, '*');
          return Promise.resolve({});
        }
        if (url.startsWith('http://') || url.startsWith('https://')) {
          window.open(url, '_blank', 'noopener,noreferrer');
          return Promise.resolve({});
        }
        showMockToast(`Preview mode: opens ${url} in Chrome.`);
        return Promise.resolve({});
      }
    },
    permissions: {
      contains() { return Promise.resolve(true); },
      request() { return Promise.resolve(true); },
      getAll() { return Promise.resolve({ origins: [] }); },
      remove() { return Promise.resolve(true); }
    },
    scripting: {
      executeScript() { return Promise.resolve([]); }
    },
    sidePanel: {
      open() { return Promise.resolve(); },
      setOptions() { return Promise.resolve(); }
    }
  };

  // Prevent popup.js startSnip() -> window.close() from closing/erroring in iframe
  window.close = () => {};

  // Mock worker balance & sponsor fetches so preview never emits network errors
  const nativeFetch = window.fetch?.bind(window);
  if (nativeFetch) {
    window.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : (input?.url || '');
      if (url.includes('snip-ask-guest.saurav04042004.workers.dev/v1/balance')) {
        return new Response(
          JSON.stringify({ status: 'active', balance_usd: 5.0 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('snip-ask-guest.saurav04042004.workers.dev/sponsor')) {
        return new Response(
          JSON.stringify({ active: false }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return nativeFetch(input, init);
    };
  }

  // Receive synced storage changes from the sibling iframe via parent
  window.addEventListener('message', (event) => {
    const data = event.data;
    if (!data || data.type !== 'SA_PREVIEW_STORAGE_SYNC' || data.senderView === view) {
      return;
    }

    for (const [k, v] of Object.entries(data.patch || {})) {
      memStore[k] = clone(v);
    }
    for (const k of data.removed || []) {
      delete memStore[k];
      autoDemoKeys.delete(k);
    }

    window.dispatchEvent(new CustomEvent('sa-preview-storage-updated'));
  });

  // Report Popup content height so both preview iframes match cleanly
  let lastReportedHeight = 0;
  function reportHeight() {
    if (view !== 'popup' || !window.parent || window.parent === window) return;
    const target = document.getElementById('mainView');
    const h = target
      ? Math.ceil(Math.max(target.scrollHeight, target.getBoundingClientRect().height))
      : Math.ceil(document.documentElement.scrollHeight);
    if (h > 0 && Math.abs(h - lastReportedHeight) >= 2) {
      lastReportedHeight = h;
      window.parent.postMessage({ type: 'SA_PREVIEW_RESIZE', view, height: h }, '*');
    }
  }

  window.addEventListener('DOMContentLoaded', () => {
    if ('ResizeObserver' in window) {
      const ro = new ResizeObserver(() => requestAnimationFrame(reportHeight));
      ro.observe(document.body);
      const mainView = document.getElementById('mainView');
      const settingsPanel = document.getElementById('settingsPanel');
      if (mainView) ro.observe(mainView);
      if (settingsPanel) ro.observe(settingsPanel);
    }
    if ('MutationObserver' in window) {
      const mo = new MutationObserver(() => requestAnimationFrame(reportHeight));
      mo.observe(document.body, { childList: true, subtree: true, attributes: true });
    }
    setTimeout(reportHeight, 60);
    setTimeout(reportHeight, 250);
  });
})();
