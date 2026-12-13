import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
    ALL_MODELS,
    BYOK_AUTO_MODEL,
    isModelVisionSupported
} from '../src/background/models/models-config.js';
import { getModelProvider } from '../src/background/models/model-routing.js';
import { getMissingConfigMessage } from '../src/popup/modules/model-validation.js';
import {
    FREE_PROVIDER_PRIORITY,
    MAX_BYOK_AUTO_ATTEMPTS,
    NO_VISION_OCR_NOTE,
    PAID_PROVIDER_PRIORITY,
    buildByokAutoPlan,
    classifyByokAutoFailure,
    executeByokAutoChain,
    hasProviderHostPermission,
    summarizeByokAutoBanner
} from '../src/background/models/byok-auto.js';
import {
    handleAIRequest,
    handleContinueChat,
    handleMultiImageRequest,
    handleProviderConfigCheck
} from '../src/background/handlers/request-handlers.js';

function createChromeEnv(storageData, grantedOrigins = []) {
    const granted = new Set(grantedOrigins);
    let requestCalled = false;
    return {
        get requestCalled() {
            return requestCalled;
        },
        chrome: {
            runtime: { id: 'test-extension-id' },
            storage: {
                local: {
                    get(keys, cb) {
                        const out = {};
                        const keyList = !keys ? Object.keys(storageData) : (Array.isArray(keys) ? keys : [keys]);
                        for (const key of keyList) {
                            if (key in storageData) out[key] = storageData[key];
                        }
                        if (typeof cb === 'function') {
                            cb(out);
                            return;
                        }
                        return Promise.resolve(out);
                    },
                    set(values, cb) {
                        Object.assign(storageData, values);
                        if (typeof cb === 'function') {
                            cb();
                            return;
                        }
                        return Promise.resolve();
                    }
                }
            },
            permissions: {
                async contains({ origins }) {
                    return Array.isArray(origins) && origins.every((o) => granted.has(o));
                },
                async request() {
                    requestCalled = true;
                    return false;
                }
            }
        }
    };
}

test('every built-in model in ALL_MODELS has explicit supportsVision boolean and unknown custom models default false', () => {
    for (const [provider, models] of Object.entries(ALL_MODELS)) {
        for (const model of models) {
            assert.equal(
                typeof model.supportsVision,
                'boolean',
                `${provider}:${model.value} missing boolean supportsVision`
            );
        }
    }

    assert.equal(isModelVisionSupported('cerebras:gpt-oss-120b'), false);
    assert.equal(isModelVisionSupported('openai/gpt-oss-20b'), false);
    assert.equal(isModelVisionSupported('qwen/qwen3.8-27b'), true);
    assert.equal(isModelVisionSupported('gemini-3.8-flash'), true);
    assert.equal(isModelVisionSupported('deepseek:deepseek-flash'), true);
    assert.equal(isModelVisionSupported('ollama:qwen3-coder'), false);
    assert.equal(isModelVisionSupported('ollama:llava'), true);
    assert.equal(isModelVisionSupported('ollama:custom-local-model'), false);
});

test('BYOK Auto prioritizes free/local providers before paid providers and separates Z.AI free vs paid models', () => {
    const enabledProviders = {
        ollama: true,
        groq: true,
        cerebras: true,
        openrouter: true,
        google: true,
        zai: true,
        openai: true,
        deepseek: true,
        moonshot: true,
        meta: true,
        snipask: true
    };
    const storage = {
        ollamaHost: 'http://localhost:11434',
        groqKey: 'gsk_test_123456',
        cerebrasKey: 'csk_test_123456',
        openrouterKey: 'sk-or-test-123456',
        geminiKey: 'AIzaTestKey12345678901234',
        zaiKey: 'zai_test_key_123456',
        openaiKey: 'sk-proj-test_123456',
        deepseekKey: 'sk-ds-test_123456',
        moonshotKey: 'sk-ms-test_123456',
        metaKey: 'meta_test_key_123456',
        snipaskKey: 'sa_test_key_123456'
    };

    const plan = buildByokAutoPlan({
        enabledProviders,
        enabledModels: {},
        hiddenModels: {},
        customSavedModels: {
            openrouter: [{ value: 'openrouter:anthropic/claude-paid', name: 'Claude Paid', enabled: true, isCustom: true }]
        },
        storage,
        track: 'text'
    });

    const firstPaidIdx = plan.candidates.findIndex((c) => c.isPaid);
    assert.ok(firstPaidIdx > 0, 'Free candidates exist before paid candidates');
    for (let i = 0; i < firstPaidIdx; i++) {
        assert.equal(plan.candidates[i].isPaid, false, `Candidate ${plan.candidates[i].value} should be free`);
    }
    for (let i = firstPaidIdx; i < plan.candidates.length; i++) {
        assert.equal(plan.candidates[i].isPaid, true, `Candidate ${plan.candidates[i].value} should be paid`);
    }

    const freeProviderSeq = [];
    for (const c of plan.candidates.slice(0, firstPaidIdx)) {
        if (freeProviderSeq[freeProviderSeq.length - 1] !== c.provider) {
            freeProviderSeq.push(c.provider);
        }
    }
    assert.deepEqual(freeProviderSeq, FREE_PROVIDER_PRIORITY);

    const paidTail = plan.candidates.slice(firstPaidIdx).map((c) => c.provider);
    for (const p of PAID_PROVIDER_PRIORITY) {
        assert.ok(paidTail.includes(p), `Paid tier includes ${p}`);
    }
    assert.equal(paidTail[paidTail.length - 1], 'snipask', 'Snip & Ask prepaid balance stays dead last');

    const bannerPaid = summarizeByokAutoBanner({ enabledProviders, storage });
    assert.equal(bannerPaid.hasFreeProviders, true);
    assert.equal(bannerPaid.hasPaidProviders, true);

    const bannerFreeOnly = summarizeByokAutoBanner({
        enabledProviders: { ollama: true, groq: true },
        storage: { ollamaHost: 'http://localhost:11434', groqKey: 'gsk_test_123456' }
    });
    assert.equal(bannerFreeOnly.hasFreeProviders, true);
    assert.equal(bannerFreeOnly.hasPaidProviders, false);
    assert.deepEqual(bannerFreeOnly.providerLabels, ['Ollama (Local)', 'Groq']);

    const bannerSnipAskOnly = summarizeByokAutoBanner({
        enabledProviders: { groq: false, snipask: true },
        storage: { snipaskKey: 'sa_test_123456' }
    });
    assert.equal(bannerSnipAskOnly.hasFreeProviders, false);
    assert.equal(bannerSnipAskOnly.hasPaidProviders, true);
});

test('High-confidence OCR orders text-only models first within a provider before falling back to vision models', () => {
    const plan = buildByokAutoPlan({
        enabledProviders: { groq: true, google: true },
        enabledModels: {
            'openai/gpt-oss-20b': true,
            'openai/gpt-oss-120b': true,
            'qwen/qwen3.8-27b': true,
            'gemini-3.8-flash': true
        },
        storage: {
            groqKey: 'gsk_test_123456',
            geminiKey: 'AIzaTestKey12345678901234'
        },
        track: 'text'
    });

    const groqCandidates = plan.candidates.filter((c) => c.provider === 'groq');
    const firstGroqVisionIdx = groqCandidates.findIndex((c) => c.supportsVision);
    const lastGroqTextIdx = groqCandidates.reduce((acc, c, i) => (!c.supportsVision ? i : acc), -1);
    assert.ok(lastGroqTextIdx >= 0 && firstGroqVisionIdx > lastGroqTextIdx, 'Groq text-only models precede Groq vision models');
    assert.ok(
        plan.candidates.findIndex((c) => c.provider === 'google') >
        plan.candidates.findIndex((c) => c.value === 'qwen/qwen3.8-27b'),
        'Falls back across Groq vision models before moving to Gemini'
    );
});

test('Low-confidence OCR filters strictly to vision models and degrades gracefully to OCR text when 0 vision models exist', async () => {
    const visionPlan = buildByokAutoPlan({
        enabledProviders: { cerebras: true, groq: true, google: true },
        storage: {
            cerebrasKey: 'csk_test_123',
            groqKey: 'gsk_test_123',
            geminiKey: 'AIzaTestKey12345678901234'
        },
        track: 'vision'
    });
    assert.equal(visionPlan.candidates.some((c) => !c.supportsVision), false, 'Vision chain excludes text-only models');
    assert.equal(visionPlan.candidates.some((c) => c.provider === 'cerebras'), false, 'Cerebras excluded from vision chain');

    // Text-only provider (Cerebras) with non-empty OCR text degrades gracefully
    const degradedPlan = buildByokAutoPlan({
        enabledProviders: { cerebras: true },
        storage: { cerebrasKey: 'csk_test_123' },
        track: 'vision',
        ocrText: 'Error 404: Module not found'
    });
    assert.equal(degradedPlan.track, 'text-degraded');
    assert.equal(degradedPlan.degradedNotice, NO_VISION_OCR_NOTE);
    assert.ok(degradedPlan.candidates.length > 0);

    // Text-only provider with EMPTY OCR text returns actionable error
    const emptyErrorPlan = buildByokAutoPlan({
        enabledProviders: { cerebras: true },
        storage: { cerebrasKey: 'csk_test_123' },
        track: 'vision',
        ocrText: '   '
    });
    assert.equal(emptyErrorPlan.candidates.length, 0);
    assert.match(emptyErrorPlan.error, /No vision model is enabled/i);

    // End-to-end handleAIRequest with Cerebras-only and low-confidence OCR fallback text
    const origChrome = globalThis.chrome;
    const origFetch = globalThis.fetch;
    const env = createChromeEnv({
        selectedModel: BYOK_AUTO_MODEL,
        selectedMode: 'short',
        enabledProviders: { cerebras: true },
        cerebrasKey: 'csk_test_secret_123'
    }, ['https://api.cerebras.ai/*']);
    globalThis.chrome = env.chrome;
    globalThis.fetch = async () => new Response(JSON.stringify({
        model: 'gpt-oss-120b',
        choices: [{ message: { content: 'Check your import path.' } }],
        usage: { total_tokens: 20 }
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });

    try {
        const res = await new Promise((resolve) => {
            handleAIRequest('BASE64IMG', 'image', BYOK_AUTO_MODEL, resolve, 30, 'short', null, 'BASE64IMG', 'Error: Cannot find module');
        });
        assert.equal(res.success, true);
        assert.equal(res.usedOCR, true);
        assert.equal(res.degradedNotice, NO_VISION_OCR_NOTE);
        assert.ok(res.answer.startsWith(`*${NO_VISION_OCR_NOTE}*`));
        assert.match(res.responseModel, /Cerebras/);
    } finally {
        globalThis.chrome = origChrome;
        globalThis.fetch = origFetch;
    }
});

test('Provider-level skip on 401/402/missing optional permission/offline Ollama vs model-level skip on 429/404/400', async () => {
    // 1. Optional permission missing -> never calls chrome.permissions.request(), skips Cerebras -> hits Groq
    const origChrome = globalThis.chrome;
    const origFetch = globalThis.fetch;
    const env = createChromeEnv({
        selectedModel: BYOK_AUTO_MODEL,
        enabledProviders: { cerebras: true, groq: true, google: true, deepseek: true },
        cerebrasKey: 'csk_secret_key',
        groqKey: 'gsk_secret_key',
        geminiKey: 'AIzaSecretGeminiKey1234567890',
        deepseekKey: 'sk-ds-secret-123456'
    }, [
        // Missing https://api.cerebras.ai/* intentionally!
        'https://api.deepseek.com/*'
    ]);
    globalThis.chrome = env.chrome;

    assert.equal(await hasProviderHostPermission('cerebras', { cerebrasKey: 'csk' }), false);
    assert.equal(await hasProviderHostPermission('deepseek', { deepseekKey: 'sk' }), true);
    assert.equal(env.requestCalled, false, 'Must never call chrome.permissions.request from background');

    // 2. Unit test provider-skip vs model-skip in executeByokAutoChain
    const attempted = [];
    const chainResult = await executeByokAutoChain({
        candidates: [
            { provider: 'ollama', value: 'ollama:qwen3-coder', name: 'Qwen 3 Coder', supportsVision: false },
            { provider: 'ollama', value: 'ollama:gemma4', name: 'Gemma 4', supportsVision: true },
            { provider: 'cerebras', value: 'cerebras:gpt-oss-120b', name: 'Cerebras GPT OSS', supportsVision: false },
            { provider: 'groq', value: 'openai/gpt-oss-20b', name: 'GPT OSS 20B', supportsVision: false },
            { provider: 'groq', value: 'openai/gpt-oss-120b', name: 'GPT OSS 120B', supportsVision: false },
            { provider: 'groq', value: 'llama-3.3-70b-versatile', name: 'Llama 3.3 70B', supportsVision: false },
            { provider: 'deepseek', value: 'deepseek:deepseek-flash', name: 'DeepSeek Flash', supportsVision: true },
            { provider: 'google', value: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash', supportsVision: true }
        ],
        storage: { ollamaHost: 'http://localhost:11434' },
        checkPermission: async (provider) => provider !== 'cerebras',
        askCandidate: async (candidate) => {
            attempted.push(candidate.value);
            if (candidate.provider === 'ollama') {
                throw new Error('Ollama Error: Failed to fetch'); // Offline Ollama -> skip ALL Ollama models!
            }
            if (candidate.value === 'openai/gpt-oss-20b') {
                const err = new Error('Rate limit reached on Groq');
                err.status = 429; // Model-level skip -> advance to next Groq model
                throw err;
            }
            if (candidate.value === 'openai/gpt-oss-120b') {
                const err = new Error('Model not found');
                err.status = 404; // Model-level skip -> advance to llama-3.3-70b-versatile
                throw err;
            }
            if (candidate.value === 'llama-3.3-70b-versatile') {
                const err = new Error('Invalid Groq API key');
                err.status = 401; // Provider-level skip
                throw err;
            }
            if (candidate.provider === 'deepseek') {
                const err = new Error('Insufficient balance');
                err.status = 402; // Provider-level skip
                throw err;
            }
            return { text: 'Answered by Gemini!', model: 'gemini-3.8-flash', tokenUsage: { totalTokens: 12 } };
        }
    });

    assert.equal(chainResult.candidate.value, 'gemini-3.8-flash');
    assert.deepEqual(attempted, [
        'ollama:qwen3-coder',          // skipped remaining ollama:gemma4!
        'openai/gpt-oss-20b',          // 429 -> model skip
        'openai/gpt-oss-120b',         // 404 -> model skip
        'llama-3.3-70b-versatile',     // 401 -> provider skip
        'deepseek:deepseek-flash',     // 402 -> provider skip
        'gemini-3.8-flash'             // success!
    ]);

    assert.equal(classifyByokAutoFailure(Object.assign(new Error('bad'), { status: 400 }), 'google'), 'skip-model');
    assert.equal(classifyByokAutoFailure(Object.assign(new Error('auth'), { status: 403 }), 'openai'), 'skip-provider');

    globalThis.chrome = origChrome;
    globalThis.fetch = origFetch;
});

test('Attempt cap, AbortError immediate stop, explicit non-Auto isolation, and streaming safety', async () => {
    // 1. Attempt cap stops at MAX_BYOK_AUTO_ATTEMPTS
    const tenCandidates = Array.from({ length: 12 }, (_, i) => ({
        provider: 'groq',
        value: `model-${i}`,
        name: `Model ${i}`,
        supportsVision: false
    }));
    let capCalls = 0;
    await assert.rejects(
        () => executeByokAutoChain({
            candidates: tenCandidates,
            checkPermission: async () => true,
            askCandidate: async () => {
                capCalls += 1;
                const err = new Error('Service unavailable');
                err.status = 503;
                throw err;
            }
        }),
        /Auto Mode \(BYOK\) could not complete after 7 attempt/
    );
    assert.equal(capCalls, MAX_BYOK_AUTO_ATTEMPTS);

    // 2. AbortError stops immediately with no fallback
    const controller = new AbortController();
    let abortCalls = 0;
    await assert.rejects(
        () => executeByokAutoChain({
            candidates: tenCandidates,
            signal: controller.signal,
            checkPermission: async () => true,
            askCandidate: async () => {
                abortCalls += 1;
                controller.abort();
                const err = new Error('Request cancelled.');
                err.name = 'AbortError';
                throw err;
            }
        }),
        /Request cancelled/
    );
    assert.equal(abortCalls, 1);

    // 3. Streaming safety: never fail over if any delta was already emitted
    let streamCalls = 0;
    const chunks = [];
    await assert.rejects(
        () => executeByokAutoChain({
            candidates: tenCandidates.slice(0, 3),
            checkPermission: async () => true,
            onDelta: (c) => chunks.push(c),
            askCandidate: async (_cand, onDelta) => {
                streamCalls += 1;
                onDelta('Partial ');
                const err = new Error('Stream dropped mid-response');
                err.status = 503;
                throw err;
            }
        }),
        /Stream dropped mid-response/
    );
    assert.equal(streamCalls, 1, 'Never retries another model after partial streaming output');
    assert.equal(chunks.join(''), 'Partial ');

    // 4. Explicit model NEVER falls back across providers; Snip & Ask non-streaming works in streaming handler
    const origChrome = globalThis.chrome;
    const origFetch = globalThis.fetch;
    const fetchedUrls = [];
    const env = createChromeEnv({
        selectedModel: 'openai/gpt-oss-20b',
        enabledProviders: { groq: true, snipask: true },
        enabledModels: {
            'openai/gpt-oss-20b': true,
            'openai/gpt-oss-120b': true,
            'qwen/qwen3.8-27b': false,
            'meta-models/muse-spark-open': false,
            'minimaxai/minimax-m2.7': false,
            'llama-3.3-70b-versatile': false,
            'llama-3.1-8b-instant': false
        },
        groqKey: 'gsk_secret_123456',
        snipaskKey: 'sa_secret_123456'
    });
    globalThis.chrome = env.chrome;
    globalThis.fetch = async (url, init) => {
        fetchedUrls.push(String(url));
        const body = JSON.parse(init.body);
        if (String(url).includes('api.groq.com')) {
            return new Response(JSON.stringify({ error: { message: 'Overloaded' } }), { status: 503 });
        }
        assert.equal(body.stream, undefined, 'snipask supportsStreaming: false must not send stream: true');
        return new Response(JSON.stringify({
            model: 'gemini-3.5-flash-lite',
            choices: [{ message: { content: 'Managed fallback answer' } }],
            usage: { total_tokens: 15 }
        }), { status: 200 });
    };

    try {
        // Explicit model: must fail on Groq without falling back to Snip & Ask
        const explicitRes = await new Promise((resolve) => {
            handleAIRequest('Hello', 'text', 'openai/gpt-oss-20b', resolve, null, 'short');
        });
        assert.equal(explicitRes.success, false);
        assert.equal(fetchedUrls.length, 1);

        // CHECK_PROVIDER_CONFIG recognizes byok:auto in BYOK mode
        const cfgRes = await new Promise((resolve) => {
            handleProviderConfigCheck({ model: BYOK_AUTO_MODEL }, resolve);
        });
        assert.equal(cfgRes.success, true);
        assert.equal(cfgRes.isConfigured, true);
        assert.equal(cfgRes.isGuestMode, false);

        // BYOK Auto CONTINUE_CHAT falls back from Groq 503 to Snip & Ask (non-streaming inside streaming port)
        const streamedRes = await new Promise((resolve) => {
            handleContinueChat({
                model: BYOK_AUTO_MODEL,
                history: [{ role: 'user', content: 'Follow up question' }]
            }, resolve, null, () => {});
        });
        assert.equal(streamedRes.success, true);
        assert.equal(streamedRes.selectedModel, BYOK_AUTO_MODEL);
        assert.equal(streamedRes.resolvedProvider, 'snipask');
        assert.equal(streamedRes.answer, 'Managed fallback answer');
        assert.match(streamedRes.responseModel, /Snip & Ask Key/);

        // BYOK Auto multi-image fails gracefully if Guest Mode tries calling byok:auto
        env.chrome.storage.local.set({ enabledProviders: { groq: false, snipask: false }, groqKey: '', snipaskKey: '' });
        const guestReject = await new Promise((resolve) => {
            handleMultiImageRequest(['AAA'], BYOK_AUTO_MODEL, 'Describe', resolve, 'short');
        });
        assert.equal(guestReject.success, false);
        assert.match(guestReject.error, /BYOK Auto mode requires/i);
    } finally {
        globalThis.chrome = origChrome;
        globalThis.fetch = origFetch;
    }
});

test('getModelProvider and getMissingConfigMessage support byok:auto without a Groq key', () => {
    assert.equal(getModelProvider(BYOK_AUTO_MODEL), 'auto');

    assert.equal(getMissingConfigMessage(BYOK_AUTO_MODEL, {
        enabledProviders: { groq: false, google: true },
        geminiKey: 'AIza-test-key'
    }), null);

    assert.equal(getMissingConfigMessage(BYOK_AUTO_MODEL, {
        enabledProviders: { groq: false, openai: true },
        openaiKey: 'sk-test-key'
    }), null);

    assert.equal(getMissingConfigMessage(BYOK_AUTO_MODEL, {
        enabledProviders: { groq: false, snipask: true },
        snipaskKey: 'sa-test-key'
    }), null);

    assert.equal(getMissingConfigMessage(BYOK_AUTO_MODEL, {
        enabledProviders: { groq: false, ollama: true },
        ollamaHost: 'http://localhost:11434'
    }), null);

    // Without explicit enabledProviders, non-Groq saved keys should also validate cleanly
    assert.equal(getMissingConfigMessage(BYOK_AUTO_MODEL, { geminiKey: 'AIza-test-key' }), null);

    // Fails clearly when no enabled provider has a valid credential
    assert.equal(
        getMissingConfigMessage(BYOK_AUTO_MODEL, {
            enabledProviders: { groq: false, google: false },
            geminiKey: 'AIza-test-key'
        }),
        'Please enable a provider and add an API key in Settings'
    );
    assert.equal(
        getMissingConfigMessage(BYOK_AUTO_MODEL, {
            enabledProviders: { groq: true, ollama: true },
            ollamaHost: 'https://evil.example.com'
        }),
        'Please enable a provider and add an API key in Settings'
    );
});

test('manifest.json description has clean UTF-8 em-dash, no mojibake, no BOM, and stays <= 132 chars', () => {
    const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    const rawBytes = readFileSync(resolve(rootDir, 'manifest.json'));
    assert.equal(rawBytes[0] === 0xEF && rawBytes[1] === 0xBB && rawBytes[2] === 0xBF, false);

    const rawText = rawBytes.toString('utf8');
    const manifest = JSON.parse(rawText);
    assert.equal(manifest.description.includes('â€”'), false);
    assert.equal(manifest.description.includes('\u2014'), true);
    assert.ok(manifest.description.length <= 132, `Description too long: ${manifest.description.length}`);
});
