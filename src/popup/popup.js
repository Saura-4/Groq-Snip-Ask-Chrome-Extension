// popup.js - Custom Modes & Provider Selection

// --- IMPORTS ---
import {
  ALL_MODELS,
  BYOK_AUTO_MODEL,
  PROVIDER_LABELS,
  DEFAULT_PROVIDERS,
  SNIPASK_MODELS_CACHE_KEY,
  getDefaultEnabledModels,
  GUEST_MODE_PROVIDERS,
  checkGuestModeStatus,
  getCustomSavedModels,
  saveCustomModel,
  removeCustomModel,
  toggleCustomModel,
  getMergedModelsWithCustom,
  refreshSnipaskModelsCache
} from '../background/models/models-config.js';
import { summarizeByokAutoBanner } from '../background/models/byok-auto.js';
import { OPENAI_COMPATIBLE_PROVIDERS } from '../background/models/provider-registry.js';
import { CONTENT_SCRIPT_FILES, isRestrictedPage } from '../background/core/content-script-files.js';
import { cleanupDisabledProviderKeys, revokeOllamaHostPermissions } from '../background/core/key-cleanup.js';
import { isValidOllamaHost } from '../background/ai/providers/ollama.js';
import { getMissingConfigMessage } from './modules/model-validation.js';
import {
  getProvidersToShow,
  populateModelSelect,
  populateModelsList,
  promptForCustomModel
} from './modules/popup-models.js';
import {
  populateModeSelect,
  populateModesList,
  validateModeInput
} from './modules/popup-modes.js';
import { showToast, confirmDialog, openIssueReportModal } from './modules/popup-dialogs.js';
import { loadSponsorSlot } from './modules/popup-sponsor.js';

// --- DEFAULT DATA ---
const DEFAULT_MODES = [
  { id: 'default', name: 'Default', prompt: "You are a helpful assistant. Analyze the user's input and provide a clear, well-structured response. Use Markdown formatting when helpful. Be accurate, balanced in detail, and adapt your tone to the question.", isDefault: true },
  { id: 'short', name: 'Short Answer', prompt: "You are a concise answer engine. 1. Analyze the user's input. 2. If it is a multiple-choice question, Output in this format: 'Answer: <option>. <explanation>'. 3. For follow-up chat or non-questions, reply naturally but concisely.", isDefault: true },
  { id: 'detailed', name: 'Detailed', prompt: "You are an expert tutor. Analyze the input. Provide a detailed, step-by-step answer. Use Markdown.", isDefault: true },
  { id: 'code', name: 'Code Debug', prompt: "You are a code debugger. Correct the code and explain the fix. Output a single fenced code block first.", isDefault: true }
];

const API_KEY_CONFIG = {
  groq: { id: 'apiKey', placeholder: 'Groq Key (gsk_...)', type: 'password', storageKey: 'groqKey' },
  google: { id: 'geminiKey', placeholder: 'Gemini Key (AIza...)', type: 'password', storageKey: 'geminiKey' },
  openai: { id: 'openaiKey', placeholder: 'OpenAI Key (sk-...)', type: 'password', storageKey: 'openaiKey' },
  openrouter: { id: 'openrouterKey', placeholder: 'OpenRouter Key (sk-or-...)', type: 'password', storageKey: 'openrouterKey' },
  ollama: { id: 'ollamaHost', placeholder: 'Ollama URL (http://localhost:11434)', type: 'text', storageKey: 'ollamaHost' },
  ...Object.fromEntries(Object.values(OPENAI_COMPATIBLE_PROVIDERS).map(config => [
    config.id,
    { id: config.storageKey, placeholder: config.keyPlaceholder, type: 'password', storageKey: config.storageKey }
  ]))
};

// Every storage key that can hold a provider credential.
const PROVIDER_STORAGE_KEYS = Object.values(API_KEY_CONFIG).map(config => config.storageKey);
const DEFAULT_MODEL = 'groq:auto';
const DEFAULT_MODE = 'default';
const WEBSITE_URL = 'https://sauravchourasia.me';
const MANAGED_KEYS_PRICING_URL = 'https://sauravchourasia.me/snip-and-ask/#pricing';
const BYOK_AUTO_WARNING_DISMISSED_KEY = 'byokAutoWarningDismissed';

// --- STATE ---
let editingModeId = null;
let isGuestModeActive = false;
const MIN_PANEL_WIDTH = 480;
const MIN_PANEL_HEIGHT = 600;

// --- INITIALIZATION ---
document.addEventListener('DOMContentLoaded', async () => {
  await initializeDefaults();
  await checkGuestStatus(); // Check guest mode first
  await loadSettings();
  setupEventListeners();
  setupDynamicResize();

  // Load version dynamically from manifest.json
  const versionEl = document.getElementById('versionDisplay');
  if (versionEl) {
    const manifest = chrome.runtime.getManifest();
    versionEl.textContent = `v${manifest.version}`;
  }

  // Load optional remote sponsor slot (renders from 12h cache when available)
  void loadSponsorSlot();

  // Refresh dynamic Snip & Ask Key model catalog in the background if missing or stale (6h TTL)
  void refreshSnipaskModelsNonBlocking();
});

// --- GUEST MODE CHECK ---
async function checkGuestStatus() {
  try {
    // Use shared guest mode service for consistent behavior
    const guestStatus = await checkGuestModeStatus();

    // Update state
    isGuestModeActive = guestStatus.isGuestMode;

    // Update banner immediately
    updateGuestBanner(guestStatus);

  } catch (e) {
    console.error('Failed to check guest status:', e);
    // On error, hide the banner to be safe
    const banner = document.getElementById('guestBanner');
    if (banner) banner.classList.add('hidden');
  }
}

function updateGuestBanner(guestStatus) {
  const banner = document.getElementById('guestBanner');

  if (!banner || !guestStatus) return;

  if (guestStatus.isGuestMode && guestStatus.isConfigured) {
    // Show guest mode banner (backend is source of truth for limits)
    banner.classList.remove('hidden');
  } else {
    // Hide banner (user has API keys or guest mode not configured)
    banner.classList.add('hidden');
  }
}

async function initializeDefaults() {
  const result = await chrome.storage.local.get([
    'customModes',
    'enabledProviders',
    'enabledModels',
    'selectedModel',
    'selectedMode'
  ]);

  if (!result.customModes) {
    await chrome.storage.local.set({ customModes: DEFAULT_MODES });
  } else {
    let modes = result.customModes;
    let changed = false;

    // Inject missing default modes
    for (const defMode of DEFAULT_MODES) {
      if (!modes.some(m => m.id === defMode.id)) {
        modes = [defMode, ...modes];
        changed = true;
      }
    }

    // Sync names and prompts for built-in default modes
    modes = modes.map(m => {
      const defMatch = DEFAULT_MODES.find(d => d.id === m.id && m.isDefault);
      if (defMatch && (m.name !== defMatch.name || m.prompt !== defMatch.prompt)) {
        changed = true;
        return { ...m, name: defMatch.name, prompt: defMatch.prompt };
      }
      return m;
    });

    if (changed) {
      await chrome.storage.local.set({ customModes: modes });
    }
  }

  if (!result.enabledProviders) {
    await chrome.storage.local.set({ enabledProviders: DEFAULT_PROVIDERS });
  }

  if (!result.enabledModels) {
    await chrome.storage.local.set({ enabledModels: getDefaultEnabledModels() });
  }

  if (!result.selectedModel) {
    await chrome.storage.local.set({ selectedModel: DEFAULT_MODEL });
  }

  if (!result.selectedMode) {
    await chrome.storage.local.set({ selectedMode: DEFAULT_MODE });
  }
}

// --- LOAD SETTINGS ---
async function loadSettings() {
  // Check and cleanup old keys before loading provider credential state
  await checkKeyCleanup();
  await checkGuestStatus();

  const result = await chrome.storage.local.get([
    'customModes', 'enabledProviders', 'enabledModels', 'selectedModel', 'selectedMode',
    ...PROVIDER_STORAGE_KEYS, 'customPrompt',
    'providerHiddenSince', 'hideContextMenu', 'hiddenModels',
    SNIPASK_MODELS_CACHE_KEY, BYOK_AUTO_WARNING_DISMISSED_KEY
  ]);

  // Load providers into settings panel
  loadProviderToggles(result.enabledProviders || DEFAULT_PROVIDERS);

  // Load models list in settings
  loadModelsList(
    result.enabledProviders || DEFAULT_PROVIDERS,
    result.enabledModels || getDefaultEnabledModels(),
    result[SNIPASK_MODELS_CACHE_KEY] || null
  );

  // Load models based on enabled providers and configured credentials
  await loadModels(
    result.enabledProviders || DEFAULT_PROVIDERS,
    result.enabledModels || getDefaultEnabledModels(),
    result.hiddenModels || {},
    result.selectedModel,
    result
  );

  // Load API key inputs based on enabled providers
  loadApiKeyInputs(result.enabledProviders || DEFAULT_PROVIDERS, result);

  // Load modes
  loadModes(result.customModes || DEFAULT_MODES, result.selectedMode);

  // Load modes list in settings
  loadModesList(result.customModes || DEFAULT_MODES);

  // Load context menu visibility setting
  const hideContextMenuToggle = document.getElementById('hideContextMenu');
  if (hideContextMenuToggle) {
    hideContextMenuToggle.checked = result.hideContextMenu === true;
  }

  // Handle custom prompt visibility
  const modeSelect = document.getElementById('modeSelect');
  const customPromptContainer = document.getElementById('customPromptContainer');
  const customPromptText = document.getElementById('customPromptText');

  if (result.selectedMode === 'custom') {
    customPromptContainer.classList.remove('hidden');
  }
  if (result.customPrompt) {
    customPromptText.value = result.customPrompt;
  }
}

// Registry providers get their settings row rendered from the registry so adding
// a provider needs no extra popup.html markup.
function renderRegistryProviderRows() {
  const list = document.getElementById('providerList');
  const topList = document.getElementById('providerListTop');
  if (!list || list.dataset.registryRendered === 'true') return;

  for (const config of Object.values(OPENAI_COMPATIBLE_PROVIDERS)) {
    const item = document.createElement('div');
    item.className = 'provider-item';

    const info = document.createElement('div');
    info.className = 'provider-info';

    const logo = document.createElement('span');
    logo.className = `provider-logo provider-logo-${config.id}`;
    logo.setAttribute('aria-hidden', 'true');
    if (config.logoPath) {
      const img = document.createElement('img');
      img.src = config.logoPath;
      img.alt = '';
      img.draggable = false;
      img.onerror = () => {
        logo.className = 'provider-logo provider-logo-text';
        logo.textContent = config.badge;
      };
      logo.appendChild(img);
    } else {
      logo.classList.add('provider-logo-text');
      logo.textContent = config.badge;
    }
    info.appendChild(logo);

    const details = document.createElement('div');
    details.className = 'provider-details';
    const nameRow = document.createElement('span');
    nameRow.className = 'provider-name-row';
    const name = document.createElement('span');
    name.className = 'provider-name';
    name.textContent = config.label;
    nameRow.appendChild(name);
    if (config.beta === true) {
      const betaBadge = document.createElement('span');
      betaBadge.className = 'provider-beta-badge';
      betaBadge.textContent = 'Beta';
      nameRow.appendChild(betaBadge);
    }
    details.append(nameRow);
    info.appendChild(details);

    if (config.dashboardUrl) {
      const link = document.createElement('a');
      link.href = '#';
      link.className = 'provider-dashboard-link';
      link.dataset.url = config.dashboardUrl;
      link.title = 'View API keys';
      const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      icon.setAttribute('width', '14');
      icon.setAttribute('height', '14');
      icon.setAttribute('viewBox', '0 0 24 24');
      icon.setAttribute('fill', 'none');
      icon.setAttribute('stroke', 'currentColor');
      icon.setAttribute('stroke-width', '2');
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', 'M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6M15 3h6v6M10 14L21 3');
      icon.appendChild(path);
      link.appendChild(icon);
      info.appendChild(link);
    }

    const toggle = document.createElement('label');
    toggle.className = 'toggle';
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.id = config.toggleId;
    const slider = document.createElement('span');
    slider.className = 'toggle-slider';
    toggle.append(checkbox, slider);

    item.append(info, toggle);
    if (config.id === 'snipask' && topList) {
      topList.appendChild(item);
    } else {
      list.appendChild(item);
    }
  }

  list.dataset.registryRendered = 'true';
}

function loadProviderToggles(enabledProviders) {
  renderRegistryProviderRows();
  for (const config of Object.values(OPENAI_COMPATIBLE_PROVIDERS)) {
    const checkbox = document.getElementById(config.toggleId);
    if (checkbox) checkbox.checked = enabledProviders[config.id] === true;
  }
  document.getElementById('providerGroq').checked = enabledProviders.groq !== false;
  document.getElementById('providerGoogle').checked = enabledProviders.google === true;
  document.getElementById('providerOpenAI').checked = enabledProviders.openai === true;
  document.getElementById('providerOpenRouter').checked = enabledProviders.openrouter === true;
  document.getElementById('providerOllama').checked = enabledProviders.ollama === true;
}

// Lightweight refresh that only updates models dropdown without recreating inputs
// Used when guest mode status changes during typing to avoid losing input focus
async function refreshModelsOnly() {
  const result = await chrome.storage.local.get([
    'enabledProviders',
    'enabledModels',
    'hiddenModels',
    'selectedModel',
    SNIPASK_MODELS_CACHE_KEY,
    BYOK_AUTO_WARNING_DISMISSED_KEY,
    ...PROVIDER_STORAGE_KEYS
  ]);
  await loadModels(
    result.enabledProviders || DEFAULT_PROVIDERS,
    result.enabledModels || getDefaultEnabledModels(),
    result.hiddenModels || {},
    result.selectedModel,
    result
  );
}

async function refreshSnipaskModelsNonBlocking() {
  const result = await refreshSnipaskModelsCache();
  if (!result?.changed) return;

  const settings = await chrome.storage.local.get([
    'enabledProviders',
    'enabledModels',
    SNIPASK_MODELS_CACHE_KEY
  ]);
  await loadModelsList(
    settings.enabledProviders || DEFAULT_PROVIDERS,
    settings.enabledModels || getDefaultEnabledModels(),
    settings[SNIPASK_MODELS_CACHE_KEY] || null
  );
  await refreshModelsOnly();
}

function updateByokAutoBanner({
  selectedModel,
  isGuestModeActive: guestActive,
  enabledProviders,
  enabledModels,
  hiddenModels,
  customSavedModels,
  storage
}) {
  const banner = document.getElementById('byokAutoBanner');
  if (!banner) return;

  if (guestActive || selectedModel !== BYOK_AUTO_MODEL || storage?.[BYOK_AUTO_WARNING_DISMISSED_KEY] === true) {
    banner.classList.add('hidden');
    banner.classList.remove('is-paid');
    return;
  }

  const chainText = document.getElementById('byokAutoChainText');
  const warningText = document.getElementById('byokAutoWarningText');
  const summary = summarizeByokAutoBanner({
    enabledProviders,
    enabledModels,
    hiddenModels,
    customSavedModels,
    storage
  });

  if (!summary.hasFreeProviders || !summary.hasPaidProviders) {
    banner.classList.add('hidden');
    banner.classList.remove('is-paid');
    return;
  }

  if (chainText) {
    chainText.textContent = `Auto (BYOK): ${summary.providerLabels.join(' → ')}`;
  }

  banner.classList.add('is-paid');
  if (warningText) {
    warningText.textContent = 'May fall back to paid keys if earlier models fail.';
  }

  banner.classList.remove('hidden');
}

async function loadModels(enabledProviders, enabledModels, hiddenModels, selectedModel, credentialStorage = null) {
  const modelSelect = document.getElementById('modelSelect');
  const resolvedStorage = credentialStorage || await chrome.storage.local.get([
    ...PROVIDER_STORAGE_KEYS,
    SNIPASK_MODELS_CACHE_KEY,
    BYOK_AUTO_WARNING_DISMISSED_KEY
  ]);
  const providersToShow = getProvidersToShow(enabledProviders, isGuestModeActive, GUEST_MODE_PROVIDERS, resolvedStorage);
  const customSavedModels = await getCustomSavedModels();
  const snipaskModelsCache = resolvedStorage[SNIPASK_MODELS_CACHE_KEY] || null;
  const mergedModels = getMergedModelsWithCustom(ALL_MODELS, customSavedModels, snipaskModelsCache);

  // Edge case: if leaving guest mode with Auto selected, pick concrete model instead of mixing Guest/BYOK
  if (!isGuestModeActive && selectedModel === 'groq:auto') {
    selectedModel = 'qwen/qwen3.8-27b';
    await chrome.storage.local.set({ selectedModel });
  }

  const selection = populateModelSelect({
    modelSelect,
    mergedModels,
    providersToShow,
    enabledModels,
    hiddenModels,
    selectedModel,
    isGuestModeActive,
    providerLabels: PROVIDER_LABELS
  });

  if (selection.didAutoSelect && selection.selectedModel) {
    await chrome.storage.local.set({ selectedModel: selection.selectedModel });
  }

  updateByokAutoBanner({
    selectedModel: selection.selectedModel,
    isGuestModeActive,
    enabledProviders,
    enabledModels,
    hiddenModels,
    customSavedModels,
    storage: resolvedStorage
  });
}

async function loadModelsList(enabledProviders, enabledModels, snipaskModelsCache = undefined) {
  const modelsList = document.getElementById('modelsList');
  if (!modelsList) return;

  const openProviders = Array.from(modelsList.querySelectorAll('.model-provider-group[open]'))
    .map((group) => group.dataset.provider);
  const storageSlice = await chrome.storage.local.get(['hiddenModels', SNIPASK_MODELS_CACHE_KEY]);
  const hiddenModels = storageSlice.hiddenModels || {};
  const resolvedSnipaskCache = snipaskModelsCache !== undefined
    ? snipaskModelsCache
    : (storageSlice[SNIPASK_MODELS_CACHE_KEY] || null);
  const effectiveAllModels = getMergedModelsWithCustom(ALL_MODELS, {}, resolvedSnipaskCache);
  const customSavedModels = await getCustomSavedModels();
  populateModelsList({
    modelsList,
    allModels: effectiveAllModels,
    customSavedModels,
    enabledProviders,
    enabledModels,
    hiddenModels,
    providerLabels: PROVIDER_LABELS,
    openProviders
  });

  modelsList.querySelectorAll('.model-toggle').forEach(toggle => {
    toggle.addEventListener('change', async (e) => {
      const modelValue = e.target.dataset.model;
      const result = await chrome.storage.local.get(['enabledModels', SNIPASK_MODELS_CACHE_KEY]);
      const nextEnabledModels = result.enabledModels || getDefaultEnabledModels();
      const currentAllModels = getMergedModelsWithCustom(ALL_MODELS, {}, result[SNIPASK_MODELS_CACHE_KEY] || null);
      const modelProvider = Object.entries(currentAllModels).find(([, models]) =>
        models.some((model) => model.value === modelValue)
      )?.[0];

      if (!e.target.checked && modelProvider) {
        const customSavedModels = await getCustomSavedModels();
        const hiddenStorage = await chrome.storage.local.get(['hiddenModels']);
        const hiddenModels = hiddenStorage.hiddenModels || {};
        const remainingRegularModels = (currentAllModels[modelProvider] || [])
          .filter((model) => !model.value.endsWith(':custom') && model.value !== modelValue && hiddenModels[model.value] !== true)
          .filter((model) => nextEnabledModels[model.value] !== false)
          .length;
        const remainingCustomModels = (customSavedModels[modelProvider] || [])
          .filter((model) => model.enabled !== false)
          .length;

        if (remainingRegularModels + remainingCustomModels <= 0) {
          e.target.checked = true;
          showToast('Keep at least one model enabled for each provider.', 'error');
          return;
        }
      }

      nextEnabledModels[modelValue] = e.target.checked;
      await chrome.storage.local.set({ enabledModels: nextEnabledModels });
      await loadSettings();
    });
  });

  modelsList.querySelectorAll('.custom-model-toggle').forEach(toggle => {
    toggle.addEventListener('change', async (e) => {
      const modelValue = e.target.dataset.model;
      const provider = e.target.dataset.provider;
      await toggleCustomModel(provider, modelValue, e.target.checked);
      await loadSettings();
    });
  });

  modelsList.querySelectorAll('.delete-custom-model-btn').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      const button = e.currentTarget;
      if (button.disabled) {
        return;
      }
      const modelValue = button.dataset.model;
      const provider = button.dataset.provider;
      await removeCustomModel(provider, modelValue);
      await loadSettings();
    });
  });

  modelsList.querySelectorAll('.remove-model-btn').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      const button = e.currentTarget;
      if (button.disabled || button.classList.contains('delete-custom-model-btn')) {
        return;
      }

      const modelValue = button.dataset.model;
      const result = await chrome.storage.local.get(['enabledModels', 'hiddenModels']);
      const nextEnabledModels = result.enabledModels || getDefaultEnabledModels();
      const nextHiddenModels = result.hiddenModels || {};
      nextEnabledModels[modelValue] = false;
      nextHiddenModels[modelValue] = true;
      await chrome.storage.local.set({ enabledModels: nextEnabledModels, hiddenModels: nextHiddenModels });
      await loadSettings();
    });
  });

  modelsList.querySelectorAll('.restore-provider-models-btn').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      const button = e.currentTarget;
      const provider = button.dataset.provider;
      const result = await chrome.storage.local.get(['enabledModels', 'hiddenModels', SNIPASK_MODELS_CACHE_KEY]);
      const nextEnabledModels = result.enabledModels || getDefaultEnabledModels();
      const nextHiddenModels = { ...(result.hiddenModels || {}) };
      const currentAllModels = getMergedModelsWithCustom(ALL_MODELS, {}, result[SNIPASK_MODELS_CACHE_KEY] || null);
      (currentAllModels[provider] || []).forEach((model) => {
        if (!model.value.endsWith(':custom') && nextHiddenModels[model.value] === true) {
          delete nextHiddenModels[model.value];
          nextEnabledModels[model.value] = true;
        }
      });
      await chrome.storage.local.set({ enabledModels: nextEnabledModels, hiddenModels: nextHiddenModels });
      await loadSettings();
    });
  });
}

function maskSavedKeyPlaceholder(basePlaceholder, rawKey) {
  const providerLabel = basePlaceholder.split('(')[0].trim();
  const trimmed = typeof rawKey === 'string' ? rawKey.trim() : '';
  if (!trimmed) return basePlaceholder;
  const suffix = trimmed.length >= 8 ? `••••${trimmed.slice(-4)}` : '••••';
  return `${providerLabel} saved (${suffix})`;
}

async function refreshSnipAskBalanceBadge(badgeEl, rawKey) {
  if (!badgeEl) return;
  const trimmed = typeof rawKey === 'string' ? rawKey.trim() : '';
  if (!trimmed) {
    badgeEl.className = 'snipask-balance-badge hidden';
    badgeEl.textContent = '';
    return;
  }

  const seq = String((Number(badgeEl.dataset.fetchSeq || '0') || 0) + 1);
  badgeEl.dataset.fetchSeq = seq;
  const endpoint = OPENAI_COMPATIBLE_PROVIDERS.snipask?.balanceEndpoint ||
    'https://snip-ask-guest.saurav04042004.workers.dev/v1/balance';

  try {
    const response = await fetch(endpoint, {
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${trimmed}`,
        'X-Extension-Id': typeof chrome !== 'undefined' ? (chrome?.runtime?.id || '') : ''
      }
    });
    if (badgeEl.dataset.fetchSeq !== seq) return;

    if (response.status === 401) {
      badgeEl.textContent = 'Invalid key';
      badgeEl.className = 'snipask-balance-badge is-error';
      return;
    }

    if (!response.ok) {
      badgeEl.className = 'snipask-balance-badge hidden';
      badgeEl.textContent = '';
      return;
    }

    const data = await response.json();
    if (badgeEl.dataset.fetchSeq !== seq) return;

    if (data?.status !== 'active') {
      badgeEl.textContent = 'Revoked';
      badgeEl.className = 'snipask-balance-badge is-error';
      return;
    }

    const balance = Number(data?.balance_usd);
    if (!Number.isFinite(balance)) {
      badgeEl.className = 'snipask-balance-badge hidden';
      badgeEl.textContent = '';
      return;
    }

    badgeEl.textContent = `$${balance.toFixed(2)} left`;
    if (balance <= 0) {
      badgeEl.className = 'snipask-balance-badge is-error';
    } else if (balance < 0.5) {
      badgeEl.className = 'snipask-balance-badge is-low';
    } else {
      badgeEl.className = 'snipask-balance-badge';
    }
  } catch {
    if (badgeEl.dataset.fetchSeq === seq) {
      badgeEl.className = 'snipask-balance-badge hidden';
      badgeEl.textContent = '';
    }
  }
}

function updateManagedKeyCallout(hasSnipaskKey) {
  const callout = document.getElementById('managedKeyCallout');
  if (!callout) return;
  callout.classList.toggle('hidden', Boolean(hasSnipaskKey));
}

function loadApiKeyInputs(enabledProviders, savedValues) {
  const container = document.getElementById('apiKeyInputs');
  container.innerHTML = '';

  const hasSavedSnipaskKey = typeof savedValues.snipaskKey === 'string' && savedValues.snipaskKey.trim().length > 0;
  updateManagedKeyCallout(hasSavedSnipaskKey);

  for (const [provider, config] of Object.entries(API_KEY_CONFIG)) {
    if (!enabledProviders[provider]) continue;

    const registryConfig = OPENAI_COMPATIBLE_PROVIDERS[provider] || null;
    const requiresRuntimePermission = Boolean(registryConfig?.hostPermission) || provider === 'ollama';
    const isSecret = config.type === 'password';
    const rawSavedValue = typeof savedValues[config.storageKey] === 'string'
      ? savedValues[config.storageKey].trim()
      : '';
    let hasSavedValue = rawSavedValue.length > 0;

    const row = document.createElement('div');
    row.className = 'api-key-row';

    const input = document.createElement('input');
    input.type = config.type;
    input.id = config.id;
    input.autocomplete = 'off';
    input.spellcheck = false;

    if (isSecret) {
      // Never populate saved API keys back into the popup DOM.
      input.value = '';
      input.placeholder = hasSavedValue
        ? maskSavedKeyPlaceholder(config.placeholder, rawSavedValue)
        : config.placeholder;
      if (hasSavedValue) {
        input.classList.add('is-saved');
      }
    } else {
      input.placeholder = config.placeholder;
      input.value = rawSavedValue;
    }

    const saveBtn = requiresRuntimePermission ? document.createElement('button') : null;
    if (saveBtn) {
      saveBtn.type = 'button';
      saveBtn.className = 'save-key-btn';
      saveBtn.textContent = 'Save';
      saveBtn.title = `Save ${config.id}`;
    }

    const clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.className = 'clear-key-btn';
    clearBtn.textContent = 'Clear';
    clearBtn.title = `Clear ${config.id}`;
    clearBtn.style.display = hasSavedValue ? '' : 'none';

    const balanceBadge = provider === 'snipask' ? document.createElement('span') : null;
    if (balanceBadge) {
      balanceBadge.id = 'snipaskBalanceBadge';
      balanceBadge.className = 'snipask-balance-badge hidden';
      if (hasSavedValue) {
        void refreshSnipAskBalanceBadge(balanceBadge, rawSavedValue);
      }
    }

    let debounceTimer = null;
    let lastSavedValue = isSecret ? '' : rawSavedValue;

    const syncSavedState = (savedSecret) => {
      hasSavedValue = Boolean(savedSecret);
      clearBtn.style.display = hasSavedValue ? '' : 'none';
      if (isSecret) {
        input.value = '';
        input.placeholder = hasSavedValue
          ? maskSavedKeyPlaceholder(config.placeholder, savedSecret)
          : config.placeholder;
        input.classList.toggle('is-saved', hasSavedValue);
        lastSavedValue = '';
      }
    };

    const saveApiKeyUpdate = async ({ allowPermissionRequest = false } = {}) => {
      const value = input.value.trim();

      if (isSecret && !value) {
        if (allowPermissionRequest && registryConfig?.hostPermission && hasSavedValue) {
          const hadPermission = await ensureRegistryProviderHostPermission(registryConfig, { requestIfMissing: false });
          if (!hadPermission) {
            const granted = await ensureRegistryProviderHostPermission(registryConfig, { requestIfMissing: true });
            if (!granted) {
              await disableProviderForMissingPermission(provider);
              await loadSettings();
              showProviderPermissionMessage(registryConfig, 'apikey');
              return;
            }
            clearProviderPermissionMessage('apikey');
            showToast(`${registryConfig.label} host permission granted.`);
          }
        }
        // Leaving a masked input empty does not wipe an already-saved key;
        // users clear keys explicitly via the Clear button.
        return;
      }

      if (!isSecret && value === lastSavedValue) {
        return;
      }

      if (registryConfig?.hostPermission) {
        const hasPermission = await ensureRegistryProviderHostPermission(registryConfig, {
          requestIfMissing: allowPermissionRequest
        });
        if (!hasPermission) {
          if (allowPermissionRequest) {
            await disableProviderForMissingPermission(provider);
            await loadSettings();
            showProviderPermissionMessage(registryConfig, 'apikey');
          }
          return;
        }
        clearProviderPermissionMessage('apikey');
      }

      if (provider === 'ollama') {
        if (value) {
          const validation = isValidOllamaHost(value);
          if (!validation.valid) {
            showToast(validation.reason || 'Enter a valid HTTP or HTTPS Ollama URL.', 'error');
            return;
          }

          const host = new URL(value);
          const originPattern = `${host.protocol}//${host.hostname}/*`;
          const hasPermission = chrome?.permissions?.contains
            ? await chrome.permissions.contains({ origins: [originPattern] })
            : true;
          if (!hasPermission) {
            if (!allowPermissionRequest) {
              return;
            }
            const granted = await chrome.permissions.request({ origins: [originPattern] });
            if (!granted) {
              showToast('Snip & Ask needs access to that Ollama host before it can connect.', 'error');
              return;
            }
          }
        } else if (lastSavedValue) {
          await revokeOllamaHostPermissions(lastSavedValue);
        }
      }

      if (value) {
        await chrome.storage.local.set({ [config.storageKey]: value });
      } else {
        await chrome.storage.local.remove([config.storageKey]);
      }

      if (isSecret) {
        syncSavedState(value);
      } else {
        lastSavedValue = value;
        hasSavedValue = value.length > 0;
        clearBtn.style.display = hasSavedValue ? '' : 'none';
      }

      if (balanceBadge) {
        void refreshSnipAskBalanceBadge(balanceBadge, value);
      }
      if (config.storageKey === 'snipaskKey') {
        updateManagedKeyCallout(Boolean(value));
        if (value) {
          void refreshSnipaskModelsNonBlocking();
        }
      }

      await checkGuestStatus();
      await refreshModelsOnly();

      if (allowPermissionRequest && value && registryConfig) {
        showToast(`${registryConfig.label} API key saved.`);
      }
    };

    if (saveBtn) {
      saveBtn.addEventListener('click', async () => {
        clearTimeout(debounceTimer);
        await saveApiKeyUpdate({ allowPermissionRequest: true });
      });
    }

    clearBtn.addEventListener('click', async () => {
      clearTimeout(debounceTimer);
      if (provider === 'ollama' && lastSavedValue) {
        await revokeOllamaHostPermissions(lastSavedValue);
      }
      await chrome.storage.local.remove([config.storageKey]);
      input.value = '';
      if (!isSecret) {
        lastSavedValue = '';
      }
      syncSavedState('');
      if (balanceBadge) {
        balanceBadge.className = 'snipask-balance-badge hidden';
        balanceBadge.textContent = '';
      }
      if (config.storageKey === 'snipaskKey') {
        updateManagedKeyCallout(false);
      }
      await checkGuestStatus();
      await refreshModelsOnly();
      showToast('API key removed.');
    });

    input.addEventListener('input', () => {
      clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        void saveApiKeyUpdate();
      }, 500);
    });
    input.addEventListener('change', () => {
      clearTimeout(debounceTimer);
      void saveApiKeyUpdate();
    });
    input.addEventListener('blur', () => {
      clearTimeout(debounceTimer);
      void saveApiKeyUpdate();
    });

    const rowChildren = [input];
    if (balanceBadge) rowChildren.push(balanceBadge);
    if (saveBtn) rowChildren.push(saveBtn);
    rowChildren.push(clearBtn);
    row.append(...rowChildren);
    container.appendChild(row);
  }

  if (container.children.length === 0) {
    container.innerHTML = '<div style="font-size: 11px; color: #666;">No providers enabled</div>';
  }
}

function showProviderPermissionMessage(config, target = 'providers') {
  const message = `Host permission (${config.hostPermission}) is required to use ${config.label}.`;
  const targetId = target === 'apikey' ? 'apiKeyPermissionMessage' : 'providerPermissionMessage';
  const el = document.getElementById(targetId);
  if (el) {
    el.textContent = message;
    el.classList.remove('hidden');
  }
}

function clearProviderPermissionMessage(target = 'all') {
  const ids = target === 'all'
    ? ['providerPermissionMessage', 'apiKeyPermissionMessage']
    : [target === 'apikey' ? 'apiKeyPermissionMessage' : 'providerPermissionMessage'];
  for (const id of ids) {
    const el = document.getElementById(id);
    if (el) {
      el.textContent = '';
      el.classList.add('hidden');
    }
  }
}

async function ensureRegistryProviderHostPermission(config, { requestIfMissing = false } = {}) {
  if (!config?.hostPermission || !chrome?.permissions?.contains) {
    return true;
  }

  try {
    const origin = config.hostPermission;
    const hasPermission = await chrome.permissions.contains({ origins: [origin] });
    if (hasPermission) {
      return true;
    }
    if (!requestIfMissing || !chrome?.permissions?.request) {
      return false;
    }
    return await chrome.permissions.request({ origins: [origin] });
  } catch {
    return false;
  }
}

async function disableProviderForMissingPermission(providerKey) {
  const result = await chrome.storage.local.get(['enabledProviders']);
  const enabledProviders = result.enabledProviders || { ...DEFAULT_PROVIDERS };
  enabledProviders[providerKey] = false;
  await chrome.storage.local.set({ enabledProviders });
  await trackProviderHidden(providerKey, false);

  const toggleId = OPENAI_COMPATIBLE_PROVIDERS[providerKey]?.toggleId;
  const checkbox = toggleId ? document.getElementById(toggleId) : null;
  if (checkbox) {
    checkbox.checked = false;
  }
}

async function validateCustomModelBeforeSave(customModel) {
  if (customModel.provider === 'openrouter') {
    return { success: true, model: customModel.modelValue };
  }

  const response = await chrome.runtime.sendMessage({
    action: 'VALIDATE_CUSTOM_MODEL',
    model: customModel.modelValue
  });

  if (!response?.success) {
    throw new Error(response?.error || 'Model validation failed.');
  }

  return response;
}

function loadModes(modes, selectedMode) {
  const modeSelect = document.getElementById('modeSelect');
  populateModeSelect(modeSelect, modes, selectedMode);
}

function loadModesList(modes) {
  const modesList = document.getElementById('modesList');
  populateModesList(modesList, modes);

  modesList.querySelectorAll('.edit-mode-btn').forEach(btn => {
    btn.addEventListener('click', () => editMode(btn.dataset.modeId));
  });

  modesList.querySelectorAll('.delete-mode-btn').forEach(btn => {
    btn.addEventListener('click', () => deleteMode(btn.dataset.modeId));
  });
}

// --- KEY CLEANUP ---
async function checkKeyCleanup() {
  await cleanupDisabledProviderKeys();
}

async function trackProviderHidden(provider, isEnabled) {
  const result = await chrome.storage.local.get(['providerHiddenSince']);
  const hiddenSince = result.providerHiddenSince || {};

  if (!isEnabled) {
    if (!hiddenSince[provider]) {
      hiddenSince[provider] = Date.now();
    }
  } else {
    delete hiddenSince[provider];
  }

  await chrome.storage.local.set({ providerHiddenSince: hiddenSince });
}

function openSettingsPanel(tabName = null) {
  // Clear forced inline dimensions from previous close so panel can expand
  document.documentElement.style.width = '';
  document.documentElement.style.height = '';
  document.body.style.width = '';
  document.body.style.height = '';
  document.body.style.minWidth = '';
  document.body.style.minHeight = '';

  document.getElementById('settingsPanel').classList.add('open');
  document.body.classList.add('settings-open');

  if (tabName) {
    document.querySelector(`.tab-btn[data-tab="${tabName}"]`)?.click();
  }
}

// --- EVENT LISTENERS ---
function setupEventListeners() {
  // Settings panel toggle
  document.getElementById('openSettingsBtn').addEventListener('click', () => {
    openSettingsPanel();
  });

  document.getElementById('closeSettingsBtn').addEventListener('click', () => {
    document.getElementById('settingsPanel').classList.remove('open');
    document.body.classList.remove('settings-open');
    
    // Explicitly force html and body to shrink, as Chrome popups 
    // often ignore CSS-based shrinking (e.g. when setting style.width = '')
    document.documentElement.style.width = '380px';
    document.body.style.width = '380px';
    document.body.style.minWidth = '380px';
    
    document.documentElement.style.height = 'auto';
    document.body.style.height = 'auto';
    document.body.style.minHeight = '400px';
  });

  // Tabs
  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
      document.querySelectorAll('.tab-content').forEach(c => c.classList.remove('active'));
      btn.classList.add('active');
      document.getElementById(btn.dataset.tab + 'Tab').classList.add('active');
    });
  });

  // Provider toggles (built-in rows plus the registry-rendered ones)
  const providerToggles = [
    ...['Groq', 'Google', 'OpenAI', 'OpenRouter', 'Ollama'].map(name => ({
      toggleId: 'provider' + name,
      providerKey: name.toLowerCase()
    })),
    ...Object.values(OPENAI_COMPATIBLE_PROVIDERS).map(config => ({
      toggleId: config.toggleId,
      providerKey: config.id
    }))
  ];

  providerToggles.forEach(({ toggleId, providerKey }) => {
    const checkbox = document.getElementById(toggleId);
    checkbox?.addEventListener('change', async () => {
      const registryConfig = OPENAI_COMPATIBLE_PROVIDERS[providerKey];
      if (checkbox.checked && registryConfig?.hostPermission) {
        const granted = await ensureRegistryProviderHostPermission(registryConfig, { requestIfMissing: true });
        if (!granted) {
          checkbox.checked = false;
          await disableProviderForMissingPermission(providerKey);
          await loadSettings();
          showProviderPermissionMessage(registryConfig, 'providers');
          return;
        }
        clearProviderPermissionMessage();
      } else {
        clearProviderPermissionMessage();
      }

      const result = await chrome.storage.local.get(['enabledProviders']);
      const enabledProviders = result.enabledProviders || DEFAULT_PROVIDERS;
      enabledProviders[providerKey] = checkbox.checked;

      await chrome.storage.local.set({ enabledProviders });
      await trackProviderHidden(providerKey, checkbox.checked);
      await loadSettings();
    });
  });

  // Model selection
  document.getElementById('modelSelect').addEventListener('change', async (e) => {
    const model = e.target.value;
    const customModel = await promptForCustomModel(model);

    if (customModel.cancelled) {
      await loadSettings();
      return;
    }

    if (customModel.error) {
      showToast(customModel.error, 'error');
      await loadSettings();
      return;
    }

    if (customModel.provider) {
      try {
        await validateCustomModelBeforeSave(customModel);
      } catch (error) {
        showToast(`Unable to validate this model before saving. ${error.message}`, 'error');
        await loadSettings();
        return;
      }
      await saveCustomModel(customModel.provider, customModel.modelValue, customModel.displayName);
      await chrome.storage.local.set({ selectedModel: customModel.modelValue });
      await loadSettings();
      return;
    }

    await chrome.storage.local.set({ selectedModel: model });
    await refreshModelsOnly();
  });

  document.getElementById('byokAutoManageBtn')?.addEventListener('click', () => {
    document.getElementById('settingsPanel')?.classList.add('open');
    document.body.classList.add('settings-open');
    document.querySelector('.tab-btn[data-tab="providers"]')?.click();
  });

  document.getElementById('dismissByokAutoWarning')?.addEventListener('click', async () => {
    const banner = document.getElementById('byokAutoBanner');
    if (banner) {
      banner.classList.add('hidden');
      banner.classList.remove('is-paid');
    }
    await chrome.storage.local.set({ [BYOK_AUTO_WARNING_DISMISSED_KEY]: true });
  });

  // Mode selection
  document.getElementById('modeSelect').addEventListener('change', async (e) => {
    const mode = e.target.value;
    await chrome.storage.local.set({ selectedMode: mode });

    const customPromptContainer = document.getElementById('customPromptContainer');
    if (mode === 'custom') {
      customPromptContainer.classList.remove('hidden');
    } else {
      customPromptContainer.classList.add('hidden');
    }
  });

  // Custom prompt
  document.getElementById('customPromptText')?.addEventListener('change', async (e) => {
    await chrome.storage.local.set({ customPrompt: e.target.value });
  });

  // Mode editor
  document.getElementById('addModeBtn').addEventListener('click', () => {
    editingModeId = null;
    document.getElementById('modeNameInput').value = '';
    document.getElementById('modePromptInput').value = '';
    updateCharCounters(); // Reset counters
    document.getElementById('modeEditor').classList.add('active');
  });

  // Character counter updates
  document.getElementById('modeNameInput').addEventListener('input', updateCharCounters);
  document.getElementById('modePromptInput').addEventListener('input', updateCharCounters);

  document.getElementById('cancelModeBtn').addEventListener('click', () => {
    document.getElementById('modeEditor').classList.remove('active');
    editingModeId = null;
  });

  document.getElementById('saveModeBtn').addEventListener('click', saveMode);

  // Snip button
  document.getElementById('snipBtn').addEventListener('click', startSnip);

  // Copy Text (Local OCR-only snip) button
  document.getElementById('copyTextBtn')?.addEventListener('click', startOcrCopySnip);

  // Decoupled API Keys drawer toggle
  const apiKeysToggleBtn = document.getElementById('apiKeysToggleBtn');
  const apiKeysDrawer = document.getElementById('apiKeysDrawer');
  apiKeysToggleBtn?.addEventListener('click', () => {
    const isOpen = apiKeysToggleBtn.classList.toggle('is-open');
    apiKeysToggleBtn.setAttribute('aria-expanded', String(isOpen));
    apiKeysDrawer?.classList.toggle('hidden', !isOpen);
  });

  // PDF settings link
  document.getElementById('openExtSettings')?.addEventListener('click', (e) => {
    e.preventDefault();
    chrome.tabs.create({ url: `chrome://extensions/?id=${chrome.runtime.id}` });
  });

  // Reset All Keys
  document.getElementById('resetAllKeys')?.addEventListener('click', async (e) => {
    e.preventDefault();
    const confirmed = await confirmDialog({
      title: 'Reset all API keys',
      message: 'This will clear all stored provider keys and the Ollama host.',
      confirmText: 'Reset keys',
      danger: true
    });
    if (confirmed) {
      const stored = await chrome.storage.local.get(['ollamaHost']);
      await chrome.storage.local.remove(PROVIDER_STORAGE_KEYS);
      await revokeOllamaHostPermissions(stored.ollamaHost || null);
      showToast('All API keys have been cleared.');
      await loadSettings(); // Reload to clear the input fields
    }
  });

  // Keyboard shortcuts link
  document.getElementById('openShortcutsLink')?.addEventListener('click', (e) => {
    e.preventDefault();
    chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
  });

  // Contact links
  document.getElementById('websiteLink')?.addEventListener('click', (e) => {
    e.preventDefault();
    chrome.tabs.create({ url: WEBSITE_URL });
  });

  document.getElementById('discordLink')?.addEventListener('click', (e) => {
    e.preventDefault();
    chrome.tabs.create({ url: 'https://discord.gg/hUdshmSxET' });
  });

  document.getElementById('githubLink')?.addEventListener('click', (e) => {
    e.preventDefault();
    chrome.tabs.create({ url: 'https://github.com/Saura-4' });
  });

  document.getElementById('linkedinLink')?.addEventListener('click', (e) => {
    e.preventDefault();
    chrome.tabs.create({ url: 'https://www.linkedin.com/in/saurav-chourasia/' });
  });

  // Groq API keys link (Providers tab)
  document.getElementById('groqKeysLink')?.addEventListener('click', (e) => {
    e.preventDefault();
    chrome.tabs.create({ url: 'https://console.groq.com/keys' });
  });

  // Keyboard shortcuts link (General tab - different element from Providers tab)
  document.getElementById('openShortcutsLinkGeneral')?.addEventListener('click', (e) => {
    e.preventDefault();
    chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
  });

  // Setup Guide link
  document.getElementById('open-welcome')?.addEventListener('click', (e) => {
    e.preventDefault();
    chrome.tabs.create({ url: chrome.runtime.getURL('src/setupguide/setupguide.html') });
  });

  // Provider dashboard links
  document.querySelectorAll('.provider-dashboard-link').forEach(link => {
    link.addEventListener('click', (e) => {
      e.preventDefault();
      const url = e.target.dataset.url || e.target.parentElement.dataset.url;
      if (url) {
        chrome.tabs.create({ url });
      }
    });
  });

  // Managed Key ($5) button (Main popup) & API Keys callout link
  document.getElementById('managedKeyBtn')?.addEventListener('click', (e) => {
    e.preventDefault();
    chrome.tabs.create({ url: MANAGED_KEYS_PRICING_URL });
  });

  document.getElementById('managedKeyCalloutLink')?.addEventListener('click', (e) => {
    e.preventDefault();
    chrome.tabs.create({ url: MANAGED_KEYS_PRICING_URL });
  });

  // Support Button (Footer)
  document.getElementById('supportBtn')?.addEventListener('click', (e) => {
    e.preventDefault();
    openSettingsPanel('general');
    // Scroll to support section
    setTimeout(() => {
      const supportSection = document.getElementById('supportSection') || document.querySelector('.settings-section:last-child');
      if (supportSection) supportSection.scrollIntoView({ behavior: 'smooth' });
    }, 100);
  });

  // Copy UPI ID functionality
  const copyUpiBtn = document.getElementById('copyUpiBtn');
  const upiIdDisplay = document.getElementById('upiIdDisplay');

  if (copyUpiBtn && upiIdDisplay) {
    copyUpiBtn.addEventListener('click', () => {
      const upiId = upiIdDisplay.textContent;
      // Don't copy placeholder if user hasn't set it (though buttons are generic now)
      if (upiId.includes('INSERT')) {
        showToast('Please configure your UPI ID first.', 'error');
        return;
      }

      navigator.clipboard.writeText(upiId).then(() => {
        const originalIcon = copyUpiBtn.innerHTML;
        copyUpiBtn.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="20 6 9 17 4 12"></polyline></svg>`;
        copyUpiBtn.style.color = '#4caf50';
        setTimeout(() => {
          copyUpiBtn.innerHTML = originalIcon;
          copyUpiBtn.style.color = '';
        }, 2000);
      }).catch(err => {
        console.error('Failed to copy text: ', err);
      });
    });
  }

  // Max compare windows setting
  const maxCompareSelect = document.getElementById('maxCompareWindows');
  if (maxCompareSelect) {
    chrome.storage.local.get(['maxCompareWindows'], (res) => {
      if (res.maxCompareWindows) maxCompareSelect.value = res.maxCompareWindows;
    });
    maxCompareSelect.addEventListener('change', () => {
      chrome.storage.local.set({ maxCompareWindows: parseInt(maxCompareSelect.value) });
    });
  }

  // Window opacity setting
  const windowOpacityInput = document.getElementById('windowOpacityInput');
  const windowOpacityValue = document.getElementById('windowOpacityValue');
  if (windowOpacityInput && windowOpacityValue) {
    const clampOpacity = (raw) => {
      const num = Number(raw);
      return Math.max(50, Math.min(100, Number.isFinite(num) ? Math.round(num) : 100));
    };

    chrome.storage.local.get(['windowOpacity'], (res) => {
      const val = res.windowOpacity !== undefined ? clampOpacity(res.windowOpacity) : 100;
      windowOpacityInput.value = val;
      windowOpacityValue.textContent = `${val}%`;
    });

    windowOpacityInput.addEventListener('input', () => {
      const parsed = parseInt(windowOpacityInput.value, 10);
      const val = Number.isFinite(parsed) ? clampOpacity(parsed) : 100;
      windowOpacityValue.textContent = `${val}%`;
      chrome.storage.local.set({ windowOpacity: val });
    });
  }

  // Hide context menu toggle
  const hideContextMenuToggle = document.getElementById('hideContextMenu');
  if (hideContextMenuToggle) {
    hideContextMenuToggle.addEventListener('change', async () => {
      const hide = hideContextMenuToggle.checked;
      await chrome.storage.local.set({ hideContextMenu: hide });
      // Notify background to update context menu
      chrome.runtime.sendMessage({ action: 'UPDATE_CONTEXT_MENU', hide });
    });
  }

  // Guest mode BYOK nudge opens the Providers tab in Settings
  const openProvidersTab = (e) => {
    e.preventDefault();
    openSettingsPanel('providers');
  };
  document.getElementById('getOwnKeyLink')?.addEventListener('click', openProvidersTab);
  document.getElementById('guestBanner')?.addEventListener('click', (e) => {
    if (e.target?.closest('#getOwnKeyLink')) return;
    openProvidersTab(e);
  });
  document.getElementById('guestBanner')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      openProvidersTab(e);
    }
  });
  document.getElementById('getDemoKeyLink')?.addEventListener('click', (e) => {
    e.preventDefault();
    chrome.tabs.create({ url: 'https://console.groq.com/keys' });
  });

  // Report an issue modal
  document.getElementById('reportIssueBtn')?.addEventListener('click', async () => {
    const sent = await openIssueReportModal({
      onFetchPreview: async ({ category, userNote, contact }) => {
        const res = await chrome.runtime.sendMessage({
          action: 'GET_REPORT_PREVIEW',
          report: {
            type: 'issue',
            category,
            userNote,
            contact,
            source: 'popup-issue'
          }
        });
        return res?.success ? res.preview : null;
      },
      onSubmit: async ({ category, userNote, contact }) => {
        return chrome.runtime.sendMessage({
          action: 'REPORT_ERROR',
          report: {
            type: 'issue',
            category,
            userNote,
            contact,
            source: 'popup-issue'
          }
        });
      }
    });

    if (sent) {
      showToast('Report sent — thank you!');
    }
  });
}

// --- MODE MANAGEMENT ---
async function editMode(modeId) {
  const result = await chrome.storage.local.get(['customModes']);
  const modes = result.customModes || DEFAULT_MODES;
  const mode = modes.find(m => m.id === modeId);

  if (mode) {
    editingModeId = modeId;
    document.getElementById('modeNameInput').value = mode.name;
    document.getElementById('modePromptInput').value = mode.prompt;
    updateCharCounters(); // Update counters for existing values
    document.getElementById('modeEditor').classList.add('active');
  }
}

// Character counter helper
function updateCharCounters() {
  const nameInput = document.getElementById('modeNameInput');
  const promptInput = document.getElementById('modePromptInput');
  const nameCounter = document.getElementById('nameCounter');
  const promptCounter = document.getElementById('promptCounter');

  if (nameInput && nameCounter) {
    const len = nameInput.value.length;
    const max = 50;
    nameCounter.textContent = `${len}/${max}`;
    nameCounter.className = 'char-counter' + (len >= max ? ' limit' : len > max * 0.8 ? ' warning' : '');
  }

  if (promptInput && promptCounter) {
    const len = promptInput.value.length;
    const max = 2000;
    promptCounter.textContent = `${len}/${max}`;
    promptCounter.className = 'char-counter' + (len >= max ? ' limit' : len > max * 0.8 ? ' warning' : '');
  }
}

async function saveMode() {
  const name = document.getElementById('modeNameInput').value.trim();
  const prompt = document.getElementById('modePromptInput').value.trim();
  const validationError = validateModeInput(name, prompt);

  if (validationError) {
    showToast(validationError, 'error');
    return;
  }

  const result = await chrome.storage.local.get(['customModes']);
  let modes = result.customModes || DEFAULT_MODES;

  if (editingModeId) {
    modes = modes.map(m => m.id === editingModeId ? { ...m, name, prompt } : m);
  } else {
    const id = 'custom_' + Date.now();
    modes.push({ id, name, prompt, isDefault: false });
  }

  await chrome.storage.local.set({ customModes: modes });
  document.getElementById('modeEditor').classList.remove('active');
  editingModeId = null;
  await loadSettings();
}

async function deleteMode(modeId) {
  const confirmed = await confirmDialog({
    title: 'Delete mode',
    message: 'Delete this mode? This cannot be undone.',
    confirmText: 'Delete',
    danger: true
  });
  if (!confirmed) return;

  const result = await chrome.storage.local.get(['customModes']);
  let modes = result.customModes || DEFAULT_MODES;
  modes = modes.filter(m => m.id !== modeId);

  await chrome.storage.local.set({ customModes: modes });
  await loadSettings();
}

// --- SNIP FUNCTIONALITY ---
async function launchSnipOnActiveTab({ model = null, mode = null }) {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tabs.length === 0) return;

  const tab = tabs[0];
  if (isRestrictedPage(tab.url)) {
    showToast('Cannot run on this restricted page.', 'error');
    return;
  }

  try {
    await chrome.tabs.sendMessage(tab.id, { action: "START_SNIP", model, mode });
    window.close();
  } catch (err) {
    try {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: CONTENT_SCRIPT_FILES
      });
      await chrome.tabs.sendMessage(tab.id, { action: "START_SNIP", model, mode });
      window.close();
    } catch (injectErr) {
      showToast('Could not start snip. Please refresh the page!', 'error');
    }
  }
}

async function startOcrCopySnip() {
  await launchSnipOnActiveTab({ model: null, mode: 'ocr-copy' });
}

async function startSnip() {
  const result = await chrome.storage.local.get(['enabledProviders', 'selectedModel', 'selectedMode', ...PROVIDER_STORAGE_KEYS]);
  const modelSelect = document.getElementById('modelSelect');
  const modeSelect = document.getElementById('modeSelect');
  let model = modelSelect?.value || result.selectedModel || DEFAULT_MODEL;
  const mode = modeSelect?.value || result.selectedMode || DEFAULT_MODE;

  const customModel = await promptForCustomModel(model);
  if (customModel.cancelled) {
    return;
  }
  if (customModel.error) {
    showToast(customModel.error, 'error');
    return;
  }
  if (customModel.provider) {
    try {
      await validateCustomModelBeforeSave(customModel);
    } catch (error) {
      showToast(`Unable to validate this model before saving. ${error.message}`, 'error');
      return;
    }
    model = customModel.modelValue;
    await saveCustomModel(customModel.provider, customModel.modelValue, customModel.displayName);
  }

  if (model && model !== result.selectedModel) {
    await chrome.storage.local.set({ selectedModel: model });
  }

  if (!isGuestModeActive) {
    const missingConfigMessage = getMissingConfigMessage(model, result);
    if (missingConfigMessage) {
      showToast(missingConfigMessage, 'error');
      return;
    }
  }

  await launchSnipOnActiveTab({ model, mode });
}

// --- DYNAMIC PANEL RESIZE ---
function setupDynamicResize() {
  const textarea = document.getElementById('modePromptInput');
  const settingsPanel = document.getElementById('settingsPanel');

  if (!textarea || !settingsPanel) return;

  // Use ResizeObserver to watch textarea size changes
  const resizeObserver = new ResizeObserver(entries => {
    for (const entry of entries) {
      // Calculate new panel size based on content
      const panelContent = settingsPanel.scrollHeight;
      const panelWidth = settingsPanel.scrollWidth;

      // Enforce minimum dimensions
      const newHeight = Math.max(MIN_PANEL_HEIGHT, panelContent + 40);
      const newWidth = Math.max(MIN_PANEL_WIDTH, panelWidth);

      // Apply new dimensions
      settingsPanel.style.height = newHeight + 'px';
      settingsPanel.style.width = newWidth + 'px';

      // Also update body dimensions when settings panel is open
      if (document.body.classList.contains('settings-open')) {
        document.body.style.height = newHeight + 'px';
        document.body.style.width = newWidth + 'px';
      }
    }
  });

  resizeObserver.observe(textarea);

  // Also handle input changes that might affect textarea height
  textarea.addEventListener('input', () => {
    // Auto-grow textarea based on content
    textarea.style.height = 'auto';
    textarea.style.height = Math.max(100, textarea.scrollHeight) + 'px';
  });
}
