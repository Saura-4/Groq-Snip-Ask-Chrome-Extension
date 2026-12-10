export const CONTENT_READABLE_PREF_KEYS = [
    'selectedModel',
    'selectedMode',
    'interactionMode',
    'customModes',
    'customPrompt',
    'windowOpacity',
    'maxCompareWindows',
    'hasShownSnipToast',
    'chatWinState'
];

export const CONTENT_WRITABLE_PREF_KEYS = [
    'selectedModel',
    'selectedMode',
    'hasShownSnipToast',
    'chatWinState'
];

const CONTENT_READABLE_KEY_SET = new Set(CONTENT_READABLE_PREF_KEYS);
const CONTENT_WRITABLE_KEY_SET = new Set(CONTENT_WRITABLE_PREF_KEYS);

export function getStorage(keys) {
    return new Promise((resolve) => {
        try {
            chrome.storage.local.get(keys, (items) => resolve(items || {}));
        } catch (error) {
            resolve({});
        }
    });
}

export function setStorage(values) {
    return new Promise((resolve) => {
        try {
            chrome.storage.local.set(values, () => resolve(true));
        } catch (error) {
            resolve(false);
        }
    });
}

export function pickAllowedStorageKeys(source, allowedKeys) {
    if (!source || typeof source !== 'object') {
        return {};
    }

    const allowedSet = allowedKeys instanceof Set ? allowedKeys : new Set(allowedKeys);
    const filtered = {};
    for (const key of Object.keys(source)) {
        if (allowedSet.has(key)) {
            filtered[key] = source[key];
        }
    }
    return filtered;
}

export function filterRequestedPrefKeys(keys) {
    if (typeof keys === 'string') {
        return CONTENT_READABLE_KEY_SET.has(keys) ? [keys] : [];
    }
    if (!Array.isArray(keys)) {
        return [];
    }
    return keys.filter((key) => typeof key === 'string' && CONTENT_READABLE_KEY_SET.has(key));
}

export function filterWritablePrefs(values) {
    return pickAllowedStorageKeys(values, CONTENT_WRITABLE_KEY_SET);
}

/**
 * Restrict chrome.storage.local to trusted extension contexts (service worker,
 * popup, side panel) so untrusted content scripts running in page renderers
 * cannot read or enumerate stored API keys.
 */
export async function enforceTrustedStorageAccess() {
    try {
        if (typeof chrome !== 'undefined' && chrome?.storage?.local?.setAccessLevel) {
            await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
        }
    } catch (error) {
        console.warn('Snip & Ask: Failed to restrict storage.local access level:', error?.message || error);
    }
}
