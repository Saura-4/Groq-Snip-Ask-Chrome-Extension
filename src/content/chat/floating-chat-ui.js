// src/content/chat/floating-chat-ui.js
// FloatingChatUI class - the main chat window component

/**
 * FloatingChatUI - Floating chat window for AI interactions
 */
class FloatingChatUI {
    constructor() {
        this.uiId = crypto.randomUUID();
        this.chatHistory = [];
        this.currentModel = null;
        this.currentMode = null; // Track selected mode (short/detailed/code/default/custom)
        this.displayMode = 'popup';
        this.availableModels = [];
        this.customModes = [];  // User-created custom modes
        this.customPrompt = ''; // Custom prompt text for 'custom' mode
        this.isGuestMode = false;
        this.isMinimized = false;
        this.hasSavedPosition = false;
        this.initialUserMessage = null;
        this.initialBase64Image = null;
        this.allImages = [];  // Store all snipped images for compare window
        this.activeTabId = null;
        this.windowId = null;
        this.windowOpacity = 100;
    }

    /**
     * Static factory method for async initialization
     * @returns {Promise<FloatingChatUI>}
     */
    static async create(options = {}) {
        const ui = new FloatingChatUI();
        ui.isSidePanelHost = options.isSidePanelHost === true;
        await ui.initModel();
        if (ui.isSidePanelHost) {
            ui.displayMode = 'sidebar';
        }
        ui.createWindow();
        ui.loadState();
        return ui;
    }

    static async createFromSession(session, options = {}) {
        const ui = await FloatingChatUI.create({
            isSidePanelHost: options.isSidePanelHost === true
        });
        ui.hydrateFromSession(session, {
            ...options,
            preferLiveModels: ui._hasLiveModels === true
        });
        return ui;
    }

    /**
     * Initialize model list and current model from background script
     */
    async initModel() {
        // Fetch model list from background script (uses centralized models-config.js)
        const modelResult = await new Promise(resolve => {
            try {
                chrome.runtime.sendMessage({ action: "GET_CHAT_WINDOW_MODELS" }, (res) => {
                    if (chrome.runtime?.lastError) {
                        resolve(null);
                        return;
                    }
                    resolve(res || null);
                });
            } catch {
                resolve(null);
            }
        });

        if (modelResult && modelResult.success && Array.isArray(modelResult.models)) {
            this.availableModels = modelResult.models;
            this.isGuestMode = modelResult.isGuestMode === true;
            this._hasLiveModels = true;
            if (typeof setVisionModelCapabilities === 'function') {
                setVisionModelCapabilities(this.availableModels);
            }
        } else {
            // Fallback: minimal default if background script fails
            console.warn('Failed to fetch models from background:', modelResult?.error);
            this.availableModels = [
                { value: 'groq:auto', name: 'Auto' }
            ];
            this.isGuestMode = false;
            this._hasLiveModels = false;
        }

        // Get the current selected model, mode, and custom modes via background prefs bridge
        const storage = await getContentPrefs(['selectedModel', 'selectedMode', 'customModes', 'customPrompt', 'windowOpacity']);
        const desiredModel = storage.selectedModel || 'groq:auto';
        this.currentMode = storage.selectedMode || 'short';
        this.displayMode = 'popup';
        this.customModes = storage.customModes || [];
        this.customPrompt = storage.customPrompt || '';
        this.windowOpacity = storage.windowOpacity !== undefined ? Number(storage.windowOpacity) : 100;

        // If current model is not in available models, fall back to Auto in Guest Mode or first available
        const sessionApi = typeof window !== 'undefined' ? window.SnipAskSession : null;
        this.currentModel = typeof sessionApi?.resolveAvailableModelSelection === 'function'
            ? sessionApi.resolveAvailableModelSelection(desiredModel, this.availableModels, this.isGuestMode)
            : (this.availableModels.some(m => m.value === desiredModel)
                ? desiredModel
                : (this.availableModels[0]?.value || desiredModel));

        this.updateCompareButton();
    }

    /**
     * Close and cleanup the chat window
     */
    close() {
        // Cleanup drag, bubble, and window capture keyboard listeners to prevent memory leaks
        if (this._dragCleanup) {
            this._dragCleanup();
            this._dragCleanup = null;
        }
        if (this._bubbleCleanup) {
            this._bubbleCleanup();
            this._bubbleCleanup = null;
        }
        if (this._windowKeyCleanup) {
            this._windowKeyCleanup();
            this._windowKeyCleanup = null;
        }

        // Trigger exit animation if container exists
        if (this.container) {
            this.container.style.animation = 'slideOut 0.2s cubic-bezier(0.2, 0.8, 0.2, 1) both';

            // Wait for animation to finish
            setTimeout(() => {
                if (this.host) {
                    this.host.remove();
                    this.host = null;
                }
                WindowManager.unregister(this);
            }, 200); // Match animation duration
        } else {
            if (this.host) {
                this.host.remove();
                this.host = null;
            }
            WindowManager.unregister(this);
        }
    }

    /**
     * Minimize the chat window to a bubble
     */
    minimize() {
        if (this.isMinimized) return;
        this.isMinimized = true;

        // Store current dimensions and display states for restoration
        const rect = this.container.getBoundingClientRect();
        this._savedState = {
            width: this.container.style.width,
            height: this.container.style.height,
            minWidth: this.container.style.minWidth,
            minHeight: this.container.style.minHeight,
            maxWidth: this.container.style.maxWidth,
            maxHeight: this.container.style.maxHeight,
            background: this.container.style.background,
            border: this.container.style.border,
            borderRadius: this.container.style.borderRadius,
            boxShadow: this.container.style.boxShadow,
            overflow: this.container.style.overflow,
            backdropFilter: this.container.style.backdropFilter,
            top: rect.top,
            left: rect.left,
            childDisplays: []
        };

        // Hide all content and store original display values
        Array.from(this.container.children).forEach(child => {
            this._savedState.childDisplays.push(child.style.display);
            child.style.display = 'none';
        });

        // Create minimized bubble
        this.container.style.width = 'auto';
        this.container.style.height = 'auto';
        this.container.style.minWidth = 'unset';
        this.container.style.minHeight = 'unset';
        this.container.style.maxWidth = 'calc(100vw - 16px)';
        this.container.style.maxHeight = 'unset';
        this.container.style.background = 'transparent';
        this.container.style.border = 'none';
        this.container.style.borderRadius = '999px';
        this.container.style.boxShadow = 'none';
        this.container.style.overflow = 'visible';
        this.container.style.backdropFilter = 'none';
        this.container.style.resize = 'none';

        // Create bubble element
        this.bubble = document.createElement("div");
        this.bubble.style.cssText = `
            min-height: var(--sa-control-overlay);
            padding: var(--sa-space-3) var(--sa-space-4) var(--sa-space-3) var(--sa-space-6);
            background: rgba(18, 18, 18, 0.92);
            color: #fff4f1;
            border: var(--sa-border-strong);
            border-radius: var(--sa-radius-pill);
            box-shadow: var(--sa-shadow-lg);
            backdrop-filter: blur(10px);
            cursor: move;
            display: flex;
            align-items: center;
            gap: var(--sa-space-5);
            white-space: nowrap;
            user-select: none;
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
        `;
        const bubbleIcon = document.createElement('img');
        bubbleIcon.src = chrome.runtime.getURL("assets/icons/icon-32.png");
        bubbleIcon.alt = "Snip & Ask";
        bubbleIcon.style.cssText = `
            width: var(--sa-icon-lg);
            height: var(--sa-icon-lg);
            display: block;
            object-fit: contain;
            flex: 0 0 auto;
        `;

        const bubbleLabel = document.createElement('span'); this._bubbleLabel = bubbleLabel;
        bubbleLabel.style.cssText = `
            color: #d5d5d5;
            font-size: var(--sa-type-small);
            line-height: var(--sa-leading-tight);
            max-width: 180px;
            overflow: hidden;
            text-overflow: ellipsis;
        `;
        bubbleLabel.textContent = this._getModelDisplayName(this.currentModel);

        const expandButton = document.createElement('button');
        expandButton.type = 'button';
        expandButton.innerHTML = '<svg viewBox="0 0 12 12" aria-hidden="true" style="width: var(--sa-icon-sm); height: var(--sa-icon-sm); display: block;"><path d="M3 7.25 6 4.25l3 3" fill="none" stroke="currentColor" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round"/></svg>';
        expandButton.style.cssText = `
            display: inline-flex;
            align-items: center;
            justify-content: center;
            width: var(--sa-control-md);
            height: var(--sa-control-md);
            background: transparent;
            color: #d5d5d5;
            border: var(--sa-border-strong);
            border-radius: var(--sa-radius-pill);
            padding: 0;
            font: inherit;
            cursor: pointer;
            transition: transform var(--sa-transition-fast), background var(--sa-transition-fast), border-color var(--sa-transition-fast), color var(--sa-transition-fast);
        `;
        expandButton.title = 'Expand';
        expandButton.addEventListener('mouseenter', () => {
            expandButton.style.background = 'rgba(255, 255, 255, 0.06)';
            expandButton.style.borderColor = 'rgba(255, 107, 74, 0.28)';
            expandButton.style.color = '#ff8a6d';
            expandButton.style.transform = 'translateY(-1px)';
        });
        expandButton.addEventListener('mouseleave', () => {
            expandButton.style.background = 'transparent';
            expandButton.style.borderColor = 'rgba(255, 255, 255, 0.12)';
            expandButton.style.color = '#d5d5d5';
            expandButton.style.transform = 'translateY(0)';
        });

        this.bubble.appendChild(bubbleIcon);
        this.bubble.appendChild(bubbleLabel);
        this.bubble.appendChild(expandButton);
        this.bubble.title = 'Drag to move';

        // Make bubble draggable
        this.makeBubbleDraggable(this.bubble);

        // Click on button to expand
        expandButton.onclick = (e) => {
            e.stopPropagation();
            this.expand();
        };

        this.container.appendChild(this.bubble);
    }

    /**
     * Expand from minimized bubble to full window
     */
    expand() {
        if (!this.isMinimized) return;
        this.isMinimized = false;

        // Remove bubble first
        if (this.bubble) {
            this.bubble.remove();
            this.bubble = null; this._bubbleLabel = null;
        }

        // Restore children visibility with original display values
        const children = Array.from(this.container.children);
        children.forEach((child, index) => {
            if (this._savedState && this._savedState.childDisplays[index] !== undefined) {
                child.style.display = this._savedState.childDisplays[index];
            } else {
                child.style.removeProperty('display');
            }
        });

        // Restore dimensions
        if (this._savedState) {
            this.container.style.width = this._savedState.width || '450px';
            this.container.style.height = this._savedState.height || '500px';
            this.container.style.minWidth = this._savedState.minWidth || '300px';
            this.container.style.minHeight = this._savedState.minHeight || '200px';
            this.container.style.maxWidth = this._savedState.maxWidth || '90vw';
            this.container.style.maxHeight = this._savedState.maxHeight || '90vh';
            this.container.style.background = this._savedState.background || 'var(--sa-surface-base)';
            this.container.style.border = this._savedState.border || 'var(--sa-border-strong)';
            this.container.style.borderRadius = this._savedState.borderRadius || 'var(--sa-radius-xl)';
            this.container.style.boxShadow = this._savedState.boxShadow || 'var(--sa-shadow-overlay)';
            this.container.style.overflow = this._savedState.overflow || 'hidden';
            this.container.style.backdropFilter = this._savedState.backdropFilter || 'blur(6px)';
            this.container.style.resize = 'both';
        }

        this.applyOpacity(this.windowOpacity);
        this._savedState = null;
    }

    /**
     * Apply window opacity setting
     * @param {number} opacity - 50 to 100
     */
    applyOpacity(opacity) {
        if (this.isSidePanelHost) return;
        const val = opacity !== undefined && opacity !== null ? Number(opacity) : 100;
        const bounded = Math.max(50, Math.min(100, Number.isFinite(val) ? val : 100));
        this.windowOpacity = bounded;
        const normalized = (bounded / 100).toString();
        if (this.container) {
            this.container.style.setProperty('--sa-window-opacity', normalized);
            this.container.style.opacity = normalized;
        }
    }

    /**
     * Make the minimized bubble draggable
     * @param {HTMLElement} bubble
     */
    makeBubbleDraggable(bubble) {
        let isDragging = false;
        let offsetX, offsetY;

        bubble.addEventListener('mousedown', (e) => {
            if (e.target.closest?.('button')) return;
            isDragging = true;
            const rect = this.container.getBoundingClientRect();
            offsetX = e.clientX - rect.left;
            offsetY = e.clientY - rect.top;
            e.preventDefault();
        });

        const onMouseMove = (e) => {
            if (isDragging) {
                this.container.style.left = (e.clientX - offsetX) + 'px';
                this.container.style.top = (e.clientY - offsetY) + 'px';
                this.container.style.right = 'auto';
            }
        };

        const onMouseUp = () => {
            isDragging = false;
        };

        document.addEventListener('mousemove', onMouseMove);
        document.addEventListener('mouseup', onMouseUp);

        // Store cleanup function to prevent memory leaks
        this._bubbleCleanup = () => {
            document.removeEventListener('mousemove', onMouseMove);
            document.removeEventListener('mouseup', onMouseUp);
        };
    }

    /**
     * Create the chat window DOM structure
     */
    createWindow() {
        this.host = document.createElement("div");
        this.host.id = "groq-chat-host";
        this.host.style.cssText = "all: initial; position: fixed; z-index: 2147483647; top: 0; left: 0;";

        this.shadow = this.host.attachShadow({ mode: 'closed' });

        this.container = document.createElement("div");
        this.container.className = "chat-container";
        this.container.style.cssText = `
            position: fixed; 
            width: 420px; height: 460px;
            background: var(--sa-surface-base);
            color: var(--sa-text-primary);
            color-scheme: dark;
            border: var(--sa-border-strong); border-radius: var(--sa-radius-xl);
            box-shadow: var(--sa-shadow-overlay);
            display: flex; flex-direction: column;
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Roboto', sans-serif; font-size: var(--sa-type-ui); line-height: var(--sa-leading-normal);
            resize: both; overflow: hidden; 
            min-width: 320px; min-height: 280px;
            max-width: 90vw; max-height: 90vh;
            backdrop-filter: blur(6px);
            opacity: var(--sa-window-opacity, 1);
            animation: slideIn var(--sa-transition-entrance) both;
        `;
        this.applyOpacity(this.windowOpacity);

        // Inject UX Polish Styles (Tables, Code Blocks, Typing Indicator)
        const style = document.createElement('style');
        const designVars = window.SNIP_ASK_DESIGN?.cssVars?.(':host') || '';
        style.textContent = `
            ${designVars}

            :host,
            .chat-container {
                color-scheme: dark;
            }

            /* WINDOW TRANSITIONS */
            @keyframes slideIn {
                from { opacity: 0; transform: translateY(20px) scale(0.95); }
                to { opacity: var(--sa-window-opacity, 1); transform: translateY(0) scale(1); }
            }
            @keyframes slideOut {
                from { opacity: var(--sa-window-opacity, 1); transform: translateY(0) scale(1); }
                to { opacity: 0; transform: translateY(10px) scale(0.95); }
            }

            /* PROSE & MARKDOWN (.sa-markdown) */
            .sa-markdown {
                font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
                font-size: 13.5px;
                line-height: 1.6;
                color: #d4d4d8;
                word-wrap: break-word;
            }
            .sa-markdown > *:first-child { margin-top: 0; }
            .sa-markdown > *:last-child { margin-bottom: 0; }
            .sa-markdown p { margin: 0 0 10px 0; }
            .sa-markdown h1,
            .sa-markdown h2,
            .sa-markdown h3,
            .sa-markdown h4,
            .sa-markdown h5,
            .sa-markdown h6 {
                color: #f4f4f5;
                font-weight: 600;
                line-height: 1.3;
                margin: 14px 0 6px 0;
            }
            .sa-markdown h1 { font-size: 16px; }
            .sa-markdown h2 { font-size: 14.5px; }
            .sa-markdown h3 { font-size: 13.5px; }
            .sa-markdown h4,
            .sa-markdown h5,
            .sa-markdown h6 { font-size: 13px; color: #a1a1aa; }
            .sa-markdown ul,
            .sa-markdown ol {
                margin: 8px 0;
                padding-left: 20px;
            }
            .sa-markdown ul { list-style: disc; }
            .sa-markdown ol { list-style: decimal; }
            .sa-markdown li {
                margin: 4px 0;
                color: #e4e4e7;
                line-height: 1.6;
            }
            .sa-markdown li::marker {
                color: #ff8a6d;
                font-weight: 600;
            }
            .sa-markdown li > p { margin: 2px 0; }
            .sa-markdown blockquote {
                border-left: 3px solid #f55036;
                margin: 10px 0;
                padding: 6px 12px;
                color: #a1a1aa;
                background: rgba(245, 80, 54, 0.06);
                border-radius: 0 6px 6px 0;
            }
            .sa-markdown blockquote p { margin: 0; }
            .sa-markdown hr {
                border: none;
                height: 1px;
                background: rgba(255, 255, 255, 0.10);
                margin: 12px 0;
            }
            .sa-markdown strong { color: #f4f4f5; font-weight: 600; }
            .sa-markdown em { color: #e4e4e7; }
            .sa-markdown del { color: #71717a; }
            .sa-markdown a {
                color: #ff8a6d;
                text-decoration: underline;
                text-underline-offset: 2px;
                text-decoration-color: rgba(255, 138, 109, 0.45);
            }
            .sa-markdown a:hover { color: #ffb09c; }
            .sa-markdown :not(pre) > code {
                background: rgba(255, 255, 255, 0.07);
                color: #e4e4e7;
                border: 1px solid rgba(255, 255, 255, 0.08);
                padding: 1px 5px;
                border-radius: 4px;
                font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
                font-size: 0.88em;
            }

            /* MARKDOWN TABLES */
            .table-container { overflow-x: auto; border-radius: var(--sa-radius-md); border: var(--sa-border-default); background: var(--sa-surface-panel); margin: 10px 0; }
            table { width: 100%; border-collapse: collapse; font-size: var(--sa-type-body); line-height: var(--sa-leading-normal); text-align: left; }
            th { background: var(--sa-surface-header); padding: 8px 11px; color: var(--sa-text-muted); font-weight: var(--sa-font-semibold); border-bottom: var(--sa-border-default); }
            td { padding: 8px 11px; border-bottom: var(--sa-border-subtle); color: var(--sa-text-soft); }
            tr:last-child td { border-bottom: none; }
            
            /* ENHANCED CODE BLOCKS & SYNTAX TOKENS */
            .code-block-wrapper { background: #0d0d0d; border: 1px solid rgba(255, 255, 255, 0.08); border-radius: var(--sa-radius-md); overflow: hidden; margin: 10px 0; }
            .code-header { display: flex; justify-content: space-between; align-items: center; background: #161616; padding: 6px 12px; border-bottom: 1px solid rgba(255, 255, 255, 0.07); }
            .lang-label { font-size: 10px; line-height: 1.2; color: #787878; font-weight: 600; letter-spacing: 0.4px; text-transform: uppercase; }
            .copy-btn { background: transparent; border: none; color: #888; font-size: 11px; line-height: 1.2; cursor: pointer; display: inline-flex; align-items: center; gap: 4px; padding: 2px 4px; border-radius: 4px; transition: color 0.15s ease; }
            .copy-btn:hover { color: #f4f4f5; }
            pre { margin: 0; padding: 12px; overflow-x: auto; }
            pre code { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; font-size: 12px; line-height: 1.55; color: #d4d4d8; display: block; }
            .sa-tok-kw { color: #ff8a6d; font-weight: 500; }
            .sa-tok-str { color: #a5d6a7; }
            .sa-tok-cmt { color: #71717a; font-style: italic; }
            .sa-tok-num { color: #f6c177; }
            .sa-tok-fn { color: #93c5fd; }

            /* THIN CUSTOM SCROLLBARS (NO WINDOWS ARROWS) */
            .chat-messages-scroll::-webkit-scrollbar,
            .sa-markdown pre::-webkit-scrollbar,
            .sa-markdown .table-container::-webkit-scrollbar,
            .chat-followup-input::-webkit-scrollbar {
                width: 5px;
                height: 5px;
            }
            .chat-messages-scroll::-webkit-scrollbar-track,
            .sa-markdown pre::-webkit-scrollbar-track,
            .sa-markdown .table-container::-webkit-scrollbar-track,
            .chat-followup-input::-webkit-scrollbar-track {
                background: transparent;
            }
            .chat-messages-scroll::-webkit-scrollbar-thumb,
            .sa-markdown pre::-webkit-scrollbar-thumb,
            .sa-markdown .table-container::-webkit-scrollbar-thumb,
            .chat-followup-input::-webkit-scrollbar-thumb {
                background: #3a3a3a;
                border-radius: 999px;
            }
            .chat-messages-scroll::-webkit-scrollbar-thumb:hover,
            .sa-markdown pre::-webkit-scrollbar-thumb:hover,
            .sa-markdown .table-container::-webkit-scrollbar-thumb:hover,
            .chat-followup-input::-webkit-scrollbar-thumb:hover {
                background: #525252;
            }
            .chat-messages-scroll::-webkit-scrollbar-button,
            .sa-markdown pre::-webkit-scrollbar-button,
            .sa-markdown .table-container::-webkit-scrollbar-button,
            .chat-followup-input::-webkit-scrollbar-button {
                display: none;
                width: 0;
                height: 0;
            }

            /* HEADER TOOLBAR */
            .chat-header {
                gap: 6px;
            }
            .chat-header-title {
                flex: 1 1 0;
                min-width: 0;
                overflow: hidden;
                display: flex;
                align-items: center;
                gap: 6px;
            }
            .chat-header-select,
            .chat-model-select,
            .chat-mode-select {
                box-sizing: border-box;
                height: var(--sa-control-xl);
                min-width: 0;
                flex: 1 1 0;
                width: auto;
                max-width: 100%;
                overflow: hidden;
                text-overflow: ellipsis;
                color-scheme: dark;
                background: rgba(255, 255, 255, 0.04);
                background-color: #181818;
                color: var(--sa-text-strong);
                border: 1px solid rgba(255, 255, 255, 0.08);
                border-radius: var(--sa-radius-md);
                padding: 0 var(--sa-space-5);
                font-size: var(--sa-type-body);
                font-weight: var(--sa-font-medium);
                line-height: var(--sa-leading-tight);
                cursor: pointer;
                outline: none;
                transition: background var(--sa-transition-normal), border-color var(--sa-transition-normal), color var(--sa-transition-normal);
            }
            .chat-header-select:hover,
            .chat-header-select:focus,
            .chat-model-select:hover,
            .chat-model-select:focus,
            .chat-mode-select:hover,
            .chat-mode-select:focus {
                background-color: #202020;
                border-color: rgba(255, 255, 255, 0.14);
            }
            .chat-model-select option,
            .chat-mode-select option,
            .chat-header-select option {
                background-color: #141414;
                color: #e8e8e8;
            }
            .chat-model-select optgroup,
            .chat-mode-select optgroup,
            .chat-header-select optgroup {
                background-color: #1a1a1a;
                color: #ff8a6d;
                font-style: normal;
                font-weight: 600;
            }
            .chat-header-actions {
                box-sizing: border-box;
                height: var(--sa-control-xl);
                display: inline-flex;
                align-items: center;
                gap: var(--sa-space-1);
                padding: var(--sa-space-1);
                flex: 0 0 auto;
                background: rgba(255, 255, 255, 0.02);
                border: 1px solid rgba(255, 255, 255, 0.06);
                border-radius: var(--sa-radius-lg);
            }
            .chat-header-action {
                box-sizing: border-box;
                width: var(--sa-control-sm);
                height: var(--sa-control-sm);
                appearance: none;
                background: transparent;
                color: #b8b8b8;
                border: 1px solid transparent;
                border-radius: var(--sa-radius-md);
                cursor: pointer;
                display: inline-flex;
                align-items: center;
                justify-content: center;
                padding: 0;
                flex: 0 0 auto;
                transition: background var(--sa-transition-normal), border-color var(--sa-transition-normal), color var(--sa-transition-normal), transform var(--sa-transition-fast);
            }
            .chat-header-action:hover:not(:disabled) {
                background: var(--sa-surface-hover);
                border-color: rgba(255,255,255,0.08);
                color: var(--sa-accent-soft);
            }
            .chat-header-action:focus-visible {
                outline: none;
                border-color: rgba(255,107,74,0.24);
            }
            .chat-header-action:active:not(:disabled) { transform: scale(0.96); }
            .chat-header-action:disabled,
            .chat-header-action.disabled {
                opacity: 0.35;
                cursor: not-allowed;
                pointer-events: auto;
            }
            .chat-header-action:disabled:hover,
            .chat-header-action.disabled:hover {
                background: transparent;
                border-color: transparent;
                color: #b8b8b8;
                transform: none;
            }
            .chat-header-action svg {
                width: var(--sa-icon-md);
                height: var(--sa-icon-md);
                display: block;
            }
            .chat-action-btn--quiet {
                width: var(--sa-control-xs);
                padding-left: 0 !important;
                padding-right: 0 !important;
            }
            .chat-action-btn--quiet svg {
                width: var(--sa-icon-xs);
                height: var(--sa-icon-xs);
                display: block;
            }
            .chat-action-btn svg {
                width: var(--sa-icon-xs);
                height: var(--sa-icon-xs);
                display: block;
                flex: 0 0 auto;
            }
            .assistant-actions {
                opacity: 0.72;
                transition: opacity var(--sa-transition-normal);
            }
            .assistant-message:hover .assistant-actions,
            .assistant-message:focus-within .assistant-actions {
                opacity: 1;
            }
            .snip-message {
                max-width: 68% !important;
                padding: var(--sa-space-3) !important;
                opacity: 0.86;
                transition: opacity var(--sa-transition-normal), border-color var(--sa-transition-normal);
            }
            .snip-message:hover,
            .snip-message:focus-within {
                opacity: 1;
            }
            .snip-ocr-toggle:focus-visible {
                outline: none;
                border-color: rgba(255,107,74,0.32) !important;
                color: var(--sa-accent-soft) !important;
            }

            /* CHAT COMPOSER */
            .chat-input-area {
                box-sizing: border-box;
                padding: var(--sa-space-4) var(--sa-space-5) var(--sa-space-5);
                border-top: var(--sa-border-subtle);
                background: var(--sa-surface-canvas);
                border-radius: 0 0 var(--sa-radius-xl) var(--sa-radius-xl);
                flex-shrink: 0;
            }
            .chat-input-shell {
                box-sizing: border-box;
                display: flex;
                align-items: flex-end;
                gap: var(--sa-space-2);
                min-height: var(--sa-control-input);
                background: var(--sa-surface-base);
                border: var(--sa-border-default);
                border-radius: var(--sa-radius-lg);
                padding: var(--sa-space-2) var(--sa-space-2) var(--sa-space-2) var(--sa-space-6);
                box-shadow: inset 0 1px 0 rgba(255,255,255,0.025);
                transition: border-color var(--sa-transition-normal), background var(--sa-transition-normal), box-shadow var(--sa-transition-normal);
            }
            .chat-input-shell:focus-within {
                background: var(--sa-surface-panel);
                border-color: rgba(255,107,74,0.18);
                box-shadow: inset 0 1px 0 rgba(255,255,255,0.035);
            }
            .chat-followup-input {
                box-sizing: border-box;
                flex: 1 1 auto;
                min-width: 0;
                min-height: 22px;
                max-height: 112px;
                background: transparent;
                border: none;
                color: var(--sa-text-primary);
                padding: var(--sa-space-3) 0;
                resize: none;
                font-family: inherit;
                font-size: var(--sa-type-body);
                line-height: var(--sa-leading-normal);
                outline: none;
            }
            .chat-followup-input::placeholder {
                color: var(--sa-text-subtle);
            }
            .chat-send-btn {
                box-sizing: border-box;
                width: var(--sa-control-lg);
                height: var(--sa-control-lg);
                min-width: var(--sa-control-lg);
                border: 1px solid rgba(255, 255, 255, 0.06);
                border-radius: var(--sa-radius-md);
                background: rgba(255, 255, 255, 0.04);
                color: #777;
                cursor: pointer;
                display: inline-flex;
                align-items: center;
                justify-content: center;
                padding: 0;
                font-size: var(--sa-type-ui);
                font-weight: var(--sa-font-semibold);
                line-height: var(--sa-leading-tight);
                box-shadow: none;
                margin-left: var(--sa-space-1);
                transition: background var(--sa-transition-normal), border-color var(--sa-transition-normal), color var(--sa-transition-normal), transform var(--sa-transition-fast), opacity var(--sa-transition-normal);
            }
            .chat-send-btn svg {
                width: var(--sa-icon-md);
                height: var(--sa-icon-md);
                display: block;
            }
            .chat-send-btn:hover:not(:disabled) {
                background: rgba(255, 255, 255, 0.08);
                border-color: rgba(255, 255, 255, 0.14);
                color: #d4d4d8;
            }
            .chat-send-btn.is-active {
                background: #f55036;
                border-color: rgba(255, 255, 255, 0.12);
                color: #ffffff;
            }
            .chat-send-btn.is-active:hover:not(:disabled) {
                background: #e0432b;
                border-color: rgba(255, 255, 255, 0.18);
                color: #ffffff;
            }
            .chat-send-btn.is-stop {
                background: rgba(255, 255, 255, 0.08);
                border-color: rgba(255, 255, 255, 0.14);
                color: #f4f4f5;
            }
            .chat-send-btn.is-stop:hover:not(:disabled) {
                background: rgba(245, 80, 54, 0.18);
                border-color: rgba(245, 80, 54, 0.36);
                color: #ff8a6d;
            }
            .chat-send-btn:focus-visible {
                outline: none;
                border-color: rgba(255,107,74,0.36);
            }
            .chat-send-btn:active:not(:disabled) {
                transform: scale(0.96);
            }
            .chat-send-btn:disabled {
                cursor: default;
                background: rgba(255,255,255,0.03);
                border-color: transparent;
                color: #555;
            }
            
            /* TYPING INDICATOR */
            .typing-container { display: flex; align-items: center; gap: var(--sa-space-5); margin-bottom: var(--sa-space-5); padding: 0; width: fit-content; max-width: 100%; }
            .typing-bubble { background: transparent; padding: 0; display: flex; gap: var(--sa-space-2); width: fit-content; }
            .dot { width: 6px; height: 6px; background: #666; border-radius: 50%; animation: bounce 1.4s infinite ease-in-out both; }
            .dot:nth-child(1) { animation-delay: -0.32s; }
            .dot:nth-child(2) { animation-delay: -0.16s; }
            @keyframes bounce { 0%, 80%, 100% { transform: scale(0); } 40% { transform: scale(1); background: #f55036; } }
            .thinking-text { font-size: var(--sa-type-meta); line-height: var(--sa-leading-tight); color: var(--sa-text-muted); font-style: normal; animation: pulse 1.5s infinite; }
            @keyframes pulse { 0%, 100% { opacity: 0.5; } 50% { opacity: 1; } }
            .stop-btn { width: var(--sa-control-xs); height: var(--sa-control-xs); background: transparent; border: none; color: var(--sa-text-subtle); padding: 0; border-radius: var(--sa-radius-pill); cursor: pointer; display: inline-flex; align-items: center; justify-content: center; transition: background var(--sa-transition-normal), color var(--sa-transition-normal), transform var(--sa-transition-fast); margin-left: var(--sa-space-1); }
            .stop-btn svg { width: var(--sa-icon-sm); height: var(--sa-icon-sm); display: block; }
            .stop-btn:hover { color: #ff8a6d; background: rgba(245, 80, 54, 0.08); }
            .stop-btn:active { transform: scale(0.94); }
            
            /* MATH BLOCKS (LaTeX) */
            .math-block { background: rgba(139, 92, 246, 0.1); border: 1px solid rgba(139, 92, 246, 0.3); border-radius: var(--sa-radius-sm); padding: var(--sa-space-6) var(--sa-space-8); margin: var(--sa-space-5) 0; overflow-x: auto; text-align: center; font-family: ui-monospace, 'Cambria Math', serif; color: #c4b5fd; }
            .math-label { font-size: 10px; color: #8b5cf6; display: block; margin-bottom: 6px; text-transform: uppercase; letter-spacing: 0.5px; }
            .math-inline { background: rgba(139, 92, 246, 0.15); padding: 1px 5px; border-radius: var(--sa-radius-xs); color: #c4b5fd; }
            .katex { font-size: 1.1em; color: #c4b5fd; }
            .katex-display { margin: 0.5em 0; }
        `;
        this.shadow.appendChild(style);

        // Header with model selector
        const header = document.createElement("div");
        this.header = header;
        header.className = "chat-header";
        header.style.cssText = `
            padding: 7px var(--sa-space-5);
            background: var(--sa-surface-header);
            border-bottom: var(--sa-border-default);
            cursor: move; display: flex; justify-content: flex-start; align-items: center;
            border-radius: var(--sa-radius-xl) var(--sa-radius-xl) 0 0; user-select: none; gap: 6px;
            position: relative;
            border-top: var(--sa-border-top-accent);
        `;

        const titleSection = document.createElement("div");
        titleSection.className = "chat-header-title";
        titleSection.style.cssText = "display: flex; align-items: center; gap: 6px; flex: 1 1 0; min-width: 0; overflow: hidden;";

        const brandIcon = document.createElement("img");
        brandIcon.src = chrome.runtime.getURL("assets/icons/icon-32.png");
        brandIcon.alt = "Snip & Ask";
        brandIcon.style.cssText = `
            width: var(--sa-icon-lg);
            height: var(--sa-icon-lg);
            flex: 0 0 auto;
            display: block;
            object-fit: contain;
        `;
        titleSection.appendChild(brandIcon);

        // Model selector dropdown
        this.modelSelect = document.createElement("select");
        this.modelSelect.className = "chat-header-select chat-model-select";

        // Populate options
        this.availableModels.forEach(m => {
            const opt = document.createElement("option");
            opt.value = m.value;
            opt.textContent = m.name;
            if (m.value === this.currentModel) opt.selected = true;
            this.modelSelect.appendChild(opt);
        });

        this.modelSelect.addEventListener("change", () => {
            this.currentModel = this.modelSelect.value;
            void setContentPrefs({ selectedModel: this.currentModel });
            if (WindowManager.isSidebarMode()) {
                WindowManager.refreshLayout();
            }
            this.onSessionChanged?.();
        });

        titleSection.appendChild(this.modelSelect);

        // Mode selector dropdown
        this.modeSelect = document.createElement("select");
        this.modeSelect.className = "chat-header-select chat-mode-select";

        // Load all modes from storage (includes built-in and user-created modes)
        // This matches how popup.js handles modes - storage is the source of truth
        if (this.customModes && this.customModes.length > 0) {
            this.customModes.forEach(m => {
                const opt = document.createElement("option");
                opt.value = m.id;
                opt.textContent = m.name;
                if (m.id === this.currentMode) opt.selected = true;
                this.modeSelect.appendChild(opt);
            });
        } else {
            // Fallback if no modes in storage (shouldn't normally happen)
            const defaultModes = [
                { id: 'short', name: 'Short Answer' },
                { id: 'detailed', name: 'Detailed' },
                { id: 'code', name: 'Code Debug' }
            ];
            defaultModes.forEach(m => {
                const opt = document.createElement("option");
                opt.value = m.id;
                opt.textContent = m.name;
                if (m.id === this.currentMode) opt.selected = true;
                this.modeSelect.appendChild(opt);
            });
        }

        // Add custom prompt option (only if user has a custom prompt set)
        if (this.customPrompt) {
            const customOpt = document.createElement("option");
            customOpt.value = 'custom';
            customOpt.textContent = 'Custom Prompt';
            if (this.currentMode === 'custom') customOpt.selected = true;
            this.modeSelect.appendChild(customOpt);
        }

        this.modeSelect.addEventListener("change", () => {
            this.currentMode = this.modeSelect.value;
            void setContentPrefs({ selectedMode: this.currentMode });
            this.onSessionChanged?.();
        });

        titleSection.appendChild(this.modeSelect);
        header.appendChild(titleSection);

        const actionGroup = document.createElement("div");
        this.actionGroup = actionGroup;
        actionGroup.className = "chat-header-actions";

        // Snip Again button
        const snipMaskId = `overlaySnipPivotCutout-${this.uiId}`;
        const snipAgainBtn = document.createElement("button");
        snipAgainBtn.type = "button";
        this.snipAgainBtn = snipAgainBtn;
        snipAgainBtn.className = "chat-header-action";
        snipAgainBtn.innerHTML = `<svg width="14" height="14" viewBox="0 0 128 128" aria-hidden="true"><defs><mask id="${snipMaskId}"><rect width="128" height="128" fill="#ffffff"/><circle cx="64" cy="80" r="3.6" fill="#000000"/></mask></defs><g fill="currentColor" stroke="none" mask="url(#${snipMaskId})"><path d="M 28,20 C 29,34 36,48 56,82 L 66,73 L 28,20 Z"/><path fill-rule="evenodd" d="M 62,84 L 72,77 C 77,85 80,91 86,93 A 17.5,17.5 0 1,1 78.5,109 C 78.5,102 74,94 62,84 Z M 95,99 A 10,10 0 1,0 95,119 A 10,10 0 1,0 95,99 Z"/><path fill-rule="evenodd" d="M 66,84 L 56,77 C 51,85 48,91 42,93 A 17.5,17.5 0 1,0 49.5,109 C 49.5,102 54,94 66,84 Z M 33,99 A 10,10 0 1,0 33,119 A 10,10 0 1,0 33,99 Z"/><path d="M 105,1 L 64,50 L 77,50 L 56,77 L 66,84 L 101,38 L 87,38 Z"/></g></svg>`;
        snipAgainBtn.title = "Snip and add to this chat";
        snipAgainBtn.onclick = () => this.startSnipAgain();
        actionGroup.appendChild(snipAgainBtn);

        // Compare button (split-columns icon)
        const compareBtn = document.createElement("button");
        compareBtn.type = "button";
        this.compareBtn = compareBtn;
        compareBtn.className = "chat-header-action";
        compareBtn.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><line x1="12" y1="4" x2="12" y2="20"/></svg>`;
        compareBtn.title = "Compare with another model";
        compareBtn.onclick = () => {
            if (this.isGuestMode) {
                if (typeof showErrorToast === 'function') {
                    showErrorToast('Compare mode requires a Snip & Ask Key or your own API key (BYOK). Add one in API Keys to unlock.', { reportable: false });
                }
                return;
            }
            this.spawnCompareWindow();
        };
        actionGroup.appendChild(compareBtn);

        actionGroup.addEventListener("click", (e) => {
            if (this.isGuestMode && this.compareBtn && (e.target === this.compareBtn || this.compareBtn.contains(e.target))) {
                if (typeof showErrorToast === 'function') {
                    showErrorToast('Compare mode requires a Snip & Ask Key or your own API key (BYOK). Add one in API Keys to unlock.', { reportable: false });
                }
            }
        });

        const displayModeBtn = document.createElement("button");
        displayModeBtn.type = "button";
        this.displayModeBtn = displayModeBtn;
        displayModeBtn.className = "chat-header-action";
        displayModeBtn.onclick = async () => {
            if (this.isGeneratingResponse()) {
                if (typeof showErrorToast === 'function') {
                    showErrorToast('Wait for the current response to finish before switching layout.', { reportable: false });
                }
                return;
            }

            const session = this.serializeSession();
            if (this.isSidePanelHost) {
                const result = await chrome.runtime.sendMessage({ action: 'MOVE_SIDEPANEL_TO_POPUP', session });
                if (!result?.success && typeof showErrorToast === 'function') {
                    showErrorToast(result?.error || 'Could not move sidebar chat to popup.', { source: 'layout-switch', model: this.currentModel, mode: this.currentMode });
                }
                return;
            }

            const result = await chrome.runtime.sendMessage({ action: 'MOVE_CHAT_TO_SIDE_PANEL', session });
            if (result?.success) {
                this.close();
                return;
            }

            if (typeof showErrorToast === 'function') {
                showErrorToast(result?.error || 'Could not move popup chat to sidebar.', { source: 'layout-switch', model: this.currentModel, mode: this.currentMode });
            }
        };
        actionGroup.appendChild(displayModeBtn);

        // Minimize button
        const minimizeBtn = document.createElement("button");
        minimizeBtn.type = "button";
        this.minimizeBtn = minimizeBtn;
        minimizeBtn.className = "chat-header-action";
        minimizeBtn.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="5" y1="12" x2="19" y2="12"/></svg>`;
        minimizeBtn.title = "Minimize to bubble";
        minimizeBtn.onclick = () => this.minimize();
        actionGroup.appendChild(minimizeBtn);

        const closeBtn = document.createElement("button");
        closeBtn.type = "button";
        this.closeBtn = closeBtn;
        closeBtn.id = "closeBtn";
        closeBtn.className = "chat-header-action";
        closeBtn.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`;
        actionGroup.appendChild(closeBtn);
        header.appendChild(actionGroup);

        this.updateCompareButton();

        this.container.appendChild(header);

        // Chat Body
        this.chatBody = document.createElement("div");
        this.chatBody.className = "chat-messages-scroll";
        this.chatBody.style.cssText = `
            flex-grow: 1; overflow-y: auto; overflow-x: hidden; padding: var(--sa-space-8);
            display: flex; flex-direction: column; gap: var(--sa-space-8);
            background: var(--sa-surface-canvas);
            scroll-behavior: smooth;
            min-height: 0;
        `;
        this.container.appendChild(this.chatBody);

        // Input Area
        const inputArea = document.createElement("div");
        this.inputArea = inputArea;
        inputArea.className = "chat-input-area";

        const inputShell = document.createElement("div");
        this.inputShell = inputShell;
        inputShell.className = "chat-input-shell";

        this.input = document.createElement("textarea");
        this.input.className = "chat-followup-input";
        this.input.placeholder = "Ask a follow-up...";
        this.input.rows = 1;

        this.input.addEventListener('input', () => {
            this.input.style.height = 'auto';
            this.input.style.height = Math.min(this.input.scrollHeight, 112) + 'px';
            this._updateComposerButton();
        });

        // Prevent host page (GitHub, Gmail, etc.) from capturing keyboard events
        // These sites have global keyboard shortcuts that can steal focus
        const stopPropagation = (e) => {
            e.stopPropagation();
        };
        this.input.addEventListener('keydown', stopPropagation);
        this.input.addEventListener('keyup', stopPropagation);
        this.input.addEventListener('keypress', stopPropagation);

        // Also prevent focus-related events from bubbling
        this.input.addEventListener('focus', stopPropagation);
        this.input.addEventListener('blur', stopPropagation);
        this.input.addEventListener('focusin', stopPropagation);
        this.input.addEventListener('focusout', stopPropagation);

        this.sendBtn = document.createElement("button");
        this.sendBtn.type = "button";
        this.sendBtn.className = "chat-send-btn";
        this._updateComposerButton();

        // Consolidated keyboard handlers for follow-up input.
        // We listen on window capture (for sites like chatgpt.com that intercept
        // retargeted Shadow DOM events before host capture), plus input keydown/beforeinput.
        const isPlainEnter = (e) => {
            if (e.shiftKey || e.ctrlKey || e.altKey || e.metaKey || e.isComposing) return false;
            return e.key === 'Enter' || e.code === 'Enter' || e.code === 'NumpadEnter';
        };

        this.input.addEventListener('keydown', (e) => {
            if (isPlainEnter(e)) {
                e.preventDefault();
                e.stopPropagation();
                this.handleSend();
            } else if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                this.close();
            }
        });

        this.input.addEventListener('beforeinput', (e) => {
            if (e.inputType === 'insertLineBreak' && !e.shiftKey && !e.isComposing) {
                e.preventDefault();
                this.handleSend();
            }
        });

        inputShell.appendChild(this.input);
        inputShell.appendChild(this.sendBtn);
        inputArea.appendChild(inputShell);
        this.container.appendChild(inputArea);

        this.shadow.appendChild(this.container);
        document.body.appendChild(this.host);

        // --- Event Listeners ---
        closeBtn.onclick = () => this.close();

        this.makeDraggable(header);

        this.container.addEventListener('mouseup', () => this.saveState());

        // Prevent host-page window/document capture listeners (e.g. chatgpt.com)
        // from stealing focus when events retarget at the closed Shadow DOM boundary.
        const onWindowKeyCapture = (e) => {
            if (!this.host) return;
            if (e.target !== this.host && document.activeElement !== this.host) return;

            if (e.type === 'keydown' && this.shadow?.activeElement === this.input) {
                if (isPlainEnter(e)) {
                    e.preventDefault();
                    e.stopImmediatePropagation();
                    this.handleSend();
                    return;
                }
                if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopImmediatePropagation();
                    this.close();
                    return;
                }
            }

            e.stopImmediatePropagation();
        };
        window.addEventListener('keydown', onWindowKeyCapture, { capture: true });
        window.addEventListener('keyup', onWindowKeyCapture, { capture: true });
        window.addEventListener('keypress', onWindowKeyCapture, { capture: true });
        this._windowKeyCleanup = () => {
            window.removeEventListener('keydown', onWindowKeyCapture, { capture: true });
            window.removeEventListener('keyup', onWindowKeyCapture, { capture: true });
            window.removeEventListener('keypress', onWindowKeyCapture, { capture: true });
        };

        // Prevent ALL keyboard events from reaching the host page
        // This is critical for sites like GitHub/Gmail that have aggressive keyboard shortcuts
        const preventHostCapture = (e) => {
            e.stopPropagation();
        };
        this.host.addEventListener('keydown', preventHostCapture, true);
        this.host.addEventListener('keyup', preventHostCapture, true);
        this.host.addEventListener('keypress', preventHostCapture, true);

        this.setDisplayMode(this.displayMode);
    }

    setDisplayMode(mode) {
        this.displayMode = mode === 'sidebar' ? 'sidebar' : 'popup';

        if (!this.container || !this.header) {
            return;
        }

        if (this.displayMode === 'sidebar') {
            if (this.isSidePanelHost) {
                this.host.style.cssText = 'all: initial; position: static; display: block; width: 100%; height: 100%;';
                this.container.style.position = 'relative';
                this.container.style.width = '100%';
                this.container.style.height = '100%';
                this.container.style.maxHeight = '100%';
                this.container.style.minHeight = '100%';
                this.container.style.minWidth = '0';
                this.container.style.maxWidth = '100%';
                this.container.style.removeProperty('top');
                this.container.style.removeProperty('right');
                this.container.style.removeProperty('left');
                this.container.style.removeProperty('bottom');
                this.container.style.removeProperty('transform');
            } else {
                this.host.style.cssText = 'all: initial; position: fixed; z-index: 2147483647; top: 0; left: 0;';
                this.container.style.position = 'fixed';
                this.container.style.width = '100vw';
                this.container.style.height = '100vh';
                this.container.style.maxHeight = '100vh';
                this.container.style.minHeight = '100vh';
                this.container.style.minWidth = '100vw';
                this.container.style.maxWidth = '100vw';
                this.container.style.top = '0';
                this.container.style.right = '0';
                this.container.style.left = 'auto';
                this.container.style.bottom = 'auto';
            }
            this.container.style.borderRadius = '0';
            this.container.style.borderRight = 'none';
            this.container.style.borderTop = 'none';
            this.container.style.resize = 'none';
            this.container.style.boxShadow = 'none';
            this.container.style.margin = '0';
            this.header.style.cursor = 'default';
            this.header.style.borderRadius = '0';
            this.header.style.padding = '7px var(--sa-space-5)';
            if (this.inputArea) this.inputArea.style.borderRadius = '0';
            if (this.minimizeBtn) this.minimizeBtn.style.display = 'none';
            this.hasSavedPosition = false;
        } else {
            this.host.style.cssText = 'all: initial; position: fixed; z-index: 2147483647; top: 0; left: 0;';
            this.container.style.position = 'fixed';
            this.container.style.width = '420px';
            this.container.style.height = '460px';
            this.container.style.minWidth = '320px';
            this.container.style.minHeight = '280px';
            this.container.style.maxWidth = '90vw';
            this.container.style.maxHeight = '90vh';
            this.container.style.top = this.container.style.top || '50px';
            this.container.style.bottom = 'auto';
            this.container.style.borderRadius = 'var(--sa-radius-xl)';
            this.container.style.border = 'var(--sa-border-strong)';
            this.container.style.borderTop = 'var(--sa-border-top-accent)';
            this.container.style.borderRight = 'var(--sa-border-strong)';
            this.container.style.resize = 'both';
            this.container.style.boxShadow = 'var(--sa-shadow-overlay)';
            this.header.style.cursor = 'move';
            this.header.style.borderRadius = 'var(--sa-radius-xl) var(--sa-radius-xl) 0 0';
            this.header.style.padding = '7px var(--sa-space-5)';
            if (this.inputArea) this.inputArea.style.borderRadius = '0 0 var(--sa-radius-xl) var(--sa-radius-xl)';
            if (this.minimizeBtn) this.minimizeBtn.style.display = 'flex';
            this.loadState();
        }

        this.updateDisplayModeButton();
    }

    applyManagedLayout({ mode, isActive }) {
        if (!this.container) return;

        if (mode === 'sidebar') {
            this.container.style.display = isActive ? 'flex' : 'none';
            return;
        }

        this.container.style.display = 'flex';
    }

    renderSidebarTabs(windows, activeWindowId) {
        return;
    }

    updateDisplayModeButton() {
        if (!this.displayModeBtn) return;

        if (this.displayMode === 'sidebar') {
            this.displayModeBtn.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h3"/><path d="M16 8l5 4-5 4"/><path d="M21 12H9"/></svg>`;
            this.displayModeBtn.title = 'Pop out to popup';
        } else {
            this.displayModeBtn.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16"/></svg>`;
            this.displayModeBtn.title = 'Move to sidebar';
        }
    }

    updateCompareButton() {
        if (!this.compareBtn) return;

        if (this.isGuestMode) {
            this.compareBtn.disabled = true;
            this.compareBtn.classList.add('disabled');
            this.compareBtn.title = 'Compare mode requires a Snip & Ask Key or your own API key (BYOK). Add one in API Keys to unlock.';
            this.compareBtn.setAttribute('aria-disabled', 'true');
        } else {
            this.compareBtn.disabled = false;
            this.compareBtn.classList.remove('disabled');
            this.compareBtn.title = 'Compare with another model';
            this.compareBtn.removeAttribute('aria-disabled');
        }
    }

    setCurrentModel(modelValue) {
        if (!modelValue) return false;
        if (!Array.isArray(this.availableModels) || !this.availableModels.some((m) => m.value === modelValue)) {
            return false;
        }
        this.currentModel = modelValue;
        if (this.modelSelect) {
            this.modelSelect.value = modelValue;
        }
        if (this._bubbleLabel) {
            this._bubbleLabel.textContent = this._getModelDisplayName(this.currentModel);
        }
        return true;
    }

    applyAvailableModels(models, isGuestMode) {
        const nextModels = Array.isArray(models) ? models : [];
        const nextIsGuest = isGuestMode === true;
        const previousModel = this.currentModel;

        this.availableModels = nextModels;
        this.isGuestMode = nextIsGuest;
        this._hasLiveModels = true;
        if (typeof setVisionModelCapabilities === 'function') {
            setVisionModelCapabilities(this.availableModels);
        }

        const sessionApi = typeof window !== 'undefined' ? window.SnipAskSession : null;
        this.currentModel = typeof sessionApi?.resolveAvailableModelSelection === 'function'
            ? sessionApi.resolveAvailableModelSelection(previousModel, this.availableModels, this.isGuestMode)
            : (this.availableModels.some((m) => m.value === previousModel)
                ? previousModel
                : ((this.isGuestMode && this.availableModels.some((m) => m.value === 'groq:auto'))
                    ? 'groq:auto'
                    : (this.availableModels[0]?.value || null)));

        if (typeof sessionApi?.renderModelSelectOptions === 'function') {
            sessionApi.renderModelSelectOptions(this.modelSelect, this.availableModels, this.currentModel);
        } else if (this.modelSelect) {
            this.modelSelect.innerHTML = '';
            this.availableModels.forEach((m) => {
                const opt = document.createElement('option');
                opt.value = m.value;
                opt.textContent = m.name;
                if (m.value === this.currentModel) opt.selected = true;
                this.modelSelect.appendChild(opt);
            });
            if (this.currentModel) {
                this.modelSelect.value = this.currentModel;
            }
        }

        if (this._bubbleLabel) {
            this._bubbleLabel.textContent = this._getModelDisplayName(this.currentModel);
        }

        this.updateCompareButton();
        this.onSessionChanged?.();
        return {
            previousModel,
            currentModel: this.currentModel,
            fellBack: previousModel !== this.currentModel
        };
    }

    async refreshAvailableModels() {
        const modelResult = await new Promise((resolve) => {
            try {
                chrome.runtime.sendMessage({ action: "GET_CHAT_WINDOW_MODELS" }, (res) => {
                    if (chrome.runtime?.lastError) {
                        resolve(null);
                        return;
                    }
                    resolve(res || null);
                });
            } catch {
                resolve(null);
            }
        });

        if (!modelResult || !modelResult.success || !Array.isArray(modelResult.models)) {
            return false;
        }

        this.applyAvailableModels(modelResult.models, modelResult.isGuestMode === true);
        return true;
    }

    serializeSession() {
        return SnipAskSession.serializeFloatingChat(this);
    }

    hydrateFromSession(session, options = {}) {
        SnipAskSession.hydrateFloatingChat(this, session, options);
    }

    /**
     * Add a message to the chat
     * @param {string} role - 'user' or 'assistant'
     * @param {string|Object} content - Message content (can include image_url data)
     * @param {string|null} modelName - Model name for assistant messages
     * @param {boolean} isError - Whether this is an error message
     * @param {string|null} base64Image - Optional base64 image data for this message
     * @param {boolean} isRegenerated - Whether this is a regenerated response
     * @param {Object|null} tokenUsage - Token usage data from API response
     * @param {Object|null} metadata - Internal message metadata
     */
    addMessage(role, content, modelName = null, isError = false, base64Image = null, isRegenerated = false, tokenUsage = null, metadata = null) {
        const msgModel = role === 'assistant' ? (modelName || this.currentModel) : null;
        const messageMetadata = metadata && typeof metadata === 'object' ? { ...metadata } : null;
        if (role === 'assistant' && tokenUsage && messageMetadata && !messageMetadata.tokenUsage) {
            messageMetadata.tokenUsage = tokenUsage;
        }
        const historyEntry = createChatHistoryEntry(role, content, msgModel, base64Image, isRegenerated, messageMetadata);

        this.chatHistory.push(historyEntry);
        const messageIndex = this.chatHistory.length - 1;

        renderChatMessage(this, {
            role,
            content,
            displayText: historyEntry.displayText,
            base64Image,
            isError,
            isRegenerated,
            messageIndex,
            metadata: historyEntry.metadata,
            modelLabel: role === 'assistant' ? this._getModelDisplayName(msgModel) : null,
            tokenUsage
        });

        this.chatBody.scrollTop = this.chatBody.scrollHeight;
        this.onSessionChanged?.();
        if (role === 'assistant') {
            this._prepareFollowUpInput(isError);
        }
    }

    _prepareFollowUpInput(isError = false) {
        if (!this.input) return;
        this.input.placeholder = isError ? 'Ask a follow-up or adjust the request...' : 'Ask about this answer...';

        setTimeout(() => {
            if (!this.input || this.input.disabled || this.isGeneratingResponse()) return;
            if (WindowManager.pendingResponses > 0) return;
            if (this.isMinimized || this.container?.style.display === 'none') return;
            if (WindowManager.windows.length > 1 && this.displayMode !== 'sidebar') return;

            try {
                this.input.focus({ preventScroll: true });
            } catch {
                this.input.focus();
            }
        }, 80);
    }

    /**
     * Show typing indicator in chat
     */
    showTypingIndicator() {
        this.removeTypingIndicator(); // Ensure only one exists
        this._requestCancelled = false; // Reset cancel flag for new request
        this._requestFinishedNotified = false;
        this._requestInFlight = true;
        this._activeRequestId = crypto.randomUUID();
        this._updateComposerButton();

        const container = document.createElement("div");
        container.className = "typing-container";
        container.id = "typing-indicator";
        container.innerHTML = `
            <div class="typing-bubble">
                <span class="dot"></span>
                <span class="dot"></span>
                <span class="dot"></span>
            </div>
            <span class="thinking-text">Thinking...</span>
            <button class="stop-btn" title="Stop generating">
                <svg viewBox="0 0 12 12" aria-hidden="true">
                    <path d="M3 3 9 9M9 3 3 9" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>
                </svg>
            </button>
        `;

        // Wire up stop button
        const stopBtn = container.querySelector('.stop-btn');
        stopBtn.addEventListener('click', () => this._handleStopRequest());

        this.chatBody.appendChild(container);
        this.chatBody.scrollTop = this.chatBody.scrollHeight;
        return this._activeRequestId;
    }

    /**
     * Handle user clicking the Stop button
     */
    _handleStopRequest() {
        const requestId = this._activeRequestId;
        this._requestCancelled = true;
        this._isStreaming = false;
        if (typeof this._cancelActiveStream === 'function') {
            const cancelFn = this._cancelActiveStream;
            this._cancelActiveStream = null;
            cancelFn();
        }
        this.removeTypingIndicator();

        // Tell background to abort this window's in-progress request.
        chrome.runtime.sendMessage({ action: "CANCEL_AI_REQUEST", requestId });

        // Show stopped message
        this.addMessage('assistant', '⏹ Response stopped by user.', this.currentModel, true);

        // Re-enable input since this window's response is done
        this._notifyRequestFinished();
    }

    _notifyRequestFinished() {
        if (this._requestFinishedNotified) return;
        this._requestFinishedNotified = true;
        this._requestInFlight = false;
        this._isStreaming = false;
        this._updateComposerButton();
        WindowManager.onResponseReceived();
    }

    /**
     * Remove typing indicator from chat
     */
    removeTypingIndicator(options = {}) {
        const existing = this.chatBody.querySelector("#typing-indicator");
        if (existing) existing.remove();
        if (!options?.keepInFlight) {
            this._requestInFlight = false;
        }
        this._updateComposerButton();
    }

    isGeneratingResponse() {
        return Boolean(this._requestInFlight || this._isStreaming || this.chatBody?.querySelector("#typing-indicator"));
    }

    _updateComposerButton() {
        if (!this.sendBtn) return;

        if (this.isGeneratingResponse()) {
            this.sendBtn.disabled = false;
            this.sendBtn.classList.add('is-stop');
            this.sendBtn.classList.remove('is-active');
            this.sendBtn.style.opacity = '1';
            this.sendBtn.title = 'Stop generating';
            this.sendBtn.setAttribute('aria-label', 'Stop generating');
            this.sendBtn.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="4" y="4" width="8" height="8" rx="1.5" fill="currentColor"/></svg>';
            this.sendBtn.onclick = () => this._handleStopRequest();
            return;
        }

        const inputDisabled = Boolean(this.input && this.input.disabled);
        const hasText = Boolean(this.input && this.input.value.trim().length > 0);
        this.sendBtn.disabled = inputDisabled;
        this.sendBtn.classList.remove('is-stop');
        if (!inputDisabled && hasText) {
            this.sendBtn.classList.add('is-active');
        } else {
            this.sendBtn.classList.remove('is-active');
        }
        this.sendBtn.style.opacity = '';
        this.sendBtn.title = 'Send';
        this.sendBtn.setAttribute('aria-label', 'Send');
        this.sendBtn.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 12.5V3.75M4.5 7.25 8 3.75l3.5 3.5" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>';
        this.sendBtn.onclick = () => this.handleSend();
    }

    /**
     * Get display name for a model
     * @param {string} modelValue
     * @returns {string}
     */
    _getModelDisplayName(modelValue) {
        if (!modelValue) return 'AI';
        const stripLabelTags = (label) => String(label || '').replace(/\s*\((?:Vision|Fast|Smart|Instant)\)/gi, '').trim() || 'AI';
        const found = this.availableModels.find(m => m.value === modelValue);
        if (found) return stripLabelTags(found.name);
        if (typeof modelValue === 'string' && modelValue.includes(' · ')) {
            return stripLabelTags(modelValue);
        }
        const guestVisionNames = {
            'gemini-3.5-flash-lite': 'Gemini 3.5 Flash Lite',
            'gemini-3.1-flash-lite': 'Gemini 3.1 Flash Lite',
            'gemini-3.1-flash-lite-preview': 'Gemini 3.1 Flash Lite'
        };
        if (guestVisionNames[modelValue]) return guestVisionNames[modelValue];
        const parts = modelValue.split(/[/:]/);
        return stripLabelTags(parts[parts.length - 1] || 'AI');
    }

    _isVisionFallbackModel(modelValue) {
        return typeof modelValue === 'string' &&
            (/qwen3\.[68]-27b/.test(modelValue.toLowerCase()) || modelValue.toLowerCase().startsWith('gemini-'));
    }

    _createAssistantMetadata(response = {}, overrides = {}) {
        const selectedModel = response.selectedModel || overrides.selectedModel || this.currentModel;
        const responseModel = response.responseModel || response.model || overrides.responseModel || selectedModel;
        const tokenUsage = response.tokenUsage || overrides.tokenUsage || null;
        const usedOCR = response.usedOCR === true || overrides.usedOCR === true;
        const isGuestResponse = Boolean(response.guestInfo) || overrides.isGuestResponse === true;
        if (isGuestResponse && !this.isGuestMode) {
            this.isGuestMode = true;
            this.updateCompareButton();
        }
        const visionRetryEligible = overrides.visionRetryEligible === true ||
            overrides.scoutRetryEligible === true ||
            (selectedModel === 'groq:auto' && usedOCR && isGuestResponse && !this._isVisionFallbackModel(responseModel));

        return {
            selectedModel,
            responseModel,
            usedOCR,
            isGuestResponse,
            visionRetryEligible,
            tokenUsage,
            visionRetry: overrides.visionRetry === true || overrides.scoutRetry === true
        };
    }

    _getTriggeringUserMessageIndex(assistantIndex) {
        for (let i = assistantIndex - 1; i >= 0; i--) {
            if (this.chatHistory[i]?.role === 'user') {
                return i;
            }
        }
        return -1;
    }

    _getVisionRetryImageForIndex(assistantIndex) {
        const userIndex = this._getTriggeringUserMessageIndex(assistantIndex);
        if (userIndex >= 0 && this.chatHistory[userIndex]?.base64Image) {
            return this.chatHistory[userIndex].base64Image;
        }

        return this.initialBase64Image || null;
    }

    _shouldShowVisionRetry(messageIndex, metadata = null) {
        const message = this.chatHistory[messageIndex];
        if (!message || message.role !== 'assistant') return false;

        const meta = metadata || message.metadata || {};
        const selectedModel = meta.selectedModel || null;
        const responseModel = meta.responseModel || message.model || null;

        if (meta.isGuestResponse !== true && this.isGuestMode !== true) return false;
        if (selectedModel !== 'groq:auto') return false;
        if (meta.visionRetryEligible === false || meta.scoutRetryEligible === false) return false;
        if (meta.usedOCR !== true) return false;
        if (this._isVisionFallbackModel(responseModel)) return false;
        return Boolean(this._getVisionRetryImageForIndex(messageIndex));
    }

    _rerenderChatHistory() {
        if (!this.chatBody) return;
        this.chatBody.innerHTML = '';
        this.chatHistory.forEach((message, index) => {
            renderClonedChatMessage(this, message, {
                includeActions: true,
                messageIndex: index
            });
        });
        this.chatBody.scrollTop = this.chatBody.scrollHeight;
    }

    _refreshChatMessageAtIndex(index) {
        if (!this.chatBody || !Number.isInteger(index) || !this.chatHistory[index]) return;

        const existing = this.chatBody.querySelector(`[data-snip-ask-message-index="${index}"]`);
        if (!existing) return;

        const replacement = renderClonedChatMessage(this, this.chatHistory[index], {
            includeActions: true,
            messageIndex: index
        });

        if (replacement) {
            existing.replaceWith(replacement);
        }
    }

    async retryWithVisionAtIndex(index) {
        return retryAssistantWithVision(this, index);
    }

    /**
     * Regenerate the last assistant response (convenience wrapper)
     */
    async regenerateLastResponse() {
        return regenerateLastChatResponse(this);
    }

    /**
     * Regenerate response at a specific index - "rewinds" conversation to that point
     * @param {number} index - The index of the assistant message to regenerate
     */
    async regenerateAtIndex(index) {
        return regenerateChatResponseAt(this, index);
    }

    /**
     * Add a regenerated message with indicator badge
     * @param {string} content - Message content
     * @param {string} modelName - Model name
     */
    _addRegeneratedMessage(content, modelName, response = {}, metadataOverrides = {}) {
        // Use addMessage but mark it as regenerated
        this.addMessage(
            'assistant',
            content,
            modelName,
            false,
            null,
            true,
            response.tokenUsage || null,
            this._createAssistantMetadata(response, metadataOverrides)
        );
    }

    /**
     * Build API-compatible history array from chatHistory up to (and including) specified index
     * @param {number} upToIndex - Include messages up to this index
     * @returns {Array} History formatted for API calls
     */
    _buildApiHistory(upToIndex) {
        return buildApiHistoryFromChat(this.chatHistory, upToIndex);
    }

    /**
     * Extract text content from history for context
     * @param {number} upToIndex - Include messages up to this index
     * @returns {string} Combined text content
     */
    _extractTextFromHistory(upToIndex) {
        return extractUserTextFromHistory(this.chatHistory, upToIndex);
    }

    _isReliableAutoOcrResult(ocrResult) {
        return isReliableAutoOcrResult(ocrResult);
    }

    _logAutoOcrFallback(context, ocrResult) {
        logAutoOcrFallback(context, ocrResult);
    }

    async _collectReliableAutoOcrText(images, context) {
        return collectReliableAutoOcrText(this, images, context);
    }

    async _sendAutoVisionFallback(images, textContext, requestId, ocrText = null) {
        return sendAutoVisionFallback(this, images, textContext, requestId, ocrText);
    }

    /**
     * Show full-size image in a modal overlay
     * @param {string} imgSrc - Image source URL or data URI
     */
    _showImageModal(imgSrc) {
        openSnipAskImageModal(this.shadow, imgSrc);
    }

    /**
     * Retry the last request (for error recovery)
     */
    async retryLastRequest() {
        await this.regenerateLastResponse();
    }

    /**
     * Start snip-again mode to add a new screenshot to this chat
     */
    async startSnipAgain() {
        // Set flags BEFORE starting snip so handleSnipComplete knows this is snip-again mode
        window._snipAgainMode = true;
        window._snipAgainTarget = this;

        // Minimize all chat windows temporarily
        WindowManager.windows.forEach(w => {
            if (w.container) w.container.style.display = 'none';
        });

        // Start the snip process using the global handleSnipComplete callback
        // which checks window._snipAgainMode to route appropriately
        if (typeof window.handleSnipComplete === 'function') {
            SnipSelection.start(window.handleSnipComplete);
        } else {
            // Fallback if handleSnipComplete isn't exposed (shouldn't happen)
            console.error('handleSnipComplete not found, snip-again may not work');
            SnipSelection.start((rect) => {
                console.warn('Snip completed but no handler available');
            });
        }
    }

    /**
     * Add a snipped image to all windows
     * @param {string} croppedBase64
     */
    addSnippedImage(croppedBase64) {
        // Show all windows again
        WindowManager.windows.forEach(w => {
            if (w.container) w.container.style.display = 'flex';
        });

        // Broadcast the new image to ALL windows
        WindowManager.windows.forEach(w => {
            w._processSnippedImage(croppedBase64);
        });

        if (!this.isSidePanelHost) {
            chrome.runtime.sendMessage({
                action: 'ADD_SNIPPED_IMAGE_TO_SIDEPANEL',
                base64Image: croppedBase64,
                sourceUiId: this.uiId
            }).catch(() => {
                // No active side panel is fine; popup windows already received the snip.
            });
        }

        WindowManager.refreshLayout();
    }

    /**
     * Process a snipped image for this window
     * Creates a proper message object (like the initial snip) so it persists in history correctly
     * @param {string} croppedBase64
     */
    _processSnippedImage(croppedBase64) {
        // Store image for compare window access
        this.allImages.push(croppedBase64);

        const requestId = this.showTypingIndicator();

        // Create a proper message object with image data (unified format like initial snip)
        const userContent = [
            { type: 'text', text: '(Additional screenshot)' },
            { type: 'image_url', image_url: { url: `data:image/png;base64,${croppedBase64}` } }
        ];

        // Add message with the full content AND store the base64 image
        this.addMessage('user', userContent, null, false, croppedBase64);
        const userMessageIndex = this.chatHistory.length - 1;
        const storeHiddenOcrText = (text) => {
            if (typeof text !== 'string' || !text.trim()) return;
            const userEntry = this.chatHistory[userMessageIndex];
            if (!userEntry || userEntry.role !== 'user') return;
            userEntry.content = text;
            userEntry.displayText = text;
            userEntry.metadata = {
                ...(userEntry.metadata || {}),
                usedOCR: true,
                ocrText: text.trim(),
                ocrView: userEntry.metadata?.ocrView || 'image'
            };
            this._refreshChatMessageAtIndex(userMessageIndex);
        };

        const handleSnippedImageResponse = (response) => {
            this.removeTypingIndicator();
            if (this._requestCancelled) return; // User clicked Stop
            if (response && response.success) {
                const responseModel = response.responseModel || response.model || this.currentModel;
                this.addMessage(
                    'assistant',
                    response.answer,
                    responseModel,
                    false,
                    null,
                    false,
                    response.tokenUsage,
                    this._createAssistantMetadata(response, {
                        selectedModel: this.currentModel,
                        usedOCR: response.usedOCR === true
                    })
                );
                if (response.guestInfo) {
                    updateLocalGuestCache(response.guestInfo);
                }
            } else {
                this.addMessage('assistant', "Error: " + (response?.error || "Unknown error"), this.currentModel, true);
            }
        };

        const sendSnippedImageToModel = (fallbackOcrText = null) => {
            const cleanFallbackOcr = typeof fallbackOcrText === 'string' && fallbackOcrText.trim()
                ? fallbackOcrText.trim()
                : null;
            if (cleanFallbackOcr && this.chatHistory[userMessageIndex]?.role === 'user') {
                this.chatHistory[userMessageIndex].metadata = {
                    ...(this.chatHistory[userMessageIndex].metadata || {}),
                    usedOCR: false,
                    ocrText: cleanFallbackOcr
                };
            }
            chrome.runtime.sendMessage({
                action: "ASK_AI",
                model: this.currentModel,
                base64Image: croppedBase64,
                ocrText: this.currentModel === 'byok:auto' ? cleanFallbackOcr : null,
                mode: this.currentMode,
                requestId
            }, handleSnippedImageResponse);
        };

        const sendSnippedTextToModel = (text) => {
            chrome.runtime.sendMessage({
                action: "ASK_AI_TEXT",
                model: this.currentModel,
                text,
                base64Image: croppedBase64,
                mode: this.currentMode,
                requestId
            }, handleSnippedImageResponse);
        };

        const isAutoGuestModel = this.currentModel === 'groq:auto' || this.currentModel === 'byok:auto';

        if (isAutoGuestModel) {
            chrome.runtime.sendMessage({
                action: "PERFORM_OCR",
                base64Image: croppedBase64
            }, (ocrResult) => {
                if (this._isReliableAutoOcrResult(ocrResult)) {
                    storeHiddenOcrText(ocrResult.text);
                    sendSnippedTextToModel(ocrResult.text);
                } else {
                    this._logAutoOcrFallback('snip-again', ocrResult);
                    sendSnippedImageToModel(typeof ocrResult?.text === 'string' ? ocrResult.text.trim() : null);
                }
            });
        } else if (isVisionModel(this.currentModel)) {
            chrome.runtime.sendMessage({
                action: "ASK_AI",
                model: this.currentModel,
                base64Image: croppedBase64,
                mode: this.currentMode,
                requestId
            }, (response) => {
                this.removeTypingIndicator();
                if (this._requestCancelled) return; // User clicked Stop
                if (response && response.success) {
                    const responseModel = response.responseModel || response.model || this.currentModel;
                    this.addMessage(
                        'assistant',
                        response.answer,
                        responseModel,
                        false,
                        null,
                        false,
                        response.tokenUsage,
                        this._createAssistantMetadata(response, { selectedModel: this.currentModel })
                    );
                    if (response.guestInfo) {
                        updateLocalGuestCache(response.guestInfo);
                    }
                } else {
                    this.addMessage('assistant', "⚠️ Error: " + (response?.error || "Unknown error"), this.currentModel, true);
                }
            });
        } else {
            chrome.runtime.sendMessage({
                action: "PERFORM_OCR",
                base64Image: croppedBase64
            }, (ocrResult) => {
                if (ocrResult && ocrResult.success && ocrResult.text) {
                    storeHiddenOcrText(ocrResult.text);
                    chrome.runtime.sendMessage({
                        action: "ASK_AI_TEXT",
                        model: this.currentModel,
                        text: ocrResult.text,
                        base64Image: croppedBase64,
                        mode: this.currentMode,
                        requestId
                    }, (response) => {
                        this.removeTypingIndicator();
                        if (this._requestCancelled) return; // User clicked Stop
                        if (response && response.success) {
                            const responseModel = response.responseModel || response.model || this.currentModel;
                            this.addMessage(
                                'assistant',
                                response.answer,
                                responseModel,
                                false,
                                null,
                                false,
                                response.tokenUsage,
                                this._createAssistantMetadata(response, {
                                    selectedModel: this.currentModel,
                                    usedOCR: response.usedOCR === true
                                })
                            );
                            if (response.guestInfo) {
                                updateLocalGuestCache(response.guestInfo);
                            }
                        } else {
                            this.addMessage('assistant', "⚠️ Error: " + (response?.error || "Unknown error"), this.currentModel, true);
                        }
                    });
                } else {
                    this.removeTypingIndicator();
                    if (this._requestCancelled) return;
                    this.addMessage('assistant', "⚠️ OCR failed - no text extracted from image", this.currentModel, true);
                }
            });
        }
    }

    /**
     * Build summarized context for compare window
     * Includes original context + summary of follow-up messages
     * @returns {string}
     */
    _buildSummarizedContext() {
        // Get the initial message text
        let initialText = '';
        if (typeof this.initialUserMessage === 'string') {
            initialText = this.initialUserMessage;
        } else if (this.initialUserMessage && Array.isArray(this.initialUserMessage.content)) {
            const textPart = this.initialUserMessage.content.find(c => c.type === 'text');
            initialText = textPart ? textPart.text : '';
        } else if (this.initialUserMessage && typeof this.initialUserMessage.content === 'string') {
            initialText = this.initialUserMessage.content;
        }

        // Check if there are follow-up messages beyond the initial exchange
        // chatHistory: [{role, content, model}, ...]
        // First 2 entries are typically initial user message + initial assistant response
        const followUpMessages = this.chatHistory.slice(2);

        if (followUpMessages.length === 0) {
            // No follow-ups, just return initial context
            return initialText;
        }

        // Build summary of follow-ups (use displayText for consistent text handling)
        const userFollowUps = followUpMessages.filter(m => m.role === 'user');
        const snipAgainCount = userFollowUps.filter(m => {
            const text = m.displayText || (typeof m.content === 'string' ? m.content : '');
            return text.includes('(Additional screenshot)') || text.includes('(Snippet)') || m.base64Image;
        }).length;
        const textFollowUps = userFollowUps.filter(m => {
            const text = m.displayText || (typeof m.content === 'string' ? m.content : '');
            return !text.includes('(Additional screenshot)') && !text.includes('(Snippet)') && !m.base64Image;
        });

        let summary = initialText;

        if (snipAgainCount > 0 || textFollowUps.length > 0) {
            summary += '\n\n---\n[Additional context from conversation:]\n';

            if (snipAgainCount > 0) {
                summary += `• User added ${snipAgainCount} more screenshot(s) to analyze\n`;
            }

            // Include text follow-ups (condensed)
            textFollowUps.forEach((msg, i) => {
                const text = msg.displayText || (typeof msg.content === 'string' ? msg.content : '');
                const truncated = text.length > 100
                    ? text.substring(0, 100) + '...'
                    : text;
                summary += `• Follow-up ${i + 1}: "${truncated}"\n`;
            });
        }

        return summary;
    }

    /**
     * Spawn a comparison window with a different model.
     * Duplicates the entire chat history and regenerates the last response.
     */
    async spawnCompareWindow() {
        if (this.isGuestMode) {
            if (typeof showErrorToast === 'function') {
                showErrorToast('Compare mode requires a Snip & Ask Key or your own API key (BYOK). Add one in API Keys to unlock.', { reportable: false });
            }
            return;
        }
        return spawnCompareWindowFor(this);
    }

    /**
     * Helper to render a cloned message in a new window
     * @param {FloatingChatUI} targetUI - The target window
     * @param {Object} msg - The message object from chatHistory
     */
    _renderClonedMessage(targetUI, msg) {
        renderClonedChatMessage(targetUI, msg);
    }

    _getNextAvailableModel() {
        return getNextAvailableChatModel(this);
    }

    /**
     * Enable/disable input controls
     * @param {boolean} disabled
     */
    setInputDisabled(disabled) {
        if (this.input) {
            this.input.disabled = disabled;
            this.input.style.opacity = disabled ? '0.5' : '1';
            this.input.placeholder = disabled ? 'Waiting for responses...' : 'Ask about this answer...';
        }
        this._updateComposerButton();
    }

    /**
     * Send a message directly (for broadcast)
     * @param {string} text
     * @param {number} parallelCount
     * @param {string|null} mode - Interaction mode (short/detailed/code/default)
     */
    async sendMessageDirect(text, parallelCount = 1, mode = null) {
        this.addMessage('user', text);

        let requestId = this.showTypingIndicator();

        const modelToUse = this.currentModel;
        const modeToUse = mode || this.currentMode || 'short';

        // Use displayText for API calls (compatible format) while preserving model attribution
        const isByokAuto = modelToUse === 'byok:auto';
        const hasNonOcrSnippedImage = Array.isArray(this.chatHistory) && this.chatHistory.some(
            (msg) => msg?.role === 'user' && Boolean(msg.base64Image) && msg.metadata?.usedOCR !== true
        );
        const includeVisionImages = !this.isGuestMode && (
            (isByokAuto && hasNonOcrSnippedImage) ||
            (typeof isVisionModel === 'function' && isVisionModel(modelToUse))
        );
        const latestOcrEntry = isByokAuto && Array.isArray(this.chatHistory)
            ? [...this.chatHistory].reverse().find(
                (msg) => typeof msg?.metadata?.ocrText === 'string' && msg.metadata.ocrText.trim().length > 0
            )
            : null;
        const availableOcrText = latestOcrEntry ? latestOcrEntry.metadata.ocrText.trim() : null;
        const formattedHistory = formatChatHistoryForApi(this.chatHistory, this._getModelDisplayName.bind(this), { includeVisionImages });

        // BYOK requests stream token-by-token over a dedicated port.
        // Guest mode still uses the plain request/response proxy.
        if (!this.isGuestMode) {
            const streamed = await this._streamChatResponse({
                requestId,
                selectedModel: modelToUse,
                payload: {
                    action: "CONTINUE_CHAT",
                    model: modelToUse,
                    history: formattedHistory,
                    mode: modeToUse,
                    parallelCount: parallelCount,
                    requestId,
                    ...(availableOcrText ? { ocrText: availableOcrText } : {})
                }
            });
            if (streamed === 'handled') {
                return;
            }
            // 'unsupported' (or interrupted before any output): retry legacy
            // path with a fresh indicator/requestId pair.
            requestId = this.showTypingIndicator();
        }

        try {
            const response = await chrome.runtime.sendMessage({
                action: "CONTINUE_CHAT",
                model: modelToUse,
                history: formattedHistory,
                mode: modeToUse,
                parallelCount: parallelCount,
                requestId,
                ...(availableOcrText ? { ocrText: availableOcrText } : {})
            });

            this.removeTypingIndicator();

            if (this._requestCancelled) {
                this._notifyRequestFinished();
                return;
            }

            if (response && response.success) {
                const responseModel = response.responseModel || response.model || modelToUse;
                this.addMessage(
                    'assistant',
                    response.answer,
                    responseModel,
                    false,
                    null,
                    false,
                    response.tokenUsage,
                    this._createAssistantMetadata(response, { selectedModel: modelToUse })
                );
                if (response.guestInfo) {
                    updateLocalGuestCache(response.guestInfo);
                }
            } else {
                this.addMessage('assistant', "⚠️ Error: " + (response?.error || "Unknown error"), modelToUse, true);
            }
        } catch (e) {
            this.removeTypingIndicator();
            if (this._requestCancelled) {
                this._notifyRequestFinished();
                return;
            }
            this.addMessage('assistant', "⚠️ Network Error: " + e.message, modelToUse, true);
        }
        this._notifyRequestFinished();
    }

    /**
     * Stream a chat request over the snip-ask-stream port.
     * @returns {Promise<'handled'|'unsupported'>} 'handled' when the response
     * (or error) was fully rendered here; 'unsupported' when the caller should
     * fall back to the legacy request/response path.
     */
    _streamChatResponse({ requestId, selectedModel, payload }) {
        return new Promise((resolve) => {
            let port;
            try {
                port = chrome.runtime.connect({ name: 'snip-ask-stream' });
            } catch {
                resolve('unsupported');
                return;
            }

            let settled = false;
            let sawDelta = false;
            let bubble = null;
            let pendingText = '';
            let renderer = null;
            let doneMsg = null;
            let finalized = false;

            const cleanup = () => {
                if (this._cancelActiveStream === finishCancelled) {
                    this._cancelActiveStream = null;
                }
                this._isStreaming = false;
                if (renderer) {
                    renderer.destroy();
                    renderer = null;
                }
                try {
                    port.disconnect();
                } catch {
                    // Already disconnected.
                }
                if (bubble) {
                    bubble.remove();
                    bubble = null;
                }
            };

            const finishCancelled = () => {
                if (settled) return;
                settled = true;
                cleanup();
                this.removeTypingIndicator();
                this._notifyRequestFinished();
                resolve('handled');
            };
            this._cancelActiveStream = finishCancelled;

            const finishInterrupted = () => {
                if (settled) return;
                settled = true;
                cleanup();
                if (!sawDelta) {
                    resolve('unsupported');
                    return;
                }
                this.removeTypingIndicator();
                this.addMessage('assistant', "⚠️ Connection interrupted. Please try again.", selectedModel, true);
                this._notifyRequestFinished();
                resolve('handled');
            };

            // Swap the streaming bubble for the canonical rendered message
            // once the typewriter reveal has caught up with the final text.
            const finalizeAfterDone = () => {
                if (finalized || !settled || !doneMsg) return;
                finalized = true;
                if (this._cancelActiveStream === finishCancelled) {
                    this._cancelActiveStream = null;
                }
                this._isStreaming = false;
                if (renderer) {
                    renderer.destroy();
                    renderer = null;
                }
                if (bubble) {
                    bubble.remove();
                    bubble = null;
                }
                this.removeTypingIndicator();

                if (this._requestCancelled) {
                    this._notifyRequestFinished();
                    resolve('handled');
                    return;
                }

                const response = doneMsg.response;
                if (response && response.success) {
                    const responseModel = response.responseModel || response.model || selectedModel;
                    this.addMessage(
                        'assistant',
                        response.answer,
                        responseModel,
                        false,
                        null,
                        false,
                        response.tokenUsage,
                        this._createAssistantMetadata(response, { selectedModel })
                    );
                    if (response.guestInfo) {
                        updateLocalGuestCache(response.guestInfo);
                    }
                } else {
                    this.addMessage('assistant', "⚠️ Error: " + (response?.error || "Unknown error"), selectedModel, true);
                }
                this._notifyRequestFinished();
                resolve('handled');
            };

            const ensureRenderer = () => {
                if (renderer || !bubble) return renderer;
                const contentDiv = bubble.querySelector('.sa-streaming-content');
                if (!contentDiv || typeof createSnipAskStreamRenderer !== 'function') {
                    return null;
                }
                renderer = createSnipAskStreamRenderer(contentDiv, {
                    onRender: () => {
                        const body = this.chatBody;
                        const distanceFromBottom = body.scrollHeight - body.scrollTop - body.clientHeight;
                        if (distanceFromBottom < 120) {
                            body.scrollTop = body.scrollHeight;
                        }
                        // Stop clicked while the reveal was still draining.
                        if (settled && this._requestCancelled && doneMsg) {
                            finalizeAfterDone();
                        }
                    },
                    onSettled: () => finalizeAfterDone()
                });
                return renderer;
            };

            port.onDisconnect.addListener(() => {
                if (this._requestCancelled) {
                    finishCancelled();
                    return;
                }
                finishInterrupted();
            });

            port.onMessage.addListener((msg) => {
                if (settled) return;

                if (msg.type === 'delta') {
                    if (this._requestCancelled) return;
                    if (!bubble) {
                        this._isStreaming = true;
                        this.removeTypingIndicator({ keepInFlight: true });
                        bubble = this._createStreamingBubble();
                        this._updateComposerButton();
                    }
                    sawDelta = true;
                    pendingText += msg.text;
                    ensureRenderer()?.update(pendingText);
                    return;
                }

                if (msg.type === 'done') {
                    settled = true;
                    doneMsg = msg;
                    try {
                        port.disconnect();
                    } catch {
                        // Background already closed the port.
                    }

                    if (this._requestCancelled || !renderer) {
                        // Nothing (or nothing worth draining) on screen.
                        finalizeAfterDone();
                        return;
                    }
                    // Let the typewriter reveal catch up, then swap renders.
                    renderer.complete();
                    return;
                }

                if (msg.type === 'error') {
                    if (this._requestCancelled) {
                        finishCancelled();
                        return;
                    }
                    settled = true;
                    cleanup();
                    this.removeTypingIndicator();
                    this.addMessage('assistant', "⚠️ Error: " + (msg.error || "Unknown error"), selectedModel, true);
                    this._notifyRequestFinished();
                    resolve('handled');
                }
            });

            port.postMessage(payload);
        });
    }

    /**
     * Create a live-updating assistant bubble for streamed output.
     */
    _createStreamingBubble() {
        // One-time caret animation styles for this shadow root.
        if (this.shadow && !this.shadow.getElementById('sa-stream-caret-style')) {
            const style = document.createElement('style');
            style.id = 'sa-stream-caret-style';
            style.textContent = `
                @keyframes saCaretBlink { 0%, 55% { opacity: 1; } 56%, 100% { opacity: 0; } }
                .sa-stream-caret {
                    display: inline-block;
                    margin-left: 1px;
                    color: var(--sa-accent-soft, #ff8a6d);
                    animation: saCaretBlink 0.9s steps(1) infinite;
                }
            `;
            this.shadow.appendChild(style);
        }

        const msgDiv = document.createElement('div');
        // Matches the flat assistant-message style so the final render swap
        // doesn't shift the layout.
        msgDiv.className = 'assistant-message';
        msgDiv.style.cssText = "max-width: 100%; padding: 0; border-radius: 0; line-height: var(--sa-leading-reading); word-wrap: break-word; font-size: var(--sa-type-body-large); align-self: flex-start; background: transparent; color: var(--sa-text-primary); border: none; box-shadow: none;";
        const contentDiv = document.createElement('div');
        contentDiv.className = 'sa-streaming-content';
        msgDiv.appendChild(contentDiv);
        this.chatBody.appendChild(msgDiv);
        this.chatBody.scrollTop = this.chatBody.scrollHeight;
        return msgDiv;
    }

    /**
     * Handle send button click
     */
    async handleSend() {
        if (this.isGeneratingResponse()) return;
        const text = this.input.value.trim();
        if (!text) return;
        this.input.value = "";
        this.input.style.height = 'auto';
        this._requestInFlight = true;
        this._updateComposerButton();
        WindowManager.broadcastFollowUp(text, this);
    }

    /**
     * Make the header draggable
     * @param {HTMLElement} header
     */
    makeDraggable(header) {
        let isDragging = false;
        let offsetX, offsetY;
        let animationFrameId = null;
        let containerWidth, containerHeight;

        header.addEventListener('mousedown', (e) => {
            if (this.displayMode === 'sidebar') return;
            if (e.target.id === 'closeBtn') return;
            // Prevent drag when clicking controls
            if (e.target.closest('button') || e.target.closest('select')) return;

            isDragging = true;

            // Cache dimensions and offsets
            const rect = this.container.getBoundingClientRect();
            containerWidth = rect.width;
            containerHeight = rect.height;
            offsetX = e.clientX - rect.left;
            offsetY = e.clientY - rect.top;

            // Optimization: Remove transitions during drag
            this.container.style.transition = 'none';
        });

        const onMouseMove = (e) => {
            if (!isDragging) return;
            e.preventDefault();

            if (animationFrameId) return;

            animationFrameId = requestAnimationFrame(() => {
                const mouseX = e.clientX;
                const mouseY = e.clientY;

                let newLeft = mouseX - offsetX;
                let newTop = mouseY - offsetY;

                // Viewport boundary checks (keep fully on screen)
                const winWidth = window.innerWidth;
                const winHeight = window.innerHeight;

                newLeft = Math.max(0, Math.min(newLeft, winWidth - containerWidth));
                newTop = Math.max(0, Math.min(newTop, winHeight - containerHeight));

                this.container.style.left = newLeft + "px";
                this.container.style.top = newTop + "px";
                this.container.style.right = 'auto'; // Ensure right doesn't conflict

                animationFrameId = null;
            });
        };

        const onMouseUp = () => {
            if (isDragging) {
                isDragging = false;
                if (animationFrameId) {
                    cancelAnimationFrame(animationFrameId);
                    animationFrameId = null;
                }
                this.container.style.transition = ''; // Restore transitions
                this.saveState();
            }
        };

        document.addEventListener('mousemove', onMouseMove);
        document.addEventListener('mouseup', onMouseUp);

        this._dragCleanup = () => {
            document.removeEventListener('mousemove', onMouseMove);
            document.removeEventListener('mouseup', onMouseUp);
            if (animationFrameId) cancelAnimationFrame(animationFrameId);
        };
    }

    /**
     * Save window position and size to storage
     */
    saveState() {
        if (this.displayMode === 'sidebar') return;

        const rect = this.container.getBoundingClientRect();
        void setContentPrefs({
            chatWinState: {
                top: rect.top,
                left: rect.left,
                width: rect.width,
                height: rect.height
            }
        });
    }

    /**
     * Load window position and size from storage
     */
    loadState() {
        if (this.displayMode === 'sidebar') {
            this.hasSavedPosition = false;
            return;
        }

        this.hasSavedPosition = true;

        getContentPrefs(['chatWinState']).then((res) => {
            if (this.displayMode === 'sidebar') {
                this.hasSavedPosition = false;
                return;
            }

            if (res.chatWinState) {
                const s = res.chatWinState;
                const top = Math.max(0, Math.min(s.top, window.innerHeight - 50));
                const left = Math.max(0, Math.min(s.left, window.innerWidth - 50));

                this.container.style.top = top + "px";
                this.container.style.left = left + "px";
                this.container.style.right = 'auto';

                if (s.width) this.container.style.width = s.width + "px";
                if (s.height) this.container.style.height = s.height + "px";
            } else {
                this.hasSavedPosition = false;
                const defaultWidth = Math.min(this.container.offsetWidth || 420, Math.round(window.innerWidth * 0.9));
                const defaultHeight = Math.min(this.container.offsetHeight || 460, Math.round(window.innerHeight * 0.9));
                this.container.style.top = Math.max(20, Math.round((window.innerHeight - defaultHeight) / 2)) + "px";
                this.container.style.left = Math.max(20, Math.round((window.innerWidth - defaultWidth) / 2)) + "px";
                this.container.style.right = "auto";
            }
        });
    }
}


