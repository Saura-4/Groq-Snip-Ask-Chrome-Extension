const OCR_CACHE_MAX_ENTRIES = 25;
const OCR_CACHE_TTL_MS = 30 * 60 * 1000;

const ocrCache = new Map();

async function hashImageKey(base64Image) {
    if (!base64Image || typeof base64Image !== 'string') {
        return null;
    }

    const normalized = base64Image.includes(',') ? base64Image.split(',')[1] : base64Image;
    if (!normalized) {
        return null;
    }

    if (globalThis.crypto?.subtle) {
        const bytes = new TextEncoder().encode(normalized);
        const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
        return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
    }

    return `${normalized.length}:${normalized.slice(0, 64)}:${normalized.slice(-64)}`;
}

export async function getCachedOcrResult(base64Image) {
    const key = await hashImageKey(base64Image);
    if (!key) return null;

    const entry = ocrCache.get(key);
    if (!entry) return null;

    if (Date.now() - entry.cachedAt > OCR_CACHE_TTL_MS) {
        ocrCache.delete(key);
        return null;
    }

    // Refresh LRU order.
    ocrCache.delete(key);
    ocrCache.set(key, entry);
    return { ...entry.result, cached: true };
}

export async function setCachedOcrResult(base64Image, result) {
    if (!result || result.reason === 'ocr_error') {
        return;
    }

    const key = await hashImageKey(base64Image);
    if (!key) return;

    if (ocrCache.has(key)) {
        ocrCache.delete(key);
    }

    ocrCache.set(key, {
        result: { ...result },
        cachedAt: Date.now()
    });

    while (ocrCache.size > OCR_CACHE_MAX_ENTRIES) {
        const oldestKey = ocrCache.keys().next().value;
        ocrCache.delete(oldestKey);
    }
}
