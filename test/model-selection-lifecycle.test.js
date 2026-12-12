import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import {
    MODEL_REFRESH_KEYS,
    createStorageChangeListener,
    hasModelRefreshChange
} from '../src/background/core/storage-sync.js';
import {
    GroqService,
    isGroqVisionModel,
    resolveGroqAutoCandidates
} from '../src/background/ai/providers/groq.js';
import { handleContinueChat } from '../src/background/handlers/request-handlers.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const root = resolve(__dirname, '..');

function createMockElement(tagName) {
    const el = {
        tagName: String(tagName || 'div').toUpperCase(),
        style: {
            setProperty() {},
            removeProperty() {}
        },
        dataset: {},
        attrs: {},
        children: [],
        listeners: {},
        _classes: new Set(),
        _value: '',
        _innerHTML: '',
        disabled: false,
        title: '',
        scrollHeight: 0,
        scrollTop: 0,
        clientHeight: 100,
        classList: {
            add: (...names) => names.forEach((n) => el._classes.add(n)),
            remove: (...names) => names.forEach((n) => el._classes.delete(n)),
            contains: (n) => el._classes.has(n)
        },
        setAttribute(k, v) { el.attrs[k] = String(v); },
        removeAttribute(k) { delete el.attrs[k]; },
        getAttribute(k) { return el.attrs[k]; },
        addEventListener(type, fn) {
            if (!el.listeners[type]) el.listeners[type] = [];
            el.listeners[type].push(fn);
        },
        attachShadow() {
            const shadowRoot = createMockElement('shadow-root');
            el.shadow = shadowRoot;
            return shadowRoot;
        },
        getBoundingClientRect() {
            return { top: 50, left: 50, width: 480, height: 580 };
        },
        focus() {},
        appendChild(child) {
            el.children.push(child);
            if (el.tagName === 'SELECT' && child.tagName === 'OPTION' && child.selected) {
                el._value = child.value;
            }
            if (el.tagName === 'SELECT' && el.children.length === 1 && !el._value) {
                el._value = child.value;
            }
            return child;
        },
        append(...nodes) {
            nodes.forEach((n) => el.appendChild(n));
        },
        remove() {},
        querySelector(selector) {
            if (selector === '#typing-indicator') {
                return el.children.find((c) => c.id === 'typing-indicator') || null;
            }
            if (selector === '.stop-btn') {
                return createMockElement('button');
            }
            return null;
        },
        querySelectorAll() { return []; },
        closest() { return null; },
        get lastElementChild() {
            return el.children[el.children.length - 1] || null;
        },
        get options() {
            return el.children.filter((c) => c.tagName === 'OPTION');
        },
        get value() {
            return el._value;
        },
        set value(next) {
            const str = String(next);
            const hasOption = el.children.some((c) => c.value === str);
            if (el.tagName === 'SELECT' && el.children.length > 0 && !hasOption) {
                el._value = '';
                return;
            }
            el._value = str;
            el.children.forEach((c) => {
                c.selected = c.value === str;
            });
        },
        get innerHTML() {
            return el._innerHTML;
        },
        set innerHTML(val) {
            el._innerHTML = String(val);
            if (val === '') {
                el.children = [];
                el._value = '';
            }
        }
    };
    return el;
}

function loadContentChatEnv({ chromeSendMessage }) {
    const mockDocument = {
        createElement: (tag) => createMockElement(tag),
        body: createMockElement('body'),
        addEventListener() {}
    };
    const context = {
        SNIP_ASK_DESIGN: { cssVars: () => '' },
        innerWidth: 1280,
        innerHeight: 800,
        addEventListener() {},
        document: mockDocument,
        crypto: globalThis.crypto,
        console,
        setTimeout,
        clearTimeout,
        requestAnimationFrame: (fn) => setTimeout(fn, 0),
        cancelAnimationFrame: (id) => clearTimeout(id),
        Promise,
        Array,
        Object,
        String,
        Number,
        Boolean,
        Set,
        Map,
        Date,
        Math,
        Error,
        JSON,
        chrome: {
            runtime: {
                lastError: null,
                getURL: (p) => `chrome-extension://test/${p}`,
                sendMessage: chromeSendMessage,
                connect: () => { throw new Error('no stream in test'); }
            }
        },
        WindowManager: {
            windows: [],
            pendingResponses: 0,
            isSidebarMode: () => false,
            refreshLayout() {},
            onResponseReceived() {},
            beginResponseBatch() {},
            resolveResponseBatch() {}
        }
    };
    context.window = context;
    context.self = context;

    const files = [
        'src/content/ui-helpers.js',
        'src/content/chat/message-utils.js',
        'src/content/chat/render-utils.js',
        'src/content/chat/regeneration.js',
        'src/content/chat/compare.js',
        'src/content/chat/session-state.js',
        'src/content/chat/floating-chat-ui.js'
    ];
    vm.createContext(context);
    for (const relPath of files) {
        const code = readFileSync(resolve(root, relPath), 'utf8');
        vm.runInContext(code, context, { filename: relPath });
    }
    vm.runInContext('this.FloatingChatUI = FloatingChatUI;', context);
    return context;
}

test('groq:auto is preserved across initial snip -> follow-up CONTINUE_CHAT while bubble displays responseModel', async () => {
    const sentMessages = [];
    let followUpCount = 0;

    const env = loadContentChatEnv({
        chromeSendMessage: (msg, cb) => {
            sentMessages.push(msg);
            if (msg.action === 'GET_CHAT_WINDOW_MODELS') {
                const res = {
                    success: true,
                    isGuestMode: true,
                    models: [
                        { value: 'groq:auto', name: 'Auto' },
                        { value: 'openai/gpt-oss-20b', name: 'GPT OSS 20B' },
                        { value: 'openai/gpt-oss-120b', name: 'GPT OSS 120B' },
                        { value: 'qwen/qwen3.8-27b', name: 'Qwen 3.8 27B' }
                    ]
                };
                if (cb) cb(res);
                return Promise.resolve(res);
            }
            if (msg.action === 'GET_CONTENT_PREFS') {
                const res = {
                    success: true,
                    values: { selectedModel: 'groq:auto', selectedMode: 'short' }
                };
                if (cb) cb(res);
                return Promise.resolve(res);
            }
            if (msg.action === 'CONTINUE_CHAT') {
                followUpCount += 1;
                const resolved = followUpCount === 1 ? 'openai/gpt-oss-20b' : 'openai/gpt-oss-120b';
                const res = {
                    success: true,
                    answer: `Answer ${followUpCount}`,
                    model: resolved,
                    responseModel: resolved,
                    selectedModel: msg.model,
                    guestInfo: { model: resolved }
                };
                if (cb) cb(res);
                return Promise.resolve(res);
            }
            const ok = { success: true };
            if (cb) cb(ok);
            return Promise.resolve(ok);
        }
    });

    const initialApiResponse = {
        success: true,
        answer: 'Initial answer',
        model: 'openai/gpt-oss-20b',
        responseModel: 'openai/gpt-oss-20b',
        selectedModel: 'groq:auto',
        initialUserMessage: 'OCR extracted text',
        usedOCR: true,
        base64Image: 'abc123',
        guestInfo: { model: 'openai/gpt-oss-20b' }
    };

    const initialSession = env.window.SnipAskSession.buildSessionFromApiResponse(initialApiResponse, {
        model: 'groq:auto',
        mode: 'short',
        isGuestMode: true
    });
    assert.equal(initialSession.currentModel, 'groq:auto');
    assert.equal(initialSession.chatHistory[1].model, 'openai/gpt-oss-20b');
    assert.equal(initialSession.chatHistory[1].metadata.selectedModel, 'groq:auto');
    assert.equal(initialSession.chatHistory[1].metadata.responseModel, 'openai/gpt-oss-20b');

    const ui = await env.FloatingChatUI.createFromSession(initialSession);
    assert.equal(ui.currentModel, 'groq:auto');
    assert.equal(ui.modelSelect.value, 'groq:auto');

    await ui.sendMessageDirect('First follow-up', 1, 'short');
    await ui.sendMessageDirect('Second follow-up', 1, 'short');

    const continueRequests = sentMessages.filter((m) => m.action === 'CONTINUE_CHAT');
    assert.equal(continueRequests.length, 2);
    assert.equal(continueRequests[0].model, 'groq:auto');
    assert.equal(continueRequests[1].model, 'groq:auto');

    assert.equal(ui.currentModel, 'groq:auto');
    assert.equal(ui.modelSelect.value, 'groq:auto');

    const assistantMsgs = ui.chatHistory.filter((m) => m.role === 'assistant');
    assert.equal(assistantMsgs[1].model, 'openai/gpt-oss-20b');
    assert.equal(assistantMsgs[1].metadata.selectedModel, 'groq:auto');
    assert.equal(assistantMsgs[2].model, 'openai/gpt-oss-120b');
    assert.equal(assistantMsgs[2].metadata.selectedModel, 'groq:auto');
});

test('handleContinueChat and GroqService support groq:auto in Guest Mode and BYOK (groqKey set, streaming & non-streaming)', async () => {
    const prevChrome = globalThis.chrome;
    const prevFetch = globalThis.fetch;

    try {
        const storageData = {
            selectedModel: 'groq:auto',
            selectedMode: 'short',
            guestInstanceId: 'snip-test-instance',
            deviceFingerprint: 'fp-test-fingerprint',
            fingerprintTimestamp: Date.now(),
            enabledProviders: { groq: true }
        };

        globalThis.chrome = {
            runtime: { id: 'test-ext-id' },
            storage: {
                local: {
                    get: (keys, cb) => {
                        const out = {};
                        const list = Array.isArray(keys) ? keys : [keys];
                        for (const k of list) {
                            if (Object.prototype.hasOwnProperty.call(storageData, k)) {
                                out[k] = storageData[k];
                            }
                        }
                        if (typeof cb === 'function') {
                            cb(out);
                            return;
                        }
                        return Promise.resolve(out);
                    },
                    set: (vals, cb) => {
                        Object.assign(storageData, vals);
                        if (typeof cb === 'function') {
                            cb();
                            return;
                        }
                        return Promise.resolve();
                    }
                }
            }
        };

        // 1. Guest Mode CONTINUE_CHAT with groq:auto
        const fetchCalls = [];
        globalThis.fetch = async (url, init) => {
            const body = JSON.parse(init.body);
            fetchCalls.push({ url, body });

            if (url.includes('workers.dev')) {
                return new Response(JSON.stringify({
                    choices: [{ message: { content: 'Guest auto reply' } }],
                    usage: { total_tokens: 12 },
                    _guest: { ok: true, model: 'openai/gpt-oss-20b', requestedModel: body._meta?.requestedModel }
                }), { status: 200, headers: { 'Content-Type': 'application/json' } });
            }

            if (url === 'https://api.groq.com/openai/v1/chat/completions') {
                if (body.stream) {
                    const sse = [
                        'data: {"model":"openai/gpt-oss-20b","choices":[{"delta":{"content":"Streamed "}}]}\n\n',
                        'data: {"model":"openai/gpt-oss-20b","choices":[{"delta":{"content":"auto"}}]}\n\n',
                        'data: {"choices":[{"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":2,"total_tokens":7}}\n\n',
                        'data: [DONE]\n\n'
                    ].join('');
                    return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
                }
                if (body.model === 'openai/gpt-oss-20b') {
                    return new Response(JSON.stringify({ error: { message: 'Rate limited' } }), {
                        status: 429,
                        headers: { 'Content-Type': 'application/json' }
                    });
                }
                return new Response(JSON.stringify({
                    model: body.model,
                    choices: [{ message: { content: 'BYOK auto reply' } }],
                    usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 }
                }), { status: 200, headers: { 'Content-Type': 'application/json' } });
            }

            throw new Error(`Unexpected fetch URL: ${url}`);
        };

        const guestRes = await new Promise((resolveResponse) => {
            handleContinueChat({
                model: 'groq:auto',
                history: [{ role: 'user', content: 'Hello guest auto' }]
            }, resolveResponse);
        });

        assert.equal(guestRes.success, true);
        assert.equal(guestRes.selectedModel, 'groq:auto');
        assert.equal(guestRes.responseModel, 'openai/gpt-oss-20b');
        assert.equal(fetchCalls[0].body.model, 'groq:auto');
        assert.equal(fetchCalls[0].body._meta.requestedModel, 'groq:auto');

        // 2. BYOK Mode (groqKey set), non-streaming CONTINUE_CHAT with groq:auto (never sends literal 'auto')
        storageData.groqKey = 'gsk_test_key_1234567890';
        const byokRes = await new Promise((resolveResponse) => {
            handleContinueChat({
                model: 'groq:auto',
                history: [{ role: 'user', content: 'Hello BYOK auto' }]
            }, resolveResponse);
        });

        assert.equal(byokRes.success, true);
        assert.equal(byokRes.selectedModel, 'groq:auto');
        assert.equal(byokRes.responseModel, 'openai/gpt-oss-120b');
        const groqNonStreamCalls = fetchCalls.filter((c) => c.url.includes('api.groq.com') && !c.body.stream);
        assert.equal(groqNonStreamCalls.some((c) => c.body.model === 'auto'), false);
        assert.deepEqual(groqNonStreamCalls.map((c) => c.body.model), ['openai/gpt-oss-20b', 'openai/gpt-oss-120b']);

        // 3. BYOK Mode (groqKey set), streaming CONTINUE_CHAT with groq:auto
        const deltas = [];
        const byokStreamRes = await new Promise((resolveResponse) => {
            handleContinueChat({
                model: 'groq:auto',
                history: [{ role: 'user', content: 'Stream BYOK auto' }]
            }, resolveResponse, null, (chunk) => deltas.push(chunk));
        });

        assert.equal(byokStreamRes.success, true);
        assert.equal(byokStreamRes.selectedModel, 'groq:auto');
        assert.equal(byokStreamRes.responseModel, 'openai/gpt-oss-20b');
        assert.equal(deltas.join(''), 'Streamed auto');

        // 4. Image messages with groq:auto route to qwen/qwen3.8-27b; text-only Groq models strip image_url parts
        assert.deepEqual(resolveGroqAutoCandidates([{ role: 'user', content: 'hi' }]), [
            'openai/gpt-oss-20b',
            'openai/gpt-oss-120b',
            'qwen/qwen3.8-27b'
        ]);
        assert.deepEqual(resolveGroqAutoCandidates([{
            role: 'user',
            content: [
                { type: 'text', text: 'read this' },
                { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AAA' } }
            ]
        }]), ['qwen/qwen3.8-27b']);
        assert.equal(isGroqVisionModel('openai/gpt-oss-20b'), false);
        assert.equal(isGroqVisionModel('qwen/qwen3.8-27b'), true);

        const groqTextOnly = new GroqService('gsk_test_key_1234567890', 'openai/gpt-oss-120b', 'short');
        await groqTextOnly.chat([{
            role: 'user',
            content: [
                { type: 'text', text: 'Only text please' },
                { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AAA' } }
            ]
        }]);
        const lastGroqCall = fetchCalls[fetchCalls.length - 1];
        assert.equal(lastGroqCall.body.model, 'openai/gpt-oss-120b');
        const userSent = lastGroqCall.body.messages.find((m) => m.role === 'user');
        assert.equal(typeof userSent.content, 'string');
        assert.equal(userSent.content, 'Only text please');
    } finally {
        globalThis.chrome = prevChrome;
        globalThis.fetch = prevFetch;
    }
});

test('AVAILABLE_MODELS_CHANGED broadcast triggers on key/provider/model changes and contains zero secrets', () => {
    const triggerKeys = [
        'groqKey', 'geminiKey', 'openaiKey', 'openrouterKey', 'ollamaHost',
        'deepseekKey', 'cerebrasKey', 'zaiKey', 'moonshotKey', 'metaKey', 'snipaskKey',
        'enabledProviders', 'enabledModels', 'hiddenModels', 'customModels', 'customSavedModels'
    ];

    for (const key of triggerKeys) {
        assert.equal(MODEL_REFRESH_KEYS.has(key), true, `${key} must be watched`);
        assert.equal(hasModelRefreshChange({ [key]: { oldValue: '', newValue: 'gsk_secret_value_12345' } }), true);

        const tabMessages = [];
        const runtimeMessages = [];
        const listener = createStorageChangeListener({
            chromeApi: {
                tabs: {
                    query: (_q, cb) => cb([{ id: 1 }, { id: 2 }]),
                    sendMessage: (tabId, payload) => {
                        tabMessages.push({ tabId, payload });
                        return Promise.resolve();
                    }
                },
                runtime: {
                    sendMessage: (payload) => {
                        runtimeMessages.push(payload);
                        return Promise.resolve();
                    }
                }
            }
        });

        listener({
            [key]: { oldValue: 'old_secret_abc', newValue: 'gsk_super_secret_xyz_999' },
            windowOpacity: { oldValue: 100, newValue: 80 }
        }, 'local');

        const modelChangedTabMsgs = tabMessages.filter((m) => m.payload.action === 'AVAILABLE_MODELS_CHANGED');
        assert.equal(modelChangedTabMsgs.length, 2, `${key} must broadcast to all tabs`);
        assert.equal(runtimeMessages.length, 1, `${key} must broadcast to runtime (side panel)`);

        for (const msg of [...modelChangedTabMsgs.map((m) => m.payload), ...runtimeMessages]) {
            assert.deepEqual(msg, { action: 'AVAILABLE_MODELS_CHANGED' });
            const serialized = JSON.stringify(msg);
            assert.equal(serialized.includes('gsk_super_secret_xyz_999'), false);
            assert.equal(serialized.includes('old_secret_abc'), false);
            assert.equal(serialized.includes(key), false, `Signal must not even include key name ${key}`);
        }

        const prefMsgs = tabMessages.filter((m) => m.payload.action === 'UI_PREFERENCES_CHANGED');
        assert.equal(prefMsgs.length, 2);
        assert.deepEqual(Object.keys(prefMsgs[0].payload.changes), ['windowOpacity']);
    }

    // Non-local area and unrelated keys must not broadcast AVAILABLE_MODELS_CHANGED
    const unrelatedTabMsgs = [];
    const unrelatedRuntimeMsgs = [];
    const listener = createStorageChangeListener({
        chromeApi: {
            tabs: {
                query: (_q, cb) => cb([{ id: 1 }]),
                sendMessage: (_id, payload) => { unrelatedTabMsgs.push(payload); return Promise.resolve(); }
            },
            runtime: {
                sendMessage: (payload) => { unrelatedRuntimeMsgs.push(payload); return Promise.resolve(); }
            }
        }
    });
    listener({ groqKey: { newValue: 'secret' } }, 'sync');
    listener({ sidePanelPresence: { newValue: { lastSeen: 1 } }, selectedModel: { newValue: 'groq:auto' } }, 'local');
    assert.equal(unrelatedTabMsgs.filter((m) => m.action === 'AVAILABLE_MODELS_CHANGED').length, 0);
    assert.equal(unrelatedRuntimeMsgs.length, 0);
});

test('Guest <-> BYOK live transitions update dropdown, Compare lock state, and fall back cleanly when previous model is removed', async () => {
    let serverModels = [
        { value: 'groq:auto', name: 'Auto' },
        { value: 'openai/gpt-oss-20b', name: 'GPT OSS 20B' }
    ];
    let serverGuestMode = true;

    const env = loadContentChatEnv({
        chromeSendMessage: (msg, cb) => {
            if (msg.action === 'GET_CHAT_WINDOW_MODELS') {
                const res = { success: true, isGuestMode: serverGuestMode, models: serverModels };
                if (cb) cb(res);
                return Promise.resolve(res);
            }
            if (msg.action === 'GET_CONTENT_PREFS') {
                const res = { success: true, values: { selectedModel: 'groq:auto', selectedMode: 'short' } };
                if (cb) cb(res);
                return Promise.resolve(res);
            }
            const ok = { success: true };
            if (cb) cb(ok);
            return Promise.resolve(ok);
        }
    });

    const ui = await env.FloatingChatUI.create();
    assert.equal(ui.isGuestMode, true);
    assert.equal(ui.currentModel, 'groq:auto');
    assert.equal(ui.modelSelect.value, 'groq:auto');
    assert.equal(ui.compareBtn.disabled, true);

    // 1. Transition Guest (groq:auto) -> BYOK (Gemini key added, groq:auto removed)
    serverGuestMode = false;
    serverModels = [
        { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
        { value: 'gemini-4-neon', name: 'Gemini 4 Neon' }
    ];
    await ui.refreshAvailableModels();

    assert.equal(ui.isGuestMode, false);
    assert.equal(ui.currentModel, 'gemini-4-hydrogen');
    assert.equal(ui.modelSelect.value, 'gemini-4-hydrogen');
    assert.deepEqual(ui.modelSelect.options.map((o) => o.value), ['gemini-4-hydrogen', 'gemini-4-neon']);
    assert.equal(ui.compareBtn.disabled, false);

    // 2. Add another provider while keeping current model -> currentModel preserved
    serverModels = [
        { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
        { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { value: 'cerebras:gpt-oss-120b', name: 'GPT OSS 120B' }
    ];
    await ui.refreshAvailableModels();
    assert.equal(ui.currentModel, 'gemini-4-hydrogen');
    assert.equal(ui.modelSelect.value, 'gemini-4-hydrogen');
    assert.equal(ui.modelSelect.options.length, 3);

    // 3. Transition BYOK -> Guest (user cleared API keys) -> falls back to groq:auto & locks Compare
    serverGuestMode = true;
    serverModels = [
        { value: 'openai/gpt-oss-20b', name: 'GPT OSS 20B' },
        { value: 'groq:auto', name: 'Auto' }
    ];
    await ui.refreshAvailableModels();

    assert.equal(ui.isGuestMode, true);
    assert.equal(ui.currentModel, 'groq:auto');
    assert.equal(ui.modelSelect.value, 'groq:auto');
    assert.equal(ui.compareBtn.disabled, true);
});

test('Mid-conversation Vision <-> text-only switching and Popup <-> Side Panel hydration preserve state safely', async () => {
    const sentMessages = [];
    const env = loadContentChatEnv({
        chromeSendMessage: (msg, cb) => {
            sentMessages.push(msg);
            if (msg.action === 'GET_CHAT_WINDOW_MODELS') {
                const res = {
                    success: true,
                    isGuestMode: false,
                    models: [
                        { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
                        { value: 'cerebras:gpt-oss-120b', name: 'GPT OSS 120B' }
                    ]
                };
                if (cb) cb(res);
                return Promise.resolve(res);
            }
            if (msg.action === 'GET_CONTENT_PREFS') {
                const res = { success: true, values: { selectedModel: 'gemini-4-hydrogen', selectedMode: 'short' } };
                if (cb) cb(res);
                return Promise.resolve(res);
            }
            if (msg.action === 'PERFORM_OCR') {
                const res = { success: true, text: 'Extracted OCR equation x = 42' };
                if (cb) cb(res);
                return Promise.resolve(res);
            }
            if (msg.action === 'CONTINUE_CHAT') {
                const res = {
                    success: true,
                    answer: 'Done',
                    model: msg.model,
                    responseModel: msg.model,
                    selectedModel: msg.model
                };
                if (cb) cb(res);
                return Promise.resolve(res);
            }
            const ok = { success: true };
            if (cb) cb(ok);
            return Promise.resolve(ok);
        }
    });

    const ui = await env.FloatingChatUI.create();
    ui.initialBase64Image = 'IMAGE_BASE64_DATA';
    ui.allImages = ['IMAGE_BASE64_DATA'];
    ui.addMessage('user', [
        { type: 'text', text: 'Analyze this image and provide a helpful response.' },
        { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,IMAGE_BASE64_DATA' } }
    ], null, false, 'IMAGE_BASE64_DATA');
    ui.addMessage('assistant', 'Initial vision answer', 'gemini-4-hydrogen');

    // Switch mid-conversation from Vision (gemini-4-hydrogen) to text-only (cerebras:gpt-oss-120b)
    ui.modelSelect.value = 'cerebras:gpt-oss-120b';
    ui.modelSelect.listeners.change.forEach((fn) => fn());
    assert.equal(ui.currentModel, 'cerebras:gpt-oss-120b');

    // Follow-up must NOT send image_url blocks to text-only model
    await ui.sendMessageDirect('Simplify this', 1, 'short');
    const followUpReq = sentMessages.filter((m) => m.action === 'CONTINUE_CHAT').pop();
    assert.equal(followUpReq.model, 'cerebras:gpt-oss-120b');
    assert.equal(
        followUpReq.history.some((m) => Array.isArray(m.content) && m.content.some((p) => p.type === 'image_url')),
        false
    );

    // Regenerate on follow-up after switching back to Vision must preserve follow-up text + image
    ui.modelSelect.value = 'gemini-4-hydrogen';
    ui.modelSelect.listeners.change.forEach((fn) => fn());
    await ui.regenerateLastResponse();
    const visionRegenReq = sentMessages.filter((m) => m.action === 'CONTINUE_CHAT').pop();
    assert.equal(visionRegenReq.model, 'gemini-4-hydrogen');
    assert.equal(
        visionRegenReq.history.some((m) => Array.isArray(m.content) && m.content.some((p) => p.type === 'image_url')),
        true
    );
    assert.equal(
        visionRegenReq.history.some((m) => m.role === 'user' && m.content === 'Simplify this'),
        true
    );

    // Moving session from previously-Guest UI -> BYOK session clears sticky isGuestMode and preserves models
    ui.isGuestMode = true;
    const byokSession = {
        uiId: 'popout-1',
        currentModel: 'cerebras:gpt-oss-120b',
        currentMode: 'short',
        availableModels: [
            { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
            { value: 'cerebras:gpt-oss-120b', name: 'GPT OSS 120B' }
        ],
        isGuestMode: false,
        chatHistory: ui.chatHistory
    };
    ui.hydrateFromSession(byokSession, { isSidePanelHost: true });
    assert.equal(ui.isGuestMode, false);
    assert.equal(ui.currentModel, 'cerebras:gpt-oss-120b');
    assert.equal(ui.modelSelect.value, 'cerebras:gpt-oss-120b');
    assert.equal(ui.compareBtn.disabled, false);

    // Moving Guest session with groq:auto preserves groq:auto and guest state
    const guestSession = {
        uiId: 'guest-1',
        currentModel: 'groq:auto',
        currentMode: 'short',
        availableModels: [
            { value: 'groq:auto', name: 'Auto' },
            { value: 'openai/gpt-oss-20b', name: 'GPT OSS 20B' }
        ],
        isGuestMode: true,
        chatHistory: ui.chatHistory
    };
    ui.hydrateFromSession(guestSession, { isSidePanelHost: false });
    assert.equal(ui.isGuestMode, true);
    assert.equal(ui.currentModel, 'groq:auto');
    assert.equal(ui.modelSelect.value, 'groq:auto');
    assert.equal(ui.compareBtn.disabled, true);
});

test('isVisionModel recognizes snipask:* curated models and byok:auto follow-ups preserve vision context only for non-OCR snips', async () => {
    const sentMessages = [];
    const env = loadContentChatEnv({
        chromeSendMessage: (msg, cb) => {
            sentMessages.push(msg);
            if (msg.action === 'GET_CHAT_WINDOW_MODELS') {
                const res = {
                    success: true,
                    isGuestMode: false,
                    models: [
                        { value: 'byok:auto', name: 'Auto' },
                        { value: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
                        { value: 'snipask:curated-1', name: 'Curated Fast' }
                    ]
                };
                if (cb) cb(res);
                return Promise.resolve(res);
            }
            if (msg.action === 'GET_CONTENT_PREFS') {
                const res = { success: true, values: { selectedModel: 'byok:auto', selectedMode: 'short' } };
                if (cb) cb(res);
                return Promise.resolve(res);
            }
            if (msg.action === 'CONTINUE_CHAT') {
                const res = {
                    success: true,
                    answer: 'Follow-up answer',
                    model: 'gemini-3.8-flash',
                    responseModel: 'Gemini · Gemini 3.8 Flash',
                    selectedModel: 'byok:auto'
                };
                if (cb) cb(res);
                return Promise.resolve(res);
            }
            const ok = { success: true };
            if (cb) cb(ok);
            return Promise.resolve(ok);
        }
    });

    assert.equal(env.isVisionModel('snipask:curated-1'), true);
    assert.equal(env.isVisionModel('snipask:curated-2'), true);

    // 1. Non-OCR snipped image (diagram/chart) in byok:auto includes image_url and passes partial ocrText on follow-up
    const diagramSession = env.window.SnipAskSession.buildSessionFromApiResponse({
        success: true,
        answer: 'Bar chart summary',
        model: 'gemini-3.8-flash',
        responseModel: 'Gemini · Gemini 3.8 Flash',
        selectedModel: 'byok:auto',
        initialUserMessage: [
            { type: 'text', text: 'Analyze this image.' },
            { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,DIAGRAM_IMG' } }
        ],
        usedOCR: false,
        ocrText: 'Chart Axis 2025',
        base64Image: 'DIAGRAM_IMG'
    }, { model: 'byok:auto', mode: 'short', isGuestMode: false });

    const diagramUi = await env.FloatingChatUI.createFromSession(diagramSession);
    await diagramUi.sendMessageDirect('What does the spike mean?', 1, 'short');

    const diagramContinueReq = sentMessages.filter((m) => m.action === 'CONTINUE_CHAT').pop();
    assert.equal(diagramContinueReq.model, 'byok:auto');
    assert.equal(diagramContinueReq.ocrText, 'Chart Axis 2025');
    assert.equal(
        diagramContinueReq.history.some((m) => Array.isArray(m.content) && m.content.some((p) => p.type === 'image_url')),
        true,
        'Non-OCR snipped image must remain attached for byok:auto follow-up'
    );

    // 2. High-confidence OCR snip in byok:auto keeps includeVisionImages=false on follow-up
    const ocrSession = env.window.SnipAskSession.buildSessionFromApiResponse({
        success: true,
        answer: 'Text summary',
        model: 'openai/gpt-oss-20b',
        responseModel: 'Groq · GPT OSS 20B',
        selectedModel: 'byok:auto',
        initialUserMessage: 'Clear extracted paragraph text',
        usedOCR: true,
        base64Image: 'TEXT_IMG'
    }, { model: 'byok:auto', mode: 'short', isGuestMode: false });

    const ocrUi = await env.FloatingChatUI.createFromSession(ocrSession);
    await ocrUi.sendMessageDirect('Translate this', 1, 'short');

    const ocrContinueReq = sentMessages.filter((m) => m.action === 'CONTINUE_CHAT').pop();
    assert.equal(ocrContinueReq.model, 'byok:auto');
    assert.equal(
        ocrContinueReq.history.some((m) => Array.isArray(m.content) && m.content.some((p) => p.type === 'image_url')),
        false,
        'High-confidence OCR snip must stay text-only on byok:auto follow-up'
    );
});
