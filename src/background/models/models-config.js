// src/background/models-config.js
// Centralized model definitions and provider configuration

import { isGuestConfigured } from '../guest-config.js';
import { getAllProviderStorageMap } from '../core/key-cleanup.js';
import { setDynamicSnipaskModels } from '../ai/token-budget.js';
import {
    OPENAI_COMPATIBLE_PROVIDERS,
    OPENAI_COMPATIBLE_PROVIDER_IDS,
    buildModelOptions,
    getProviderStorageKeys
} from './provider-registry.js';

export const SNIPASK_MODELS_CACHE_KEY = 'snipaskModelsCache';
export const SNIPASK_MODELS_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
export const SNIPASK_DEFAULT_CONTEXT_WINDOW = 128000;

export function validateSnipaskCatalogModels(rawModels) {
    if (!Array.isArray(rawModels)) return [];

    const validated = [];
    const seen = new Set();
    for (const entry of rawModels) {
        if (!entry || typeof entry !== 'object') continue;
        const rawId = typeof entry.id === 'string' ? entry.id.trim() : '';
        const name = typeof entry.name === 'string' ? entry.name.trim() : '';
        if (!rawId || !name) continue;

        const id = rawId.replace(/^snipask:/i, '').trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);

        const parsedContext = Number(entry.contextWindow);
        validated.push({
            id,
            name,
            supportsVision: entry.supportsVision !== false,
            contextWindow: Number.isFinite(parsedContext) && parsedContext > 0
                ? Math.floor(parsedContext)
                : SNIPASK_DEFAULT_CONTEXT_WINDOW
        });
    }

    return validated;
}

export function areSnipaskModelListsEqual(listA, listB) {
    const a = validateSnipaskCatalogModels(listA);
    const b = validateSnipaskCatalogModels(listB);
    if (a.length !== b.length) return false;
    return a.every((item, idx) => (
        item.id === b[idx].id &&
        item.name === b[idx].name &&
        item.supportsVision === b[idx].supportsVision &&
        item.contextWindow === b[idx].contextWindow
    ));
}

export function toSnipaskModelOptions(snipaskCacheOrModels, fallbackModels = []) {
    const rawList = Array.isArray(snipaskCacheOrModels)
        ? snipaskCacheOrModels
        : snipaskCacheOrModels?.models;
    const validated = validateSnipaskCatalogModels(rawList);
    if (validated.length === 0) {
        return Array.isArray(fallbackModels) ? [...fallbackModels] : [];
    }

    return validated.map((entry) => ({
        value: `snipask:${entry.id}`,
        name: entry.name,
        supportsVision: entry.supportsVision !== false,
        chat: true,
        contextWindow: entry.contextWindow
    }));
}

export async function getSnipaskModelsCache(chromeApi = globalThis.chrome) {
    try {
        if (!chromeApi?.storage?.local?.get) return null;
        const result = await chromeApi.storage.local.get([SNIPASK_MODELS_CACHE_KEY]);
        return result?.[SNIPASK_MODELS_CACHE_KEY] || null;
    } catch {
        return null;
    }
}

function broadcastAvailableModelsChanged(chromeApi = globalThis.chrome) {
    const payload = { action: 'AVAILABLE_MODELS_CHANGED' };
    try {
        if (chromeApi?.runtime?.sendMessage) {
            Promise.resolve(chromeApi.runtime.sendMessage(payload)).catch(() => {});
        }
    } catch {
        // Ignore missing runtime listeners.
    }

    try {
        if (chromeApi?.tabs?.query && chromeApi?.tabs?.sendMessage) {
            chromeApi.tabs.query({}, (tabs) => {
                if (!Array.isArray(tabs)) return;
                for (const tab of tabs) {
                    if (!tab?.id) continue;
                    try {
                        Promise.resolve(chromeApi.tabs.sendMessage(tab.id, payload)).catch(() => {});
                    } catch {
                        // Ignore tabs without content scripts.
                    }
                }
            });
        }
    } catch {
        // Ignore environments without tabs API (e.g. website preview mock).
    }
}

export async function refreshSnipaskModelsCache({
    force = false,
    fetchFn = globalThis.fetch,
    chromeApi = globalThis.chrome,
    now = Date.now()
} = {}) {
    try {
        const endpoint = OPENAI_COMPATIBLE_PROVIDERS.snipask?.modelsEndpoint;
        if (!endpoint || typeof fetchFn !== 'function') {
            return { updated: false, changed: false, models: [] };
        }

        const existingCache = await getSnipaskModelsCache(chromeApi);
        const prevModels = validateSnipaskCatalogModels(existingCache?.models);
        if (
            !force &&
            prevModels.length > 0 &&
            Number.isFinite(existingCache?.fetchedAt) &&
            (now - existingCache.fetchedAt) < SNIPASK_MODELS_CACHE_TTL_MS
        ) {
            setDynamicSnipaskModels(prevModels);
            return { updated: false, changed: false, fromCache: true, models: prevModels };
        }

        const headers = {};
        if (chromeApi?.runtime?.id) {
            headers['X-Extension-Id'] = chromeApi.runtime.id;
        }

        const response = await fetchFn(endpoint, { method: 'GET', headers });
        if (!response || !response.ok) {
            return { updated: false, changed: false, models: prevModels };
        }

        const data = await response.json();
        const nextModels = validateSnipaskCatalogModels(data?.models);
        if (nextModels.length === 0) {
            return { updated: false, changed: false, models: prevModels };
        }

        const baselineModels = prevModels.length > 0
            ? prevModels
            : validateSnipaskCatalogModels(
                (OPENAI_COMPATIBLE_PROVIDERS.snipask?.models || []).map((m) => ({
                    id: m.id,
                    name: m.name,
                    supportsVision: m.vision !== false,
                    contextWindow: m.contextWindow || 1000000
                }))
            );
        const changed = !areSnipaskModelListsEqual(baselineModels, nextModels);

        if (chromeApi?.storage?.local?.set) {
            await chromeApi.storage.local.set({
                [SNIPASK_MODELS_CACHE_KEY]: {
                    models: nextModels,
                    fetchedAt: now
                }
            });
        }

        setDynamicSnipaskModels(nextModels);
        if (changed) {
            broadcastAvailableModelsChanged(chromeApi);
        }

        return { updated: true, changed, models: nextModels };
    } catch {
        return { updated: false, changed: false, models: [] };
    }
}

/** Model lists for every registry provider, keyed by provider id. */
function buildRegistryModelLists(chatOnly) {
    return Object.fromEntries(
        Object.values(OPENAI_COMPATIBLE_PROVIDERS).map(config => [config.id, buildModelOptions(config, chatOnly)])
    );
}

/** Same flag for every registry provider (used to seed provider config objects). */
function registryProviderFlags(value) {
    return Object.fromEntries(OPENAI_COMPATIBLE_PROVIDER_IDS.map(id => [id, value]));
}

export const BYOK_AUTO_MODEL = 'byok:auto';

/**
 * All available models organized by provider
 */
export const ALL_MODELS = {
    groq: [
        { value: 'groq:auto', name: 'Auto', supportsVision: true },
        { value: 'openai/gpt-oss-20b', name: 'GPT OSS 20B', supportsVision: false },
        { value: 'openai/gpt-oss-120b', name: 'GPT OSS 120B', supportsVision: false },
        { value: 'qwen/qwen3.8-27b', name: 'Qwen 3.8 27B', supportsVision: true },
        { value: 'meta-models/muse-spark-open', name: 'Muse Spark Open', byokOnly: true, supportsVision: true },
        { value: 'minimaxai/minimax-m2.7', name: 'MiniMax M2.7', byokOnly: true, supportsVision: false },
        { value: 'llama-3.3-70b-versatile', name: 'Llama 3.3 70B', byokOnly: true, supportsVision: false },
        { value: 'llama-3.1-8b-instant', name: 'Llama 3.1 8B', byokOnly: true, supportsVision: false },
        { value: 'groq:custom', name: 'Custom Model', supportsVision: false }
    ],
    google: [
        { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', supportsVision: true },
        { value: 'gemini-4-neon', name: 'Gemini 4 Neon', supportsVision: true },
        { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon', supportsVision: true },
        { value: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash', supportsVision: true },
        { value: 'gemini-3.5-flash-lite', name: 'Gemini 3.5 Flash Lite', supportsVision: true },
        { value: 'gemini-3.1-pro-preview', name: 'Gemini 3.1 Pro', supportsVision: true },
        { value: 'gemini-3.1-flash-lite-preview', name: 'Gemini 3.1 Flash Lite', supportsVision: true },
        { value: 'gemma-3-27b-it', name: 'Gemma 3 27B', supportsVision: true },
        { value: 'google:custom', name: 'Custom Model', supportsVision: false }
    ],
    openai: [
        { value: 'openai:gpt-6.2-astra', name: 'GPT-6.2 Astra', supportsVision: true },
        { value: 'openai:gpt-6.2-sol', name: 'GPT-6.2 Sol', supportsVision: true },
        { value: 'openai:gpt-6.1-terra', name: 'GPT-6.1 Terra', supportsVision: true },
        { value: 'openai:gpt-6-luna', name: 'GPT-6 Luna', supportsVision: true },
        { value: 'openai:gpt-5.4', name: 'GPT-5.4', supportsVision: true },
        { value: 'openai:gpt-5.4-mini', name: 'GPT-5.4 Mini', supportsVision: true },
        { value: 'openai:gpt-5.2', name: 'GPT-5.2', supportsVision: true },
        { value: 'openai:custom', name: 'Custom Model', supportsVision: false }
    ],
    openrouter: [
        { value: 'openrouter:openrouter/free', name: 'Free Router (Auto)', supportsVision: true },
        { value: 'openrouter:google/gemma-4-31b-it:free', name: 'Gemma 4 31B (Free)', supportsVision: true },
        { value: 'openrouter:google/gemma-4-26b-a4b-it:free', name: 'Gemma 4 26B (Free)', supportsVision: true },
        { value: 'openrouter:nvidia/nemotron-3.5-super-vl:free', name: 'Nemotron 3.5 Super VL (Free)', supportsVision: true },
        { value: 'openrouter:nvidia/nemotron-3.5-lightning:free', name: 'Nemotron 3.5 Lightning (Free)', supportsVision: false },
        { value: 'openrouter:nvidia/nemotron-3-ultra-550b-a55b:free', name: 'Nemotron 3 Ultra 550B (Free)', supportsVision: false },
        { value: 'openrouter:openai/gpt-oss-120b:free', name: 'GPT OSS 120B (Free)', supportsVision: false },
        { value: 'openrouter:openai/gpt-oss-20b:free', name: 'GPT OSS 20B (Free)', supportsVision: false },
        { value: 'openrouter:deepseek/deepseek-r1-0528:free', name: 'DeepSeek R1 (Free)', supportsVision: false },
        { value: 'openrouter:custom', name: 'Custom Model', supportsVision: false }
    ],
    ollama: [
        { value: 'ollama:gemma4', name: 'Gemma 4', supportsVision: true },
        { value: 'ollama:qwen3.5', name: 'Qwen 3.5', supportsVision: true },
        { value: 'ollama:llama4', name: 'Llama 4', supportsVision: true },
        { value: 'ollama:qwen3-vl', name: 'Qwen 3 VL', supportsVision: true },
        { value: 'ollama:qwen3-coder', name: 'Qwen 3 Coder', supportsVision: false },
        { value: 'ollama:deepseek-r1', name: 'DeepSeek R1', supportsVision: false },
        { value: 'ollama:gemma3:4b', name: 'Gemma 3 4B', supportsVision: false },
        { value: 'ollama:llava', name: 'LLaVA', supportsVision: true },
        { value: 'ollama:custom', name: 'Custom Model', supportsVision: false }
    ],
    ...buildRegistryModelLists(false)
};

/**
 * Compact model list for chat window dropdown (less detail)
 */
export const CHAT_WINDOW_MODELS = {
    groq: [
        { value: 'groq:auto', name: 'Auto', supportsVision: true },
        { value: 'openai/gpt-oss-20b', name: 'GPT OSS 20B', supportsVision: false },
        { value: 'openai/gpt-oss-120b', name: 'GPT OSS 120B', supportsVision: false },
        { value: 'qwen/qwen3.8-27b', name: 'Qwen 3.8 27B', supportsVision: true },
        { value: 'meta-models/muse-spark-open', name: 'Muse Spark Open', byokOnly: true, supportsVision: true },
        { value: 'minimaxai/minimax-m2.7', name: 'MiniMax M2.7', byokOnly: true, supportsVision: false },
        { value: 'llama-3.3-70b-versatile', name: 'Llama 3.3 70B', byokOnly: true, supportsVision: false },
        { value: 'llama-3.1-8b-instant', name: 'Llama 3.1 8B', byokOnly: true, supportsVision: false }
    ],
    google: [
        { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', supportsVision: true },
        { value: 'gemini-4-neon', name: 'Gemini 4 Neon', supportsVision: true },
        { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon', supportsVision: true },
        { value: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash', supportsVision: true },
        { value: 'gemini-3.5-flash-lite', name: 'Gemini 3.5 Flash Lite', supportsVision: true },
        { value: 'gemini-3.1-pro-preview', name: 'Gemini 3.1 Pro', supportsVision: true },
        { value: 'gemini-3.1-flash-lite-preview', name: 'Gemini 3.1 Flash Lite', supportsVision: true },
        { value: 'gemma-3-27b-it', name: 'Gemma 3 27B', supportsVision: true }
    ],
    openai: [
        { value: 'openai:gpt-6.2-astra', name: 'GPT-6.2 Astra', supportsVision: true },
        { value: 'openai:gpt-6.2-sol', name: 'GPT-6.2 Sol', supportsVision: true },
        { value: 'openai:gpt-6.1-terra', name: 'GPT-6.1 Terra', supportsVision: true },
        { value: 'openai:gpt-6-luna', name: 'GPT-6 Luna', supportsVision: true },
        { value: 'openai:gpt-5.4', name: 'GPT-5.4', supportsVision: true },
        { value: 'openai:gpt-5.4-mini', name: 'GPT-5.4 Mini', supportsVision: true },
        { value: 'openai:gpt-5.2', name: 'GPT-5.2', supportsVision: true }
    ],
    openrouter: [
        { value: 'openrouter:openrouter/free', name: 'Free Router', supportsVision: true },
        { value: 'openrouter:google/gemma-4-31b-it:free', name: 'Gemma 4 31B', supportsVision: true },
        { value: 'openrouter:google/gemma-4-26b-a4b-it:free', name: 'Gemma 4 26B', supportsVision: true },
        { value: 'openrouter:nvidia/nemotron-3.5-super-vl:free', name: 'Nemotron 3.5 Super VL', supportsVision: true },
        { value: 'openrouter:nvidia/nemotron-3.5-lightning:free', name: 'Nemotron 3.5 Lightning', supportsVision: false },
        { value: 'openrouter:nvidia/nemotron-3-ultra-550b-a55b:free', name: 'Nemotron 3 Ultra', supportsVision: false },
        { value: 'openrouter:openai/gpt-oss-120b:free', name: 'GPT OSS 120B', supportsVision: false },
        { value: 'openrouter:openai/gpt-oss-20b:free', name: 'GPT OSS 20B', supportsVision: false },
        { value: 'openrouter:deepseek/deepseek-r1-0528:free', name: 'DeepSeek R1', supportsVision: false }
    ],
    ollama: [
        { value: 'ollama:gemma4', name: 'Ollama Gemma 4', supportsVision: true },
        { value: 'ollama:qwen3.5', name: 'Ollama Qwen 3.5', supportsVision: true },
        { value: 'ollama:llama4', name: 'Ollama Llama 4', supportsVision: true },
        { value: 'ollama:qwen3-vl', name: 'Ollama Qwen 3 VL', supportsVision: true },
        { value: 'ollama:qwen3-coder', name: 'Ollama Qwen 3 Coder', supportsVision: false },
        { value: 'ollama:deepseek-r1', name: 'Ollama DeepSeek R1', supportsVision: false },
        { value: 'ollama:gemma3:4b', name: 'Ollama Gemma 3', supportsVision: false }
    ],
    ...buildRegistryModelLists(true)
};

/**
 * Provider display labels
 */
export const PROVIDER_LABELS = {
    groq: 'Groq',
    google: 'Gemini',
    openai: 'OpenAI',
    openrouter: 'OpenRouter',
    ollama: 'Ollama (Local)',
    ...Object.fromEntries(Object.values(OPENAI_COMPATIBLE_PROVIDERS).map(config => [config.id, config.label]))
};

/**
 * Default provider configuration
 */
export const DEFAULT_PROVIDERS = {
    groq: true,
    google: false,
    openai: false,
    openrouter: false,
    ollama: false,
    ...registryProviderFlags(false)
};

/**
 * Guest mode provider configuration (only Groq allowed)
 */
export const GUEST_MODE_PROVIDERS = {
    groq: true,
    google: false,
    openai: false,
    openrouter: false,
    ollama: false,
    ...registryProviderFlags(false)
};

/**
 * Generate default enabled models (all enabled by default)
 */
export function getDefaultEnabledModels() {
    const enabled = {};
    for (const [provider, models] of Object.entries(ALL_MODELS)) {
        models.forEach(model => {
            enabled[model.value] = true;
        });
    }
    return enabled;
}

// --- CUSTOM SAVED MODELS ---

/**
 * Get saved custom models from storage
 * @returns {Promise<Object>} Object with arrays of custom models per provider
 */
function emptyCustomModelBuckets() {
    return {
        groq: [], google: [], openai: [], ollama: [], openrouter: [],
        ...Object.fromEntries(OPENAI_COMPATIBLE_PROVIDER_IDS.map(id => [id, []]))
    };
}

export async function getCustomSavedModels() {
    try {
        const result = await chrome.storage.local.get(['customSavedModels']);
        const customSavedModels = result.customSavedModels || emptyCustomModelBuckets();
        let changed = false;

        for (const models of Object.values(customSavedModels)) {
            if (!Array.isArray(models)) {
                continue;
            }

            for (const model of models) {
                if (typeof model.name === 'string' && /^Custom\s+/i.test(model.name)) {
                    model.name = model.name.replace(/^Custom\s+/i, '');
                    changed = true;
                }
            }
        }

        if (changed) {
            await chrome.storage.local.set({ customSavedModels });
        }

        return customSavedModels;
    } catch (e) {
        console.error('Failed to get custom saved models:', e);
        return emptyCustomModelBuckets();
    }
}

/**
 * Save a custom model for a provider
 * @param {string} provider - 'groq', 'google', 'ollama', or 'openrouter'
 * @param {string} modelValue - Full model value (e.g., 'ollama:deepseek-r1:14b')
 * @param {string} modelName - Display name for the model
 * @returns {Promise<boolean>} Success status
 */
export async function saveCustomModel(provider, modelValue, modelName, options = {}) {
    try {
        const customModels = await getCustomSavedModels();

        // Ensure provider array exists
        if (!customModels[provider]) {
            customModels[provider] = [];
        }

        // Check if already exists
        if (customModels[provider].some(m => m.value === modelValue)) {
            return true; // Already saved
        }

        // Add new custom model (default supportsVision: false unless explicitly known)
        customModels[provider].push({
            value: modelValue,
            name: modelName,
            enabled: true,
            isCustom: true,
            supportsVision: options?.supportsVision === true
        });

        await chrome.storage.local.set({ customSavedModels: customModels });
        return true;
    } catch (e) {
        console.error('Failed to save custom model:', e);
        return false;
    }
}

/**
 * Look up explicit supportsVision metadata for built-in or custom saved models.
 * Unknown/unlisted custom models default to false.
 */
export function isModelVisionSupported(modelValue, customSavedModels = null, snipaskModelsCache = null) {
    if (!modelValue || typeof modelValue !== 'string') return false;
    if (modelValue.startsWith('snipask:')) {
        const cachedModels = validateSnipaskCatalogModels(snipaskModelsCache?.models || snipaskModelsCache);
        const bareId = modelValue.slice('snipask:'.length).toLowerCase();
        const cachedMatch = cachedModels.find((m) => m.id.toLowerCase() === bareId);
        if (cachedMatch) return cachedMatch.supportsVision !== false;
    }
    for (const models of Object.values(ALL_MODELS)) {
        const match = models.find((m) => m.value === modelValue);
        if (match) return match.supportsVision === true;
    }
    if (customSavedModels && typeof customSavedModels === 'object') {
        for (const models of Object.values(customSavedModels)) {
            if (!Array.isArray(models)) continue;
            const match = models.find((m) => m.value === modelValue);
            if (match) return match.supportsVision === true;
        }
    }
    if (modelValue.startsWith('snipask:')) return true;
    return false;
}

/**
 * Remove a custom model
 * @param {string} provider - 'groq', 'google', 'ollama', or 'openrouter'
 * @param {string} modelValue - Full model value to remove
 * @returns {Promise<boolean>} Success status
 */
export async function removeCustomModel(provider, modelValue) {
    try {
        const customModels = await getCustomSavedModels();

        if (!customModels[provider]) {
            return true;
        }

        customModels[provider] = customModels[provider].filter(m => m.value !== modelValue);
        await chrome.storage.local.set({ customSavedModels: customModels });
        return true;
    } catch (e) {
        console.error('Failed to remove custom model:', e);
        return false;
    }
}

/**
 * Toggle a custom model's enabled state
 * @param {string} provider - 'groq', 'google', 'ollama', or 'openrouter'
 * @param {string} modelValue - Full model value
 * @param {boolean} enabled - New enabled state
 * @returns {Promise<boolean>} Success status
 */
export async function toggleCustomModel(provider, modelValue, enabled) {
    try {
        const customModels = await getCustomSavedModels();

        if (!customModels[provider]) {
            return false;
        }

        const model = customModels[provider].find(m => m.value === modelValue);
        if (model) {
            model.enabled = enabled;
            await chrome.storage.local.set({ customSavedModels: customModels });
        }
        return true;
    } catch (e) {
        console.error('Failed to toggle custom model:', e);
        return false;
    }
}

/**
 * Get merged models (static + custom saved) for a model source
 * @param {Object} modelSource - ALL_MODELS or CHAT_WINDOW_MODELS
 * @param {Object} customSavedModels - Saved custom models object
 * @returns {Object} Merged model lists by provider
 */
export function getMergedModelsWithCustom(modelSource, customSavedModels = {}, snipaskModelsCache = null) {
    const merged = {};
    const safeCustom = customSavedModels && typeof customSavedModels === 'object' ? customSavedModels : {};

    for (const [provider, models] of Object.entries(modelSource)) {
        // Use dynamically cached Snip & Ask catalog when valid/non-empty; otherwise fall back to static defaults
        merged[provider] = provider === 'snipask' && snipaskModelsCache
            ? toSnipaskModelOptions(snipaskModelsCache, models)
            : [...models];

        // Add enabled custom models for this provider (before the "Custom Model" option)
        if (safeCustom[provider]) {
            const enabledCustom = safeCustom[provider].filter(m => m.enabled !== false);
            // Insert custom models before the last item (which is "⚙️ Custom Model")
            if (merged[provider].length > 0 && merged[provider][merged[provider].length - 1].value.endsWith(':custom')) {
                merged[provider].splice(merged[provider].length - 1, 0, ...enabledCustom);
            } else {
                merged[provider].push(...enabledCustom);
            }
        }
    }

    return merged;
}

/**
 * Resolve which BYOK providers are both enabled AND have a non-empty credential in storage.
 * @param {Object} enabledProviders - User's provider toggle settings
 * @param {Object} credentialStorage - Storage values containing provider keys / hosts
 * @returns {Object} Provider map where true means toggle enabled AND non-empty credential
 */
export function getActiveByokProviders(enabledProviders = {}, credentialStorage = {}) {
    const storageMap = getAllProviderStorageMap();
    const activeProviders = {};
    for (const [provider, storageKey] of Object.entries(storageMap)) {
        const rawCredential = credentialStorage?.[storageKey];
        const hasCredential = typeof rawCredential === 'string' && rawCredential.trim().length > 0;
        activeProviders[provider] = Boolean(enabledProviders?.[provider] && hasCredential);
    }
    return activeProviders;
}

/**
 * Get filtered models based on enabled providers and enabled models
 * @param {Object} enabledProviders - Which providers are enabled
 * @param {Object} enabledModels - Which models are enabled
 * @param {Object} hiddenModels - Hidden model map
 * @param {boolean} isGuestMode - Whether in guest mode
 * @param {Object} modelSource - Which model list to use (ALL_MODELS or CHAT_WINDOW_MODELS)
 * @param {Object|null} credentialStorage - Optional storage map to require non-empty API key per provider
 * @returns {Array} Filtered list of models
 */
export function getFilteredModels(enabledProviders, enabledModels, hiddenModels = {}, isGuestMode = false, modelSource = ALL_MODELS, credentialStorage = null) {
    // In guest mode, force only Groq provider. In BYOK mode, require both enabled toggle and configured key when storage is given.
    const providersToUse = isGuestMode
        ? GUEST_MODE_PROVIDERS
        : (credentialStorage ? getActiveByokProviders(enabledProviders, credentialStorage) : enabledProviders);

    const filteredModels = [];

    for (const [provider, models] of Object.entries(modelSource)) {
        if (providersToUse[provider]) {
            models.forEach(model => {
                if (!isGuestMode && model.value === 'groq:auto') {
                    return;
                }
                if (isGuestMode && model.byokOnly) {
                    return;
                }
                if (isGuestMode && model.value.endsWith(':custom')) {
                    return;
                }
                if (isGuestMode && model.isCustom) {
                    return;
                }
                if (hiddenModels[model.value] === true) {
                    return;
                }
                // In guest mode, show ALL Guest Groq models; otherwise respect user settings
                if (isGuestMode || enabledModels[model.value] !== false) {
                    filteredModels.push({ ...model, provider });
                }
            });
        }
    }

    return filteredModels;
}

/**
 * Get the first available model from filtered list
 * @param {Array} filteredModels - List of available models
 * @param {string} preferredModel - Model to prefer if available
 * @returns {string|null} Model value or null
 */
export function getFirstAvailableModel(filteredModels, preferredModel = null) {
    if (preferredModel && filteredModels.some(m => m.value === preferredModel)) {
        return preferredModel;
    }
    return filteredModels.length > 0 ? filteredModels[0].value : null;
}

// --- GUEST MODE SERVICE FUNCTIONS ---

/**
 * Check if the extension is in Guest Mode (no user API keys configured)
 * Returns true only if ALL API key fields are empty or contain only whitespace
 * @returns {Promise<{isGuestMode: boolean, isConfigured: boolean}>}
 */
export async function checkGuestModeStatus(existingStorage = null) {
    try {
        const storage = existingStorage || await chrome.storage.local.get([
            'enabledProviders',
            ...Object.values(getAllProviderStorageMap())
        ]);

        const enabledProviders = {
            ...DEFAULT_PROVIDERS,
            ...(storage.enabledProviders || {})
        };

        const activeProviders = getActiveByokProviders(enabledProviders, storage);

        // Guest mode = NO active provider has both its toggle enabled and a credential entered
        const isGuestMode = !Object.values(activeProviders).some(Boolean);

        return {
            isGuestMode,
            isConfigured: isGuestConfigured()
        };
    } catch (e) {
        console.error('Failed to check guest mode status:', e);
        return {
            isGuestMode: false,
            isConfigured: false
        };
    }
}

/**
 * Get the provider configuration for guest mode
 * @returns {Object} Provider config with only groq enabled
 */
export function getGuestProviderConfig() {
    return GUEST_MODE_PROVIDERS;
}

/**
 * Get effective provider config based on guest mode status
 * @param {Object} userProviders - User's provider settings
 * @param {boolean} isGuestMode - Whether in guest mode
 * @returns {Object} Effective provider config
 */
export function getEffectiveProviders(userProviders, isGuestMode) {
    return isGuestMode ? GUEST_MODE_PROVIDERS : userProviders;
}

/**
 * Get available models for popup dropdown based on guest mode status
 * @param {Object} enabledProviders - User's provider settings
 * @param {Object} enabledModels - User's model settings
 * @param {boolean} isGuestMode - Whether in guest mode
 * @returns {Array} List of available models
 */
export function getPopupModels(enabledProviders, enabledModels, hiddenModels, isGuestMode, snipaskModelsCache = null) {
    const source = snipaskModelsCache
        ? getMergedModelsWithCustom(ALL_MODELS, {}, snipaskModelsCache)
        : ALL_MODELS;
    return getFilteredModels(enabledProviders, enabledModels, hiddenModels, isGuestMode, source);
}

/**
 * Get available models for chat window dropdown based on guest mode status
 * Uses the compact chat-window list merged with saved custom models
 * @param {Object} enabledProviders - User's provider settings
 * @param {Object} enabledModels - User's model settings
 * @param {boolean} isGuestMode - Whether in guest mode
 * @returns {Promise<Array>} List of available models
 */
export async function getChatWindowModels(enabledProviders, enabledModels, hiddenModels, isGuestMode, credentialStorage = null, snipaskModelsCache = null) {
    // Get custom saved models and cached Snip & Ask models, then merge with static defaults
    const customSavedModels = await getCustomSavedModels();
    const resolvedSnipaskCache = snipaskModelsCache !== null ? snipaskModelsCache : await getSnipaskModelsCache();
    setDynamicSnipaskModels(resolvedSnipaskCache);
    const mergedModels = getMergedModelsWithCustom(CHAT_WINDOW_MODELS, customSavedModels, resolvedSnipaskCache);

    const models = getFilteredModels(enabledProviders, enabledModels, hiddenModels, isGuestMode, mergedModels, credentialStorage);
    if (!isGuestMode && models.length > 0 && !models.some((m) => m.value === BYOK_AUTO_MODEL)) {
        return [
            { value: BYOK_AUTO_MODEL, name: 'Auto', provider: 'auto', supportsVision: true },
            ...models
        ];
    }
    return models;
}

/**
 * Check if current model is valid for guest mode, return corrected model if not
 * @param {string} currentModel - The currently selected model
 * @param {Array} availableModels - List of available models
 * @returns {string} Valid model value
 */
export function validateModelForGuestMode(currentModel, availableModels) {
    const isCurrentModelValid = availableModels.some(m => m.value === currentModel);
    if (isCurrentModelValid) {
        return currentModel;
    }
    // Return first available model if current is invalid
    return availableModels.length > 0 ? availableModels[0].value : currentModel;
}
