import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { buildSafeErrorReport } from '../src/background/core/error-reporter.js';
import { GEMINI_TIMEOUT_MS } from '../src/background/ai/transport.js';
import worker, { scrubReportSecrets } from '../cloudflare-worker/worker.js';

test('buildSafeErrorReport scrubs both errorMessage and userNote against stored secrets and omits sensitive fields', async () => {
    const zaiKey = 'zai_custom_secret_token_987654';
    const metaKey = 'meta_raw_key_11223344';
    const groqKey = 'gsk_1234567890abcdef';

    const storage = {
        enabledProviders: { zai: true, meta: true, groq: true, ollama: true },
        zaiKey,
        metaKey,
        groqKey,
        ollamaHost: 'http://localhost:11434',
        selectedModel: 'zai:glm-5.4',
        selectedMode: 'code'
    };

    const report = await buildSafeErrorReport({
        type: 'error',
        errorMessage: `Provider failed using ${zaiKey} and ${groqKey}`,
        userNote: `I pasted my Meta key ${metaKey} here by mistake`,
        source: 'chat-stream',
        url: 'https://private.example.com/secret-page',
        base64Image: 'data:image/png;base64,SECRET_SCREENSHOT',
        ocrText: 'Sensitive OCR text',
        history: [{ role: 'user', content: 'Private prompt' }]
    }, storage, '2.0.2');

    assert.equal(report.type, 'error');
    assert.equal(report.extensionVersion, '2.0.2');
    assert.equal(report.authMode, 'byok');
    assert.equal(report.provider, 'Z.AI (GLM)');
    assert.equal(report.model, 'zai:glm-5.4');
    assert.equal(report.mode, 'code');
    assert.equal(report.source, 'chat-stream');

    assert.equal(report.errorMessage.includes(zaiKey), false);
    assert.equal(report.errorMessage.includes(groqKey), false);
    assert.equal(report.userNote.includes(metaKey), false);
    assert.match(report.errorMessage, /\[REDACTED\]/);
    assert.match(report.userNote, /\[REDACTED\]/);

    const serialized = JSON.stringify(report);
    assert.equal(serialized.includes('localhost:11434'), false);
    assert.equal(serialized.includes('private.example.com'), false);
    assert.equal(serialized.includes('SECRET_SCREENSHOT'), false);
    assert.equal(serialized.includes('Sensitive OCR text'), false);
    assert.equal(serialized.includes('Private prompt'), false);

    assert.equal('url' in report, false);
    assert.equal('ollamaHost' in report, false);
    assert.equal('base64Image' in report, false);
    assert.equal('ocrText' in report, false);
    assert.equal('history' in report, false);
});

test('buildSafeErrorReport sets authMode to guest vs byok and truncates oversized strings', async () => {
    const guestReport = await buildSafeErrorReport({
        type: 'issue',
        category: 'provider',
        errorMessage: 'E'.repeat(1200),
        userNote: 'N'.repeat(1500),
        source: 'popup-issue'
    }, {
        enabledProviders: { groq: true },
        selectedModel: 'groq:auto',
        selectedMode: 'short'
    }, '2.0.2');

    assert.equal(guestReport.authMode, 'guest');
    assert.equal(guestReport.type, 'issue');
    assert.equal(guestReport.category, 'provider');
    assert.equal(guestReport.provider, 'Groq');
    assert.equal(guestReport.errorMessage.length, 800);
    assert.equal(guestReport.userNote.length, 1000);

    const byokReport = await buildSafeErrorReport({
        type: 'error',
        model: 'gemini-4-hydrogen'
    }, {
        enabledProviders: { google: true },
        geminiKey: 'AIzaSyTestKey12345678901234'
    }, '2.0.2');

    assert.equal(byokReport.authMode, 'byok');
    assert.equal(byokReport.provider, 'Gemini');
    assert.equal('category' in byokReport, false);
});

test('runtime router and report UI surfaces are wired cleanly', async () => {
    const routerJs = await readFile(new URL('../src/background/handlers/runtime-router.js', import.meta.url), 'utf8');
    const uiHelpersJs = await readFile(new URL('../src/content/ui-helpers.js', import.meta.url), 'utf8');
    const renderUtilsJs = await readFile(new URL('../src/content/chat/render-utils.js', import.meta.url), 'utf8');
    const popupHtml = await readFile(new URL('../src/popup/popup.html', import.meta.url), 'utf8');

    assert.match(routerJs, /request\?\.action === 'REPORT_ERROR'/);
    assert.match(routerJs, /request\?\.action === 'GET_REPORT_PREVIEW'/);
    assert.match(uiHelpersJs, /reportable = true/);
    assert.match(renderUtilsJs, /source:\s*'chat-error'/);
    assert.match(popupHtml, /id="reportIssueBtn"/);
});

function createMockDb({ reportCount = 0 } = {}) {
    const inserted = [];
    return {
        inserted,
        prepare(sql) {
            return {
                bind(...args) {
                    return {
                        async first() {
                            if (sql.includes('SELECT COUNT(*)')) {
                                return { count: reportCount };
                            }
                            return null;
                        },
                        async run() {
                            if (sql.includes('INSERT INTO error_report_events')) {
                                inserted.push(args);
                            }
                            return { success: true };
                        }
                    };
                },
                async run() {
                    return { success: true };
                }
            };
        }
    };
}

test('worker /report-error validates extension id, size, JSON, rate limit, webhook config, and scrubs secrets', async () => {
    const baseEnv = {
        ALLOWED_EXTENSION_IDS: 'ext-123',
        RATE_LIMIT_HMAC_KEY: 'test-hmac-secret',
        DISCORD_WEBHOOK_URL: 'https://discord.example.test/api/webhooks/1/tok',
        DB: createMockDb()
    };

    const makeReq = (body, { extId = 'ext-123', ip = '203.0.113.5' } = {}) =>
        new Request('https://worker.example.dev/report-error', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Extension-Id': extId,
                'CF-Connecting-IP': ip
            },
            body
        });

    // 1. Invalid extension ID -> 403
    const badExtRes = await worker.fetch(makeReq('{}', { extId: 'evil-ext' }), baseEnv);
    assert.equal(badExtRes.status, 403);

    // 2. Oversized body (> 4 KB) -> 413
    const bigRes = await worker.fetch(makeReq('x'.repeat(4097)), baseEnv);
    assert.equal(bigRes.status, 413);

    // 3. Invalid JSON -> 400
    const badJsonRes = await worker.fetch(makeReq('{not json'), baseEnv);
    assert.equal(badJsonRes.status, 400);

    // 4. Rate limit reached (>= 5 in 10 min) -> 429
    const limitedEnv = { ...baseEnv, DB: createMockDb({ reportCount: 5 }) };
    const rateLimitedRes = await worker.fetch(makeReq(JSON.stringify({ type: 'error' })), limitedEnv);
    assert.equal(rateLimitedRes.status, 429);

    // 5. Missing DISCORD_WEBHOOK_URL -> 503
    const unconfiguredEnv = { ...baseEnv, DISCORD_WEBHOOK_URL: '' };
    const unconfiguredRes = await worker.fetch(makeReq(JSON.stringify({ type: 'error' })), unconfiguredEnv);
    assert.equal(unconfiguredRes.status, 503);

    // 6. Valid report -> posts sanitized embed to Discord webhook and returns 200
    const originalFetch = globalThis.fetch;
    let capturedWebhookCall = null;
    globalThis.fetch = async (url, init) => {
        capturedWebhookCall = { url, init };
        return new Response(null, { status: 204 });
    };
    try {
        const res = await worker.fetch(makeReq(JSON.stringify({
            type: 'issue',
            category: 'provider',
            authMode: 'byok',
            extensionVersion: '2.0.2',
            source: 'popup-issue',
            provider: 'OpenAI',
            model: 'openai:gpt-6.2-sol',
            mode: 'short',
            browser: 'Chrome/132.0 (Windows)',
            errorMessage: 'Failed with Bearer my_secret_bearer_token_1234',
            userNote: 'My key is sk-proj-abcdefghijklmno'
        })), baseEnv);

        assert.equal(res.status, 200);
        const json = await res.json();
        assert.equal(json.success, true);
        assert.equal(capturedWebhookCall.url, baseEnv.DISCORD_WEBHOOK_URL);

        const embedPayload = JSON.parse(capturedWebhookCall.init.body);
        assert.equal(embedPayload.embeds[0].title, 'Issue Report (provider)');
        assert.equal(embedPayload.embeds[0].color, 0x3b82f6);
        const serializedEmbed = JSON.stringify(embedPayload);
        assert.equal(serializedEmbed.includes('my_secret_bearer_token_1234'), false);
        assert.equal(serializedEmbed.includes('sk-proj-abcdefghijklmno'), false);
        assert.match(serializedEmbed, /\[REDACTED\]/);
        assert.equal(baseEnv.DB.inserted.length, 1);
        // Ensure raw IP is never stored in DB
        assert.equal(JSON.stringify(baseEnv.DB.inserted).includes('203.0.113.5'), false);
    } finally {
        globalThis.fetch = originalFetch;
    }

    assert.equal(scrubReportSecrets('gsk_1234567890abcdef'), '[REDACTED]');
});

test('GEMINI_TIMEOUT_MS is 90000 and buildSafeErrorReport sanitizes contact and diagnostic metadata', async () => {
    assert.equal(GEMINI_TIMEOUT_MS, 90000);

    const geminiKey = 'AIzaSySecretGeminiKey987654321';
    const validReport = await buildSafeErrorReport({
        type: 'issue',
        contact: `Discord: user#1234 ${geminiKey} ${'x'.repeat(200)}`,
        requestKind: 'vision',
        elapsedMs: 1234.6,
        httpStatus: 504,
        lastErrorAgeSec: 42.4
    }, {
        enabledProviders: { google: true },
        geminiKey
    }, '2.0.4');

    assert.equal(validReport.contact.includes(geminiKey), false);
    assert.match(validReport.contact, /\[REDACTED\]/);
    assert.equal(validReport.contact.length, 120);
    assert.equal(validReport.requestKind, 'vision');
    assert.equal(validReport.elapsedMs, 1235);
    assert.equal(validReport.httpStatus, 504);
    assert.equal(validReport.lastErrorAgeSec, 42);

    const invalidReport = await buildSafeErrorReport({
        type: 'issue',
        contact: '   ',
        requestKind: 'invalid-kind',
        elapsedMs: -5,
        httpStatus: 700,
        lastErrorAgeSec: Number.NaN
    }, {}, '2.0.4');

    assert.equal('contact' in invalidReport, false);
    assert.equal('requestKind' in invalidReport, false);
    assert.equal('elapsedMs' in invalidReport, false);
    assert.equal('httpStatus' in invalidReport, false);
    assert.equal('lastErrorAgeSec' in invalidReport, false);
});
