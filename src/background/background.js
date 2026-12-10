import { registerChromeUiHandlers } from './handlers/chrome-ui.js';
import { createRuntimeMessageListener, createRuntimePortListener } from './handlers/runtime-router.js';
import { warmDeviceFingerprint } from './fingerprint.js';
import { isGuestMode } from './guest-config.js';
import { cleanupDisabledProviderKeys } from './core/key-cleanup.js';
import { enforceTrustedStorageAccess } from './core/storage.js';
import { createStorageChangeListener } from './core/storage-sync.js';

const SIX_HOURS_MS = 6 * 60 * 60 * 1000;

void enforceTrustedStorageAccess();
registerChromeUiHandlers();
chrome.runtime.onMessage.addListener(createRuntimeMessageListener());
chrome.runtime.onConnect.addListener(createRuntimePortListener());

// Forward only allowlisted non-secret UI preferences and a secret-free
// AVAILABLE_MODELS_CHANGED signal since chrome.storage.local is restricted to TRUSTED_CONTEXTS.
chrome.storage.onChanged.addListener(createStorageChangeListener());

(async () => {
    await enforceTrustedStorageAccess();
    await cleanupDisabledProviderKeys({ minIntervalMs: SIX_HOURS_MS });
    if (await isGuestMode()) {
        await warmDeviceFingerprint();
    }
})();
