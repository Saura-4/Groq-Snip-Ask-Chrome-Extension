// src/background/models/byok-auto.js
// Cost-safe BYOK Auto routing planner, permission checks, and failure-aware fallback runner.

import { isValidOllamaHost } from '../ai/providers/ollama.js';
import {
    ALL_MODELS,
    BYOK_AUTO_MODEL,
    DEFAULT_PROVIDERS,
    PROVIDER_LABELS,
    SNIPASK_MODELS_CACHE_KEY,
    getActiveByokProviders,
    getMergedModelsWithCustom
} from './models-config.js';
import { getProviderConfig } from './provider-registry.js';

export const FREE_PROVIDER_PRIORITY = ['ollama', 'groq', 'cerebras', 'openrouter', 'google', 'zai'];
export const PAID_PROVIDER_PRIORITY = ['openai', 'deepseek', 'moonshot', 'meta', 'snipask'];
export const PAID_PROVIDER_IDS = new Set(PAID_PROVIDER_PRIORITY);
export const FREE_ZAI_MODELS = new Set(['zai:glm-4.7-flash', 'zai:glm-4.6v-flash']);

export const OLLAMA_AUTO_TIMEOUT_MS = 2500;
export const MAX_BYOK_AUTO_ATTEMPTS = 7;
export const NO_VISION_OCR_NOTE = 'No vision model enabled — answered using OCR text';

/** Return true if using this model can incur API usage or prepaid credit charges. */
export function isPaidByokCandidate(providerId, model) {
    if (!providerId) return false;
    if (PAID_PROVIDER_IDS.has(providerId)) return true;

    const value = model?.value || '';
    if (providerId === 'zai') {
        if (FREE_ZAI_MODELS.has(value)) return false;
        return typeof model?.name === 'string' ? !model.name.includes('(Free)') : true;
    }

    if (providerId === 'openrouter') {
        return !(value === 'openrouter:openrouter/free' || value.endsWith(':free'));
    }

    return false;
}

/** Resolve optional host permission origin pattern for a provider, or null if built-in / CORS. */
export function getProviderOptionalOrigin(providerId, storage = {}) {
    if (providerId === 'ollama') {
        const hostUrl = (typeof storage?.ollamaHost === 'string' && storage.ollamaHost.trim())
            ? storage.ollamaHost.trim()
            : 'http://localhost:11434';
        const validation = isValidOllamaHost(hostUrl);
        if (!validation.valid) return null;
        try {
            const parsed = new URL(hostUrl);
            return `${parsed.protocol}//${parsed.hostname}/*`;
        } catch {
            return null;
        }
    }

    const registryConfig = getProviderConfig(providerId);
    return registryConfig?.hostPermission || null;
}

/** Check optional host permission without prompting (background scripts must never call request). */
export async function hasProviderHostPermission(providerId, storage = {}, permissionsApi = null) {
    if (providerId === 'ollama') {
        const hostUrl = (typeof storage?.ollamaHost === 'string' && storage.ollamaHost.trim())
            ? storage.ollamaHost.trim()
            : 'http://localhost:11434';
        if (!isValidOllamaHost(hostUrl).valid) return false;
    }

    const origin = getProviderOptionalOrigin(providerId, storage);
    if (!origin) return true;

    const perms = permissionsApi || (typeof chrome !== 'undefined' ? chrome?.permissions : null);
    if (!perms || typeof perms.contains !== 'function') {
        return true;
    }

    try {
        return await perms.contains({ origins: [origin] }) === true;
    } catch {
        return false;
    }
}

function collectEligibleModelsByProvider({
    enabledProviders = DEFAULT_PROVIDERS,
    enabledModels = {},
    hiddenModels = {},
    customSavedModels = {},
    storage = {}
}) {
    const mergedEnabledProviders = { ...DEFAULT_PROVIDERS, ...(enabledProviders || {}) };
    const activeProviders = getActiveByokProviders(mergedEnabledProviders, storage);
    const snipaskModelsCache = storage?.[SNIPASK_MODELS_CACHE_KEY] || null;
    const mergedModels = getMergedModelsWithCustom(ALL_MODELS, customSavedModels || {}, snipaskModelsCache);
    const byProvider = {};

    for (const [providerId, models] of Object.entries(mergedModels)) {
        if (!activeProviders[providerId]) continue;

        const eligible = [];
        for (const model of models) {
            if (!model?.value) continue;
            if (model.value === 'groq:auto' || model.value === BYOK_AUTO_MODEL || model.value.endsWith(':custom')) {
                continue;
            }
            if (hiddenModels?.[model.value] === true) continue;
            if (enabledModels?.[model.value] === false) continue;

            eligible.push({
                provider: providerId,
                value: model.value,
                name: model.name || model.value,
                supportsVision: model.supportsVision === true,
                isCustom: model.isCustom === true,
                isPaid: isPaidByokCandidate(providerId, model)
            });
        }

        if (eligible.length > 0) {
            byProvider[providerId] = eligible;
        }
    }

    return byProvider;
}

function buildOrderedBuckets(byProvider) {
    const buckets = [];

    for (const providerId of FREE_PROVIDER_PRIORITY) {
        const freeModels = (byProvider[providerId] || []).filter((m) => !m.isPaid);
        if (freeModels.length > 0) {
            buckets.push({ provider: providerId, isPaidBucket: false, models: freeModels });
        }
    }

    for (const providerId of ['zai', 'openrouter']) {
        const paidModels = (byProvider[providerId] || []).filter((m) => m.isPaid);
        if (paidModels.length > 0) {
            buckets.push({ provider: providerId, isPaidBucket: true, models: paidModels });
        }
    }

    for (const providerId of PAID_PROVIDER_PRIORITY) {
        const paidModels = byProvider[providerId] || [];
        if (paidModels.length > 0) {
            buckets.push({ provider: providerId, isPaidBucket: true, models: paidModels });
        }
    }

    return buckets;
}

function orderBucketForTrack(models, track) {
    if (track === 'vision') {
        return models.filter((m) => m.supportsVision === true);
    }

    // Text track: prefer text-only models first to conserve vision/higher-cost models,
    // then allow vision models (which also answer text prompts) as same-provider fallback.
    const textOnly = models.filter((m) => m.supportsVision !== true);
    const visionCapable = models.filter((m) => m.supportsVision === true);
    return [...textOnly, ...visionCapable];
}

/**
 * Build the ordered BYOK Auto candidate plan and any degraded OCR note / error.
 * @param {Object} params
 * @param {'text'|'vision'} params.track
 * @param {string|null} [params.ocrText]
 */
export function buildByokAutoPlan({
    enabledProviders = DEFAULT_PROVIDERS,
    enabledModels = {},
    hiddenModels = {},
    customSavedModels = {},
    storage = {},
    track = 'text',
    ocrText = null
}) {
    const byProvider = collectEligibleModelsByProvider({
        enabledProviders,
        enabledModels,
        hiddenModels,
        customSavedModels,
        storage
    });
    const buckets = buildOrderedBuckets(byProvider);

    const textChain = buckets.flatMap((bucket) => orderBucketForTrack(bucket.models, 'text'));
    const visionChain = buckets.flatMap((bucket) => orderBucketForTrack(bucket.models, 'vision'));

    if (track === 'vision') {
        if (visionChain.length > 0) {
            return {
                track: 'vision',
                candidates: visionChain,
                degradedNotice: null,
                error: null
            };
        }

        const usableOcrText = typeof ocrText === 'string' && ocrText.trim().length > 0;
        if (usableOcrText && textChain.length > 0) {
            return {
                track: 'text-degraded',
                candidates: textChain,
                degradedNotice: NO_VISION_OCR_NOTE,
                error: null
            };
        }

        return {
            track: 'vision',
            candidates: [],
            degradedNotice: null,
            error: textChain.length > 0
                ? 'No vision model is enabled and no readable text was found in this snip. Enable a vision model in Settings -> Models or snip clearer text.'
                : 'No enabled BYOK models are available for Auto Mode. Enable a provider and save an API key in Settings.'
        };
    }

    if (textChain.length === 0) {
        return {
            track: 'text',
            candidates: [],
            degradedNotice: null,
            error: 'No enabled BYOK models are available for Auto Mode. Enable a provider and save an API key in Settings.'
        };
    }

    return {
        track: 'text',
        candidates: textChain,
        degradedNotice: null,
        error: null
    };
}

/**
 * Compute popup banner display info for BYOK Auto mode: ordered providers and paid warning status.
 */
export function summarizeByokAutoBanner({
    enabledProviders = DEFAULT_PROVIDERS,
    enabledModels = {},
    hiddenModels = {},
    customSavedModels = {},
    storage = {}
}) {
    const byProvider = collectEligibleModelsByProvider({
        enabledProviders,
        enabledModels,
        hiddenModels,
        customSavedModels,
        storage
    });
    const buckets = buildOrderedBuckets(byProvider);

    const orderedProviderIds = [];
    const seen = new Set();
    let hasFreeProviders = false;
    let hasPaidProviders = false;
    const paidProviderLabels = [];
    const seenPaid = new Set();

    for (const bucket of buckets) {
        if (!seen.has(bucket.provider)) {
            seen.add(bucket.provider);
            orderedProviderIds.push(bucket.provider);
        }
        if (!bucket.isPaidBucket) {
            hasFreeProviders = true;
        }
        if (bucket.isPaidBucket && !seenPaid.has(bucket.provider)) {
            seenPaid.add(bucket.provider);
            hasPaidProviders = true;
            paidProviderLabels.push(PROVIDER_LABELS[bucket.provider] || bucket.provider);
        }
    }

    const providerLabels = orderedProviderIds.map((id) => PROVIDER_LABELS[id] || id);
    return {
        orderedProviderIds,
        providerLabels,
        hasFreeProviders,
        hasPaidProviders,
        paidProviderLabels
    };
}

/**
 * Classify a failure so BYOK Auto decides whether to abort, skip the whole provider, or try its next model.
 * @returns {'abort'|'skip-provider'|'skip-model'}
 */
export function classifyByokAutoFailure(error, providerId = null) {
    const msg = (error?.message || String(error || '')).toLowerCase();

    if (error?.name === 'AbortError' || error?.isCancelled === true || msg.includes('request cancelled')) {
        return 'abort';
    }

    const status = Number(error?.status);
    if (
        status === 401 ||
        status === 402 ||
        status === 403 ||
        error?.isBalanceError === true ||
        msg.includes('invalid or revoked key') ||
        (msg.includes('invalid ') && msg.includes('api key')) ||
        msg.includes('out of credit') ||
        msg.includes('balance is empty') ||
        msg.includes('insufficient balance') ||
        msg.includes('insufficient_quota') ||
        msg.includes('access denied')
    ) {
        return 'skip-provider';
    }

    if (providerId === 'ollama' && !status) {
        return 'skip-provider';
    }

    return 'skip-model';
}

/**
 * Execute a BYOK Auto candidate list respecting optional host permissions, attempt caps,
 * provider-vs-model skip rules, abort signals, and streaming safety (zero partial concatenation).
 */
export async function executeByokAutoChain({
    candidates,
    storage = {},
    askCandidate,
    signal = null,
    onDelta = null,
    maxAttempts = MAX_BYOK_AUTO_ATTEMPTS,
    checkPermission = (providerId) => hasProviderHostPermission(providerId, storage)
}) {
    if (!Array.isArray(candidates) || candidates.length === 0) {
        throw new Error('No enabled BYOK models are available for Auto Mode.');
    }

    const skippedProviders = new Set();
    const permissionCache = new Map();
    const failureDetails = [];
    let attempts = 0;

    for (const candidate of candidates) {
        if (signal?.aborted) {
            const err = new Error('Request cancelled.');
            err.name = 'AbortError';
            err.isCancelled = true;
            throw err;
        }

        if (skippedProviders.has(candidate.provider)) {
            continue;
        }

        if (!permissionCache.has(candidate.provider)) {
            permissionCache.set(candidate.provider, await checkPermission(candidate.provider));
        }
        if (permissionCache.get(candidate.provider) !== true) {
            skippedProviders.add(candidate.provider);
            failureDetails.push(`${PROVIDER_LABELS[candidate.provider] || candidate.provider}: host permission not granted`);
            continue;
        }

        if (attempts >= maxAttempts) {
            break;
        }

        attempts += 1;
        let emittedAnyDelta = false;
        const guardedOnDelta = typeof onDelta === 'function'
            ? (chunk) => {
                if (typeof chunk === 'string' && chunk.length > 0) {
                    emittedAnyDelta = true;
                    onDelta(chunk);
                }
            }
            : null;

        try {
            const result = await askCandidate(candidate, guardedOnDelta);
            return { result, candidate, attempts };
        } catch (error) {
            if (emittedAnyDelta) {
                throw error;
            }

            const action = classifyByokAutoFailure(error, candidate.provider);
            if (action === 'abort') {
                throw error;
            }

            const label = candidate.name || candidate.value;
            failureDetails.push(`${label}: ${error?.message || String(error)}`);

            if (action === 'skip-provider') {
                skippedProviders.add(candidate.provider);
            }
        }
    }

    const summary = failureDetails.slice(0, 3).join(' | ');
    throw new Error(
        summary
            ? `Auto Mode (BYOK) could not complete after ${attempts} attempt(s): ${summary}`
            : 'All enabled Auto Mode (BYOK) providers lacked host permissions or hit the attempt limit.'
    );
}
