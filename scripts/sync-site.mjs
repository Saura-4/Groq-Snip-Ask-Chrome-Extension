import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import {
  ALL_MODELS,
  CHAT_WINDOW_MODELS,
  DEFAULT_PROVIDERS,
  GUEST_MODE_PROVIDERS,
  PROVIDER_LABELS
} from '../src/background/models/models-config.js';
import { OPENAI_COMPATIBLE_PROVIDERS } from '../src/background/models/provider-registry.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const websiteDir = path.join(rootDir, 'website');
const previewDir = path.join(websiteDir, 'preview');
const srcLogosDir = path.join(rootDir, 'assets', 'logos');
const srcIconsDir = path.join(rootDir, 'assets', 'icons');
const destLogosDir = path.join(websiteDir, 'assets', 'logos');
const outDataFile = path.join(websiteDir, 'extension-sync-data.js');

const manifest = JSON.parse(readFileSync(path.join(rootDir, 'manifest.json'), 'utf8'));
const popupHtml = readFileSync(path.join(rootDir, 'src', 'popup', 'popup.html'), 'utf8');
const popupJs = readFileSync(path.join(rootDir, 'src', 'popup', 'popup.js'), 'utf8');

function extractDefaultModes(source) {
  const match = source.match(/const DEFAULT_MODES = (\[[\s\S]*?\]);/);
  if (!match) {
    throw new Error('Could not locate DEFAULT_MODES in src/popup/popup.js');
  }
  return vm.runInNewContext(match[1]);
}

function extractBuiltinProviderInfo(html, id, toggleId, fallback) {
  const marker = `id="${toggleId}"`;
  const idx = html.indexOf(marker);
  if (idx === -1) return fallback;

  const start = html.lastIndexOf('<div class="provider-item">', idx);
  const block = html.slice(start, idx + 120);

  const imgMatch = block.match(/<img\s+src="([^"]+)"/);
  const nameMatch = block.match(/<span class="provider-name">([^<]+)<\/span>/);
  const descMatch = block.match(/<span class="provider-desc">([^<]+)<\/span>/);
  const urlMatch = block.match(/class="provider-dashboard-link"\s+data-url="([^"]+)"(?:\s+title="([^"]+)")?/);

  return {
    id,
    label: nameMatch ? nameMatch[1].trim() : fallback.label,
    description: descMatch ? descMatch[1].trim() : fallback.description,
    beta: block.includes('provider-beta-badge'),
    defaultEnabled: DEFAULT_PROVIDERS[id] === true,
    logoPath: imgMatch ? imgMatch[1].replace(/^\.\.\/\.\.\//, './') : fallback.logoPath,
    logoClass: id === 'google' ? 'google' : id,
    docsUrl: urlMatch ? urlMatch[1] : null,
    docsTitle: urlMatch?.[2] || (id === 'groq' ? 'View dashboard' : 'View API keys'),
    keyPlaceholder: fallback.keyPlaceholder,
    inputType: fallback.inputType || 'password',
    isManaged: false,
    isLocal: id === 'ollama'
  };
}

function collectPopupModuleOrder(entryRelPath) {
  const seen = new Set();
  const order = [];

  function visit(rel) {
    if (seen.has(rel)) return;
    seen.add(rel);
    const fullPath = path.join(rootDir, rel);
    const code = readFileSync(fullPath, 'utf8');
    const matches = [...code.matchAll(/import\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g)];
    for (const m of matches) {
      const spec = m[1];
      if (!spec.startsWith('.')) continue;
      const resolved = path.relative(rootDir, path.resolve(path.dirname(fullPath), spec)).replace(/\\/g, '/');
      visit(resolved);
    }
    order.push(rel);
  }

  visit(entryRelPath);
  return order;
}

/**
 * Transform one ES module from src/ into a classic scoped factory so the
 * synced preview runs on both HTTP(S) and local file:// URLs (where Chrome
 * blocks <script type="module"> with CORS null-origin errors).
 */
function transformModuleForClassicBundle(relPath, source) {
  const fullDir = path.dirname(path.join(rootDir, relPath));
  const exportedNames = [];

  let code = source.replace(
    /^\s*import\s*\{([\s\S]*?)\}\s*from\s*['"]([^'"]+)['"];?\s*$/gm,
    (_full, specifiers, relSpec) => {
      const targetRel = path.relative(rootDir, path.resolve(fullDir, relSpec)).replace(/\\/g, '/');
      const destructured = specifiers
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => s.replace(/\s+as\s+/, ': '))
        .join(', ');
      return `const { ${destructured} } = __require(${JSON.stringify(targetRel)});`;
    }
  );

  code = code.replace(/^\s*export\s+async\s+function\s+([A-Za-z0-9_$]+)/gm, (_m, name) => {
    exportedNames.push(name);
    return `async function ${name}`;
  });

  code = code.replace(/^\s*export\s+function\s+([A-Za-z0-9_$]+)/gm, (_m, name) => {
    exportedNames.push(name);
    return `function ${name}`;
  });

  code = code.replace(/^\s*export\s+(const|let|var)\s+([A-Za-z0-9_$]+)/gm, (_m, kind, name) => {
    exportedNames.push(name);
    return `${kind} ${name}`;
  });

  code = code.replace(/^\s*export\s*\{([\s\S]*?)\};?\s*$/gm, (_m, specifiers) => {
    const pairs = specifiers
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => {
        const parts = s.split(/\s+as\s+/);
        return parts.length === 2 ? `${parts[1].trim()}: ${parts[0].trim()}` : parts[0].trim();
      });
    return `Object.assign(exports, { ${pairs.join(', ')} });`;
  });

  if (exportedNames.length > 0) {
    code += `\nObject.assign(exports, { ${exportedNames.join(', ')} });`;
  }

  return code;
}

const BUILTIN_FALLBACKS = [
  {
    id: 'groq',
    toggleId: 'providerGroq',
    label: 'Groq',
    description: 'Fast inference',
    logoPath: './assets/logos/groq/Groq Logo_Orange 25.svg',
    keyPlaceholder: 'Groq Key (gsk_...)'
  },
  {
    id: 'google',
    toggleId: 'providerGoogle',
    label: 'Gemini',
    description: 'Multimodal AI',
    logoPath: './assets/logos/gemini/gemini-color.svg',
    keyPlaceholder: 'Gemini Key (AIza...)'
  },
  {
    id: 'openai',
    toggleId: 'providerOpenAI',
    label: 'OpenAI',
    description: 'GPT models',
    logoPath: './assets/logos/openai/openai-svgrepo-com.svg',
    keyPlaceholder: 'OpenAI Key (sk-...)'
  },
  {
    id: 'openrouter',
    toggleId: 'providerOpenRouter',
    label: 'OpenRouter',
    description: 'Multiple models',
    logoPath: './assets/logos/openrouter/openrouter-color.svg',
    keyPlaceholder: 'OpenRouter Key (sk-or-...)'
  },
  {
    id: 'ollama',
    toggleId: 'providerOllama',
    label: 'Ollama (Local)',
    description: 'Privacy-first',
    logoPath: './assets/logos/ollama/ollama.svg',
    keyPlaceholder: 'Ollama URL (http://localhost:11434)',
    inputType: 'text'
  }
];

const builtinProviders = BUILTIN_FALLBACKS.map((fb) =>
  extractBuiltinProviderInfo(popupHtml, fb.id, fb.toggleId, fb)
);

const registryProviders = Object.values(OPENAI_COMPATIBLE_PROVIDERS).map((config) => ({
  id: config.id,
  label: config.label,
  description: config.description,
  beta: config.beta === true,
  defaultEnabled: DEFAULT_PROVIDERS[config.id] === true,
  logoPath: config.logoPath ? config.logoPath.replace(/^\.\.\/\.\.\//, './') : null,
  logoClass: config.id,
  badge: config.badge || null,
  docsUrl: config.dashboardUrl || null,
  docsTitle: config.id === 'snipask' ? 'Get Snip & Ask Key' : 'View API keys',
  keyPlaceholder: config.keyPlaceholder,
  inputType: 'password',
  isManaged: config.id === 'snipask',
  isLocal: false
}));

const managedProvider = registryProviders.filter((p) => p.id === 'snipask');
const otherRegistryProviders = registryProviders.filter((p) => p.id !== 'snipask');
const providers = [...managedProvider, ...builtinProviders, ...otherRegistryProviders];
const defaultModes = extractDefaultModes(popupJs);

// 1. Sync provider logos into website/assets/logos/
mkdirSync(websiteDir, { recursive: true });
if (existsSync(destLogosDir)) {
  rmSync(destLogosDir, { recursive: true, force: true });
}
mkdirSync(path.dirname(destLogosDir), { recursive: true });
cpSync(srcLogosDir, destLogosDir, { recursive: true });

for (const provider of providers) {
  if (!provider.logoPath) continue;
  const resolved = path.resolve(websiteDir, provider.logoPath);
  if (!existsSync(resolved)) {
    throw new Error(`Missing synced logo for ${provider.id}: ${resolved}`);
  }
}

// 2. Write website/extension-sync-data.js (for Providers strip & metadata)
const payload = {
  version: manifest.version,
  providers,
  providerLabels: PROVIDER_LABELS,
  defaultProviders: DEFAULT_PROVIDERS,
  guestModeProviders: GUEST_MODE_PROVIDERS,
  allModels: ALL_MODELS,
  chatWindowModels: CHAT_WINDOW_MODELS,
  defaultModes
};

const banner = '// Auto-generated by scripts/sync-site.mjs — do not edit manually.\n';
writeFileSync(outDataFile, `${banner}window.SNIP_ASK_EXTENSION_DATA = ${JSON.stringify(payload, null, 2)};\n`, 'utf8');

// 3. Sync real extension popup + classic bundle into website/preview/
if (existsSync(previewDir)) {
  rmSync(previewDir, { recursive: true, force: true });
}
mkdirSync(previewDir, { recursive: true });

const popupDeps = collectPopupModuleOrder('src/popup/popup.js');
const bundleChunks = [
  '// Auto-generated by scripts/sync-site.mjs — classic bundle for HTTP(S) & file:// compatibility.\n',
  '(function () {\n',
  '  const __factories = {};\n',
  '  const __cache = {};\n',
  '  function __require(id) {\n',
  '    if (__cache[id]) return __cache[id].exports;\n',
  '    const mod = { exports: {} };\n',
  '    __cache[id] = mod;\n',
  '    __factories[id](mod.exports);\n',
  '    return mod.exports;\n',
  '  }\n'
];

for (const relPath of popupDeps) {
  const srcPath = path.join(rootDir, relPath);
  let rawSource = readFileSync(srcPath, 'utf8');

  if (relPath === 'src/popup/popup.js') {
    rawSource = rawSource.replace(
      'setupDynamicResize();',
      'setupDynamicResize();\n  if (new URLSearchParams(window.location.search).get("view") === "settings") { openSettingsPanel("providers"); }'
    );
    rawSource += `\nwindow.addEventListener('sa-preview-storage-updated', () => { void loadSettings(); });\n`;
  }

  const transformed = transformModuleForClassicBundle(relPath, rawSource);
  bundleChunks.push(`  __factories[${JSON.stringify(relPath)}] = function (exports) {\n${transformed}\n  };\n`);
}

bundleChunks.push('  __require("src/popup/popup.js");\n})();\n');
writeFileSync(path.join(previewDir, 'popup-bundle.js'), bundleChunks.join('\n'), 'utf8');

// Copy popup.css untouched
mkdirSync(path.join(previewDir, 'src', 'popup'), { recursive: true });
cpSync(
  path.join(rootDir, 'src', 'popup', 'popup.css'),
  path.join(previewDir, 'src', 'popup', 'popup.css')
);

// Copy popup.html with chrome-mock.js + preview-overrides.css + classic popup-bundle.js
const previewHtml = popupHtml
  .replace(
    '<link rel="stylesheet" href="popup.css">',
    `<link rel="stylesheet" href="popup.css">\n  <link rel="stylesheet" href="../../preview-overrides.css">\n  <script>window.__SA_MANIFEST_VERSION__ = ${JSON.stringify(manifest.version)};</script>\n  <script src="../../chrome-mock.js"></script>`
  )
  .replace(
    '<script type="module" src="popup.js"></script>',
    '<script src="../../popup-bundle.js" defer></script>'
  );
writeFileSync(path.join(previewDir, 'src', 'popup', 'popup.html'), previewHtml, 'utf8');

// Copy preview harness files & only the assets referenced by popup.html / provider-registry.js
cpSync(path.join(__dirname, 'preview-chrome-mock.js'), path.join(previewDir, 'chrome-mock.js'));
cpSync(path.join(__dirname, 'preview-overrides.css'), path.join(previewDir, 'preview-overrides.css'));
cpSync(srcIconsDir, path.join(previewDir, 'assets', 'icons'), { recursive: true });
cpSync(srcLogosDir, path.join(previewDir, 'assets', 'logos'), { recursive: true });

console.log(
  `Synced extension data v${payload.version}: ${providers.length} providers, ${popupDeps.length} popup modules bundled -> website/preview/popup-bundle.js`
);

// 4. Bundle real extension content overlay UI into website/preview/overlay-bundle.js
const OVERLAY_CONTENT_FILES = [
  'src/content/utils.js',
  'src/content/design-system.js',
  'src/content/ui-helpers.js',
  'src/content/chat/message-utils.js',
  'src/content/chat/render-utils.js',
  'src/content/chat/stream-renderer.js',
  'src/content/chat/image-modal.js',
  'src/content/chat/regeneration.js',
  'src/content/chat/compare.js',
  'src/content/chat/session-state.js',
  'src/content/window-manager.js',
  'src/content/snip-selection.js',
  'src/content/chat/floating-chat-ui.js'
];

const markedSource = readFileSync(path.join(rootDir, 'lib', 'marked.min.js'), 'utf8');
const purifySource = readFileSync(path.join(rootDir, 'lib', 'purify.min.js'), 'utf8');
const overlayChunks = [
  '// Auto-generated by scripts/sync-site.mjs — do not edit manually.\n',
  '(function initSnipAskOverlayBundle() {\n',
  '  const marked = (function () {\n',
  '    const module = { exports: {} };\n',
  '    const exports = module.exports;\n',
  markedSource,
  '\n    return module.exports?.marked || module.exports;\n',
  '  })();\n\n',
  '  const DOMPurify = (function () {\n',
  '    const module = { exports: {} };\n',
  '    const exports = module.exports;\n',
  purifySource,
  '\n    return module.exports;\n',
  '  })();\n\n',
  '  let __bridge = {\n',
  '    getURL(p) { return "./" + String(p || "").replace(/^\\//, ""); },\n',
  '    sendMessage() { return Promise.resolve({}); },\n',
  '    connect() { throw new Error("Demo stream bridge not attached"); }\n',
  '  };\n',
  '  const __onMessageListeners = new Set();\n',
  '  const chrome = {\n',
  '    runtime: {\n',
  '      get lastError() { return null; },\n',
  '      getURL(p) { return typeof __bridge.getURL === "function" ? __bridge.getURL(p) : "./" + String(p || "").replace(/^\\//, ""); },\n',
  '      sendMessage(msg, cb) {\n',
  '        let res;\n',
  '        try {\n',
  '          res = __bridge.sendMessage(msg);\n',
  '        } catch (err) {\n',
  '          res = Promise.reject(err);\n',
  '        }\n',
  '        if (typeof cb === "function") {\n',
  '          Promise.resolve(res).then((val) => cb(val), () => cb(null));\n',
  '          return;\n',
  '        }\n',
  '        return Promise.resolve(res);\n',
  '      },\n',
  '      connect(info) { return __bridge.connect(info); },\n',
  '      onMessage: {\n',
  '        addListener(fn) { if (typeof fn === "function") __onMessageListeners.add(fn); },\n',
  '        removeListener(fn) { __onMessageListeners.delete(fn); }\n',
  '      }\n',
  '    }\n',
  '  };\n'
];

for (const relPath of OVERLAY_CONTENT_FILES) {
  const src = readFileSync(path.join(rootDir, relPath), 'utf8');
  overlayChunks.push(`\n  // --- ${relPath} ---\n`);
  overlayChunks.push(src);
  overlayChunks.push('\n');
}

overlayChunks.push(`
  window.SnipAskOverlayDemo = {
    SnipSelection,
    FloatingChatUI,
    WindowManager,
    showStatusToast,
    copyTextToClipboard,
    showErrorToast,
    setBridge(nextBridge) {
      __bridge = { ...__bridge, ...(nextBridge || {}) };
    },
    dispatchRuntimeMessage(msg) {
      for (const fn of __onMessageListeners) {
        try { fn(msg, { id: 'demo' }, () => {}); } catch {}
      }
    }
  };
})();
`);

writeFileSync(path.join(previewDir, 'overlay-bundle.js'), overlayChunks.join(''), 'utf8');
cpSync(path.join(__dirname, 'overlay-demo-adapter.js'), path.join(previewDir, 'overlay-demo-adapter.js'));

console.log(
  `Synced overlay UI: ${OVERLAY_CONTENT_FILES.length} content modules + marked + DOMPurify -> website/preview/overlay-bundle.js`
);
