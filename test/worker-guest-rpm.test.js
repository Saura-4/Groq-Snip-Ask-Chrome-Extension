import test from 'node:test';
import assert from 'node:assert/strict';
import worker, {
    AUTO_MODEL_CHAIN,
    VISION_MODEL_CHAIN,
    buildGeminiRequestBody,
    buildRotatedGuestChain,
    executeModelChain,
    getOrderedApiKeysByStartIndex,
    isKeyOnCooldown,
    setKeyCooldown
} from '../cloudflare-worker/worker.js';

test('getOrderedApiKeysByStartIndex rotates keys cleanly including negative/large indices', () => {
    const keys = ['K1', 'K2', 'K3', 'K4'];
    assert.deepEqual(getOrderedApiKeysByStartIndex(keys, 0), ['K1', 'K2', 'K3', 'K4']);
    assert.deepEqual(getOrderedApiKeysByStartIndex(keys, 1), ['K2', 'K3', 'K4', 'K1']);
    assert.deepEqual(getOrderedApiKeysByStartIndex(keys, 5), ['K2', 'K3', 'K4', 'K1']);
    assert.deepEqual(getOrderedApiKeysByStartIndex(keys, -1), ['K4', 'K1', 'K2', 'K3']);
    assert.deepEqual(getOrderedApiKeysByStartIndex([], 2), []);
});

test('buildRotatedGuestChain implements 70/30 split and places preview entry after 3.1-flash-lite', () => {
    const defaultAuto = buildRotatedGuestChain(AUTO_MODEL_CHAIN, () => 0.30);
    assert.deepEqual(defaultAuto, AUTO_MODEL_CHAIN);
    assert.notEqual(defaultAuto, AUTO_MODEL_CHAIN);

    const rotatedAuto = buildRotatedGuestChain(AUTO_MODEL_CHAIN, () => 0.29);
    assert.deepEqual(rotatedAuto, [
        { provider: 'gemini', model: 'gemini-3.1-flash-lite' },
        { provider: 'gemini', model: 'gemini-3.1-flash-lite-preview', onlyOnNotFound: true },
        { provider: 'gemini', model: 'gemini-3.5-flash-lite' },
        { provider: 'groq', model: 'openai/gpt-oss-20b' },
        { provider: 'groq', model: 'openai/gpt-oss-120b' },
        { provider: 'groq', model: 'qwen/qwen3.8-27b' }
    ]);

    const defaultVision = buildRotatedGuestChain(VISION_MODEL_CHAIN, () => 0.99);
    assert.deepEqual(defaultVision, VISION_MODEL_CHAIN);

    const rotatedVision = buildRotatedGuestChain(VISION_MODEL_CHAIN, () => 0.0);
    assert.deepEqual(rotatedVision, [
        { provider: 'gemini', model: 'gemini-3.1-flash-lite' },
        { provider: 'gemini', model: 'gemini-3.1-flash-lite-preview', onlyOnNotFound: true },
        { provider: 'gemini', model: 'gemini-3.5-flash-lite' },
        { provider: 'groq', model: 'qwen/qwen3.8-27b' }
    ]);
});

test('setKeyCooldown and isKeyOnCooldown handle TPD, Retry-After clamping, defaults, and expiry cleanup', () => {
    const cooldowns = new Map();
    const now = 1_000_000;

    // 1. TPD error sets 10-minute cooldown even if Retry-After is small
    setKeyCooldown(
        'groq:gsk_1:openai/gpt-oss-20b',
        new Response('', { status: 429, headers: { 'Retry-After': '10' } }),
        20_000,
        'Rate limit reached for tokens per day (TPD)',
        cooldowns,
        now
    );
    assert.equal(cooldowns.get('groq:gsk_1:openai/gpt-oss-20b'), now + 10 * 60 * 1000);
    assert.equal(isKeyOnCooldown('groq:gsk_1:openai/gpt-oss-20b', cooldowns, now + 599_999), true);
    assert.equal(isKeyOnCooldown('groq:gsk_1:openai/gpt-oss-20b', cooldowns, now + 600_000), false);
    assert.equal(cooldowns.has('groq:gsk_1:openai/gpt-oss-20b'), false);

    // 2. Retry-After is clamped to 5_000..60_000 ms
    setKeyCooldown(
        'gemini:AIza_1:gemini-3.5-flash-lite',
        new Response('', { status: 429, headers: { 'Retry-After': '2' } }),
        30_000,
        '',
        cooldowns,
        now
    );
    assert.equal(cooldowns.get('gemini:AIza_1:gemini-3.5-flash-lite'), now + 5_000);

    setKeyCooldown(
        'gemini:AIza_2:gemini-3.5-flash-lite',
        new Response('', { status: 429, headers: { 'Retry-After': '180' } }),
        30_000,
        '',
        cooldowns,
        now
    );
    assert.equal(cooldowns.get('gemini:AIza_2:gemini-3.5-flash-lite'), now + 60_000);

    // 3. Falls back to defaultMs when Retry-After is missing
    setKeyCooldown(
        'groq:gsk_2:openai/gpt-oss-20b',
        new Response('', { status: 429 }),
        20_000,
        '',
        cooldowns,
        now
    );
    assert.equal(cooldowns.get('groq:gsk_2:openai/gpt-oss-20b'), now + 20_000);
});

test('executeModelChain skips a 429-cooled key without calling fetchImpl on subsequent requests', async () => {
    const cooldowns = new Map();
    const callsRun1 = [];

    const run1 = await executeModelChain({
        modelChain: [{ provider: 'gemini', model: 'gemini-3.5-flash-lite' }],
        groqBody: { max_tokens: 256, messages: [{ role: 'user', content: 'Hi' }] },
        isAutoModel: true,
        orderedGroqKeys: [],
        orderedGeminiKeys: ['AIza_1', 'AIza_2'],
        cooldowns,
        fetchImpl: async (_url, init) => {
            const key = init.headers['x-goog-api-key'];
            callsRun1.push(key);
            if (key === 'AIza_1') {
                return new Response('Rate limited', { status: 429, headers: { 'Retry-After': '30' } });
            }
            return new Response(JSON.stringify({
                candidates: [{ content: { parts: [{ text: 'OK from Key 2' }] } }],
                usageMetadata: { totalTokenCount: 12 }
            }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
    });

    assert.deepEqual(callsRun1, ['AIza_1', 'AIza_2']);
    assert.equal(run1.finalModel, 'gemini-3.5-flash-lite');
    assert.equal(isKeyOnCooldown('gemini:AIza_1:gemini-3.5-flash-lite', cooldowns), true);

    const callsRun2 = [];
    const run2 = await executeModelChain({
        modelChain: [{ provider: 'gemini', model: 'gemini-3.5-flash-lite' }],
        groqBody: { max_tokens: 256, messages: [{ role: 'user', content: 'Hi again' }] },
        isAutoModel: true,
        orderedGroqKeys: [],
        orderedGeminiKeys: ['AIza_1', 'AIza_2'],
        cooldowns,
        fetchImpl: async (_url, init) => {
            const key = init.headers['x-goog-api-key'];
            callsRun2.push(key);
            return new Response(JSON.stringify({
                candidates: [{ content: { parts: [{ text: 'Direct to Key 2' }] } }],
                usageMetadata: { totalTokenCount: 10 }
            }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
    });

    assert.deepEqual(callsRun2, ['AIza_2']);
    assert.equal(run2.finalModel, 'gemini-3.5-flash-lite');
    assert.equal(run2.responseData.choices[0].message.content, 'Direct to Key 2');
});

test('executeModelChain breaks immediately on HTTP 503 and skips remaining keys for that model', async () => {
    const calls = [];
    const result = await executeModelChain({
        modelChain: [
            { provider: 'gemini', model: 'gemini-3.1-flash-lite' },
            { provider: 'gemini', model: 'gemini-3.5-flash-lite' }
        ],
        groqBody: { max_tokens: 256, messages: [{ role: 'user', content: 'Hi' }] },
        isAutoModel: true,
        orderedGroqKeys: [],
        orderedGeminiKeys: ['AIza_1', 'AIza_2'],
        cooldowns: new Map(),
        fetchImpl: async (url, init) => {
            const key = init.headers['x-goog-api-key'];
            calls.push({ url, key });
            if (url.includes('gemini-3.1-flash-lite')) {
                return new Response('Service Unavailable', { status: 503 });
            }
            return new Response(JSON.stringify({
                candidates: [{ content: { parts: [{ text: 'Recovered on 3.5' }] } }],
                usageMetadata: { totalTokenCount: 14 }
            }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
    });

    assert.equal(calls.length, 2);
    assert.match(calls[0].url, /gemini-3\.1-flash-lite:generateContent$/);
    assert.equal(calls[0].key, 'AIza_1');
    assert.match(calls[1].url, /gemini-3\.5-flash-lite:generateContent$/);
    assert.equal(calls[1].key, 'AIza_1');
    assert.equal(result.finalModel, 'gemini-3.5-flash-lite');
    assert.equal(result.responseData.choices[0].message.content, 'Recovered on 3.5');
});

test('Guest worker validates payload before hitting D1', async () => {
    let prepareCalls = 0;
    let batchCalls = 0;
    const env = {
        DB: {
            prepare() {
                prepareCalls += 1;
                throw new Error('D1 should not be queried for invalid payload');
            },
            async batch() {
                batchCalls += 1;
                throw new Error('D1 batch should not be called for invalid payload');
            }
        },
        ALLOWED_EXTENSION_IDS: 'test-ext-id',
        RATE_LIMIT_HMAC_KEY: 'test-hmac-secret',
        GEMINI_API_KEY: 'AIza_latency_invalid'
    };

    const req = new Request('https://worker.example.com/', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Origin': 'chrome-extension://test-ext-id',
            'X-Extension-Id': 'test-ext-id',
            'CF-Connecting-IP': '1.2.3.4'
        },
        body: JSON.stringify({
            model: 'unsupported/model',
            max_tokens: 256,
            messages: [{ role: 'user', content: 'Hi' }],
            _meta: { clientUuid: 'uuid-1', deviceFingerprint: 'fp-1' }
        })
    });

    const res = await worker.fetch(req, env);
    assert.equal(res.status, 400);
    const data = await res.json();
    assert.equal(data.code, 'UNSUPPORTED_MODEL');
    assert.equal(prepareCalls, 0);
    assert.equal(batchCalls, 0);
});

test('Guest worker batches 5 pre-reads and defers 4 post-writes into ctx.waitUntil', async () => {
    const batchedCalls = [];
    const standalonePrepareSql = [];
    const waitUntilPromises = [];
    const prevFetch = globalThis.fetch;

    try {
        globalThis.fetch = async (_url, init) => {
            const parsedBody = JSON.parse(init.body);
            assert.equal(parsedBody.generationConfig.thinkingConfig.thinkingLevel, 'minimal');
            return new Response(JSON.stringify({
                candidates: [{ content: { parts: [{ text: 'Fast guest answer' }] } }],
                usageMetadata: { totalTokenCount: 33 }
            }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        };

        const db = {
            prepare(sql) {
                return {
                    sql,
                    args: [],
                    bind(...args) {
                        this.args = args;
                        return this;
                    },
                    async first() {
                        standalonePrepareSql.push(sql);
                        return null;
                    },
                    async run() {
                        standalonePrepareSql.push(sql);
                        return { meta: { changes: 1 } };
                    }
                };
            },
            async batch(statements) {
                batchedCalls.push(statements.map((s) => ({ sql: s.sql, args: s.args })));
                if (batchedCalls.length === 1) {
                    return [
                        { results: [{ user_id: 7, role_id: 'guest', role_daily: 100, role_velocity: 10 }] },
                        { results: [{ count: 1 }] },
                        { results: [{ count: 2 }] },
                        { results: [{ usage_count: 5 }] },
                        { results: [{ usage_count: 10 }] }
                    ];
                }
                return statements.map(() => ({ success: true }));
            }
        };

        const req = new Request('https://worker.example.com/', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Origin': 'chrome-extension://test-ext-id',
                'X-Extension-Id': 'test-ext-id',
                'CF-Connecting-IP': '1.2.3.4'
            },
            body: JSON.stringify({
                model: 'groq:auto',
                max_tokens: 256,
                messages: [{ role: 'user', content: 'Hi' }],
                _meta: { clientUuid: 'uuid-batch', deviceFingerprint: 'fp-batch', mode: 'ask' }
            })
        });

        const ctx = {
            waitUntil(promise) {
                waitUntilPromises.push(promise);
            }
        };

        const res = await worker.fetch(req, {
            DB: db,
            ALLOWED_EXTENSION_IDS: 'test-ext-id',
            RATE_LIMIT_HMAC_KEY: 'test-hmac-secret',
            GEMINI_API_KEY: 'AIza_batch_test'
        }, ctx);

        assert.equal(res.status, 200);
        const data = await res.json();
        assert.equal(data._guest.usage, 6);
        assert.equal(standalonePrepareSql.length, 0);
        assert.equal(batchedCalls.length, 2);
        assert.equal(batchedCalls[0].length, 5);
        assert.match(batchedCalls[0][1].sql, /SELECT user_id FROM users WHERE client_uuid = \?/);
        assert.match(batchedCalls[0][3].sql, /SELECT user_id FROM users WHERE client_uuid = \?/);
        assert.equal(waitUntilPromises.length, 1);

        await Promise.all(waitUntilPromises);
        assert.equal(batchedCalls[1].length, 4);
        assert.match(batchedCalls[1][0].sql, /UPDATE users SET last_seen_at/);
        assert.match(batchedCalls[1][1].sql, /INSERT INTO velocity_events \(user_id, ip_hash, model, mode, tokens\)/);
        assert.equal(batchedCalls[1][1].args[4], 33);
        assert.match(batchedCalls[1][2].sql, /INSERT INTO usage_stats/);
        assert.match(batchedCalls[1][3].sql, /INSERT INTO ip_usage_stats/);
    } finally {
        globalThis.fetch = prevFetch;
    }
});

test('executeModelChain forces thinkingLevel minimal for Gemini while buildGeminiRequestBody stays untouched', async () => {
    const basePayload = buildGeminiRequestBody({
        max_tokens: 256,
        messages: [{ role: 'user', content: 'Hi' }]
    });
    assert.equal(basePayload.generationConfig.thinkingConfig, undefined);

    let sentPayload = null;
    const result = await executeModelChain({
        modelChain: [{ provider: 'gemini', model: 'gemini-3.5-flash-lite' }],
        groqBody: { max_tokens: 256, messages: [{ role: 'user', content: 'Hi' }] },
        isAutoModel: true,
        orderedGroqKeys: [],
        orderedGeminiKeys: ['AIza_minimal_test'],
        cooldowns: new Map(),
        fetchImpl: async (_url, init) => {
            sentPayload = JSON.parse(init.body);
            return new Response(JSON.stringify({
                candidates: [{ content: { parts: [{ text: 'Minimal thinking reply' }] } }],
                usageMetadata: { totalTokenCount: 11 }
            }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
    });

    assert.equal(result.finalModel, 'gemini-3.5-flash-lite');
    assert.deepEqual(sentPayload.generationConfig.thinkingConfig, { thinkingLevel: 'minimal' });
});
