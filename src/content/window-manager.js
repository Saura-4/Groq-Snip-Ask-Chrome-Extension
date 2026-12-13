// src/content/window-manager.js
// Manages floating chat windows - registration, positioning, broadcasting

/**
 * WindowManager - Singleton object for managing chat window instances
 * @type {Object}
 */
const WindowManager = {
    /** @type {Array} Active chat window instances */
    windows: [],

    /** @type {number} Maximum allowed compare windows */
    maxWindows: 4,

    /** @type {number} Pending responses counter for synchronized follow-up */
    pendingResponses: 0,
    responseBatchResolver: null,

    /** @type {string|null} Window id currently docked as sidebar */
    sidebarWindowId: null,

    /** @type {number} Current window opacity (0-100) */
    windowOpacity: 100,

    /**
     * Initialize window manager settings from storage
     */
    init() {
        getContentPrefs(['maxCompareWindows', 'windowOpacity']).then((res) => {
            if (res.maxCompareWindows) this.maxWindows = res.maxCompareWindows;
            if (res.windowOpacity !== undefined) {
                const raw = Number(res.windowOpacity);
                this.windowOpacity = Math.max(50, Math.min(100, Number.isFinite(raw) ? raw : 100));
            }
        });

        chrome.runtime.onMessage.addListener((request) => {
            if (request?.action !== 'UI_PREFERENCES_CHANGED' || !request.changes) return;
            const changes = request.changes;

            if (changes.maxCompareWindows) {
                this.maxWindows = changes.maxCompareWindows.newValue || 4;
            }

            if (changes.windowOpacity) {
                const raw = changes.windowOpacity.newValue !== undefined ? Number(changes.windowOpacity.newValue) : 100;
                const newOpacity = Math.max(50, Math.min(100, Number.isFinite(raw) ? raw : 100));
                this.windowOpacity = newOpacity;
                this.windows.forEach((w) => {
                    if (typeof w.applyOpacity === 'function') {
                        w.applyOpacity(newOpacity);
                    }
                });
            }
        });

        // Global Escape Key Handler
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && this.windows.length > 0) {
                const active = document.activeElement;
                const isInput = active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.isContentEditable;
                const isChatHost = active.id === 'groq-chat-host';

                if (isInput && !isChatHost) return;

                this.closeAll();
            }
        });

        // Page unload cleanup
        window.addEventListener('beforeunload', () => {
            this.closeAll();
        });
    },

    /**
     * Register a new chat window
     * @param {Object} ui - FloatingChatUI instance
     */
    register(ui) {
        this.windows.push(ui);
        if (this.windowOpacity !== undefined && typeof ui.applyOpacity === 'function') {
            ui.applyOpacity(this.windowOpacity);
        }
        if (ui.displayMode === 'sidebar') {
            this.setSidebarWindow(ui, false);
            return;
        }
        this.refreshLayout();
    },

    /**
     * Unregister a chat window
     * @param {Object} ui - FloatingChatUI instance
     */
    unregister(ui) {
        const idx = this.windows.indexOf(ui);
        if (idx > -1) this.windows.splice(idx, 1);

        if (this.sidebarWindowId === ui.uiId) {
            this.sidebarWindowId = null;
        }

        this.refreshLayout();
    },

    /**
     * Close all chat windows
     */
    closeAll() {
        [...this.windows].forEach(w => w.close());
        this.sidebarWindowId = null;
        this.resolveResponseBatch();
    },

    getSidebarWindow() {
        return this.windows.find((windowUi) => windowUi.uiId === this.sidebarWindowId) || null;
    },

    isSidebarMode() {
        return Boolean(this.getSidebarWindow());
    },

    setSidebarWindow(targetUi, shouldRefresh = true) {
        const existingSidebar = this.getSidebarWindow();

        if (existingSidebar && existingSidebar !== targetUi) {
            existingSidebar.setDisplayMode('popup');
        }

        targetUi.setDisplayMode('sidebar');
        this.sidebarWindowId = targetUi.uiId;

        if (shouldRefresh) {
            this.refreshLayout();
        }
    },

    popoutSidebarWindow(targetUi, shouldRefresh = true) {
        if (this.sidebarWindowId !== targetUi.uiId) {
            return;
        }

        targetUi.setDisplayMode('popup');
        this.sidebarWindowId = null;

        if (shouldRefresh) {
            this.refreshLayout();
        }
    },

    toggleWindowDisplayMode(targetUi) {
        if (targetUi.displayMode === 'sidebar') {
            this.popoutSidebarWindow(targetUi);
            return 'popup';
        }

        this.setSidebarWindow(targetUi);
        return 'sidebar';
    },

    activateWindow(windowId) {
        const targetUi = this.windows.find((windowUi) => windowUi.uiId === windowId);
        if (!targetUi) return;

        this.setSidebarWindow(targetUi);
    },

    refreshLayout() {
        if (this.windows.length === 0) {
            this.sidebarWindowId = null;
            return;
        }

        const sidebarWindow = this.getSidebarWindow();
        const popupWindows = this.windows.filter((windowUi) => windowUi !== sidebarWindow);
        const reservedRight = sidebarWindow?.container
            ? Math.ceil(sidebarWindow.container.getBoundingClientRect().width) + 24
            : 50;

        if (sidebarWindow && typeof sidebarWindow.applyManagedLayout === 'function') {
            sidebarWindow.applyManagedLayout({
                mode: 'sidebar',
                isActive: true
            });
        }

        popupWindows.forEach((windowUi, index) => {
            if (typeof windowUi.applyManagedLayout === 'function') {
                windowUi.applyManagedLayout({
                    mode: 'popup',
                    isActive: true
                });
            }
            this.autoPosition(windowUi, index, reservedRight);
        });
    },

    /**
     * Automatically position a window based on its index
     * @param {Object} ui - FloatingChatUI instance
     * @param {number} index - Window index
     */
    autoPosition(ui, index, reservedRight = 50) {
        const width = 420;
        const gap = 30;

        setTimeout(() => {
            if (!ui.container) return;

            if (index === 0) {
                // Main window: use saved position or default to centered
                if (!ui.hasSavedPosition) {
                    const availableWidth = reservedRight > 50 ? Math.max(360, window.innerWidth - reservedRight) : window.innerWidth;
                    const defaultWidth = Math.min(ui.container.offsetWidth || 420, Math.round(window.innerWidth * 0.9));
                    const defaultHeight = Math.min(ui.container.offsetHeight || 460, Math.round(window.innerHeight * 0.9));
                    ui.container.style.top = Math.max(20, Math.round((window.innerHeight - defaultHeight) / 2)) + 'px';
                    ui.container.style.left = Math.max(20, Math.round((availableWidth - defaultWidth) / 2)) + 'px';
                    ui.container.style.right = 'auto';
                }
            } else {
                // Compare windows: spawn to the LEFT of existing windows
                const rightEdge = window.innerWidth - reservedRight;
                const posX = rightEdge - width - index * (width + gap);
                ui.container.style.left = Math.max(20, posX) + 'px';
                ui.container.style.right = 'auto';
                ui.container.style.top = '50px';
            }
        }, 50);
    },

    /**
     * Broadcast a follow-up message to all windows
     * @param {string} text - Message text
     * @param {Object} senderUI - The sending window instance
     */
    broadcastFollowUp(text, senderUI) {
        chrome.runtime.sendMessage({ action: 'HAS_SIDE_PANEL_SESSION' })
            .then((res) => Boolean(res?.hasSession))
            .catch(() => false)
            .then((hasSidebarSession) => {
                const totalTargets = this.windows.length + (hasSidebarSession ? 1 : 0);
                this.beginResponseBatch(totalTargets);

            if (totalTargets <= 1) {
                const mode = senderUI.currentMode || 'short';
                senderUI.sendMessageDirect(text, 1, mode);
                return;
            }

            this.windows.forEach((w, index) => {
                const windowMode = w.currentMode || 'short';
                w.sendMessageDirect(text, index === 0 ? totalTargets : 0, windowMode);
            });

            if (hasSidebarSession) {
                chrome.runtime.sendMessage({
                    action: 'BROADCAST_TO_SIDEPANEL',
                    text,
                    parallelCount: 0
                }).then(() => this.onResponseReceived())
                    .catch(() => this.onResponseReceived());
            }
        });
    },

    beginResponseBatch(count) {
        this.resolveResponseBatch();
        this.pendingResponses = Math.max(0, count);
        this.windows.forEach((w) => w.setInputDisabled(this.pendingResponses > 0));

        if (this.pendingResponses === 0) {
            return Promise.resolve();
        }

        return new Promise((resolve) => {
            this.responseBatchResolver = resolve;
        });
    },

    resolveResponseBatch() {
        if (this.responseBatchResolver) {
            const resolve = this.responseBatchResolver;
            this.responseBatchResolver = null;
            resolve();
        }
    },

    /**
     * Called when a response is received (for multi-window sync)
     */
    onResponseReceived() {
        if (this.pendingResponses > 0) {
            this.pendingResponses--;
        }
        if (this.pendingResponses <= 0) {
            this.pendingResponses = 0;
            this.windows.forEach(w => w.setInputDisabled(false));
            this.resolveResponseBatch();
        }
    },

    /**
     * Get the current window count
     * @returns {number}
     */
    getWindowCount() {
        return this.windows.length;
    },

    /**
     * Check if max windows reached
     * @returns {boolean}
     */
    isMaxReached() {
        return this.windows.length >= this.maxWindows;
    }
};

// Initialize on load
WindowManager.init();
