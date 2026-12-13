import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { CONTENT_SCRIPT_FILES } from '../src/background/core/content-script-files.js';
import {
    CONTENT_WRITABLE_PREF_KEYS,
    filterRequestedPrefKeys,
    filterWritablePrefs
} from '../src/background/core/storage.js';
import { redactSecrets } from '../src/background/ai/errors.js';
import { normalizeStreamErrorText } from '../src/background/ai/streaming.js';
import { getCachedOcrResult, setCachedOcrResult } from '../src/background/core/ocr-cache.js';
import { isValidOllamaHost } from '../src/background/ai/providers/ollama.js';
import { GeminiService } from '../src/background/ai/providers/gemini.js';

async function collectFiles(dir) {
    const entries = await readdir(dir, { withFileTypes: true });
    const files = [];
    for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            files.push(...await collectFiles(full));
        } else {
            files.push(full);
        }
    }
    return files;
}

test('manifest grants Ollama access only as an optional runtime permission', async () => {
    const manifestText = await readFile(new URL('../manifest.json', import.meta.url), 'utf8');
    assert.equal((manifestText.match(/"optional_host_permissions"/g) || []).length, 1);
    const manifest = JSON.parse(manifestText);
    assert.ok(manifest.optional_host_permissions.includes('http://*/*'));
    assert.ok(manifest.optional_host_permissions.includes('https://*/*'));
    assert.equal(manifest.host_permissions.some((origin) => origin === 'http://*/*'), false);
});

test('DOMPurify loads before markdown rendering utilities', () => {
    const markedIdx = CONTENT_SCRIPT_FILES.indexOf('lib/marked.min.js');
    const purifier = CONTENT_SCRIPT_FILES.indexOf('lib/purify.min.js');
    const renderer = CONTENT_SCRIPT_FILES.indexOf('src/content/utils.js');
    assert.ok(markedIdx >= 0);
    assert.ok(purifier >= 0);
    assert.ok(markedIdx < purifier);
    assert.ok(purifier < renderer);
});

test('sidepanel loads DOMPurify before markdown rendering utilities', async () => {
    const html = await readFile(new URL('../src/sidepanel/sidepanel.html', import.meta.url), 'utf8');
    const markedIdx = html.indexOf('lib/marked.min.js');
    const purifier = html.indexOf('lib/purify.min.js');
    const renderer = html.indexOf('../content/utils.js');
    assert.ok(markedIdx >= 0, 'sidepanel.html must load lib/marked.min.js');
    assert.ok(purifier >= 0, 'sidepanel.html must load lib/purify.min.js');
    assert.ok(renderer >= 0, 'sidepanel.html must load src/content/utils.js');
    assert.ok(markedIdx < purifier, 'marked.min.js must load before purify.min.js in sidepanel.html');
    assert.ok(purifier < renderer, 'DOMPurify must load before utils.js in sidepanel.html');
});

test('background enforces TRUSTED_CONTEXTS on chrome.storage.local and verifies runtime senders', async () => {
    const backgroundJs = await readFile(new URL('../src/background/background.js', import.meta.url), 'utf8');
    const storageJs = await readFile(new URL('../src/background/core/storage.js', import.meta.url), 'utf8');
    const routerJs = await readFile(new URL('../src/background/handlers/runtime-router.js', import.meta.url), 'utf8');

    assert.match(backgroundJs, /enforceTrustedStorageAccess\(\)/);
    assert.match(storageJs, /setAccessLevel\(\{\s*accessLevel:\s*'TRUSTED_CONTEXTS'\s*\}\)/);
    assert.match(routerJs, /sender\?\.id\s*&&\s*chrome\?\.runtime\?\.id\s*&&\s*sender\.id\s*!==\s*chrome\.runtime\.id/);
    assert.match(routerJs, /port\.sender\?\.id\s*&&\s*chrome\?\.runtime\?\.id\s*&&\s*port\.sender\.id\s*!==\s*chrome\.runtime\.id/);
});

test('content scripts never access chrome.storage directly', async () => {
    const contentFiles = await collectFiles(new URL('../src/content/', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
    for (const file of contentFiles) {
        const text = await readFile(file, 'utf8');
        assert.equal(text.includes('chrome.storage.'), false, `Direct chrome.storage access found in ${file}`);
    }
});

test('content pref allowlist blocks all API keys and internal tracking keys', () => {
    const secretKeys = [
        'groqKey', 'geminiKey', 'openaiKey', 'openrouterKey', 'ollamaHost',
        'deepseekKey', 'cerebrasKey', 'zaiKey', 'moonshotKey', 'metaKey', 'snipaskKey',
        'providerHiddenSince', 'guestInstanceId', 'deviceFingerprint', 'enabledProviders'
    ];

    const readable = filterRequestedPrefKeys([...secretKeys, 'selectedModel', 'windowOpacity']);
    assert.deepEqual(readable, ['selectedModel', 'windowOpacity']);

    const writablePayload = Object.fromEntries(secretKeys.map((k) => [k, 'evil']));
    writablePayload.selectedMode = 'short';
    assert.deepEqual(filterWritablePrefs(writablePayload), { selectedMode: 'short' });
});

test('popup never reloads plaintext secret keys back into input values', async () => {
    const popupJs = await readFile(new URL('../src/popup/popup.js', import.meta.url), 'utf8');
    assert.equal(popupJs.includes('input.value = savedValues[config.storageKey]'), false);
    assert.match(popupJs, /maskSavedKeyPlaceholder/);
});

test('redactSecrets scrubs provider API keys and bearer tokens from error messages', () => {
    assert.equal(
        redactSecrets('Invalid key gsk_1234567890abcdef and Authorization: Bearer tok_1234567890abcdef'),
        'Invalid key [REDACTED] and Authorization: Bearer [REDACTED]'
    );
    assert.equal(redactSecrets('Key sk-proj-abcdefghijklmno rejected'), 'Key [REDACTED] rejected');
    assert.equal(redactSecrets('Key AIzaSyABCDEFGHIJKLMN1234567890 failed'), 'Key [REDACTED] failed');
});

test('OCR cache stores deterministic results by image hash and skips transient errors', async () => {
    const img = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/test12345';
    await setCachedOcrResult(img, { success: true, reliable: true, text: 'Hello world', confidence: 92 });
    const cached = await getCachedOcrResult(img);
    assert.equal(cached?.text, 'Hello world');
    assert.equal(cached?.cached, true);

    const errImg = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/errorcase';
    await setCachedOcrResult(errImg, { success: false, reliable: false, reason: 'ocr_error', error: 'Worker crashed' });
    assert.equal(await getCachedOcrResult(errImg), null);
});

test('redactSecrets scrubs non-prefixed exact secrets (Z.AI/Meta), escapes regex chars, and skips short values', () => {
    const zaiKey = 'zai_9f8e7d6c.abc+123(secret)';
    const metaKey = 'LLM|meta-secret-token-98765';
    const message = `Upstream failed with ${zaiKey} and token=${metaKey} on short=abc12`;

    const redacted = redactSecrets(message, [zaiKey, metaKey, 'abc12', '']);
    assert.equal(redacted.includes(zaiKey), false);
    assert.equal(redacted.includes(metaKey), false);
    assert.match(redacted, /Upstream failed with \[REDACTED\] and token=\[REDACTED\] on short=abc12/);
});

test('request-handlers passes loaded secret credentials to redactSecrets in catch blocks', async () => {
    const handlersJs = await readFile(new URL('../src/background/handlers/request-handlers.js', import.meta.url), 'utf8');
    const secretRedactionCalls = handlersJs.match(/redactSecrets\([^\n]*collectSecretCredentials\(storage\)/g) || [];
    assert.equal(secretRedactionCalls.length, 5);
    assert.match(handlersJs, /SECRET_CREDENTIAL_KEYS\s*=\s*PROVIDER_STORAGE_KEYS\.filter\(\(key\)\s*=>\s*key\s*!==\s*'ollamaHost'\)/);
});

test('streaming error normalization matches non-streaming handling for 401/402/403/5xx and billing/context errors', () => {
    const fakeRes = (status) => ({ status, ok: false, headers: { get: () => null } });

    assert.match(normalizeStreamErrorText(fakeRes(401), { error: { message: 'bad key' } }, 'OpenAI'), /Invalid OpenAI API key/);
    assert.match(normalizeStreamErrorText(fakeRes(402), { error: { message: 'Insufficient Balance' } }, 'DeepSeek'), /out of credit/i);
    assert.match(normalizeStreamErrorText(fakeRes(403), { error: { message: 'forbidden' } }, 'Groq'), /Access denied by Groq/);
    assert.match(normalizeStreamErrorText(fakeRes(503), {}, 'Google Gemini'), /Google Gemini server is temporarily unavailable/);
    assert.match(normalizeStreamErrorText(fakeRes(400), { error: { message: 'maximum context length exceeded' } }, 'OpenAI'), /too large/i);
});

test('Ollama host validation blocks unsafe URLs before chrome.permissions.request', async () => {
    assert.equal(isValidOllamaHost('http://169.254.169.254/latest/meta-data').valid, false);
    assert.equal(isValidOllamaHost('https://evil.example.com:11434').valid, false);
    assert.equal(isValidOllamaHost('ftp://localhost:11434').valid, false);
    assert.equal(isValidOllamaHost('http://localhost:11434').valid, true);

    const popupJs = await readFile(new URL('../src/popup/popup.js', import.meta.url), 'utf8');
    const validatePos = popupJs.indexOf('isValidOllamaHost(value)');
    const requestPos = popupJs.indexOf('chrome.permissions.request');
    assert.ok(validatePos > 0, 'popup.js must call isValidOllamaHost(value)');
    assert.ok(requestPos > validatePos, 'isValidOllamaHost(value) must run before chrome.permissions.request');
});

test('GeminiService rejects malformed model IDs and encodes valid model IDs in URL', () => {
    assert.throws(() => new GeminiService('AIzaValidLookingKey123456', 'google:gemini/../../evil', 'short'), /Invalid Gemini model ID/);
    assert.throws(() => new GeminiService('AIzaValidLookingKey123456', 'google:gemini-4-hydrogen?key=leak', 'short'), /Invalid Gemini model ID/);
    assert.throws(() => new GeminiService('AIzaValidLookingKey123456', 'google:..', 'short'), /Invalid Gemini model ID/);

    const valid = new GeminiService('AIzaValidLookingKey123456', 'google:gemini-4-hydrogen', 'short');
    assert.equal(valid.baseUrl, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen:generateContent');
});

test('unused guestUsageCount/guestUsageDate keys are excluded from CONTENT_WRITABLE_PREF_KEYS', () => {
    assert.equal(CONTENT_WRITABLE_PREF_KEYS.includes('guestUsageCount'), false);
    assert.equal(CONTENT_WRITABLE_PREF_KEYS.includes('guestUsageDate'), false);
    assert.deepEqual(filterWritablePrefs({ guestUsageCount: 99, guestUsageDate: '2026-12-09', selectedMode: 'short' }), {
        selectedMode: 'short'
    });
});

test('manifest avoids update-disabling permissions and static content_scripts', async () => {
    const manifest = JSON.parse(await readFile(new URL('../manifest.json', import.meta.url), 'utf8'));
    const allowedNoWarningPermissions = new Set([
        'activeTab',
        'scripting',
        'storage',
        'offscreen',
        'contextMenus',
        'sidePanel',
        'alarms',
        'notifications'
    ]);

    for (const perm of manifest.permissions || []) {
        assert.equal(
            allowedNoWarningPermissions.has(perm),
            true,
            `Permission "${perm}" may trigger a Chrome update disable prompt; move to optional_permissions if needed.`
        );
    }

    assert.equal(
        manifest.content_scripts,
        undefined,
        'Static content_scripts with matches trigger update disable prompts; use activeTab + chrome.scripting.executeScript instead.'
    );
});
