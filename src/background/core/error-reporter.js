import { GUEST_WORKER_URL, isGuestMode } from '../guest-config.js';
import { getModelProvider } from '../models/model-routing.js';
import { PROVIDER_LABELS } from '../models/models-config.js';
import { redactSecrets } from '../ai/errors.js';
import { getStorage } from './storage.js';
import { getAllProviderCredentialKeys } from './key-cleanup.js';

const REPORT_TIMEOUT_MS = 10000;
const MAX_ERROR_MESSAGE_LENGTH = 800;
const MAX_USER_NOTE_LENGTH = 1000;
const ALLOWED_CATEGORIES = new Set(['bug', 'provider', 'feature', 'other']);
const SECRET_CREDENTIAL_KEYS = getAllProviderCredentialKeys().filter((key) => key !== 'ollamaHost');

function truncateString(value, maxLength) {
    if (typeof value !== 'string') return '';
    const trimmed = value.trim();
    if (trimmed.length <= maxLength) return trimmed;
    return trimmed.slice(0, maxLength);
}

function collectSecretCredentials(storage) {
    if (!storage || typeof storage !== 'object') return [];
    return SECRET_CREDENTIAL_KEYS
        .map((key) => storage[key])
        .filter((value) => typeof value === 'string' && value.trim().length > 0);
}

function getConciseBrowserInfo() {
    const ua = typeof navigator !== 'undefined' && typeof navigator.userAgent === 'string'
        ? navigator.userAgent
        : '';
    if (!ua) return 'Unknown browser';

    const browserMatch = ua.match(/(Edg|Chrome|Chromium)\/([\d.]+)/);
    const browserPart = browserMatch ? `${browserMatch[1] === 'Edg' ? 'Edge' : browserMatch[1]}/${browserMatch[2]}` : 'Browser';

    let osPart = 'Unknown OS';
    if (ua.includes('Windows')) osPart = 'Windows';
    else if (ua.includes('Mac OS X') || ua.includes('Macintosh')) osPart = 'macOS';
    else if (ua.includes('CrOS')) osPart = 'ChromeOS';
    else if (ua.includes('Linux')) osPart = 'Linux';

    return `${browserPart} (${osPart})`;
}

/**
 * Build a strictly allowlisted, secret-redacted error or issue report payload.
 * Never includes API keys, ollamaHost, screenshots, OCR text, chat history, or page URLs.
 */
export async function buildSafeErrorReport(input = {}, storage = {}, manifestVersion = null) {
    const safeInput = input && typeof input === 'object' ? input : {};
    const safeStorage = storage && typeof storage === 'object' ? storage : {};
    const knownSecrets = collectSecretCredentials(safeStorage);

    const type = safeInput.type === 'issue' ? 'issue' : 'error';
    const rawCategory = typeof safeInput.category === 'string' ? safeInput.category.trim().toLowerCase() : '';
    const category = ALLOWED_CATEGORIES.has(rawCategory)
        ? rawCategory
        : (type === 'issue' ? 'bug' : null);

    const resolvedVersion = manifestVersion ||
        (typeof chrome !== 'undefined' ? chrome?.runtime?.getManifest?.()?.version : null) ||
        'unknown';

    const model = truncateString(
        String(safeInput.model || safeStorage.selectedModel || 'groq:auto'),
        120
    ) || 'groq:auto';

    const providerId = getModelProvider(model);
    const provider = PROVIDER_LABELS[providerId] || providerId || 'unknown';
    const mode = truncateString(
        String(safeInput.mode || safeStorage.selectedMode || safeStorage.interactionMode || 'short'),
        40
    ) || 'short';
    const source = truncateString(
        String(safeInput.source || (type === 'issue' ? 'popup-issue' : 'toast')),
        60
    ) || (type === 'issue' ? 'popup-issue' : 'toast');

    const rawErrorMessage = typeof safeInput.errorMessage === 'string' ? safeInput.errorMessage : '';
    const rawUserNote = typeof safeInput.userNote === 'string' ? safeInput.userNote : '';

    const errorMessage = truncateString(redactSecrets(rawErrorMessage, knownSecrets), MAX_ERROR_MESSAGE_LENGTH);
    const userNote = truncateString(redactSecrets(rawUserNote, knownSecrets), MAX_USER_NOTE_LENGTH);
    const inGuestMode = await isGuestMode(safeStorage);

    const report = {
        type,
        extensionVersion: truncateString(String(resolvedVersion), 32),
        authMode: inGuestMode ? 'guest' : 'byok',
        provider,
        model,
        mode,
        source,
        browser: getConciseBrowserInfo(),
        errorMessage,
        userNote,
        timestamp: new Date().toISOString()
    };

    if (category) {
        report.category = category;
    }

    return report;
}

async function loadReportStorage() {
    return getStorage([
        'enabledProviders',
        'selectedModel',
        'selectedMode',
        'interactionMode',
        ...getAllProviderCredentialKeys()
    ]);
}

export async function getSafeReportPreview(input = {}) {
    const storage = await loadReportStorage();
    return buildSafeErrorReport(input, storage);
}

export async function submitErrorReport(input = {}) {
    const storage = await loadReportStorage();
    const knownSecrets = collectSecretCredentials(storage);
    const report = await buildSafeErrorReport(input, storage);

    const endpoint = `${GUEST_WORKER_URL.replace(/\/$/, '')}/report-error`;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), REPORT_TIMEOUT_MS);

    try {
        const response = await fetch(endpoint, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Extension-Id': typeof chrome !== 'undefined' ? (chrome?.runtime?.id || '') : ''
            },
            body: JSON.stringify(report),
            signal: controller.signal
        });

        clearTimeout(timeoutId);

        if (!response.ok) {
            const data = await response.json().catch(() => null);
            const serverError = data?.message || data?.error || `Server returned status ${response.status}`;
            throw new Error(serverError);
        }

        return { success: true, report };
    } catch (error) {
        clearTimeout(timeoutId);
        const msg = error?.name === 'AbortError'
            ? 'Report request timed out. Please try again.'
            : (error?.message || String(error));
        return {
            success: false,
            error: redactSecrets(msg, knownSecrets),
            report
        };
    }
}
