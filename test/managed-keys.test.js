import test from 'node:test';
import assert from 'node:assert/strict';
import worker, {
    MANAGED_KEY_INITIAL_CREDITS_MICROUSD,
    MANAGED_MARKUP,
    MANAGED_MODEL_PRICING,
    calculateManagedCostMicroUsd,
    sha256Hex,
    verifyStandardWebhookSignature
} from '../cloudflare-worker/worker.js';
import { OpenAICompatibleService } from '../src/background/ai/providers/openai.js';
import { getAIService } from '../src/background/ai-service.js';
import { normalizeProviderErrorMessage, redactSecrets } from '../src/background/ai/errors.js';
import { buildSafeErrorReport } from '../src/background/core/error-reporter.js';
import {
    ALL_MODELS,
    CHAT_WINDOW_MODELS,
    SNIPASK_MODELS_CACHE_KEY,
    SNIPASK_MODELS_CACHE_TTL_MS,
    getChatWindowModels,
    getMergedModelsWithCustom,
    isModelVisionSupported,
    refreshSnipaskModelsCache
} from '../src/background/models/models-config.js';
import { getModelBudget, setDynamicSnipaskModels } from '../src/background/ai/token-budget.js';
import { createRuntimeMessageListener } from '../src/background/handlers/runtime-router.js';

function createManagedDbMock() {
    const keys = new Map();
    const orderIds = new Map();
    const velocityEvents = [];

    return {
        keys,
        velocityEvents,
        prepare(sql) {
            return {
                bind(...params) {
                    return {
                        async first() {
                            if (sql.includes('SELECT') && sql.includes('FROM managed_keys') && sql.includes('WHERE key_hash = ?')) {
                                return keys.get(params[0]) || null;
                            }
                            if (sql.includes('SELECT COUNT(*) as count FROM managed_velocity_events')) {
                                const [keyHash, windowIso] = params;
                                const count = velocityEvents.filter(
                                    (ev) => ev.key_hash === keyHash && ev.requested_at > windowIso
                                ).length;
                                return { count };
                            }
                            if (sql.includes('UPDATE managed_keys') && sql.includes('RETURNING credits_microusd')) {
                                const [cost, tokens, keyHash] = params;
                                const row = keys.get(keyHash);
                                if (!row) return null;
                                row.credits_microusd = Math.max(0, row.credits_microusd - cost);
                                row.total_requests += 1;
                                row.total_tokens += tokens;
                                row.last_used_at = new Date().toISOString();
                                return { credits_microusd: row.credits_microusd };
                            }
                            return null;
                        },
                        async run() {
                            if (sql.includes('INSERT INTO managed_keys')) {
                                const [keyHash, keyPrefix, externalOrderId, credits] = params;
                                if (externalOrderId && orderIds.has(externalOrderId)) {
                                    return { meta: { changes: 0 } };
                                }
                                const record = {
                                    key_hash: keyHash,
                                    key_prefix: keyPrefix,
                                    external_order_id: externalOrderId,
                                    status: 'active',
                                    credits_microusd: credits,
                                    velocity_limit: 20,
                                    total_requests: 0,
                                    total_tokens: 0
                                };
                                keys.set(keyHash, record);
                                if (externalOrderId) {
                                    orderIds.set(externalOrderId, keyHash);
                                }
                                return { meta: { changes: 1 } };
                            }
                            if (sql.includes('UPDATE managed_keys SET status = \'revoked\'')) {
                                let changes = 0;
                                if (sql.includes('WHERE key_hash = ? OR external_order_id = ?')) {
                                    const [keyHash, orderId] = params;
                                    for (const row of keys.values()) {
                                        if (row.key_hash === keyHash || row.external_order_id === orderId) {
                                            row.status = 'revoked';
                                            row.credits_microusd = 0;
                                            changes += 1;
                                        }
                                    }
                                } else if (sql.includes('WHERE key_hash = ?')) {
                                    const row = keys.get(params[0]);
                                    if (row) {
                                        row.status = 'revoked';
                                        row.credits_microusd = 0;
                                        changes = 1;
                                    }
                                } else if (sql.includes('WHERE external_order_id = ?')) {
                                    const orderId = params[0];
                                    for (const row of keys.values()) {
                                        if (row.external_order_id === orderId) {
                                            row.status = 'revoked';
                                            row.credits_microusd = 0;
                                            changes += 1;
                                        }
                                    }
                                }
                                return { meta: { changes } };
                            }
                            if (sql.includes('INSERT INTO managed_velocity_events')) {
                                const [keyHash, model, tokens, costMicroUsd] = params;
                                velocityEvents.push({
                                    key_hash: keyHash,
                                    model,
                                    tokens,
                                    cost_microusd: costMicroUsd,
                                    requested_at: new Date().toISOString()
                                });
                                return { meta: { changes: 1 } };
                            }
                            if (sql.includes('DELETE FROM managed_velocity_events WHERE requested_at < ?')) {
                                const cutoff = params[0];
                                let removed = 0;
                                for (let i = velocityEvents.length - 1; i >= 0; i--) {
                                    if (velocityEvents[i].requested_at < cutoff) {
                                        velocityEvents.splice(i, 1);
                                        removed += 1;
                                    }
                                }
                                return { meta: { changes: removed } };
                            }
                            return { meta: { changes: 0 } };
                        }
                    };
                },
                async run() {
                    return { meta: { changes: 0 } };
                }
            };
        }
    };
}

async function signStandardWebhook({ webhookId, timestampSeconds, rawBody, secret }) {
    const rawSecret = secret.startsWith('whsec_') ? secret.slice('whsec_'.length) : secret;
    const secretBytes = Uint8Array.from(atob(rawSecret), (c) => c.charCodeAt(0));
    const key = await crypto.subtle.importKey(
        'raw',
        secretBytes,
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign']
    );
    const sigBuffer = await crypto.subtle.sign(
        'HMAC',
        key,
        new TextEncoder().encode(`${webhookId}.${timestampSeconds}.${rawBody}`)
    );
    return `v1,${btoa(String.fromCharCode(...new Uint8Array(sigBuffer)))}`;
}

function createWebhookSecret() {
    const bytes = new TextEncoder().encode('super-secret-dodo-webhook-key-32');
    return `whsec_${btoa(String.fromCharCode(...bytes))}`;
}

test('verifyStandardWebhookSignature validates Standard Webhooks HMAC-SHA256 and enforces 300s skew', async () => {
    const secret = createWebhookSecret();
    const webhookId = 'msg_test_123';
    const nowSeconds = 1_760_000_000;
    const rawBody = JSON.stringify({ type: 'license_key.created', data: { key: 'snip_test_abc' } });

    const validSig = await signStandardWebhook({
        webhookId,
        timestampSeconds: nowSeconds - 120,
        rawBody,
        secret
    });

    const okResult = await verifyStandardWebhookSignature({
        rawBody,
        headers: new Headers({
            'webhook-id': webhookId,
            'webhook-timestamp': String(nowSeconds - 120),
            'webhook-signature': `v1,invalid_old_sig ${validSig}`
        }),
        secret,
        nowSeconds
    });
    assert.equal(okResult.ok, true);

    const badSig = await verifyStandardWebhookSignature({
        rawBody,
        headers: new Headers({
            'webhook-id': webhookId,
            'webhook-timestamp': String(nowSeconds),
            'webhook-signature': 'v1,ZmFrZXNpZ25hdHVyZQ=='
        }),
        secret,
        nowSeconds
    });
    assert.equal(badSig.ok, false);
    assert.equal(badSig.code, 'INVALID_SIGNATURE');

    const staleSig = await signStandardWebhook({
        webhookId,
        timestampSeconds: nowSeconds - 301,
        rawBody,
        secret
    });
    const skewResult = await verifyStandardWebhookSignature({
        rawBody,
        headers: new Headers({
            'webhook-id': webhookId,
            'webhook-timestamp': String(nowSeconds - 301),
            'webhook-signature': staleSig
        }),
        secret,
        nowSeconds
    });
    assert.equal(skewResult.ok, false);
    assert.equal(skewResult.code, 'TIMESTAMP_OUT_OF_RANGE');
});

test('POST /billing/webhook bypasses extension origin check, verifies signature, enforces idempotency, and revokes keys', async () => {
    const db = createManagedDbMock();
    const secret = createWebhookSecret();
    const env = {
        DB: db,
        ALLOWED_EXTENSION_IDS: 'test-ext-id',
        DODO_WEBHOOK_SECRET: secret
    };

    const rawLicenseKey = 'dodo_live_key_9876543210';
    const paymentId = 'pay_order_1001';
    const nowSec = Math.floor(Date.now() / 1000);

    // 1. Invalid signature returns 401
    const badRes = await worker.fetch(new Request('https://worker.example.com/billing/webhook', {
        method: 'POST',
        headers: {
            'webhook-id': 'msg_bad',
            'webhook-timestamp': String(nowSec),
            'webhook-signature': 'v1,YmFk'
        },
        body: JSON.stringify({ type: 'license_key.created', data: { key: rawLicenseKey, payment_id: paymentId } })
    }), env);
    assert.equal(badRes.status, 401);

    // 2. Valid license_key.created without Origin or X-Extension-Id inserts $5.00 hashed key
    const createPayload = JSON.stringify({
        type: 'license_key.created',
        data: { key: rawLicenseKey, payment_id: paymentId }
    });
    const createSig = await signStandardWebhook({
        webhookId: 'msg_1',
        timestampSeconds: nowSec,
        rawBody: createPayload,
        secret
    });
    const createRes = await worker.fetch(new Request('https://worker.example.com/billing/webhook', {
        method: 'POST',
        headers: {
            'webhook-id': 'msg_1',
            'webhook-timestamp': String(nowSec),
            'webhook-signature': createSig
        },
        body: createPayload
    }), env);
    assert.equal(createRes.status, 200);
    assert.deepEqual(await createRes.json(), { received: true });

    const expectedHash = await sha256Hex(rawLicenseKey);
    const storedKey = db.keys.get(expectedHash);
    assert.ok(storedKey, 'Key should be inserted by SHA-256 hash');
    assert.equal(storedKey.key_prefix, rawLicenseKey.slice(0, 8));
    assert.equal(storedKey.external_order_id, paymentId);
    assert.equal(storedKey.credits_microusd, MANAGED_KEY_INITIAL_CREDITS_MICROUSD);
    assert.equal(storedKey.status, 'active');
    assert.equal(JSON.stringify(storedKey).includes(rawLicenseKey), false, 'Raw key must never be stored');

    // Simulate some usage before duplicate webhook delivery
    storedKey.credits_microusd = 4_250_000;

    // 3. Duplicate entitlement_grant.delivered for same payment_id is idempotent (ON CONFLICT DO NOTHING)
    const dupPayload = JSON.stringify({
        type: 'entitlement_grant.delivered',
        data: { license_key: rawLicenseKey, payment_id: paymentId }
    });
    const dupSig = await signStandardWebhook({
        webhookId: 'msg_2',
        timestampSeconds: nowSec,
        rawBody: dupPayload,
        secret
    });
    const dupRes = await worker.fetch(new Request('https://worker.example.com/billing/webhook', {
        method: 'POST',
        headers: {
            'webhook-id': 'msg_2',
            'webhook-timestamp': String(nowSec),
            'webhook-signature': dupSig
        },
        body: dupPayload
    }), env);
    assert.equal(dupRes.status, 200);
    assert.equal(db.keys.get(expectedHash).credits_microusd, 4_250_000, 'Idempotent insert must not reset balance');

    // 4. refund.succeeded revokes key by payment_id and zeroes credits
    const refundPayload = JSON.stringify({
        type: 'refund.succeeded',
        data: { payment_id: paymentId }
    });
    const refundSig = await signStandardWebhook({
        webhookId: 'msg_3',
        timestampSeconds: nowSec,
        rawBody: refundPayload,
        secret
    });
    const refundRes = await worker.fetch(new Request('https://worker.example.com/billing/webhook', {
        method: 'POST',
        headers: {
            'webhook-id': 'msg_3',
            'webhook-timestamp': String(nowSec),
            'webhook-signature': refundSig
        },
        body: refundPayload
    }), env);
    assert.equal(refundRes.status, 200);
    assert.equal(db.keys.get(expectedHash).status, 'revoked');
    assert.equal(db.keys.get(expectedHash).credits_microusd, 0);
});

test('calculateManagedCostMicroUsd computes 3x markup micro-USD costs accurately', () => {
    assert.equal(MANAGED_MARKUP, 3);
    assert.deepEqual(MANAGED_MODEL_PRICING['gemini-3.5-flash-lite'], {
        name: 'Gemini 3.5 Flash Lite',
        supportsVision: true,
        contextWindow: 1000000,
        inputMicroUsdPerToken: 0.30,
        outputMicroUsdPerToken: 2.50
    });
    assert.deepEqual(MANAGED_MODEL_PRICING['gemini-4-hydrogen'], {
        name: 'Gemini 4 Hydrogen',
        supportsVision: true,
        contextWindow: 1000000,
        inputMicroUsdPerToken: 1.50,
        outputMicroUsdPerToken: 7.50,
        thinkingLevel: 'low'
    });
    assert.deepEqual(MANAGED_MODEL_PRICING['gemini-4-neon'], {
        name: 'Gemini 4 Neon',
        supportsVision: true,
        contextWindow: 1000000,
        inputMicroUsdPerToken: 3.00,
        outputMicroUsdPerToken: 15.00,
        thinkingLevel: 'low'
    });
    assert.deepEqual(MANAGED_MODEL_PRICING['gemini-4-carbon'], {
        name: 'Gemini 4 Carbon',
        supportsVision: true,
        contextWindow: 1000000,
        inputMicroUsdPerToken: 4.00,
        outputMicroUsdPerToken: 20.00,
        thinkingLevel: 'medium'
    });

    // (1000 * 0.30 + 200 * 2.50) * 3 = (300 + 500) * 3 = 2400 microUSD
    assert.equal(calculateManagedCostMicroUsd('gemini-3.5-flash-lite', 1000, 200), 2400);
    // (1000 * 1.50 + 200 * 7.50) * 3 = (1500 + 1500) * 3 = 9000 microUSD
    assert.equal(calculateManagedCostMicroUsd('gemini-4-hydrogen', 1000, 200), 9000);
    // (1000 * 3.00 + 200 * 15.00) * 3 = (3000 + 3000) * 3 = 18000 microUSD
    assert.equal(calculateManagedCostMicroUsd('gemini-4-neon', 1000, 200), 18000);
    // (1000 * 4.00 + 200 * 20.00) * 3 = (4000 + 4000) * 3 = 24000 microUSD
    assert.equal(calculateManagedCostMicroUsd('gemini-4-carbon', 1000, 200), 24000);
    // Floor at 1 microUSD
    assert.equal(calculateManagedCostMicroUsd('gemini-3.5-flash-lite', 0, 0), 1);
});

test('POST /v1/chat/completions and GET /v1/balance enforce auth, credits, rate limit, PAID_GEMINI_API_KEY, and expose balance header', async () => {
    const db = createManagedDbMock();
    const rawKey = 'snip_managed_secret_key_001';
    const keyHash = await sha256Hex(rawKey);
    db.keys.set(keyHash, {
        key_hash: keyHash,
        key_prefix: rawKey.slice(0, 8),
        external_order_id: 'pay_99',
        status: 'active',
        credits_microusd: 5_000_000,
        velocity_limit: 2,
        total_requests: 0,
        total_tokens: 0
    });

    const env = {
        DB: db,
        ALLOWED_EXTENSION_IDS: 'test-ext-id',
        PAID_GEMINI_API_KEY: 'AIza_PAID_ONLY_KEY',
        GEMINI_API_KEY: 'AIza_FREE_GUEST_KEY_MUST_NOT_BE_USED'
    };

    const prevFetch = globalThis.fetch;
    const upstreamCalls = [];
    try {
        globalThis.fetch = async (url, init) => {
            upstreamCalls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
            return new Response(JSON.stringify({
                candidates: [{ content: { parts: [{ text: 'Managed Gemini reply' }] } }],
                usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 200, totalTokenCount: 1200 }
            }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        };

        // 1. CORS preflight exposes Authorization and X-SnipAsk-Balance-Usd
        const preflight = await worker.fetch(new Request('https://worker.example.com/v1/chat/completions', {
            method: 'OPTIONS',
            headers: { Origin: 'chrome-extension://test-ext-id' }
        }), env);
        assert.equal(preflight.status, 200);
        assert.match(preflight.headers.get('Access-Control-Allow-Headers') || '', /Authorization/);
        assert.equal(preflight.headers.get('Access-Control-Expose-Headers'), 'X-SnipAsk-Balance-Usd');

        // 2. Reject invalid key with 401
        const badKeyRes = await worker.fetch(new Request('https://worker.example.com/v1/chat/completions', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Origin': 'chrome-extension://test-ext-id',
                'X-Extension-Id': 'test-ext-id',
                'Authorization': 'Bearer wrong_key'
            },
            body: JSON.stringify({ model: 'gemini-3.5-flash-lite', messages: [{ role: 'user', content: 'Hi' }] })
        }), env);
        assert.equal(badKeyRes.status, 401);

        // 3. Valid request routes via PAID_GEMINI_API_KEY and deducts cost
        const okRes = await worker.fetch(new Request('https://worker.example.com/v1/chat/completions', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Origin': 'chrome-extension://test-ext-id',
                'X-Extension-Id': 'test-ext-id',
                'Authorization': `Bearer ${rawKey}`
            },
            body: JSON.stringify({
                model: 'gemini-3.5-flash-lite',
                messages: [{ role: 'user', content: 'Explain this' }],
                max_tokens: 512,
                temperature: 0.3
            })
        }), env);
        assert.equal(okRes.status, 200);
        const okJson = await okRes.json();
        assert.equal(okJson.choices[0].message.content, 'Managed Gemini reply');
        assert.equal(upstreamCalls.length, 1);
        assert.equal(upstreamCalls[0].headers['x-goog-api-key'], 'AIza_PAID_ONLY_KEY');
        assert.equal(okRes.headers.get('X-SnipAsk-Balance-Usd'), '4.9976');
        assert.equal(db.keys.get(keyHash).credits_microusd, 5_000_000 - 2400);

        // 4. Reject non-allowlisted model with 400
        const badModelRes = await worker.fetch(new Request('https://worker.example.com/v1/chat/completions', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Origin': 'chrome-extension://test-ext-id',
                'X-Extension-Id': 'test-ext-id',
                'Authorization': `Bearer ${rawKey}`
            },
            body: JSON.stringify({ model: 'gemini-2.5-pro', messages: [{ role: 'user', content: 'Hi' }] })
        }), env);
        assert.equal(badModelRes.status, 400);

        // 5. GET /v1/balance returns current balance and total_requests
        const balRes = await worker.fetch(new Request('https://worker.example.com/v1/balance', {
            method: 'GET',
            headers: {
                'Origin': 'chrome-extension://test-ext-id',
                'X-Extension-Id': 'test-ext-id',
                'Authorization': `Bearer ${rawKey}`
            }
        }), env);
        assert.equal(balRes.status, 200);
        assert.deepEqual(await balRes.json(), {
            status: 'active',
            balance_usd: 4.9976,
            total_requests: 1
        });

        // 6. Velocity limit (limit=2): second succeeds, third returns 429
        const secondRes = await worker.fetch(new Request('https://worker.example.com/v1/chat/completions', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Origin': 'chrome-extension://test-ext-id',
                'X-Extension-Id': 'test-ext-id',
                'Authorization': `Bearer ${rawKey}`
            },
            body: JSON.stringify({ model: 'gemini-4-hydrogen', messages: [{ role: 'user', content: 'Hi' }] })
        }), env);
        assert.equal(secondRes.status, 200);

        const rateLimitedRes = await worker.fetch(new Request('https://worker.example.com/v1/chat/completions', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Origin': 'chrome-extension://test-ext-id',
                'X-Extension-Id': 'test-ext-id',
                'Authorization': `Bearer ${rawKey}`
            },
            body: JSON.stringify({ model: 'gemini-3.5-flash-lite', messages: [{ role: 'user', content: 'Hi' }] })
        }), env);
        assert.equal(rateLimitedRes.status, 429);

        // 7. Scheduled cleanup removes managed_velocity_events older than 1 hour
        db.velocityEvents.push({
            key_hash: keyHash,
            model: 'gemini-3.5-flash-lite',
            tokens: 10,
            cost_microusd: 10,
            requested_at: new Date(Date.now() - 2 * 3600 * 1000).toISOString()
        });
        assert.equal(db.velocityEvents.length, 3);
        await worker.scheduled({}, env, {});
        assert.equal(db.velocityEvents.length, 2);

        // 8. Exhausted credits returns 402
        db.keys.get(keyHash).credits_microusd = 0;
        const emptyRes = await worker.fetch(new Request('https://worker.example.com/v1/chat/completions', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Origin': 'chrome-extension://test-ext-id',
                'X-Extension-Id': 'test-ext-id',
                'Authorization': `Bearer ${rawKey}`
            },
            body: JSON.stringify({ model: 'gemini-3.5-flash-lite', messages: [{ role: 'user', content: 'Hi' }] })
        }), env);
        assert.equal(emptyRes.status, 402);
        const emptyJson = await emptyRes.json();
        assert.equal(emptyJson.code, 'INSUFFICIENT_CREDITS');
        assert.equal(emptyJson.error, 'Insufficient credits. Buy a new $5 Snip & Ask Key to continue.');
    } finally {
        globalThis.fetch = prevFetch;
    }
});

test('OpenAICompatibleService respects supportsStreaming: false even when onDelta is supplied', async () => {
    const prevFetch = globalThis.fetch;
    const prevChrome = globalThis.chrome;
    const fetchCalls = [];

    try {
        globalThis.chrome = { runtime: { id: 'ext-runtime-id-123' } };
        globalThis.fetch = async (url, init) => {
            fetchCalls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
            return new Response(JSON.stringify({
                model: 'gemini-3.5-flash-lite',
                choices: [{ message: { role: 'assistant', content: 'Non-streamed managed reply' } }],
                usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
            }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        };

        const directService = new OpenAICompatibleService('snip_key_123', 'snipask:gemini-3.5-flash-lite', 'short', null, null, {
            apiEndpoint: 'https://snip-ask-guest.saurav04042004.workers.dev/v1/chat/completions',
            providerName: 'Snip & Ask (Managed)',
            headers: { 'X-Extension-Id': 'ext-runtime-id-123' },
            supportsStreaming: false
        });
        assert.equal(directService.supportsStreaming, false);

        const deltas = [];
        const res1 = await directService.chat([{ role: 'user', content: 'Hello' }], null, (d) => deltas.push(d));
        assert.equal(res1.text, 'Non-streamed managed reply');
        assert.equal(deltas.length, 0);
        assert.equal(fetchCalls[0].body.stream, undefined);
        assert.equal(fetchCalls[0].headers['X-Extension-Id'], 'ext-runtime-id-123');

        // Also test factory wiring via getAIService
        const factoryService = getAIService('snip_key_123', 'snipask:gemini-4-hydrogen', 'short');
        assert.equal(factoryService.supportsStreaming, false);
        assert.equal(factoryService.headers['X-Extension-Id'], 'ext-runtime-id-123');
        const res2 = await factoryService.chat([{ role: 'user', content: 'Hello factory' }], null, (d) => deltas.push(d));
        assert.equal(res2.text, 'Non-streamed managed reply');
        assert.equal(fetchCalls[1].body.model, 'gemini-4-hydrogen');
        assert.equal(fetchCalls[1].body.stream, undefined);
    } finally {
        globalThis.fetch = prevFetch;
        globalThis.chrome = prevChrome;
    }
});

test('Snip & Ask 401/402 error messages and snipaskKey secret redaction work properly', async () => {
    const emptyMsg = normalizeProviderErrorMessage(
        { status: 402, ok: false, headers: { get: () => null } },
        { code: 'INSUFFICIENT_CREDITS', error: 'Insufficient credits' },
        'Snip & Ask (Managed)'
    );
    assert.equal(
        emptyMsg,
        'Your Snip & Ask balance is empty. Buy a new $5 credit pack at sauravchourasia.me/snip-and-ask/#pricing'
    );

    const invalidMsg = normalizeProviderErrorMessage(
        { status: 401, ok: false, headers: { get: () => null } },
        { code: 'INVALID_KEY', error: 'Invalid or revoked key.' },
        'Snip & Ask (Managed)'
    );
    assert.equal(
        invalidMsg,
        'Invalid or revoked key. If you just purchased, wait 5 seconds and try again.'
    );

    const secretKey = 'dodo_secret_license_123456';
    assert.equal(
        redactSecrets(`Failed with key ${secretKey}`, [secretKey]),
        'Failed with key [REDACTED]'
    );

    const report = await buildSafeErrorReport(
        { errorMessage: `Request failed for ${secretKey}`, model: 'snipask:gemini-3.5-flash-lite' },
        { snipaskKey: secretKey, enabledProviders: { snipask: true } },
        '2.0.2'
    );
    assert.equal(report.errorMessage.includes(secretKey), false);
    assert.equal(report.errorMessage, 'Request failed for [REDACTED]');
    assert.equal(report.authMode, 'byok');

    const busyMsg = normalizeProviderErrorMessage(
        { status: 503, ok: false, headers: { get: () => null } },
        {
            code: 'UPSTREAM_UNAVAILABLE',
            error: 'This model is temporarily busy. Try again in a few seconds, or switch to Gemini 3.5 Flash-Lite.'
        },
        'Snip & Ask (Managed)'
    );
    assert.equal(
        busyMsg,
        'This model is temporarily busy. Try again in a few seconds, or switch to Gemini 3.5 Flash-Lite.'
    );
});

test('Managed /v1/chat/completions never deducts credits on upstream 429/503/network/empty failures', async () => {
    const db = createManagedDbMock();
    const rawKey = 'snip_managed_no_deduct_key';
    const keyHash = await sha256Hex(rawKey);
    db.keys.set(keyHash, {
        key_hash: keyHash,
        key_prefix: rawKey.slice(0, 8),
        external_order_id: 'pay_no_deduct',
        status: 'active',
        credits_microusd: 5_000_000,
        velocity_limit: 20,
        total_requests: 0,
        total_tokens: 0
    });

    const env = {
        DB: db,
        ALLOWED_EXTENSION_IDS: 'test-ext-id',
        PAID_GEMINI_API_KEY: 'AIza_PAID_ONLY_KEY'
    };

    const makeReq = () => new Request('https://worker.example.com/v1/chat/completions', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Origin': 'chrome-extension://test-ext-id',
            'X-Extension-Id': 'test-ext-id',
            'Authorization': `Bearer ${rawKey}`
        },
        body: JSON.stringify({
            model: 'gemini-4-hydrogen',
            messages: [{ role: 'user', content: 'Hi' }]
        })
    });

    const prevFetch = globalThis.fetch;
    try {
        // 1. Upstream 429
        globalThis.fetch = async () => new Response(JSON.stringify({ error: { message: 'RESOURCE_EXHAUSTED' } }), { status: 429 });
        const res429 = await worker.fetch(makeReq(), env);
        assert.equal(res429.status, 503);
        const json429 = await res429.json();
        assert.equal(json429.error, 'This model is temporarily busy. Try again in a few seconds, or switch to Gemini 3.5 Flash-Lite.');
        assert.equal(db.keys.get(keyHash).credits_microusd, 5_000_000);
        assert.equal(db.keys.get(keyHash).total_requests, 0);

        // 2. Upstream 503
        globalThis.fetch = async () => new Response(JSON.stringify({ error: { message: 'Service Unavailable' } }), { status: 503 });
        const res503 = await worker.fetch(makeReq(), env);
        assert.equal(res503.status, 503);
        const json503 = await res503.json();
        assert.equal(json503.error, 'This model is temporarily busy. Try again in a few seconds, or switch to Gemini 3.5 Flash-Lite.');
        assert.equal(db.keys.get(keyHash).credits_microusd, 5_000_000);
        assert.equal(db.keys.get(keyHash).total_requests, 0);

        // 3. Upstream network error
        globalThis.fetch = async () => { throw new Error('Network connection lost'); };
        const resNet = await worker.fetch(makeReq(), env);
        assert.equal(resNet.status, 503);
        const jsonNet = await resNet.json();
        assert.equal(jsonNet.error, 'This model is temporarily busy. Try again in a few seconds, or switch to Gemini 3.5 Flash-Lite.');
        assert.equal(db.keys.get(keyHash).credits_microusd, 5_000_000);
        assert.equal(db.keys.get(keyHash).total_requests, 0);

        // 4. Upstream 200 with unusable empty content
        globalThis.fetch = async () => new Response(JSON.stringify({
            candidates: [{ content: { parts: [{ text: '' }] } }],
            usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 0, totalTokenCount: 100 }
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        const resEmpty = await worker.fetch(makeReq(), env);
        assert.equal(resEmpty.status, 502);
        assert.equal(db.keys.get(keyHash).credits_microusd, 5_000_000);
        assert.equal(db.keys.get(keyHash).total_requests, 0);
        assert.equal(db.velocityEvents.length, 0);
    } finally {
        globalThis.fetch = prevFetch;
    }
});

test('Guest HARD_CAP and NETWORK_DAILY_LIMIT messages promote BYOK and Snip & Ask Key without "free BYOK", and manifest is bumped to 2.0.4', async () => {
    const { readFileSync } = await import('node:fs');
    const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
    assert.equal(manifest.version, '2.0.4');

    const createGuestDb = ({ userUsage = 0, ipUsage = 0 } = {}) => ({
        prepare(sql) {
            return {
                bind() {
                    return {
                        async first() {
                            if (sql.includes('FROM users u')) {
                                return {
                                    user_id: 1,
                                    role_id: 'guest',
                                    role_daily: 100,
                                    role_velocity: 10
                                };
                            }
                            if (sql.includes('FROM usage_stats')) {
                                return { usage_count: userUsage };
                            }
                            if (sql.includes('FROM ip_usage_stats')) {
                                return { usage_count: ipUsage };
                            }
                            return { count: 0, usage_count: 0 };
                        },
                        async run() {
                            return { meta: { changes: 1 } };
                        }
                    };
                }
            };
        }
    });

    const sendGuestReq = (db) => worker.fetch(new Request('https://worker.example.com/', {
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
            _meta: { clientUuid: 'u1', deviceFingerprint: 'fp1' }
        })
    }), {
        DB: db,
        ALLOWED_EXTENSION_IDS: 'test-ext-id',
        RATE_LIMIT_HMAC_KEY: 'test-hmac-secret',
        GROQ_API_KEY: 'gsk_test'
    });

    const hardCapRes = await sendGuestReq(createGuestDb({ userUsage: 100, ipUsage: 0 }));
    assert.equal(hardCapRes.status, 429);
    const hardCapData = await hardCapRes.json();
    assert.equal(hardCapData.code, 'HARD_CAP');
    assert.equal(
        hardCapData.message,
        'Daily Guest limit reached. Add your own API key (BYOK), or grab a $5 one-time Snip & Ask Key in the popup for Gemini 4 frontier models, higher limits, no login & no expiry.'
    );
    assert.doesNotMatch(hardCapData.message, /free BYOK/i);

    const networkCapRes = await sendGuestReq(createGuestDb({ userUsage: 0, ipUsage: 500 }));
    assert.equal(networkCapRes.status, 429);
    const networkCapData = await networkCapRes.json();
    assert.equal(networkCapData.code, 'NETWORK_DAILY_LIMIT');
    assert.equal(
        networkCapData.message,
        'Guest capacity for this network is exhausted for today. Add your own API key (BYOK), or grab a $5 one-time Snip & Ask Key in the popup for Gemini 4 frontier models, higher limits, no login & no expiry.'
    );
    assert.doesNotMatch(networkCapData.message, /free BYOK/i);
});

test('Popup UI wires Snip & Ask Key ($5) button, footer Support icon, and conditional API Keys callout', async () => {
    const { readFileSync } = await import('node:fs');
    const popupHtml = readFileSync(new URL('../src/popup/popup.html', import.meta.url), 'utf8');
    const popupJs = readFileSync(new URL('../src/popup/popup.js', import.meta.url), 'utf8');
    const popupCss = readFileSync(new URL('../src/popup/popup.css', import.meta.url), 'utf8');

    assert.match(popupHtml, /id="managedKeyBtn"[\s\S]*title="Get a \$5 one-time Snip & Ask Key"[\s\S]*Snip & Ask Key \(\$5\)/);
    assert.equal(popupHtml.includes('Buy me a coffee'), false);
    assert.match(popupHtml, /class="footer"[\s\S]*id="supportBtn"/);
    assert.match(popupHtml, /id="supportSection"[\s\S]*Support the Project[\s\S]*GitHub Sponsor[\s\S]*PayPal[\s\S]*UPI ID/);
    assert.match(popupHtml, /id="managedKeyCallout"[\s\S]*Don't want to manage your own API keys\?[\s\S]*https:\/\/sauravchourasia\.me\/snip-and-ask\/#pricing[\s\S]*Get a \$5 one-time Snip & Ask Key →/);
    assert.doesNotMatch(popupHtml, /free BYOK/i);
    assert.doesNotMatch(popupJs, /free BYOK/i);
    assert.match(popupCss, /\.managed-key-callout/);
    assert.match(popupJs, /MANAGED_KEYS_PRICING_URL = 'https:\/\/sauravchourasia\.me\/snip-and-ask\/#pricing'/);
    assert.match(popupJs, /updateManagedKeyCallout/);
    assert.match(popupJs, /savedValues\.snipaskKey/);
    assert.match(popupHtml, /id="dismissByokAutoWarning"/);
    assert.match(popupCss, /\.byok-auto-dismiss-btn/);
    assert.match(popupJs, /byokAutoWarningDismissed/);
    assert.match(popupJs, /dismissByokAutoWarning/);
});

test('worker GET /v1/models syncs from MANAGED_MODEL_PRICING, sets cache/CORS headers, and rejects non-GET with 405', async () => {
    const env = { ALLOWED_EXTENSION_IDS: 'test-ext-id' };

    const preflightRes = await worker.fetch(new Request('https://worker.example.com/v1/models', {
        method: 'OPTIONS',
        headers: { Origin: 'chrome-extension://test-ext-id' }
    }), env);
    assert.equal(preflightRes.status, 200);
    assert.equal(preflightRes.headers.get('Access-Control-Allow-Origin'), 'chrome-extension://test-ext-id');

    const getRes = await worker.fetch(new Request('https://worker.example.com/v1/models', {
        method: 'GET',
        headers: { Origin: 'chrome-extension://test-ext-id' }
    }), env);
    assert.equal(getRes.status, 200);
    assert.equal(getRes.headers.get('Cache-Control'), 'public, max-age=300');
    assert.equal(getRes.headers.get('Access-Control-Allow-Origin'), 'chrome-extension://test-ext-id');

    const payload = await getRes.json();
    const expectedModels = Object.entries(MANAGED_MODEL_PRICING).map(([id, cfg]) => ({
        id,
        name: cfg.name,
        supportsVision: cfg.supportsVision !== false,
        contextWindow: cfg.contextWindow || 128000
    }));
    assert.deepEqual(payload, { models: expectedModels });
    assert.equal(payload.models.length, 4);
    for (const modelEntry of payload.models) {
        assert.deepEqual(Object.keys(modelEntry).sort(), ['contextWindow', 'id', 'name', 'supportsVision']);
    }

    const postRes = await worker.fetch(new Request('https://worker.example.com/v1/models', {
        method: 'POST',
        headers: { Origin: 'chrome-extension://test-ext-id' },
        body: '{}'
    }), env);
    assert.equal(postRes.status, 405);
});

test('dynamic snipaskModelsCache merges into model catalogs, respects TTL/diff broadcasts, and falls back to 2 defaults', async () => {
    // 1. Offline / missing cache falls back to the 2 built-in defaults
    const offlineMerged = getMergedModelsWithCustom(ALL_MODELS, {}, null);
    assert.deepEqual(
        offlineMerged.snipask.map((m) => m.value),
        ['snipask:gemini-3.5-flash-lite', 'snipask:gemini-4-hydrogen']
    );

    const corruptMerged = getMergedModelsWithCustom(CHAT_WINDOW_MODELS, {}, { models: [{ id: '', name: '' }, null] });
    assert.deepEqual(
        corruptMerged.snipask.map((m) => m.value),
        ['snipask:gemini-3.5-flash-lite', 'snipask:gemini-4-hydrogen']
    );

    // 2. Valid cache overrides static catalog and drives vision/budget lookups
    const sampleCache = {
        fetchedAt: 1000,
        models: [
            { id: 'gemini-3.5-flash-lite', name: 'Gemini 3.5 Flash Lite', supportsVision: true, contextWindow: 1000000 },
            { id: 'nova-text-only', name: 'Nova Text Only', supportsVision: false, contextWindow: 256000 },
            { id: 'hydrogen-future', name: 'Hydrogen Future', supportsVision: true, contextWindow: 500000 }
        ]
    };
    const mergedWithDynamic = getMergedModelsWithCustom(ALL_MODELS, {}, sampleCache);
    assert.deepEqual(
        mergedWithDynamic.snipask.map((m) => m.value),
        ['snipask:gemini-3.5-flash-lite', 'snipask:nova-text-only', 'snipask:hydrogen-future']
    );
    assert.equal(isModelVisionSupported('snipask:nova-text-only', null, sampleCache), false);
    assert.equal(isModelVisionSupported('snipask:hydrogen-future', null, sampleCache), true);
    assert.equal(isModelVisionSupported('snipask:completely-unknown', null, sampleCache), true);

    setDynamicSnipaskModels(sampleCache);
    assert.equal(getModelBudget('snipask:nova-text-only').contextWindow, 256000);
    assert.equal(getModelBudget('snipask:unknown-future-model').contextWindow, 128000);
    setDynamicSnipaskModels(null);

    // 3. refreshSnipaskModelsCache validates entries, respects 6h TTL, and broadcasts only on change
    const storageState = {};
    const runtimeMessages = [];
    const tabMessages = [];
    const mockChrome = {
        runtime: {
            id: 'test-ext-id',
            async sendMessage(msg) { runtimeMessages.push(msg); }
        },
        tabs: {
            query(_q, cb) { cb([{ id: 7 }]); },
            async sendMessage(tabId, msg) { tabMessages.push({ tabId, msg }); }
        },
        storage: {
            local: {
                async get(keys) {
                    const out = {};
                    for (const k of keys) out[k] = storageState[k];
                    return out;
                },
                async set(vals) {
                    Object.assign(storageState, vals);
                }
            }
        }
    };

    const t0 = 1_700_000_000_000;
    let fetchCalls = 0;
    const firstFetch = async () => {
        fetchCalls += 1;
        return new Response(JSON.stringify({
            models: [
                { id: 'gemini-3.5-flash-lite', name: 'Gemini 3.5 Flash Lite', supportsVision: true, contextWindow: 1000000 },
                { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', supportsVision: true, contextWindow: 1000000 },
                { id: 'invalid-no-name', name: '   ' },
                { id: 'gemini-4-pro', name: 'Gemini 4 Pro', supportsVision: true, contextWindow: 1000000 }
            ]
        }), { status: 200 });
    };

    const firstRes = await refreshSnipaskModelsCache({ fetchFn: firstFetch, chromeApi: mockChrome, now: t0 });
    assert.equal(firstRes.updated, true);
    assert.equal(firstRes.changed, true);
    assert.equal(fetchCalls, 1);
    assert.equal(storageState[SNIPASK_MODELS_CACHE_KEY].models.length, 3);
    assert.equal(runtimeMessages.length, 1);
    assert.equal(runtimeMessages[0].action, 'AVAILABLE_MODELS_CHANGED');
    assert.equal(tabMessages.length, 1);

    // Within 6h TTL: skipped with zero fetch
    const withinTtlRes = await refreshSnipaskModelsCache({
        fetchFn: firstFetch,
        chromeApi: mockChrome,
        now: t0 + SNIPASK_MODELS_CACHE_TTL_MS - 1000
    });
    assert.equal(withinTtlRes.fromCache, true);
    assert.equal(fetchCalls, 1);

    // After 6h TTL with identical model list: updates fetchedAt but does NOT re-broadcast
    const afterTtlSameRes = await refreshSnipaskModelsCache({
        fetchFn: firstFetch,
        chromeApi: mockChrome,
        now: t0 + SNIPASK_MODELS_CACHE_TTL_MS + 1000
    });
    assert.equal(afterTtlSameRes.updated, true);
    assert.equal(afterTtlSameRes.changed, false);
    assert.equal(fetchCalls, 2);
    assert.equal(runtimeMessages.length, 1, 'Unchanged list must not re-broadcast AVAILABLE_MODELS_CHANGED');
    assert.equal(storageState[SNIPASK_MODELS_CACHE_KEY].fetchedAt, t0 + SNIPASK_MODELS_CACHE_TTL_MS + 1000);

    // getChatWindowModels sees the dynamic model when snipask is active
    const origChrome = globalThis.chrome;
    globalThis.chrome = mockChrome;
    try {
        const chatModels = await getChatWindowModels(
            { snipask: true },
            {},
            {},
            false,
            { snipaskKey: 'snip_test_123' },
            storageState[SNIPASK_MODELS_CACHE_KEY]
        );
        assert.ok(chatModels.some((m) => m.value === 'snipask:gemini-4-pro'));
    } finally {
        globalThis.chrome = origChrome;
    }
});

test('MOVE_SIDEPANEL_TO_POPUP prefers active injectable tab over stale session.activeTabId and falls back on restricted tabs', async () => {
    const origChrome = globalThis.chrome;
    const sentToTabs = [];
    const sidePanelCloseCalls = [];
    const sidePanelSetOptionsCalls = [];

    let currentActiveTab = { id: 202, windowId: 9, url: 'https://developer.chrome.com/docs' };
    const tabsById = {
        101: { id: 101, windowId: 9, url: 'https://stale-original-tab.example.com' },
        202: currentActiveTab,
        303: { id: 303, windowId: 9, url: 'chrome://extensions/' }
    };

    const mockStorage = {};
    globalThis.chrome = {
        tabs: {
            async query() { return [currentActiveTab]; },
            async get(id) { return tabsById[id] || null; },
            async sendMessage(tabId, msg) {
                sentToTabs.push({ tabId, msg });
                return { success: true };
            }
        },
        sidePanel: {
            async close(opts) { sidePanelCloseCalls.push(opts); },
            async setOptions(opts) { sidePanelSetOptionsCalls.push(opts); }
        },
        storage: {
            local: {
                async get(keys) {
                    const out = {};
                    if (Array.isArray(keys)) keys.forEach((k) => { out[k] = mockStorage[k]; });
                    return out;
                },
                async set(vals) { Object.assign(mockStorage, vals); }
            }
        },
        scripting: { async executeScript() {} },
        runtime: { sendMessage: async () => {} }
    };

    const listener = createRuntimeMessageListener();
    const dispatchPopout = (session) => new Promise((resolve) => {
        listener({ action: 'MOVE_SIDEPANEL_TO_POPUP', session }, {}, resolve);
    });

    try {
        // Case 1: User switched to an injectable HTTPS tab (202) after opening Side Panel on tab 101
        const res1 = await dispatchPopout({ activeTabId: 101, windowId: 9, chatHistory: [] });
        assert.equal(res1.success, true);
        const openCall1 = sentToTabs.find((c) => c.msg?.action === 'OPEN_FLOATING_CHAT_SESSION');
        assert.equal(openCall1.tabId, 202);
        assert.equal(openCall1.msg.session.activeTabId, 202);
        assert.ok(sidePanelCloseCalls.some((c) => c.windowId === 9));
        assert.ok(sidePanelSetOptionsCalls.some((c) => c.tabId === 101 && c.enabled === false));

        // Case 2: Active tab is restricted (chrome://extensions/), so fall back to session.activeTabId (101)
        sentToTabs.length = 0;
        currentActiveTab = tabsById[303];
        tabsById[202] = currentActiveTab;
        const res2 = await dispatchPopout({ activeTabId: 101, windowId: 9, chatHistory: [] });
        assert.equal(res2.success, true);
        const openCall2 = sentToTabs.find((c) => c.msg?.action === 'OPEN_FLOATING_CHAT_SESSION');
        assert.equal(openCall2.tabId, 101);
        assert.equal(openCall2.msg.session.activeTabId, 101);
    } finally {
        globalThis.chrome = origChrome;
    }
});

test('base-service prompts use clean UTF-8 em-dash and preview mock falls back to 2.0.4', async () => {
    const { readFileSync } = await import('node:fs');
    const baseService = readFileSync(new URL('../src/background/ai/base-service.js', import.meta.url), 'utf8');
    const previewMock = readFileSync(new URL('../scripts/preview-chrome-mock.js', import.meta.url), 'utf8');

    assert.equal(baseService.includes('â€”'), false);
    assert.equal(baseService.includes('—'), true);
    assert.equal(previewMock.includes("'2.0.3'"), false);
    assert.equal(previewMock.includes("'2.0.4'"), true);
});

test('managed Gemini requests attach model-specific thinkingConfig.thinkingLevel and omit it for flash-lite', async () => {
    const db = createManagedDbMock();
    const rawKey = 'snip_managed_thinking_test_key';
    const keyHash = await sha256Hex(rawKey);
    db.keys.set(keyHash, {
        key_hash: keyHash,
        key_prefix: rawKey.slice(0, 8),
        external_order_id: 'pay_thinking_01',
        status: 'active',
        credits_microusd: 5_000_000,
        velocity_limit: 20,
        total_requests: 0,
        total_tokens: 0
    });

    const env = {
        DB: db,
        ALLOWED_EXTENSION_IDS: 'test-ext-id',
        PAID_GEMINI_API_KEY: 'AIza_PAID_ONLY_KEY'
    };

    const prevFetch = globalThis.fetch;
    const upstreamPayloads = [];
    try {
        globalThis.fetch = async (url, init) => {
            upstreamPayloads.push({ url, body: JSON.parse(init.body) });
            return new Response(JSON.stringify({
                candidates: [{ content: { parts: [{ text: 'ok' }] } }],
                usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, totalTokenCount: 120 }
            }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        };

        const cases = [
            { model: 'gemini-3.5-flash-lite', expectedThinkingLevel: undefined },
            { model: 'gemini-4-hydrogen', expectedThinkingLevel: 'low' },
            { model: 'gemini-4-neon', expectedThinkingLevel: 'low' },
            { model: 'gemini-4-carbon', expectedThinkingLevel: 'medium' }
        ];

        for (const { model, expectedThinkingLevel } of cases) {
            const res = await worker.fetch(new Request('https://worker.example.com/v1/chat/completions', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Origin': 'chrome-extension://test-ext-id',
                    'X-Extension-Id': 'test-ext-id',
                    'Authorization': `Bearer ${rawKey}`
                },
                body: JSON.stringify({
                    model,
                    messages: [{ role: 'user', content: 'Test thinking config' }],
                    max_tokens: 256,
                    temperature: 0.2
                })
            }), env);
            assert.equal(res.status, 200, `Expected 200 for ${model}`);
        }

        assert.equal(upstreamPayloads.length, cases.length);
        cases.forEach(({ model, expectedThinkingLevel }, idx) => {
            const genConfig = upstreamPayloads[idx].body.generationConfig;
            assert.equal(genConfig.temperature, 0.2);
            assert.equal(genConfig.maxOutputTokens, 256);
            if (expectedThinkingLevel === undefined) {
                assert.equal('thinkingConfig' in genConfig, false, `${model} must omit thinkingConfig`);
            } else {
                assert.deepEqual(genConfig.thinkingConfig, { thinkingLevel: expectedThinkingLevel }, `${model} thinkingLevel mismatch`);
            }
        });
    } finally {
        globalThis.fetch = prevFetch;
    }
});

test('Gemini thoughtsTokenCount is included in completion_tokens and billed at outputMicroUsdPerToken * MANAGED_MARKUP', async () => {
    const db = createManagedDbMock();
    const rawKey = 'snip_managed_thoughts_billing_key';
    const keyHash = await sha256Hex(rawKey);
    const startingCredits = 5_000_000;
    db.keys.set(keyHash, {
        key_hash: keyHash,
        key_prefix: rawKey.slice(0, 8),
        external_order_id: 'pay_thoughts_01',
        status: 'active',
        credits_microusd: startingCredits,
        velocity_limit: 20,
        total_requests: 0,
        total_tokens: 0
    });

    const env = {
        DB: db,
        ALLOWED_EXTENSION_IDS: 'test-ext-id',
        PAID_GEMINI_API_KEY: 'AIza_PAID_ONLY_KEY'
    };

    const model = 'gemini-4-hydrogen';
    const pricing = MANAGED_MODEL_PRICING[model];
    const promptTokenCount = 100;
    const candidatesTokenCount = 200;
    const thoughtsTokenCount = 300;
    const expectedCompletionTokens = candidatesTokenCount + thoughtsTokenCount;
    const expectedCostMicroUsd = Math.round(
        (promptTokenCount * pricing.inputMicroUsdPerToken +
            expectedCompletionTokens * pricing.outputMicroUsdPerToken) *
        MANAGED_MARKUP
    );

    const prevFetch = globalThis.fetch;
    try {
        globalThis.fetch = async () => new Response(JSON.stringify({
            candidates: [{
                content: {
                    parts: [
                        { text: 'internal reasoning', thought: true },
                        { text: 'Final answer' }
                    ]
                }
            }],
            usageMetadata: {
                promptTokenCount,
                candidatesTokenCount,
                thoughtsTokenCount,
                totalTokenCount: promptTokenCount + candidatesTokenCount + thoughtsTokenCount
            }
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });

        const res = await worker.fetch(new Request('https://worker.example.com/v1/chat/completions', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Origin': 'chrome-extension://test-ext-id',
                'X-Extension-Id': 'test-ext-id',
                'Authorization': `Bearer ${rawKey}`
            },
            body: JSON.stringify({
                model,
                messages: [{ role: 'user', content: 'Think and answer' }]
            })
        }), env);

        assert.equal(res.status, 200);
        const body = await res.json();
        assert.equal(body.choices[0].message.content, 'Final answer');
        assert.equal(body.usage.prompt_tokens, promptTokenCount);
        assert.equal(body.usage.completion_tokens, expectedCompletionTokens);
        assert.equal(db.keys.get(keyHash).credits_microusd, startingCredits - expectedCostMicroUsd);
    } finally {
        globalThis.fetch = prevFetch;
    }
});
