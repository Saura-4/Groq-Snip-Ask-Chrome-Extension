import { getProviderStorageKeys, OPENAI_COMPATIBLE_PROVIDERS } from '../models/provider-registry.js';

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const LAST_CLEANUP_STORAGE_KEY = 'lastKeyCleanupAt';

const CORE_PROVIDER_STORAGE_KEYS = {
    groq: 'groqKey',
    google: 'geminiKey',
    openai: 'openaiKey',
    openrouter: 'openrouterKey',
    ollama: 'ollamaHost'
};

export function getAllProviderStorageMap() {
    const map = { ...CORE_PROVIDER_STORAGE_KEYS };
    for (const config of Object.values(OPENAI_COMPATIBLE_PROVIDERS)) {
        map[config.id] = config.storageKey;
    }
    return map;
}

export function getAllProviderCredentialKeys() {
    return ['groqKey', 'geminiKey', 'openaiKey', 'openrouterKey', 'ollamaHost', ...getProviderStorageKeys()];
}

export function toOriginPatternFromUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') {
        return null;
    }
    try {
        const parsed = new URL(rawUrl.trim());
        if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname) {
            return null;
        }
        return `${parsed.protocol}//${parsed.hostname}/*`;
    } catch {
        return null;
    }
}

export async function revokeOllamaHostPermissions(hostUrl = null) {
    try {
        if (!chrome?.permissions?.remove || !chrome?.permissions?.getAll) {
            return;
        }

        const origins = new Set();
        const specificOrigin = toOriginPatternFromUrl(hostUrl);
        if (specificOrigin) {
            origins.add(specificOrigin);
        } else {
            const currentPermissions = await chrome.permissions.getAll();
            for (const origin of currentPermissions?.origins || []) {
                origins.add(origin);
            }
        }

        if (origins.size > 0) {
            await chrome.permissions.remove({ origins: Array.from(origins) });
        }
    } catch {
        // Non-fatal: permission may already be absent or non-optional.
    }
}

export async function cleanupDisabledProviderKeys({ now = Date.now(), minIntervalMs = 0 } = {}) {
    try {
        if (!chrome?.storage?.local) {
            return [];
        }

        const storage = await chrome.storage.local.get([
            'enabledProviders',
            'providerHiddenSince',
            'ollamaHost',
            LAST_CLEANUP_STORAGE_KEY
        ]);

        if (minIntervalMs > 0 && storage[LAST_CLEANUP_STORAGE_KEY]) {
            if (now - Number(storage[LAST_CLEANUP_STORAGE_KEY]) < minIntervalMs) {
                return [];
            }
        }

        const enabledProviders = storage.enabledProviders || { groq: true };
        const hiddenSince = { ...(storage.providerHiddenSince || {}) };
        const providerStorageMap = getAllProviderStorageMap();
        const keysToDelete = [];

        for (const [provider, storageKey] of Object.entries(providerStorageMap)) {
            if (!enabledProviders[provider] && hiddenSince[provider]) {
                if (now - hiddenSince[provider] > SEVEN_DAYS_MS) {
                    keysToDelete.push(storageKey);
                    delete hiddenSince[provider];
                }
            }
        }

        if (keysToDelete.length > 0) {
            await chrome.storage.local.remove(keysToDelete);
            if (keysToDelete.includes('ollamaHost') && storage.ollamaHost) {
                await revokeOllamaHostPermissions(storage.ollamaHost);
            }
        }

        await chrome.storage.local.set({
            providerHiddenSince: hiddenSince,
            [LAST_CLEANUP_STORAGE_KEY]: now
        });

        return keysToDelete;
    } catch {
        return [];
    }
}
