// src/content/ui-helpers.js
// UI utility functions - toasts, text sanitizers, model helpers, loading overlay

/**
 * Global reference for the loading overlay element
 * @type {HTMLElement|null}
 */
let _loadingOverlay = null;
let _loadingOverlayEscapeHandler = null;

function getSnipAskDesign() {
    return window.SNIP_ASK_DESIGN || {
        radius: { md: '8px', pill: '999px' },
        space: { 2: '4px', 3: '6px', 4: '8px', 7: '14px', 9: '18px', 10: '20px' },
        shadow: {
            md: '0 8px 22px rgba(0, 0, 0, 0.22)',
            lg: '0 12px 30px rgba(0, 0, 0, 0.30), 0 0 0 1px rgba(255, 255, 255, 0.055)'
        },
        border: { strong: '1px solid rgba(255, 255, 255, 0.1)' },
        color: { surfaceHeader: '#1d1d1d', textSoft: '#d5d5d5' },
        icon: { sm: '12px' },
        control: { md: '30px', overlay: '40px' },
        type: { small: '12px', ui: '14px' },
        leading: { tight: '1.2' },
        weight: { medium: '500' },
        transition: {
            fast: '0.16s ease',
            entrance: '0.3s cubic-bezier(0.2, 0.8, 0.2, 1)'
        }
    };
}

/**
 * Show a draggable, nonblocking thinking panel while processing a snip.
 */
function showLoadingCursor() {
    hideLoadingCursor({ immediate: true });
    const design = getSnipAskDesign();

    _loadingOverlay = document.createElement('div');
    _loadingOverlay.id = 'snip-loading-overlay';
    _loadingOverlay.style.cssText = `
        position: fixed;
        inset: 0;
        z-index: 2147483646;
        pointer-events: none;
        animation: overlayFadeIn 0.2s ease;
    `;

    const panel = document.createElement('div');
    panel.style.cssText = `
        position: fixed;
        left: 50%;
        top: 50%;
        transform: translate(-50%, -50%);
        display: flex;
        align-items: center;
        gap: ${design.space[7]};
        background: rgba(18, 18, 18, 0.92);
        color: #fff4f1;
        border: ${design.border.strong};
        border-radius: ${design.radius.pill};
        min-width: 150px;
        min-height: ${design.control.overlay};
        padding: ${design.space[3]} ${design.space[4]} ${design.space[3]} ${design.space[9]};
        font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
        box-shadow: ${design.shadow.lg};
        backdrop-filter: blur(10px);
        pointer-events: auto;
        cursor: grab;
        user-select: none;
        touch-action: none;
    `;

    let panelLeft = null;
    let panelTop = null;
    let dragState = null;

    const movePanel = (left, top) => {
        const rect = panel.getBoundingClientRect();
        const margin = 8;
        panelLeft = Math.min(Math.max(left, margin), window.innerWidth - rect.width - margin);
        panelTop = Math.min(Math.max(top, margin), window.innerHeight - rect.height - margin);
        panel.style.left = `${panelLeft}px`;
        panel.style.top = `${panelTop}px`;
        panel.style.transform = 'none';
    };

    panel.addEventListener('pointerdown', (event) => {
        if (event.button !== undefined && event.button !== 0) return;
        if (event.target.closest('button')) return;

        const rect = panel.getBoundingClientRect();
        dragState = {
            offsetX: event.clientX - rect.left,
            offsetY: event.clientY - rect.top
        };
        panel.setPointerCapture(event.pointerId);
        panel.style.cursor = 'grabbing';
    });

    panel.addEventListener('pointermove', (event) => {
        if (!dragState) return;
        movePanel(event.clientX - dragState.offsetX, event.clientY - dragState.offsetY);
    });

    const stopDragging = (event) => {
        if (!dragState) return;
        dragState = null;
        panel.style.cursor = 'grab';
        try {
            panel.releasePointerCapture(event.pointerId);
        } catch {
            // Pointer capture may already be released by the browser.
        }
    };
    panel.addEventListener('pointerup', stopDragging);
    panel.addEventListener('pointercancel', stopDragging);

    const thinkingContainer = document.createElement('div');
    thinkingContainer.style.cssText = `
        display: flex;
        align-items: center;
        gap: ${design.space[4]};
        flex: 1;
        min-width: 0;
    `;

    const bubble = document.createElement('div');
    bubble.style.cssText = `
        display: flex;
        gap: ${design.space[2]};
        width: fit-content;
    `;

    for (let i = 0; i < 3; i++) {
        const dot = document.createElement('span');
        dot.style.cssText = `
            width: 6px;
            height: 6px;
            background: #666;
            border-radius: 50%;
            animation: bounce 1.4s infinite ease-in-out both;
            animation-delay: ${i === 0 ? '-0.32s' : i === 1 ? '-0.16s' : '0s'};
        `;
        bubble.appendChild(dot);
    }

    const text = document.createElement('span');
    text.textContent = 'Thinking...';
    text.style.cssText = `
        font-size: ${design.type.small};
        line-height: ${design.leading.tight};
        font-weight: ${design.weight.medium};
        color: ${design.color.textSoft};
        font-style: normal;
        animation: thinkingPulse 1.5s infinite;
        white-space: nowrap;
    `;
    thinkingContainer.appendChild(bubble);
    thinkingContainer.appendChild(text);

    const cancelButton = document.createElement('button');
    cancelButton.type = 'button';
    cancelButton.innerHTML = `<svg viewBox="0 0 12 12" aria-hidden="true" style="width: ${design.icon.sm}; height: ${design.icon.sm}; display: block;"><path d="M3.25 3.25 8.75 8.75M8.75 3.25 3.25 8.75" fill="none" stroke="currentColor" stroke-width="1.55" stroke-linecap="round"/></svg>`;
    cancelButton.title = 'Stop generating';
    cancelButton.style.cssText = `
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: ${design.control.md};
        height: ${design.control.md};
        background: transparent;
        color: ${design.color.textSoft};
        border: ${design.border.strong};
        border-radius: ${design.radius.pill};
        padding: 0;
        margin-left: auto;
        font: inherit;
        cursor: pointer;
        transition: transform ${design.transition.fast}, background ${design.transition.fast}, border-color ${design.transition.fast};
    `;
    cancelButton.addEventListener('mouseenter', () => {
        cancelButton.style.background = 'rgba(255, 255, 255, 0.06)';
        cancelButton.style.borderColor = 'rgba(255, 107, 74, 0.28)';
        cancelButton.style.color = '#ff8a6d';
        cancelButton.style.transform = 'translateY(-1px)';
    });
    cancelButton.addEventListener('mouseleave', () => {
        cancelButton.style.background = 'transparent';
        cancelButton.style.borderColor = 'rgba(255, 255, 255, 0.12)';
        cancelButton.style.color = '#d5d5d5';
        cancelButton.style.transform = 'translateY(0)';
    });
    cancelButton.addEventListener('click', () => {
        cancelButton.disabled = true;
        cancelButton.style.opacity = '0.75';
        cancelButton.style.cursor = 'default';
        cancelButton.textContent = '...';
        document.dispatchEvent(new CustomEvent('snipAskCancelActiveRequest'));
        hideLoadingCursor({ immediate: true });
        chrome.runtime.sendMessage({ action: 'CANCEL_AI_REQUEST' }, () => {
            if (chrome.runtime.lastError) {
                console.warn('Failed to cancel active AI request:', chrome.runtime.lastError.message);
            }
        });
    });

    _loadingOverlayEscapeHandler = (event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        if (!cancelButton.disabled) {
            cancelButton.click();
        }
    };
    document.addEventListener('keydown', _loadingOverlayEscapeHandler, true);

    panel.appendChild(thinkingContainer);
    panel.appendChild(cancelButton);
    _loadingOverlay.appendChild(panel);

    const style = document.createElement('style');
    style.textContent = `
        @keyframes overlayFadeIn {
            from { opacity: 0; }
            to { opacity: 1; }
        }
        @keyframes bounce {
            0%, 80%, 100% { transform: scale(0); }
            40% { transform: scale(1); background: #f55036; }
        }
        @keyframes thinkingPulse {
            0%, 100% { opacity: 0.5; }
            50% { opacity: 1; }
        }
    `;
    _loadingOverlay.appendChild(style);

    document.body.appendChild(_loadingOverlay);
}

/**
 * Hide the loading overlay
 */
function hideLoadingCursor(options = {}) {
    const { immediate = false } = options;

    if (_loadingOverlayEscapeHandler) {
        document.removeEventListener('keydown', _loadingOverlayEscapeHandler, true);
        _loadingOverlayEscapeHandler = null;
    }

    const overlayToRemove = _loadingOverlay || document.getElementById('snip-loading-overlay');
    _loadingOverlay = null;

    if (!overlayToRemove) {
        return;
    }

    const removeOverlay = () => {
        if (overlayToRemove.parentNode) {
            overlayToRemove.remove();
        }

        document.querySelectorAll('#snip-loading-overlay').forEach((overlay) => {
            if (overlay !== overlayToRemove && overlay !== _loadingOverlay) {
                overlay.remove();
            }
        });
    };

    if (immediate) {
        removeOverlay();
        return;
    }

    overlayToRemove.style.animation = 'overlayFadeIn 0.15s ease reverse';
    setTimeout(removeOverlay, 150);
}


let _visionCapabilityModels = [];

function setVisionModelCapabilities(models) {
    _visionCapabilityModels = Array.isArray(models) ? models : [];
}

/**
 * Helper to identify Vision Models
 * @param {string} modelName - The model name to check
 * @param {Array|null} availableModels - Optional live model list with supportsVision metadata
 * @returns {boolean} - True if the model supports vision/images
 */
function isVisionModel(modelName, availableModels = null) {
    if (!modelName) return false;
    const capabilitySource = Array.isArray(availableModels) ? availableModels : _visionCapabilityModels;
    if (Array.isArray(capabilitySource) && capabilitySource.length > 0) {
        const matched = capabilitySource.find((m) => m && m.value === modelName);
        if (matched && typeof matched.supportsVision === 'boolean') {
            return matched.supportsVision;
        }
    }
    const lower = modelName.toLowerCase();

    // Text-only providers: never send an image, even when the model name looks
    // multimodal (e.g. cerebras:llama-4-scout). Keep in sync with the textOnly
    // flag in src/background/models/provider-registry.js.
    if (lower.startsWith("cerebras:")) return false;
    if (lower.startsWith("snipask:")) return true;

    return lower === "openrouter:openrouter/free" ||
        lower.includes("openrouter/free") ||
        lower.includes("llama-4") ||
        lower.includes("llama4") ||
        lower.includes("qwen3.5") ||
        lower.includes("qwen3.6") ||
        lower.includes("qwen3.8") ||
        lower.includes("qwen3-vl") ||
        lower.includes("-vl") ||
        lower.includes("vision") ||
        lower.includes("gemini") ||
        lower.includes("gemma-3") ||
        lower.includes("gemma-4") ||
        lower.includes("gemma4") ||
        lower.includes("gpt-6") ||
        lower.includes("gpt-5") ||
        lower.includes("gpt-4o") ||
        lower.includes("gpt-4.1") ||
        lower.includes("llava") ||
        lower.includes("moondream") ||
        lower.includes("minicpm") ||
        lower.includes("qwen-vl") ||
        lower.includes("omni") ||
        lower.includes("glm-4.5v") ||
        lower.includes("glm-4.6v") ||
        lower.includes("glm-5.3-flash") ||
        lower.includes("glm-5.4") ||
        lower.includes("glm-5v") ||
        lower.includes("kimi-k") ||
        lower.includes("muse-spark") ||
        lower.includes("muse-wonder") ||
        lower.includes("deepseek-flash");
}

async function getContentPrefs(keys) {
    try {
        const res = await chrome.runtime.sendMessage({ action: 'GET_CONTENT_PREFS', keys });
        return res?.success && res.values ? res.values : {};
    } catch {
        return {};
    }
}

async function setContentPrefs(values) {
    try {
        await chrome.runtime.sendMessage({ action: 'SET_CONTENT_PREFS', values });
    } catch {
        // Ignore preference sync errors if background is unavailable.
    }
}

/**
 * Legacy no-op hook retained for callers; the Cloudflare Worker is the sole
 * authority for Guest Mode rate limits, so usage counts are not cached locally.
 * @param {Object} guestInfo - Guest info from API response
 */
function updateLocalGuestCache(guestInfo) {
    void guestInfo;
}

/**
 * Sanitize model response text - removes thinking tags, HTML artifacts, and other model noise
 * IMPORTANT: Preserves code blocks to avoid stripping valid syntax like <iostream>, <vector>, etc.
 * @param {string} rawText - Raw text from model response
 * @returns {string} - Cleaned text
 */
function sanitizeModelText(rawText) {
    if (!rawText) return rawText;

    let text = rawText;

    // --- STEP 1: PROTECT CODE BLOCKS ---
    // Extract code blocks BEFORE HTML stripping to preserve <iostream>, <T>, etc.
    const codeBlocks = [];
    const inlineCodes = [];
    const blockToken = '\x00CODEBLOCK_';
    const inlineToken = '\x00INLINE_';

    // Protect fenced code blocks: ```lang\ncode\n```
    text = text.replace(/```(\w*)\n?([\s\S]*?)```/g, (match, lang, code) => {
        codeBlocks.push({ lang, code });
        return `${blockToken}${codeBlocks.length - 1}\x00`;
    });

    // Protect inline code: `code`
    text = text.replace(/`([^`]+)`/g, (match, code) => {
        inlineCodes.push(code);
        return `${inlineToken}${inlineCodes.length - 1}\x00`;
    });

    // --- STEP 2: STRIP MODEL ARTIFACTS ---
    // Strip <think>...</think> blocks from Qwen/DeepSeek models
    text = text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
    text = text.replace(/<think>[\s\S]*$/gi, '').trim();

    // Strip malformed JSON artifacts
    text = text.replace(/<\?\s*\{[^}]*\}?\s*/gi, '').trim();

    // Strip other model artifacts
    text = text.replace(/<\|.*?\|>/g, '').trim();
    text = text.replace(/\[INST\][\s\S]*?\[\/INST\]/gi, '').trim();
    text = text.replace(/<\|im_start\|>[\s\S]*?<\|im_end\|>/gi, '').trim();

    // --- STEP 3: STRIP HTML TAGS (code blocks are protected) ---
    // Strip style/script blocks entirely
    text = text.replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '');
    text = text.replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '');

    // Repeatedly strip HTML tags until none remain
    let prevText;
    let iterations = 0;
    const maxIterations = 10;

    do {
        prevText = text;
        iterations++;
        // Strip opening tags with attributes: <code style="...">
        text = text.replace(/<[a-z][a-z0-9]*\s+[^>]*>/gi, '');
        // Strip simple opening tags: <code>
        text = text.replace(/<[a-z][a-z0-9]*>/gi, '');
        // Strip closing tags: </code>
        text = text.replace(/<\/[a-z][a-z0-9]*>/gi, '');
        // Strip self-closing tags: <br/>
        text = text.replace(/<[a-z][a-z0-9]*\s*\/>/gi, '');
    } while (text !== prevText && iterations < maxIterations);

    // Catch remaining HTML-like patterns
    text = text.replace(/<\/?[a-z][^>]*>/gi, '');

    // Clean up excessive horizontal whitespace (preserve newlines)
    text = text.replace(/[^\S\r\n]{3,}/g, '  ').trim();

    // --- STEP 4: RESTORE CODE BLOCKS ---
    // Restore fenced code blocks
    text = text.replace(new RegExp(`${blockToken.replace(/\x00/g, '\\x00')}(\\d+)\\x00`, 'g'), (match, index) => {
        const block = codeBlocks[parseInt(index)];
        return block ? `\`\`\`${block.lang}\n${block.code}\`\`\`` : match;
    });

    // Restore inline code
    text = text.replace(new RegExp(`${inlineToken.replace(/\x00/g, '\\x00')}(\\d+)\\x00`, 'g'), (match, index) => {
        const code = inlineCodes[parseInt(index)];
        return code !== undefined ? `\`${code}\`` : match;
    });

    // --- STEP 5: CLEANUP ---
    const lines = text.split('\n');
    if (lines[0].match(/^\s*Corrected text\s*:/i)) {
        const corrected = lines[0].replace(/^\s*Corrected text\s*:\s*/i, '').trim();
        if (corrected.length < 60) {
            return lines.slice(1).join('\n').trim();
        }
        const trimmed = corrected.length > 200 ? corrected.slice(0, 200) + '…' : corrected;
        return ("Corrected text: " + trimmed + "\n" + lines.slice(1).join('\n')).trim();
    }

    return text;
}

/**
 * Show an error toast notification with optional privacy-safe error reporting.
 * @param {string} message - Error message to display
 * @param {Object} [options]
 * @param {boolean} [options.reportable=true]
 * @param {boolean} [options.autoExpand=false]
 * @param {string} [options.source='toast']
 * @param {string|null} [options.model=null]
 * @param {string|null} [options.mode=null]
 */
function showErrorToast(message, options = {}) {
    const existing = document.getElementById('snip-error-toast');
    if (existing) existing.remove();
    const design = getSnipAskDesign();
    const {
        reportable = true,
        autoExpand = false,
        source = 'toast',
        model = null,
        mode = null
    } = options && typeof options === 'object' ? options : {};

    const normalizedMessage = (() => {
        if (typeof message === 'string') return message;
        if (message == null) return 'Unknown error';
        if (typeof message === 'object') {
            const candidates = [message.message, message.error, message.detail, message.code]
                .filter(value => typeof value === 'string' && value.trim());
            if (candidates.length > 0) return candidates.join(' ');
            try {
                return JSON.stringify(message);
            } catch {
                return String(message);
            }
        }
        return String(message);
    })();

    const toast = document.createElement('div');
    toast.id = 'snip-error-toast';
    toast.style.cssText = `
        position: fixed; top: ${design.space[10]}; right: ${design.space[10]}; z-index: 2147483647;
        padding: 14px 16px; background: ${design.color.surfaceHeader}; color: #f55036;
        border: 1px solid #f55036; border-radius: ${design.radius.md};
        font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
        font-size: ${design.type.ui}; line-height: 1.4;
        box-shadow: ${design.shadow.md};
        animation: slideIn ${design.transition.entrance};
        width: 350px; max-width: calc(100vw - 32px); box-sizing: border-box;
    `;

    const lowerMessage = normalizedMessage.toLowerCase();
    const isUnauthorizedExtension = lowerMessage.includes('unauthorized extension') ||
        lowerMessage.includes('invalid_extension_id') ||
        lowerMessage.includes('invalid_origin');

    const isKeyError = !isUnauthorizedExtension && (lowerMessage.includes('api key') ||
        lowerMessage.includes('invalid') ||
        lowerMessage.includes('401') ||
        lowerMessage.includes('unauthorized'));

    const headerRow = document.createElement('div');
    headerRow.style.cssText = 'display: flex; align-items: flex-start; gap: 10px;';

    const textCol = document.createElement('div');
    textCol.style.cssText = 'flex: 1; min-width: 0; word-break: break-word;';

    const messageLine = document.createElement('div');
    messageLine.textContent = normalizedMessage.startsWith('Warning:')
        ? normalizedMessage
        : 'Warning: ' + normalizedMessage;
    textCol.appendChild(messageLine);

    if (isUnauthorizedExtension || isKeyError) {
        const helpLine = document.createElement('div');
        helpLine.style.cssText = `margin-top: 6px; font-size: ${design.type.small}; line-height: ${design.leading.tight}; color: ${design.color.textSoft};`;
        helpLine.textContent = isUnauthorizedExtension
            ? 'This build is not allowlisted for Guest Mode.'
            : 'Click the extension icon to update your API key.';
        textCol.appendChild(helpLine);
    }

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.textContent = '×';
    closeBtn.title = 'Close';
    closeBtn.setAttribute('aria-label', 'Close error notification');
    closeBtn.style.cssText = `
        flex-shrink: 0; background: transparent; border: none; color: ${design.color.textSoft};
        font-size: 18px; line-height: 1; padding: 0 2px; cursor: pointer; opacity: 0.75;
    `;
    closeBtn.onmouseenter = () => { closeBtn.style.opacity = '1'; };
    closeBtn.onmouseleave = () => { closeBtn.style.opacity = '0.75'; };

    headerRow.append(textCol, closeBtn);
    toast.appendChild(headerRow);

    let dismissTimer = null;
    let isExpanded = false;
    const baseDelay = isKeyError ? 6000 : 5000;

    const clearTimer = () => {
        if (dismissTimer) {
            clearTimeout(dismissTimer);
            dismissTimer = null;
        }
    };

    const startTimer = (delay = baseDelay) => {
        clearTimer();
        if (isExpanded) return;
        dismissTimer = setTimeout(() => toast.remove(), delay);
    };

    closeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        clearTimer();
        toast.remove();
    });

    toast.addEventListener('mouseenter', clearTimer);
    toast.addEventListener('mouseleave', () => {
        if (!isExpanded) startTimer(2500);
    });

    if (reportable) {
        const actionContainer = document.createElement('div');
        actionContainer.style.cssText = 'margin-top: 10px;';

        const reportTriggerBtn = document.createElement('button');
        reportTriggerBtn.type = 'button';
        reportTriggerBtn.textContent = 'Report error';
        reportTriggerBtn.style.cssText = `
            background: rgba(255, 255, 255, 0.06); color: ${design.color.textSoft};
            border: 1px solid rgba(255, 255, 255, 0.14); border-radius: 6px;
            padding: 4px 10px; font-size: 12px; font-weight: 500; cursor: pointer;
        `;

        const buildFallbackPreviewText = () => JSON.stringify({
            type: 'error',
            source,
            model: model || undefined,
            mode: mode || undefined,
            errorMessage: normalizedMessage.slice(0, 800),
            timestamp: new Date().toISOString()
        }, null, 2);

        const expandReportForm = () => {
            if (isExpanded) return;
            isExpanded = true;
            clearTimer();
            actionContainer.innerHTML = '';

            const textarea = document.createElement('textarea');
            textarea.maxLength = 500;
            textarea.rows = 3;
            textarea.placeholder = 'Describe what happened (optional)';
            textarea.style.cssText = `
                width: 100%; box-sizing: border-box; padding: 8px 10px; margin-bottom: 6px;
                background: #101010; color: #ececec; border: 1px solid rgba(255,255,255,0.14);
                border-radius: 6px; font-family: inherit; font-size: 12px; resize: vertical; outline: none;
            `;

            const contactInput = document.createElement('input');
            contactInput.type = 'text';
            contactInput.maxLength = 120;
            contactInput.placeholder = 'Email or Discord (optional, for a reply)';
            contactInput.style.cssText = `
                width: 100%; box-sizing: border-box; padding: 7px 10px; margin-bottom: 6px;
                background: #101010; color: #ececec; border: 1px solid rgba(255,255,255,0.14);
                border-radius: 6px; font-family: inherit; font-size: 12px; outline: none;
            `;

            const privacyNote = document.createElement('div');
            privacyNote.textContent = 'No API keys, screenshots, prompts, or page URLs are sent.';
            privacyNote.style.cssText = 'font-size: 11px; color: #9e9e9e; margin-bottom: 6px;';

            const detailsWrap = document.createElement('details');
            detailsWrap.style.cssText = 'margin-bottom: 8px; font-size: 11px; color: #bdbdbd;';
            const summary = document.createElement('summary');
            summary.textContent = 'View details';
            summary.style.cssText = 'cursor: pointer; user-select: none; color: #d5d5d5;';
            const previewPre = document.createElement('pre');
            previewPre.textContent = 'Loading safe preview...';
            previewPre.style.cssText = `
                margin: 6px 0 0; padding: 8px; background: #101010; color: #bdbdbd;
                border: 1px solid rgba(255,255,255,0.1); border-radius: 6px;
                font-size: 10.5px; line-height: 1.35; max-height: 130px; overflow: auto; white-space: pre-wrap; word-break: break-word;
            `;
            detailsWrap.append(summary, previewPre);

            let cachedPreviewText = '';
            const loadPreview = async () => {
                try {
                    const res = await chrome.runtime.sendMessage({
                        action: 'GET_REPORT_PREVIEW',
                        report: {
                            type: 'error',
                            errorMessage: normalizedMessage,
                            userNote: textarea.value.trim(),
                            contact: contactInput.value.trim(),
                            source,
                            model,
                            mode
                        }
                    });
                    cachedPreviewText = res?.success && res.preview
                        ? JSON.stringify(res.preview, null, 2)
                        : buildFallbackPreviewText();
                } catch {
                    cachedPreviewText = buildFallbackPreviewText();
                }
                previewPre.textContent = cachedPreviewText;
            };

            detailsWrap.addEventListener('toggle', () => {
                if (detailsWrap.open) {
                    void loadPreview();
                }
            });

            const statusLine = document.createElement('div');
            statusLine.style.cssText = 'display: none; font-size: 11.5px; margin-bottom: 8px; color: #ffab91;';

            const btnRow = document.createElement('div');
            btnRow.style.cssText = 'display: flex; align-items: center; gap: 8px; flex-wrap: wrap;';

            const sendBtn = document.createElement('button');
            sendBtn.type = 'button';
            sendBtn.textContent = 'Send report';
            sendBtn.style.cssText = `
                background: #ff6b4a; color: #fff; border: none; border-radius: 6px;
                padding: 5px 12px; font-size: 12px; font-weight: 600; cursor: pointer;
            `;

            const cancelBtn = document.createElement('button');
            cancelBtn.type = 'button';
            cancelBtn.textContent = 'Cancel';
            cancelBtn.style.cssText = `
                background: rgba(255,255,255,0.06); color: #d5d5d5;
                border: 1px solid rgba(255,255,255,0.14); border-radius: 6px;
                padding: 5px 10px; font-size: 12px; cursor: pointer;
            `;

            const copyFallbackBtn = document.createElement('button');
            copyFallbackBtn.type = 'button';
            copyFallbackBtn.textContent = 'Copy details';
            copyFallbackBtn.style.cssText = `
                display: none; background: rgba(255,255,255,0.06); color: #d5d5d5;
                border: 1px solid rgba(255,255,255,0.14); border-radius: 6px;
                padding: 5px 10px; font-size: 12px; cursor: pointer;
            `;

            cancelBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                toast.remove();
            });

            copyFallbackBtn.addEventListener('click', async () => {
                if (!cachedPreviewText) {
                    await loadPreview();
                }
                try {
                    await navigator.clipboard.writeText(cachedPreviewText || buildFallbackPreviewText());
                    copyFallbackBtn.textContent = 'Copied!';
                    setTimeout(() => { copyFallbackBtn.textContent = 'Copy details'; }, 1800);
                } catch {
                    statusLine.textContent = 'Clipboard unavailable.';
                }
            });

            sendBtn.addEventListener('click', async () => {
                sendBtn.disabled = true;
                cancelBtn.disabled = true;
                textarea.disabled = true;
                contactInput.disabled = true;
                sendBtn.textContent = 'Sending...';
                statusLine.style.display = 'none';

                try {
                    const res = await chrome.runtime.sendMessage({
                        action: 'REPORT_ERROR',
                        report: {
                            type: 'error',
                            errorMessage: normalizedMessage,
                            userNote: textarea.value.trim(),
                            contact: contactInput.value.trim(),
                            source,
                            model,
                            mode
                        }
                    });

                    if (res?.success) {
                        actionContainer.innerHTML = '';
                        const sentNotice = document.createElement('div');
                        sentNotice.textContent = 'Report sent — thank you!';
                        sentNotice.style.cssText = 'font-size: 12.5px; font-weight: 600; color: #7dd87f;';
                        actionContainer.appendChild(sentNotice);
                        setTimeout(() => toast.remove(), 2500);
                        return;
                    }

                    throw new Error(res?.error || 'Could not send report.');
                } catch (err) {
                    sendBtn.disabled = false;
                    cancelBtn.disabled = false;
                    textarea.disabled = false;
                    contactInput.disabled = false;
                    sendBtn.textContent = 'Send report';
                    statusLine.textContent = `Could not send report: ${err?.message || 'Network error'}`;
                    statusLine.style.display = 'block';
                    copyFallbackBtn.style.display = 'inline-block';
                }
            });

            btnRow.append(sendBtn, cancelBtn, copyFallbackBtn);
            actionContainer.append(textarea, contactInput, privacyNote, detailsWrap, statusLine, btnRow);

            requestAnimationFrame(() => textarea.focus());
        };

        reportTriggerBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            expandReportForm();
        });

        actionContainer.appendChild(reportTriggerBtn);
        toast.appendChild(actionContainer);

        document.body.appendChild(toast);
        if (autoExpand) {
            expandReportForm();
        } else {
            startTimer();
        }
    } else {
        document.body.appendChild(toast);
        startTimer();
        toast.style.cursor = 'pointer';
        toast.addEventListener('click', () => {
            clearTimer();
            toast.remove();
        });
    }
}

/**
 * Show a compact floating dark/coral status toast (e.g. OCR copy progress/result).
 * Replaces any existing status toast with the same ID cleanly.
 */
function showStatusToast(message, { variant = 'info', duration = 2500, id = 'snip-ask-status-toast' } = {}) {
    if (typeof document === 'undefined' || !document.body) return null;

    const existing = document.getElementById(id);
    if (existing) {
        if (existing._dismissTimer) {
            clearTimeout(existing._dismissTimer);
        }
        existing.remove();
    }

    const toast = document.createElement('div');
    toast.id = id;
    toast.setAttribute('role', 'status');
    toast.setAttribute('aria-live', 'polite');

    const borderColor = variant === 'success'
        ? 'rgba(255, 107, 74, 0.55)'
        : variant === 'error'
            ? 'rgba(255, 107, 74, 0.45)'
            : 'rgba(255, 255, 255, 0.16)';
    const textColor = variant === 'error' ? '#ffab91' : '#f4f4f5';

    toast.style.cssText = `
        position: fixed;
        bottom: 24px;
        left: 50%;
        transform: translateX(-50%);
        z-index: 2147483647;
        display: inline-flex;
        align-items: center;
        gap: 8px;
        padding: 8px 14px;
        border-radius: 999px;
        background: rgba(16, 16, 16, 0.94);
        border: 1px solid ${borderColor};
        color: ${textColor};
        font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
        font-size: 12.5px;
        font-weight: 500;
        line-height: 1.2;
        box-shadow: 0 10px 28px rgba(0, 0, 0, 0.38);
        backdrop-filter: blur(8px);
        pointer-events: auto;
        white-space: nowrap;
        max-width: calc(100vw - 32px);
        overflow: hidden;
        text-overflow: ellipsis;
    `;

    const dot = document.createElement('span');
    dot.setAttribute('aria-hidden', 'true');
    dot.style.cssText = `
        width: 7px;
        height: 7px;
        border-radius: 999px;
        background: #ff6b4a;
        flex-shrink: 0;
    `;

    const label = document.createElement('span');
    label.textContent = String(message || '');
    toast.append(dot, label);

    document.body.appendChild(toast);

    if (duration > 0) {
        toast._dismissTimer = setTimeout(() => {
            if (toast.parentNode) toast.remove();
        }, duration);
    }

    return toast;
}

/**
 * Copy text to clipboard reliably via navigator.clipboard with hidden textarea fallback.
 * Never writes empty strings.
 */
async function copyTextToClipboard(text) {
    if (typeof text !== 'string' || text.length === 0) {
        return false;
    }

    if (typeof navigator !== 'undefined' && navigator?.clipboard?.writeText) {
        try {
            await navigator.clipboard.writeText(text);
            return true;
        } catch {
            // Fall through to execCommand fallback on HTTP origins or unfocused frames.
        }
    }

    if (typeof document === 'undefined' || !document.body) {
        return false;
    }

    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.cssText = 'position: fixed; top: -9999px; left: -9999px; opacity: 0; pointer-events: none;';
    document.body.appendChild(textarea);

    const activeElement = document.activeElement;
    try {
        textarea.focus();
        textarea.select();
        textarea.setSelectionRange(0, text.length);
        return document.execCommand('copy') === true;
    } catch {
        return false;
    } finally {
        textarea.remove();
        if (activeElement && typeof activeElement.focus === 'function') {
            try {
                activeElement.focus({ preventScroll: true });
            } catch {
                // Ignore focus restore errors.
            }
        }
    }
}

