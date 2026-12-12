import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const root = resolve(__dirname, '..');

function loadContentOcrEnv({
    ocrResponse,
    clipboardWriteImpl = async () => {},
    execCommandResult = true
}) {
    const sentMessages = [];
    const execCommands = [];
    const createdNodes = [];
    const elementsById = new Map();
    let messageListener = null;

    function createEl(tagName) {
        const attrs = {};
        const el = {
            tagName: String(tagName || 'DIV').toUpperCase(),
            _id: '',
            get id() { return el._id; },
            set id(val) {
                if (el._id) elementsById.delete(el._id);
                el._id = String(val || '');
                if (el._id) elementsById.set(el._id, el);
            },
            style: { cssText: '' },
            children: [],
            listeners: {},
            textContent: '',
            value: '',
            parentNode: null,
            _attrs: attrs,
            setAttribute(k, v) {
                attrs[k] = String(v);
                if (k === 'id') el.id = v;
            },
            getAttribute(k) { return attrs[k]; },
            appendChild(child) {
                child.parentNode = el;
                el.children.push(child);
                return child;
            },
            append(...nodes) {
                nodes.forEach((n) => el.appendChild(n));
            },
            remove() {
                if (el.parentNode) {
                    const idx = el.parentNode.children.indexOf(el);
                    if (idx >= 0) el.parentNode.children.splice(idx, 1);
                    el.parentNode = null;
                }
                if (el._id && elementsById.get(el._id) === el) {
                    elementsById.delete(el._id);
                }
            },
            addEventListener(type, fn) {
                if (!el.listeners[type]) el.listeners[type] = [];
                el.listeners[type].push(fn);
            },
            removeEventListener() {},
            focus() {},
            select() {},
            setSelectionRange() {},
            getBoundingClientRect() {
                return { left: 10, top: 10, width: 120, height: 60 };
            },
            querySelectorAll() { return []; },
            querySelector() { return null; }
        };
        createdNodes.push(el);
        return el;
    }

    const bodyEl = createEl('body');
    const docEl = createEl('html');
    const mockDocument = {
        body: bodyEl,
        documentElement: docEl,
        activeElement: null,
        createElement: (tag) => createEl(tag),
        getElementById: (id) => elementsById.get(id) || null,
        querySelectorAll: () => [],
        addEventListener() {},
        removeEventListener() {},
        execCommand(cmd) {
            execCommands.push(cmd);
            return execCommandResult;
        }
    };

    const clipboardCalls = [];
    const activeTimers = [];
    const context = {
        console,
        setTimeout: (fn, ms) => {
            if (ms >= 30000) return 0; // Do not hold Node event loop open for 30s safety timeout
            const id = setTimeout(fn, ms);
            activeTimers.push(id);
            return id;
        },
        clearTimeout,
        requestAnimationFrame: (cb) => { cb(); return 1; },
        addEventListener() {},
        removeEventListener() {},
        document: mockDocument,
        navigator: {
            clipboard: {
                async writeText(text) {
                    clipboardCalls.push(text);
                    return clipboardWriteImpl(text);
                }
            }
        },
        cropImage: (_dataUrl, _rect, cb) => cb('BASE64_CROPPED_SNIP'),
        SnipAskPopupWindows: {
            hideForSidebarSnip() {},
            restoreAfterSidebarSnip() {},
            broadcastSnippedImage() {}
        },
        chrome: {
            runtime: {
                lastError: null,
                onMessage: {
                    addListener(fn) {
                        messageListener = fn;
                    }
                },
                sendMessage(msg, cb) {
                    sentMessages.push(msg);
                    if (msg.action === 'CAPTURE_VISIBLE_TAB') {
                        cb?.({ dataUrl: 'data:image/jpeg;base64,FULL' });
                        return;
                    }
                    if (msg.action === 'PERFORM_OCR') {
                        Promise.resolve().then(() => cb?.(ocrResponse));
                        return;
                    }
                    cb?.({ success: false, error: `Unexpected action: ${msg.action}` });
                }
            }
        }
    };
    context.window = context;

    const uiHelpersSrc = readFileSync(resolve(root, 'src/content/ui-helpers.js'), 'utf8');
    const snipSelSrc = readFileSync(resolve(root, 'src/content/snip-selection.js'), 'utf8');
    const contentSrc = readFileSync(resolve(root, 'src/content/content.js'), 'utf8');

    vm.runInNewContext(`${uiHelpersSrc}\n${snipSelSrc}\n${contentSrc}`, context);

    return {
        context,
        sentMessages,
        clipboardCalls,
        execCommands,
        getStatusToastText: () => {
            const toast = elementsById.get('snip-ask-status-toast');
            return toast ? toast.children.map((c) => c.textContent || '').join('') : '';
        },
        getHintEl: () => createdNodes.find((n) => n._id === 'snip-mode-hint') || null,
        dispatchStartSnip: (payload) => messageListener?.(payload, {}, () => {})
    };
}

test('Popup HTML & synced preview split API Keys toggle and Copy Text into equal 2-col row above decoupled drawer', () => {
    const popupHtml = readFileSync(resolve(root, 'src/popup/popup.html'), 'utf8');
    const syncedHtml = readFileSync(resolve(root, 'website/preview/src/popup/popup.html'), 'utf8');
    const popupJs = readFileSync(resolve(root, 'src/popup/popup.js'), 'utf8');
    const mockJs = readFileSync(resolve(root, 'website/preview/chrome-mock.js'), 'utf8');

    for (const html of [popupHtml, syncedHtml]) {
        assert.match(html, /id="apiKeysToggleBtn"/);
        assert.match(html, /id="copyTextBtn"/);
        assert.match(html, /<span>Extract Text<\/span>/);
        assert.match(html, /Snip &amp; copy text locally — no AI call/);
        assert.match(html, /id="apiKeysDrawer" class="api-keys-drawer hidden"/);
        assert.equal(html.includes('id="apiKeysSection"'), false, 'Legacy <details> wrapper removed cleanly');
        assert.ok(
            html.indexOf('id="copyTextBtn"') < html.indexOf('id="apiKeysDrawer"'),
            'API Keys drawer renders cleanly below the 2-column button row'
        );
    }

    assert.match(popupJs, /startOcrCopySnip/);
    assert.match(popupJs, /mode:\s*'ocr-copy'/);
    assert.match(mockJs, /ocr-copy/);
});

test('Offscreen analyzeOCRQuality preserves multiline formatting while trimming noise', () => {
    const offscreenSrc = readFileSync(resolve(root, 'src/offscreen/offscreen.js'), 'utf8');
    const context = {
        chrome: { runtime: { onMessage: { addListener() {} } } },
        Tesseract: {},
        atob: (s) => s,
        console
    };
    vm.runInNewContext(offscreenSrc, context);

    const quality = context.analyzeOCRQuality('   Line one   tabs\there  \r\n  Line two\n\n\nLine three   ');
    assert.equal(quality.isValid, true);
    assert.equal(quality.multilineText, 'Line one tabs here\nLine two\n\nLine three');
});

test('OCR-copy mode runs local OCR only, zero AI/worker requests, and supports clipboard fallback', async () => {
    // 1. Primary navigator.clipboard.writeText path
    const env1 = loadContentOcrEnv({
        ocrResponse: {
            success: true,
            text: 'Line 1 Line 2',
            multilineText: 'Line 1\nLine 2'
        }
    });

    env1.dispatchStartSnip({ action: 'START_SNIP', mode: 'ocr-copy' });
    assert.equal(env1.getHintEl()?.textContent, 'Drag to copy text (ESC to cancel)');

    env1.context.handleSnipComplete({ left: 0, top: 0, width: 100, height: 50 });
    await new Promise((r) => setTimeout(r, 30));

    assert.deepEqual(env1.sentMessages.map((m) => m.action), ['CAPTURE_VISIBLE_TAB', 'PERFORM_OCR']);
    assert.deepEqual(env1.clipboardCalls, ['Line 1\nLine 2']);
    assert.match(env1.getStatusToastText(), /Copied text \(13 chars\)/);

    // 2. Fallback to hidden textarea + execCommand('copy') when navigator.clipboard rejects
    const env2 = loadContentOcrEnv({
        ocrResponse: {
            success: true,
            text: 'HTTP fallback copy'
        },
        clipboardWriteImpl: async () => {
            throw new Error('Clipboard blocked on non-HTTPS origin');
        },
        execCommandResult: true
    });

    env2.dispatchStartSnip({ action: 'START_SNIP', mode: 'ocr-copy' });
    env2.context.handleSnipComplete({ left: 0, top: 0, width: 100, height: 50 });
    await new Promise((r) => setTimeout(r, 30));

    assert.deepEqual(env2.execCommands, ['copy']);
    assert.match(env2.getStatusToastText(), /Copied text \(18 chars\)/);
});

test('Empty or failed OCR does not overwrite clipboard and shows No readable text found', async () => {
    for (const ocrResponse of [
        { success: false, text: '' },
        { success: true, text: '   \n\t  ', multilineText: '   ' }
    ]) {
        const env = loadContentOcrEnv({ ocrResponse });
        env.dispatchStartSnip({ action: 'START_SNIP', mode: 'ocr-copy' });
        env.context.handleSnipComplete({ left: 0, top: 0, width: 100, height: 50 });
        await new Promise((r) => setTimeout(r, 30));

        assert.equal(env.clipboardCalls.length, 0, 'Must never overwrite clipboard on empty OCR');
        assert.equal(env.execCommands.length, 0, 'Must never run execCommand on empty OCR');
        assert.equal(env.getStatusToastText(), 'No readable text found');
        assert.deepEqual(env.sentMessages.map((m) => m.action), ['CAPTURE_VISIBLE_TAB', 'PERFORM_OCR']);
    }
});

test('manifest.json stays locked with zero clipboardWrite or new host_permissions', () => {
    const manifest = JSON.parse(readFileSync(resolve(root, 'manifest.json'), 'utf8'));
    assert.equal(manifest.permissions.includes('clipboardWrite'), false);
    assert.equal((manifest.optional_permissions || []).includes('clipboardWrite'), false);
    assert.deepEqual(manifest.host_permissions, [
        'https://api.groq.com/*',
        'https://api.openai.com/*',
        'https://generativelanguage.googleapis.com/*',
        'https://openrouter.ai/*'
    ]);
});
