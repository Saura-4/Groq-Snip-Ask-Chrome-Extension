import { getAllProviderCredentialKeys } from './key-cleanup.js';
import { CONTENT_READABLE_PREF_KEYS } from './storage.js';

const CONTENT_BROADCAST_KEYS = new Set(CONTENT_READABLE_PREF_KEYS);
const MODEL_CONFIG_CHANGE_KEYS = [
    'enabledProviders',
    'enabledModels',
    'hiddenModels',
    'customModels',
    'customSavedModels'
];

export const MODEL_REFRESH_KEYS = new Set([
    ...getAllProviderCredentialKeys(),
    ...MODEL_CONFIG_CHANGE_KEYS
]);

export function hasModelRefreshChange(changes) {
    if (!changes || typeof changes !== 'object') {
        return false;
    }
    return Object.keys(changes).some((key) => MODEL_REFRESH_KEYS.has(key));
}

function sendSafeMessage(promiseOrValue) {
    return Promise.resolve(promiseOrValue).catch(() => {
        // Receiver may not exist (tab without content script or closed side panel).
    });
}

function broadcastToTabs(chromeApi, payload) {
    if (!chromeApi?.tabs?.query || !chromeApi?.tabs?.sendMessage) {
        return;
    }
    chromeApi.tabs.query({}, (tabs) => {
        if (!Array.isArray(tabs)) return;
        for (const tab of tabs) {
            if (!tab?.id) continue;
            void sendSafeMessage(chromeApi.tabs.sendMessage(tab.id, payload));
        }
    });
}

/**
 * Create a chrome.storage.onChanged listener that forwards:
 * 1) Allowlisted non-secret UI preferences to content scripts (`UI_PREFERENCES_CHANGED`).
 * 2) A secret-free `{ action: 'AVAILABLE_MODELS_CHANGED' }` signal to tabs and runtime
 *    pages (e.g. side panel) whenever credentials or model configuration change.
 */
export function createStorageChangeListener({ chromeApi = globalThis.chrome } = {}) {
    return (changes, areaName) => {
        if (areaName !== 'local' || !changes || typeof changes !== 'object') {
            return;
        }

        const safeChanges = {};
        let hasSafeChanges = false;
        for (const [key, change] of Object.entries(changes)) {
            if (CONTENT_BROADCAST_KEYS.has(key)) {
                safeChanges[key] = change;
                hasSafeChanges = true;
            }
        }

        if (hasSafeChanges) {
            broadcastToTabs(chromeApi, {
                action: 'UI_PREFERENCES_CHANGED',
                changes: safeChanges
            });
        }

        if (hasModelRefreshChange(changes)) {
            // Never attach key values, key names, or raw storage changes here.
            const signalPayload = { action: 'AVAILABLE_MODELS_CHANGED' };
            broadcastToTabs(chromeApi, signalPayload);
            if (chromeApi?.runtime?.sendMessage) {
                void sendSafeMessage(chromeApi.runtime.sendMessage(signalPayload));
            }
        }
    };
}
