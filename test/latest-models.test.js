import test from 'node:test';
import assert from 'node:assert/strict';
import {
    ALL_MODELS,
    CHAT_WINDOW_MODELS,
    GUEST_MODE_PROVIDERS,
    getActiveByokProviders,
    getFilteredModels
} from '../src/background/models/models-config.js';
import { getProvidersToShow } from '../src/popup/modules/popup-models.js';
import { getModelProvider } from '../src/background/models/model-routing.js';
import { getModelBudget } from '../src/background/ai/token-budget.js';
import { OpenRouterService } from '../src/background/ai/providers/openrouter.js';

test('new models are registered in ALL_MODELS and CHAT_WINDOW_MODELS', () => {
    const groqAll = ALL_MODELS.groq.map(m => m.value);
    const groqChat = CHAT_WINDOW_MODELS.groq.map(m => m.value);
    assert.ok(groqAll.includes('meta-models/muse-spark-open'), 'muse-spark-open in ALL_MODELS.groq');
    assert.ok(groqChat.includes('meta-models/muse-spark-open'), 'muse-spark-open in CHAT_WINDOW_MODELS.groq');
    assert.ok(groqAll.includes('minimaxai/minimax-m2.7'), 'minimax-m2.7 in ALL_MODELS.groq');
    assert.ok(groqChat.includes('minimaxai/minimax-m2.7'), 'minimax-m2.7 in CHAT_WINDOW_MODELS.groq');

    const googleAll = ALL_MODELS.google.map(m => m.value);
    const googleChat = CHAT_WINDOW_MODELS.google.map(m => m.value);
    assert.ok(googleAll.includes('gemini-4-hydrogen'), 'gemini-4-hydrogen in ALL_MODELS.google');
    assert.ok(googleChat.includes('gemini-4-hydrogen'), 'gemini-4-hydrogen in CHAT_WINDOW_MODELS.google');
    assert.ok(googleAll.includes('gemini-4-neon'), 'gemini-4-neon in ALL_MODELS.google');
    assert.ok(googleChat.includes('gemini-4-neon'), 'gemini-4-neon in CHAT_WINDOW_MODELS.google');
    assert.ok(googleAll.includes('gemini-4-carbon'), 'gemini-4-carbon in ALL_MODELS.google');
    assert.ok(googleChat.includes('gemini-4-carbon'), 'gemini-4-carbon in CHAT_WINDOW_MODELS.google');
    assert.ok(googleAll.includes('gemini-3.8-flash'), 'gemini-3.8-flash in ALL_MODELS.google');
    assert.ok(googleChat.includes('gemini-3.8-flash'), 'gemini-3.8-flash in CHAT_WINDOW_MODELS.google');
    assert.ok(googleAll.includes('gemini-3.1-flash-lite-preview'), 'gemini-3.1-flash-lite-preview in ALL_MODELS.google');
    assert.ok(googleChat.includes('gemini-3.1-flash-lite-preview'), 'gemini-3.1-flash-lite-preview in CHAT_WINDOW_MODELS.google');

    const openaiAll = ALL_MODELS.openai.map(m => m.value);
    const openaiChat = CHAT_WINDOW_MODELS.openai.map(m => m.value);
    assert.ok(openaiAll.includes('openai:gpt-6.2-astra'), 'gpt-6.2-astra in ALL_MODELS.openai');
    assert.ok(openaiChat.includes('openai:gpt-6.2-astra'), 'gpt-6.2-astra in CHAT_WINDOW_MODELS.openai');
    assert.ok(openaiAll.includes('openai:gpt-6.2-sol'), 'gpt-6.2-sol in ALL_MODELS.openai');
    assert.ok(openaiChat.includes('openai:gpt-6.2-sol'), 'gpt-6.2-sol in CHAT_WINDOW_MODELS.openai');
    assert.ok(openaiAll.includes('openai:gpt-6.1-terra'), 'gpt-6.1-terra in ALL_MODELS.openai');
    assert.ok(openaiChat.includes('openai:gpt-6.1-terra'), 'gpt-6.1-terra in CHAT_WINDOW_MODELS.openai');
    assert.ok(openaiAll.includes('openai:gpt-6-luna'), 'gpt-6-luna in ALL_MODELS.openai');
    assert.ok(openaiChat.includes('openai:gpt-6-luna'), 'gpt-6-luna in CHAT_WINDOW_MODELS.openai');

    const openrouterAll = ALL_MODELS.openrouter.map(m => m.value);
    const openrouterChat = CHAT_WINDOW_MODELS.openrouter.map(m => m.value);
    assert.ok(openrouterAll.includes('openrouter:google/gemma-4-31b-it:free'), 'gemma-4-31b-it:free in ALL_MODELS.openrouter');
    assert.ok(openrouterChat.includes('openrouter:google/gemma-4-31b-it:free'), 'gemma-4-31b-it:free in CHAT_WINDOW_MODELS.openrouter');
    assert.ok(openrouterAll.includes('openrouter:nvidia/nemotron-3.5-super-vl:free'), 'nemotron-3.5-super-vl in ALL_MODELS.openrouter');
    assert.ok(openrouterChat.includes('openrouter:nvidia/nemotron-3.5-super-vl:free'), 'nemotron-3.5-super-vl in CHAT_WINDOW_MODELS.openrouter');

    const ollamaAll = ALL_MODELS.ollama.map(m => m.value);
    const ollamaChat = CHAT_WINDOW_MODELS.ollama.map(m => m.value);
    assert.ok(ollamaAll.includes('ollama:gemma4'), 'gemma4 in ALL_MODELS.ollama');
    assert.ok(ollamaChat.includes('ollama:gemma4'), 'gemma4 in CHAT_WINDOW_MODELS.ollama');
    assert.ok(ollamaAll.includes('ollama:qwen3.5'), 'qwen3.5 in ALL_MODELS.ollama');
    assert.ok(ollamaChat.includes('ollama:qwen3.5'), 'qwen3.5 in CHAT_WINDOW_MODELS.ollama');
    assert.ok(ollamaAll.includes('ollama:llama4'), 'llama4 in ALL_MODELS.ollama');
    assert.ok(ollamaChat.includes('ollama:llama4'), 'llama4 in CHAT_WINDOW_MODELS.ollama');
});

test('new models route correctly to their respective providers', () => {
    assert.equal(getModelProvider('meta-models/muse-spark-open'), 'groq');
    assert.equal(getModelProvider('minimaxai/minimax-m2.7'), 'groq');
    assert.equal(getModelProvider('gemini-4-carbon'), 'google');
    assert.equal(getModelProvider('gemini-4-hydrogen'), 'google');
    assert.equal(getModelProvider('gemini-3.8-flash'), 'google');
    assert.equal(getModelProvider('openai:gpt-6.2-astra'), 'openai');
    assert.equal(getModelProvider('openai:gpt-6.2-sol'), 'openai');
    assert.equal(getModelProvider('openai:gpt-6.1-terra'), 'openai');
    assert.equal(getModelProvider('openai:gpt-6-luna'), 'openai');
    assert.equal(getModelProvider('openrouter:google/gemma-4-31b-it:free'), 'openrouter');
    assert.equal(getModelProvider('ollama:gemma4'), 'ollama');
    assert.equal(getModelProvider('ollama:qwen3.5'), 'ollama');
});

test('new models receive context budgets', () => {
    assert.equal(getModelBudget('gemini-4-carbon').contextWindow, 1048576);
    assert.equal(getModelBudget('openai:gpt-6.2-astra').contextWindow, 1048576);
    assert.equal(getModelBudget('openai:gpt-6.2-sol').contextWindow, 1048576);
    assert.equal(getModelBudget('openai:gpt-5.4').contextWindow, 400000);
    assert.ok(getModelBudget('openrouter:nvidia/nemotron-3.5-super-vl:free').contextWindow >= 64000);
    assert.equal(getModelBudget('zai:glm-5.4').contextWindow, 1048576);
    assert.equal(getModelBudget('moonshot:kimi-k3.1-pro').contextWindow, 1000000);
    assert.equal(getModelBudget('meta:muse-wonder').contextWindow, 1048576);
    assert.equal(getModelBudget('ollama:gemma4').contextWindow, 4096);
});

test('OpenRouter vision check recognizes free router and Gemma 4 vision models', () => {
    assert.equal(new OpenRouterService('k', 'openrouter:openrouter/free', 'short')._isVisionModel(), true);
    assert.equal(new OpenRouterService('k', 'openrouter:google/gemma-4-31b-it:free', 'short')._isVisionModel(), true);
    assert.equal(new OpenRouterService('k', 'openrouter:nvidia/nemotron-3.5-super-vl:free', 'short')._isVisionModel(), true);
    assert.equal(new OpenRouterService('k', 'openrouter:deepseek/deepseek-r1-0528:free', 'short')._isVisionModel(), false);
});

test('decommissioned Groq Compound models are removed from ALL_MODELS and CHAT_WINDOW_MODELS', () => {
    const groqAll = ALL_MODELS.groq.map(m => m.value);
    const groqChat = CHAT_WINDOW_MODELS.groq.map(m => m.value);
    assert.ok(!groqAll.includes('groq/compound'), 'groq/compound removed from ALL_MODELS.groq');
    assert.ok(!groqAll.includes('groq/compound-mini'), 'groq/compound-mini removed from ALL_MODELS.groq');
    assert.ok(!groqChat.includes('groq/compound'), 'groq/compound removed from CHAT_WINDOW_MODELS.groq');
    assert.ok(!groqChat.includes('groq/compound-mini'), 'groq/compound-mini removed from CHAT_WINDOW_MODELS.groq');
});

test('BYOK model filtering requires BOTH enabled provider toggle and non-empty credential', () => {
    const enabledProviders = {
        groq: true,
        google: true,
        deepseek: true,
        openai: false
    };
    const credentialStorage = {
        groqKey: '   ',
        geminiKey: 'AIzaTestKey1234567890',
        deepseekKey: '',
        openaiKey: 'sk-test-1234567890'
    };

    const active = getActiveByokProviders(enabledProviders, credentialStorage);
    assert.equal(active.groq, false, 'groq hidden when groqKey is whitespace');
    assert.equal(active.google, true, 'google shown when enabled and geminiKey is set');
    assert.equal(active.deepseek, false, 'deepseek hidden when deepseekKey is empty');
    assert.equal(active.openai, false, 'openai hidden when provider toggle is off even if key exists');

    const providersToShow = getProvidersToShow(enabledProviders, false, GUEST_MODE_PROVIDERS, credentialStorage);
    assert.deepEqual(providersToShow, active);

    const filtered = getFilteredModels(enabledProviders, {}, {}, false, ALL_MODELS, credentialStorage);
    const providersInResult = new Set(filtered.map(m => m.provider));
    assert.deepEqual([...providersInResult], ['google']);
});

test('Guest Mode hides byokOnly Groq models while BYOK mode includes them when groqKey is set', () => {
    const guestModels = getFilteredModels({ groq: true }, {}, {}, true, ALL_MODELS, {});
    const guestIds = guestModels.map(m => m.value);
    assert.ok(guestIds.includes('groq:auto'), 'Guest Mode includes groq:auto');
    assert.ok(guestIds.includes('qwen/qwen3.8-27b'), 'Guest Mode includes qwen/qwen3.8-27b');
    assert.ok(!guestIds.includes('meta-models/muse-spark-open'), 'Guest Mode hides byokOnly muse-spark-open');
    assert.ok(!guestIds.includes('minimaxai/minimax-m2.7'), 'Guest Mode hides byokOnly minimax-m2.7');
    assert.ok(!guestIds.includes('llama-3.3-70b-versatile'), 'Guest Mode hides byokOnly llama-3.3-70b-versatile');
    assert.ok(!guestIds.includes('llama-3.1-8b-instant'), 'Guest Mode hides byokOnly llama-3.1-8b-instant');

    const byokModels = getFilteredModels({ groq: true }, {}, {}, false, ALL_MODELS, { groqKey: 'gsk_valid_key_12345' });
    const byokIds = byokModels.map(m => m.value);
    assert.ok(byokIds.includes('meta-models/muse-spark-open'), 'BYOK Groq includes muse-spark-open');
    assert.ok(byokIds.includes('minimaxai/minimax-m2.7'), 'BYOK Groq includes minimax-m2.7');
    assert.ok(byokIds.includes('llama-3.3-70b-versatile'), 'BYOK Groq includes llama-3.3-70b-versatile');
});

test('built-in model display names omit (Vision), (Fast), (Smart), and (Instant) tags', () => {
    for (const [provider, models] of Object.entries(ALL_MODELS)) {
        for (const model of models) {
            assert.equal(
                /\((?:Vision|Fast|Smart|Instant)\)/i.test(model.name),
                false,
                `Unexpected label tag in ALL_MODELS.${provider}: ${model.name}`
            );
        }
    }
    for (const [provider, models] of Object.entries(CHAT_WINDOW_MODELS)) {
        for (const model of models) {
            assert.equal(
                /\((?:Vision|Fast|Smart|Instant)\)/i.test(model.name),
                false,
                `Unexpected label tag in CHAT_WINDOW_MODELS.${provider}: ${model.name}`
            );
        }
    }
});
