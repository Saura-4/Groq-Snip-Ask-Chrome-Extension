// Website Live Demo Adapter for Snip Screen + Extract Text.
// Bridges the real synced extension overlay UI (website/preview/overlay-bundle.js)
// with deterministic, zero-API-call DOM extraction and responses.
(function initSnipAskDemoAdapter() {
  const overlay = window.SnipAskOverlayDemo;
  if (!overlay) return;

  const CHROME_STORE_URL = 'https://chromewebstore.google.com/detail/bhbmfojjmimjpdkebhhipkffjkcglofo';
  const extData = window.SNIP_ASK_EXTENSION_DATA || {};

  const demoState = {
    selectedModel: 'groq:auto',
    selectedModelLabel: 'Auto',
    selectedMode: 'short',
    selectedModeLabel: 'Short Answer',
    customModes: Array.isArray(extData.defaultModes) ? [...extData.defaultModes] : [
      { id: 'default', name: 'Default', prompt: '' },
      { id: 'short', name: 'Short Answer', prompt: '' },
      { id: 'detailed', name: 'Detailed', prompt: '' },
      { id: 'code', name: 'Code Debug', prompt: '' }
    ],
    customPrompt: '',
    windowOpacity: 100,
    enabledProviders: { ...(extData.defaultProviders || { groq: true }) },
    enabledModels: {},
    hiddenModels: {},
    customSavedModels: {}
  };

  let pendingChatWinState = null;
  let lastCaptureContext = { text: '', section: null, isMediaFallback: false };
  const activeStreamTimers = new Set();

  function clampOpacity(val) {
    const n = Number(val);
    return Math.max(50, Math.min(100, Number.isFinite(n) ? n : 100));
  }

  function getModelList() {
    const chatModels = extData.chatWindowModels || {};
    const providerLabels = extData.providerLabels || {};
    const list = [{ value: 'groq:auto', name: 'Auto' }];

    const hasNonGroq = Object.entries(demoState.enabledProviders || {}).some(
      ([id, enabled]) => id !== 'groq' && enabled === true
    );
    if (hasNonGroq) {
      list.push({ value: 'byok:auto', name: 'Auto (BYOK)' });
    }

    for (const [providerId, models] of Object.entries(chatModels)) {
      if (providerId !== 'groq' && demoState.enabledProviders?.[providerId] !== true) {
        continue;
      }
      const prefixLabel = providerLabels[providerId] || providerId;
      for (const m of models || []) {
        if (m.value === 'groq:auto') continue;
        list.push({
          value: m.value,
          name: providerId === 'groq' ? m.name : `${prefixLabel} · ${m.name}`
        });
      }
    }

    if (demoState.selectedModel && !list.some((m) => m.value === demoState.selectedModel)) {
      list.unshift({
        value: demoState.selectedModel,
        name: demoState.selectedModelLabel || demoState.selectedModel
      });
    }

    return list;
  }

  function getModelDisplayLabel(modelValue) {
    if (!modelValue) return demoState.selectedModelLabel || 'Auto';
    const found = getModelList().find((m) => m.value === modelValue);
    if (found) return found.name;
    if (modelValue === demoState.selectedModel && demoState.selectedModelLabel) {
      return demoState.selectedModelLabel;
    }
    return modelValue;
  }

  function getModeInfo(modeId) {
    const id = modeId || demoState.selectedMode || 'short';
    const found = (demoState.customModes || []).find((m) => m.id === id);
    if (found) return found;
    if (id === 'custom') return { id: 'custom', name: 'Custom Prompt' };
    return { id, name: demoState.selectedModeLabel || id };
  }

  function rectsIntersect(a, b) {
    return (
      a.width > 0 &&
      a.height > 0 &&
      b.width > 0 &&
      b.height > 0 &&
      a.left < b.right &&
      a.right > b.left &&
      a.top < b.bottom &&
      a.bottom > b.top
    );
  }

  function intersectionArea(a, b) {
    if (!rectsIntersect(a, b)) return 0;
    const xOverlap = Math.min(a.right, b.right) - Math.max(a.left, b.left);
    const yOverlap = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
    return Math.max(0, xOverlap) * Math.max(0, yOverlap);
  }

  function detectSectionFromElement(el) {
    if (!el || typeof el.closest !== 'function') return null;
    if (el.closest('#features')) return 'features';
    if (el.closest('#pricing')) return 'pricing';
    if (el.closest('#policies')) return 'policies';
    if (el.closest('#preview')) return 'preview';
    if (el.closest('.sa-hero')) return 'hero';
    if (el.closest('.sa-providers-strip')) return 'providers';
    return null;
  }

  function extractTextFromRect(rect) {
    if (!rect || rect.width < 10 || rect.height < 10 || !document.body) {
      return { text: '', section: null, isMediaFallback: false };
    }

    const BLOCK_SELECTOR =
      'h1, h2, h3, h4, h5, h6, p, li, summary, blockquote, figcaption, dt, dd, .sa-badge, .sa-price-row, .sa-hero-meta-item, .sa-provider-pill, .sa-flow-node, .sa-flow-track, .sa-btn, .sa-link-pill, .sa-frame-head';
    const SKIP_ANCESTOR_SELECTOR =
      '#groq-chat-host, #snip-ask-status-toast, #snip-error-toast, #snip-loading-overlay, script, style, noscript, svg, iframe, video, .visually-hidden, [aria-hidden="true"]';

    const groups = new Map();
    const groupOrder = [];
    const sectionCounts = new Map();

    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const raw = node.nodeValue;
      if (!raw || !raw.trim()) continue;

      const el = node.parentElement;
      if (!el || el.closest(SKIP_ANCESTOR_SELECTOR)) continue;

      const closedDetails = el.closest('details:not([open])');
      if (closedDetails && !el.closest('summary')) continue;

      const cs = window.getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) continue;

      const range = document.createRange();
      range.selectNodeContents(node);
      const clientRects = range.getClientRects();
      let hits = false;
      for (let i = 0; i < clientRects.length; i++) {
        if (rectsIntersect(clientRects[i], rect)) {
          hits = true;
          break;
        }
      }
      if (!hits) continue;

      const cleanChunk = raw.replace(/\s+/g, ' ').trim();
      if (!cleanChunk) continue;

      const blockEl = el.closest(BLOCK_SELECTOR) || el;
      if (!groups.has(blockEl)) {
        groups.set(blockEl, []);
        groupOrder.push(blockEl);
      }
      groups.get(blockEl).push(cleanChunk);

      const sec = detectSectionFromElement(el);
      if (sec) {
        sectionCounts.set(sec, (sectionCounts.get(sec) || 0) + cleanChunk.length);
      }
    }

    const lines = groupOrder
      .map((blockEl) => groups.get(blockEl).join(' ').replace(/\s+/g, ' ').trim())
      .filter(Boolean);
    const joinedText = lines.join('\n').trim();

    let dominantSection = null;
    let bestScore = 0;
    for (const [sec, score] of sectionCounts.entries()) {
      if (score > bestScore) {
        bestScore = score;
        dominantSection = sec;
      }
    }

    if (joinedText) {
      return { text: joinedText, section: dominantSection, isMediaFallback: false };
    }

    // Fallback when dragging over the live preview iframes or the hero demo video
    const iframeTargets = [
      document.getElementById('previewPopupFrame'),
      document.getElementById('previewSettingsFrame'),
      document.querySelector('.sa-preview-frames')
    ].filter(Boolean);

    for (const frameEl of iframeTargets) {
      if (intersectionArea(frameEl.getBoundingClientRect(), rect) > 100) {
        return { text: 'Snip & Ask Extension UI', section: 'preview', isMediaFallback: true };
      }
    }

    const videoEl = document.querySelector('.sa-hero-media video') || document.querySelector('.sa-hero-media');
    if (videoEl && intersectionArea(videoEl.getBoundingClientRect(), rect) > 100) {
      return { text: 'Snip & Ask Demo Video', section: 'hero', isMediaFallback: true };
    }

    return { text: '', section: null, isMediaFallback: false };
  }

  function buildDeterministicAnswer(capture, modelValue, modeId) {
    const text = (capture?.text || '').trim();
    const section = capture?.section || null;
    const modeInfo = getModeInfo(modeId);
    const modelLabel = getModelDisplayLabel(modelValue);
    const snippetOneLine = text.replace(/\s+/g, ' ').trim();
    const snippet120 = snippetOneLine.length > 120
      ? snippetOneLine.slice(0, 117).trimEnd() + '...'
      : snippetOneLine;

    const isFeatures = section === 'features' ||
      /auto mode|local ocr|compare mode|floating overlay|side panel|extract text/i.test(text);
    const isPricing = section === 'pricing' ||
      /snip & ask key|\$5|prepaid|guest mode|byok|why i built/i.test(text);
    const isPolicies = section === 'policies' ||
      /refund|privacy policy|terms of service|sha-256|dodo payments|contact & support/i.test(text);

    if (modeId === 'code') {
      if (isFeatures) {
        return [
          '```text',
          'Snip -> Local WASM OCR -> High confidence? -> Text chain (Model 1 -> Model 2 -> Provider 2)',
          '                        -> Low confidence?  -> Vision chain (Model 1 -> Model 2 -> Provider 2)',
          '```',
          `In **${modelLabel}**, Auto Mode extracts readable text locally first in Chrome, then falls back across your enabled BYOK providers (including local Ollama) or Guest models if a provider rate-limits.`
        ].join('\n\n');
      }
      return [
        '```text',
        `Captured: "${snippet120 || 'Selected region on Snip & Ask page'}"`,
        `Model: ${modelLabel} | Mode: ${modeInfo.name}`,
        '```',
        `In the real extension, **Code Debug** mode outputs a fenced fix first and formats code blocks with one-click copy buttons.`
      ].join('\n\n');
    }

    if (isFeatures) {
      if (modeId === 'short') {
        return `**Answer:** **Auto Mode** runs local WebAssembly OCR in Chrome first—clean text routes to fast text models while diagrams or UI fall back to vision, chaining automatically across your enabled BYOK providers (including local Ollama) or Guest models on rate limits.`;
      }
      if (modeId === 'detailed') {
        return [
          `### How Auto Mode Routes Your Snip`,
          `- **Step 1 — Local WASM OCR:** Every snip is scanned locally inside Chrome with zero network overhead.`,
          `- **Step 2 — Text vs. Vision Routing:** High-confidence text routes to fast text models; diagrams, UI, and low-confidence captures route to vision models.`,
          `- **Step 3 — Automatic Fallback Chain:** If a model errors or hits a rate limit, **Auto Mode** retries across your enabled BYOK providers (Groq, Gemini, OpenAI, OpenRouter, local Ollama & more) or Guest models automatically.`,
          `- **Offline Extract Text:** When you only need text from a paused video or PDF, **Extract Text** copies the local OCR output straight to your clipboard with zero AI call.`
        ].join('\n');
      }
      return [
        `Snip & Ask keeps everything on your current tab with **local WASM OCR** first:`,
        `- **Clean text** goes to fast text models; **diagrams and screenshots** fall back to vision.`,
        `- **Automatic fallback** chains across your enabled BYOK providers (including local Ollama) or Guest models if one fails or hits a rate limit.`
      ].join('\n');
    }

    if (isPricing) {
      if (modeId === 'short') {
        return `**Answer:** Three zero-subscription options: **Guest Mode** (daily trial allowance), **BYOK** (unlimited with your own local API keys), or a **one-time \$5 Snip & Ask Key** (prepaid balance, no expiry, no provider setup).`;
      }
      return [
        `### Three Ways to Use Snip & Ask (Zero Subscriptions)`,
        `1. **Guest Mode (Free Trial):** Try snipping right away with no login or setup (tightened daily allowance).`,
        `2. **Bring Your Own Key — BYOK (Unlimited):** Plug in your own keys (Groq, Gemini, OpenAI, OpenRouter, local Ollama & more) stored strictly in local Chrome storage.`,
        `3. **Snip & Ask Key (\$5 One-Time):** Prepaid \$5 balance with no subscription, no auto-renewal, and no expiry—deducted strictly by token usage.`
      ].join('\n');
    }

    if (isPolicies) {
      if (modeId === 'short') {
        return `**Answer:** No account or login is required; BYOK keys stay in local Chrome storage, Snip & Ask Key requests are never logged (only a SHA-256 hash tracks balance), and unused keys qualify for a full 7-day refund.`;
      }
      return [
        `### Privacy & Terms Summary`,
        `- **No Login Required:** Screenshots and text are only processed when you ask a question.`,
        `- **Local Storage & Zero Prompt Logging:** BYOK keys stay in \`chrome.storage.local\`. Snip & Ask Key requests route through the Cloudflare Worker without storing prompts or answers—only a SHA-256 hash tracks balance and rate limits.`,
        `- **7-Day Unused Refund Policy:** Full refund within 7 days of purchase if 0 requests have been made.`
      ].join('\n');
    }

    if (!snippet120) {
      return `Simulated demo response in **${modeInfo.name}** mode using **${modelLabel}**. Drag over any text, pricing card, or feature section on the page to see context-aware answers—or install the extension in Chrome for live AI responses.`;
    }

    if (modeId === 'short') {
      return `**Answer:** Snipped \`"${snippet120}"\` — in **${modelLabel}** (${modeInfo.name}), Snip & Ask answers right inside your current tab without switching windows or logging in.`;
    }

    if (modeId === 'detailed') {
      return [
        `### Demo Capture Breakdown (${modeInfo.name})`,
        `> "${snippet120}"`,
        `- **On-page workflow:** In Chrome, Snip & Ask captures this region, runs local WebAssembly OCR first, and routes to **${modelLabel}** inside this draggable overlay (or Chrome's Side Panel).`,
        `- **Mode applied:** Shaped for **${modeInfo.name}** with full Markdown rendering, code-block copy buttons, and follow-up chat.`,
        `- **Zero backend demo:** This website preview simulates the response locally with zero API calls.`
      ].join('\n');
    }

    return [
      `Captured **"${snippet120}"** using **${modelLabel}** (${modeInfo.name}).`,
      `In Chrome, Snip & Ask analyzes this region directly on the page via local OCR or vision—no tab switching, no account required.`
    ].join('\n\n');
  }

  function buildFollowUpAnswer(question, modelValue, modeId) {
    const cleanQ = String(question || '').replace(/\s+/g, ' ').trim();
    const shortQ = cleanQ.length > 90 ? cleanQ.slice(0, 87).trimEnd() + '...' : cleanQ;
    const modeInfo = getModeInfo(modeId);
    const modelLabel = getModelDisplayLabel(modelValue);

    return [
      `You asked: **"${shortQ}"** *(simulated locally in ${modeInfo.name} mode for ${modelLabel})*.`,
      `Live AI follow-ups over webpages, PDFs, and paused videos run inside Chrome once you install the extension: [Install Snip & Ask on Chrome Web Store](${CHROME_STORE_URL}).`
    ].join('\n\n');
  }

  function createStreamPort() {
    const messageListeners = new Set();
    const disconnectListeners = new Set();
    let disconnected = false;
    let timer = null;

    const cleanupTimer = () => {
      if (timer) {
        clearTimeout(timer);
        activeStreamTimers.delete(timer);
        timer = null;
      }
    };

    return {
      onMessage: {
        addListener(fn) { if (typeof fn === 'function') messageListeners.add(fn); },
        removeListener(fn) { messageListeners.delete(fn); }
      },
      onDisconnect: {
        addListener(fn) { if (typeof fn === 'function') disconnectListeners.add(fn); },
        removeListener(fn) { disconnectListeners.delete(fn); }
      },
      disconnect() {
        if (disconnected) return;
        disconnected = true;
        cleanupTimer();
      },
      postMessage(payload) {
        if (disconnected) return;
        const selectedModel = payload?.selectedModel || payload?.model || demoState.selectedModel;
        const modeId = payload?.mode || demoState.selectedMode;
        const modelLabel = getModelDisplayLabel(selectedModel);
        const responseModel = `${modelLabel} · Demo · No API call`;

        let fullAnswer = '';
        if (payload?.action === 'DEMO_INITIAL_SNIP') {
          fullAnswer = payload.answer || buildDeterministicAnswer(lastCaptureContext, selectedModel, modeId);
        } else if (payload?.action === 'CONTINUE_CHAT') {
          const history = Array.isArray(payload.history) ? payload.history : [];
          const lastUser = [...history].reverse().find((m) => m.role === 'user');
          const question = typeof lastUser?.content === 'string'
            ? lastUser.content
            : (Array.isArray(lastUser?.content) ? (lastUser.content.find((c) => c.type === 'text')?.text || '') : '');
          fullAnswer = buildFollowUpAnswer(question, selectedModel, modeId);
        } else {
          fullAnswer = buildDeterministicAnswer(lastCaptureContext, selectedModel, modeId);
        }

        const chunks = fullAnswer.match(/\S+\s*/g) || [fullAnswer];
        const batchSize = Math.max(2, Math.ceil(chunks.length / 18));
        let idx = 0;

        const emitNext = () => {
          if (disconnected) return;
          if (idx >= chunks.length) {
            for (const fn of messageListeners) {
              try {
                fn({
                  type: 'done',
                  response: {
                    success: true,
                    answer: fullAnswer,
                    responseModel,
                    selectedModel
                  }
                });
              } catch {}
            }
            return;
          }

          const nextText = chunks.slice(idx, idx + batchSize).join('');
          idx += batchSize;
          for (const fn of messageListeners) {
            try { fn({ type: 'delta', text: nextText }); } catch {}
          }

          timer = setTimeout(emitNext, 26);
          activeStreamTimers.add(timer);
        };

        timer = setTimeout(emitNext, 120);
        activeStreamTimers.add(timer);
      }
    };
  }

  overlay.setBridge({
    getURL(p) {
      return './' + String(p || '').replace(/^\//, '');
    },
    async sendMessage(msg) {
      const action = msg?.action;
      if (action === 'GET_CHAT_WINDOW_MODELS') {
        return {
          success: true,
          isGuestMode: false,
          models: getModelList()
        };
      }
      if (action === 'GET_CONTENT_PREFS') {
        const keys = Array.isArray(msg.keys) ? msg.keys : [];
        const values = {};
        for (const key of keys) {
          if (key === 'chatWinState') {
            if (pendingChatWinState) {
              values.chatWinState = pendingChatWinState;
              pendingChatWinState = null;
            }
          } else if (Object.prototype.hasOwnProperty.call(demoState, key)) {
            values[key] = demoState[key];
          }
        }
        return { success: true, values };
      }
      if (action === 'SET_CONTENT_PREFS') {
        const vals = msg?.values || {};
        for (const [k, v] of Object.entries(vals)) {
          if (k === 'chatWinState') continue;
          demoState[k] = v;
        }
        return { success: true };
      }
      if (action === 'HAS_SIDE_PANEL_SESSION') {
        return { hasSession: false };
      }
      if (action === 'CANCEL_AI_REQUEST') {
        for (const timer of activeStreamTimers) clearTimeout(timer);
        activeStreamTimers.clear();
        return { success: true };
      }
      if (action === 'ASK_AI_TEXT' || action === 'CONTINUE_CHAT' || action === 'ASK_AI') {
        const modelVal = msg?.model || demoState.selectedModel;
        const modeVal = msg?.mode || demoState.selectedMode;
        const modelLabel = getModelDisplayLabel(modelVal);
        const answer = action === 'CONTINUE_CHAT'
          ? buildFollowUpAnswer(
              (Array.isArray(msg.history) ? [...msg.history].reverse().find((m) => m.role === 'user')?.content : '') || '',
              modelVal,
              modeVal
            )
          : buildDeterministicAnswer(lastCaptureContext, modelVal, modeVal);
        return {
          success: true,
          answer,
          responseModel: `${modelLabel} · Demo · No API call`
        };
      }
      if (action === 'MOVE_CHAT_TO_SIDE_PANEL' || action === 'MOVE_SIDEPANEL_TO_POPUP') {
        return {
          success: false,
          error: 'Chrome Side Panel docking is available when installed in Chrome.'
        };
      }
      return { success: true };
    },
    connect(info) {
      if (info?.name === 'snip-ask-stream') {
        return createStreamPort();
      }
      throw new Error(`Unsupported demo port: ${info?.name}`);
    }
  });

  function computeSmartWindowRect(rect) {
    const width = Math.min(460, Math.max(320, window.innerWidth - 32));
    const height = Math.min(540, Math.max(300, window.innerHeight - 32));
    const gap = 16;

    let left;
    if (rect.right + gap + width <= window.innerWidth - 16) {
      left = rect.right + gap;
    } else if (rect.left - gap - width >= 16) {
      left = rect.left - gap - width;
    } else {
      left = Math.max(16, Math.min(rect.left, window.innerWidth - width - 16));
    }

    const top = Math.max(16, Math.min(rect.top, window.innerHeight - height - 16));
    return { left: Math.round(left), top: Math.round(top), width: Math.round(width), height: Math.round(height) };
  }

  async function handleExtractComplete(rect) {
    const extracted = extractTextFromRect(rect);
    if (!extracted.text) {
      overlay.showStatusToast('No readable text found', { variant: 'error' });
      return;
    }
    const copied = await overlay.copyTextToClipboard(extracted.text);
    if (copied) {
      overlay.showStatusToast(`Copied text (${extracted.text.length} chars)`, { variant: 'success' });
    } else {
      overlay.showStatusToast('Could not write to clipboard in this browser context', { variant: 'error' });
    }
  }

  async function handleSnipCompleteDemo(rect) {
    const extracted = extractTextFromRect(rect);
    lastCaptureContext = extracted;

    if (window._snipAgainMode && window._snipAgainTarget) {
      const targetUi = window._snipAgainTarget;
      window._snipAgainMode = false;
      window._snipAgainTarget = null;
      overlay.WindowManager.windows.forEach((w) => {
        if (w.container) w.container.style.display = 'flex';
      });
      const snipText = extracted.text
        ? (extracted.text.length > 360 ? extracted.text.slice(0, 357).trimEnd() + '…' : extracted.text)
        : 'Selected region on Snip & Ask page';
      targetUi.addMessage('user', { content: snipText });
      const requestId = targetUi.showTypingIndicator();
      const answer = buildDeterministicAnswer(extracted, targetUi.currentModel, targetUi.currentMode);
      await targetUi._streamChatResponse({
        requestId,
        selectedModel: targetUi.currentModel,
        payload: {
          action: 'DEMO_INITIAL_SNIP',
          answer,
          selectedModel: targetUi.currentModel,
          mode: targetUi.currentMode,
          requestId
        }
      });
      return;
    }

    overlay.WindowManager.closeAll();
    pendingChatWinState = computeSmartWindowRect(rect);

    const ui = await overlay.FloatingChatUI.create();
    ui.applyOpacity(demoState.windowOpacity);
    overlay.WindowManager.register(ui);

    // Expose scoped snip-again handler while demo window is active
    window.handleSnipComplete = handleSnipCompleteDemo;

    const snippedDisplay = extracted.text
      ? (extracted.text.length > 360 ? extracted.text.slice(0, 357).trimEnd() + '…' : extracted.text)
      : 'Selected region on Snip & Ask page';

    ui.initialUserMessage = { content: snippedDisplay };
    ui.addMessage('user', { content: snippedDisplay });

    const requestId = ui.showTypingIndicator();
    const answer = buildDeterministicAnswer(extracted, ui.currentModel, ui.currentMode);
    await ui._streamChatResponse({
      requestId,
      selectedModel: ui.currentModel,
      payload: {
        action: 'DEMO_INITIAL_SNIP',
        answer,
        selectedModel: ui.currentModel,
        mode: ui.currentMode,
        requestId
      }
    });
  }

  function applyStorageSync(data) {
    const patch = data?.patch || {};
    const removed = Array.isArray(data?.removed) ? data.removed : [];

    for (const [k, v] of Object.entries(patch)) {
      demoState[k] = v;
    }
    for (const k of removed) {
      delete demoState[k];
    }

    if (patch.windowOpacity !== undefined) {
      demoState.windowOpacity = clampOpacity(patch.windowOpacity);
      overlay.dispatchRuntimeMessage({
        action: 'UI_PREFERENCES_CHANGED',
        changes: {
          windowOpacity: { newValue: demoState.windowOpacity }
        }
      });
    }
  }

  function startDemoSnip(data) {
    if (data?.selectedModel) demoState.selectedModel = data.selectedModel;
    if (data?.selectedModelLabel) demoState.selectedModelLabel = data.selectedModelLabel;
    if (data?.selectedMode) demoState.selectedMode = data.selectedMode;
    if (data?.selectedModeLabel) demoState.selectedModeLabel = data.selectedModeLabel;
    if (data?.windowOpacity !== undefined) demoState.windowOpacity = clampOpacity(data.windowOpacity);
    if (Array.isArray(data?.customModes)) demoState.customModes = data.customModes;
    if (typeof data?.customPrompt === 'string') demoState.customPrompt = data.customPrompt;

    window._snipAgainMode = false;
    window._snipAgainTarget = null;

    if (overlay.SnipSelection.isActive()) {
      overlay.SnipSelection.cancel();
    }

    const mode = data?.mode === 'extract' ? 'extract' : 'snip';
    const hintText = mode === 'extract'
      ? 'Demo: Drag over any text to copy locally · Esc to cancel'
      : 'Demo: Drag over any section to ask AI · Esc to cancel';

    overlay.SnipSelection.start(
      (rect) => {
        if (mode === 'extract') {
          void handleExtractComplete(rect);
        } else {
          void handleSnipCompleteDemo(rect);
        }
      },
      { hintText }
    );
  }

  window.SnipAskDemoAdapter = {
    handlePreviewMessage(data) {
      if (!data || typeof data !== 'object') return false;
      if (data.type === 'SA_PREVIEW_STORAGE_SYNC') {
        applyStorageSync(data);
        return false;
      }
      if (data.type === 'SA_PREVIEW_START_SNIP') {
        startDemoSnip(data);
        return true;
      }
      return false;
    }
  };
})();
