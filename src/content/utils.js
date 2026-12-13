// src/content/utils.js

// --- UI Helpers ---

function escapeHtml(unsafe) {
  return unsafe
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

// Sanitize language identifier to prevent XSS via malformed code fence labels
// Only allows alphanumeric, underscore, and hyphen (covers all valid language identifiers)
function sanitizeLanguage(lang) {
  return (lang || 'text').replace(/[^a-zA-Z0-9_-]/g, '');
}

// DOMPurify configuration for safe HTML rendering
// Allows styling and safe elements needed for markdown rendering
const DOMPURIFY_CONFIG = {
  ALLOWED_TAGS: [
    'div', 'span', 'p', 'br', 'hr',
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'strong', 'b', 'em', 'i', 'del', 's', 'u',
    'ul', 'ol', 'li',
    'table', 'thead', 'tbody', 'tr', 'th', 'td',
    'pre', 'code', 'blockquote',
    'a', 'button', 'svg', 'rect', 'path', 'line', 'polyline', 'circle'
  ],
  ALLOWED_ATTR: [
    'style', 'class', 'id', 'href', 'target', 'rel', 'title', 'align', 'start', 'type',
    'width', 'height', 'viewBox', 'fill', 'stroke', 'stroke-width',
    'stroke-linecap', 'stroke-linejoin', 'd', 'x', 'y', 'rx', 'ry',
    'x1', 'y1', 'x2', 'y2', 'points', 'cx', 'cy', 'r'
  ],
  ALLOW_DATA_ATTR: false,
  ADD_ATTR: ['target'], // Allow target="_blank" on links
  FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'form', 'input'],
  FORBID_ATTR: ['onerror', 'onclick', 'onload', 'onmouseover', 'onfocus', 'onblur']
};

/**
 * Sanitize HTML using DOMPurify if available, otherwise return as-is
 * This provides defense-in-depth against XSS attacks
 * @param {string} html - HTML string to sanitize
 * @returns {string} Sanitized HTML
 */
function sanitizeHtml(html) {
  if (typeof DOMPurify !== 'undefined' && DOMPurify.sanitize) {
    return DOMPurify.sanitize(html, DOMPURIFY_CONFIG);
  }
  return html;
}

const CODE_COPY_ICON_SVG = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>';
const CODE_COPIED_ICON_SVG = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="#4ade80" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"></polyline></svg>';

const HASH_COMMENT_LANGS = new Set([
  'py', 'python', 'sh', 'bash', 'zsh', 'shell', 'yaml', 'yml',
  'toml', 'rb', 'ruby', 'r', 'pl', 'perl', 'dockerfile', 'makefile', 'conf', 'ini'
]);

const CODE_KEYWORDS_PATTERN = [
  'const', 'let', 'var', 'function', 'return', 'if', 'else', 'elif', 'for', 'while',
  'do', 'switch', 'case', 'break', 'continue', 'default', 'try', 'catch', 'finally',
  'throw', 'new', 'class', 'extends', 'super', 'import', 'export', 'from', 'as',
  'async', 'await', 'yield', 'typeof', 'instanceof', 'in', 'of', 'delete', 'void',
  'this', 'true', 'false', 'null', 'undefined', 'def', 'pass', 'lambda', 'with',
  'None', 'True', 'False', 'and', 'or', 'not', 'is', 'fn', 'pub', 'mut', 'impl',
  'struct', 'enum', 'trait', 'match', 'use', 'mod', 'crate', 'go', 'func', 'defer',
  'chan', 'select', 'package', 'type', 'interface', 'map', 'range', 'int', 'float',
  'str', 'bool', 'public', 'private', 'protected', 'static', 'final', 'abstract',
  'override', 'SELECT', 'FROM', 'WHERE', 'INSERT', 'INTO', 'VALUES', 'UPDATE',
  'SET', 'DELETE', 'CREATE', 'TABLE', 'JOIN', 'ON', 'GROUP', 'BY', 'ORDER', 'LIMIT'
].join('|');

/**
 * Lightweight zero-dependency regex syntax highlighter.
 * Single-pass tokenizer that escapes every slice to guarantee XSS safety.
 */
function highlightCode(code, lang) {
  if (!code) return '';
  const lowerLang = (lang || '').toLowerCase();
  const hashComment = HASH_COMMENT_LANGS.has(lowerLang)
    ? '|#[^\\n]*'
    : '|(?:^|\\s)#(?![0-9a-fA-F]{3,8}\\b)[^\\n]*';

  const tokenRegex = new RegExp(
    `(\\/\\/[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/${hashComment})` + // 1: comments
    `|("(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'|\`(?:\\\\.|[^\`\\\\])*\`)` + // 2: strings
    `|\\b(${CODE_KEYWORDS_PATTERN})\\b` + // 3: keywords
    `|\\b([A-Za-z_$][\\w$]*)(?=\\s*\\()` + // 4: function calls
    `|\\b(0x[0-9a-fA-F]+|0b[01]+|\\d+(?:\\.\\d+)?)\\b`, // 5: numbers
    'g'
  );

  let out = '';
  let lastIndex = 0;
  let match;
  while ((match = tokenRegex.exec(code)) !== null) {
    if (match.index > lastIndex) {
      out += escapeHtml(code.slice(lastIndex, match.index));
    }
    const [full, cmt, str, kw, fn, num] = match;
    if (cmt) {
      // Preserve leading whitespace if matched by (^|\s)#...
      const hashIdx = cmt.indexOf('#');
      if (hashIdx > 0 && cmt[0] !== '/') {
        out += escapeHtml(cmt.slice(0, hashIdx));
        out += `<span class="sa-tok-cmt">${escapeHtml(cmt.slice(hashIdx))}</span>`;
      } else {
        out += `<span class="sa-tok-cmt">${escapeHtml(cmt)}</span>`;
      }
    } else if (str) {
      out += `<span class="sa-tok-str">${escapeHtml(str)}</span>`;
    } else if (kw) {
      out += `<span class="sa-tok-kw">${escapeHtml(kw)}</span>`;
    } else if (fn) {
      out += `<span class="sa-tok-fn">${escapeHtml(fn)}</span>`;
    } else if (num) {
      out += `<span class="sa-tok-num">${escapeHtml(num)}</span>`;
    } else {
      out += escapeHtml(full);
    }
    lastIndex = tokenRegex.lastIndex;
  }

  if (lastIndex < code.length) {
    out += escapeHtml(code.slice(lastIndex));
  }
  return out;
}

function buildCodeBlockHtml(codeText, lang) {
  const language = sanitizeLanguage(lang);
  const cleanCode = (codeText || '').replace(/\r?\n$/, '');
  const highlighted = highlightCode(cleanCode, language);
  return `<div class="code-block-wrapper"><div class="code-header"><span class="lang-label">${language}</span><button type="button" class="copy-btn">${CODE_COPY_ICON_SVG} Copy</button></div><pre><code class="language-${language}">${highlighted}</code></pre></div>`;
}

function renderLatexMath(mathContent, isBlock) {
  if (typeof katex !== 'undefined') {
    try {
      return katex.renderToString(mathContent, {
        displayMode: isBlock,
        throwOnError: false,
        strict: false,
        output: 'html'
      });
    } catch {
      // Fall through to styled fallback
    }
  }

  const escapedMath = escapeHtml(mathContent);
  if (isBlock) {
    return `<div class="math-block"><span class="math-label">Math</span>${escapedMath}</div>`;
  }
  return `<code class="math-inline">${escapedMath}</code>`;
}

function getMarkedApi() {
  if (typeof marked === 'undefined') return null;
  if (typeof marked.parse === 'function' && marked.Renderer) return marked;
  if (marked.marked && typeof marked.marked.parse === 'function') return marked.marked;
  return null;
}

function parseMarkdownFallback(text) {
  let out = escapeHtml(text || '');
  out = out.replace(/`([^`\n]+)`/g, '<code>$1</code>');
  out = out.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/\*([^*\n]+)\*/g, '<em>$1</em>');
  out = out.replace(/\n\n+/g, '</p><p>').replace(/\n/g, '<br>');
  return `<p>${out}</p>`;
}

function parseMarkdown(text) {
  if (!text) return '';

  const tokenHex = crypto.randomUUID().replace(/-/g, '').slice(0, 12);
  const codeSpans = [];
  const mathItems = [];

  const maskCode = (raw) => {
    const idx = codeSpans.length;
    codeSpans.push(raw);
    return `SACODE${tokenHex}X${idx}X`;
  };

  // Mask fenced and inline code temporarily so math extraction skips code blocks
  let working = String(text).replace(/(^|\n)(```|~~~)[^\n]*\n[\s\S]*?(?:\n\2[ \t]*(?=\n|$)|$)/g, (m, lead) => {
    return lead + maskCode(m.slice(lead.length));
  });
  working = working.replace(/(`+)([^`]|[\s\S]*?[^`])\1/g, (m) => maskCode(m));

  const addMath = (mathContent, isBlock) => {
    const idx = mathItems.length;
    mathItems.push({ html: renderLatexMath(mathContent, isBlock), isBlock });
    return `${isBlock ? 'SAMATHBLK' : 'SAMATHINL'}${tokenHex}X${idx}X`;
  };

  // Extract LaTeX math (block first, then inline)
  working = working.replace(/\\\[([\s\S]*?)\\\]/g, (_m, math) => addMath(math.trim(), true));
  working = working.replace(/\$\$([\s\S]*?)\$\$/g, (_m, math) => addMath(math.trim(), true));
  working = working.replace(/\\\(([\s\S]*?)\\\)/g, (_m, math) => addMath(math.trim(), false));
  working = working.replace(/(?<!\d)\$([^$\n]+?)\$(?!\d)/g, (m, math) => {
    if (/^[\d,.\s]+$/.test(math.trim())) return m;
    return addMath(math.trim(), false);
  });

  // Restore raw code fences/spans so marked parses them natively
  const codeRestoreRegex = new RegExp(`SACODE${tokenHex}X(\\d+)X`, 'g');
  working = working.replace(codeRestoreRegex, (_m, idx) => codeSpans[Number(idx)] ?? '');

  let renderedHtml = '';
  const markedApi = getMarkedApi();
  if (markedApi) {
    const renderer = new markedApi.Renderer();
    renderer.code = ({ text: codeText, lang }) => buildCodeBlockHtml(codeText, lang);
    renderer.table = function (token) {
      return `<div class="table-container">${markedApi.Renderer.prototype.table.call(this, token)}</div>`;
    };
    renderer.link = function (token) {
      const href = typeof token?.href === 'string' ? token.href.trim() : '';
      if (!/^(https?:\/\/|mailto:)/i.test(href)) {
        return token?.tokens ? this.parser.parseInline(token.tokens) : escapeHtml(token?.text || href);
      }
      const linkHtml = markedApi.Renderer.prototype.link.call(this, token);
      return linkHtml.replace(/^<a /, '<a target="_blank" rel="noopener noreferrer" ');
    };
    renderedHtml = markedApi.parse(working, { gfm: true, breaks: true, renderer });
  } else {
    renderedHtml = parseMarkdownFallback(working);
  }

  // Unwrap <p> around standalone block math tokens before restoring HTML
  const blockMathWrapRegex = new RegExp(`<p>\\s*(SAMATHBLK${tokenHex}X\\d+X)\\s*</p>`, 'g');
  renderedHtml = renderedHtml.replace(blockMathWrapRegex, '$1');

  const mathRestoreRegex = new RegExp(`SAMATH(?:BLK|INL)${tokenHex}X(\\d+)X`, 'g');
  renderedHtml = renderedHtml.replace(mathRestoreRegex, (_m, idx) => mathItems[Number(idx)]?.html ?? '');

  const rawHtml = `<div class="sa-markdown">${renderedHtml}</div>`;
  return sanitizeHtml(rawHtml);
}

/**
 * Attach click event handlers to code block copy buttons within a container.
 * This should be called AFTER setting innerHTML = parseMarkdown(text)
 * @param {HTMLElement} container - The container element with parsed markdown
 */
function attachCodeBlockCopyHandlers(container) {
  if (!container) return;

  const copyButtons = container.querySelectorAll('.code-block-wrapper .copy-btn');
  copyButtons.forEach(btn => {
    if (btn.dataset.handlerAttached) return;
    btn.dataset.handlerAttached = 'true';

    btn.addEventListener('click', async (e) => {
      e.preventDefault();
      e.stopPropagation();

      const wrapper = btn.closest('.code-block-wrapper');
      if (!wrapper) return;

      const codeElement = wrapper.querySelector('code');
      if (!codeElement) return;

      const codeText = codeElement.textContent || '';

      try {
        await navigator.clipboard.writeText(codeText);

        const originalHTML = btn.innerHTML;
        btn.innerHTML = `${CODE_COPIED_ICON_SVG} Copied`;
        btn.style.color = '#4ade80';

        setTimeout(() => {
          btn.innerHTML = originalHTML;
          btn.style.color = '';
        }, 2000);
      } catch (err) {
        console.error('Failed to copy code:', err);
        btn.textContent = 'Failed';
        setTimeout(() => {
          btn.innerHTML = `${CODE_COPY_ICON_SVG} Copy`;
          btn.style.color = '';
        }, 2000);
      }
    });
  });
}

// --- Image Processing ---

// Max dimension to prevent huge token payloads and OTPM/ITPM rate limits
const MAX_IMAGE_DIMENSION = 850;

function cropImage(base64Full, rect, callback, onError = () => {}) {
  const img = new Image();
  const fail = (error) => {
    try {
      onError(error);
    } catch {
      // Keep image-processing failures from escaping into the host page.
    }
  };

  img.onerror = () => fail(new Error('Could not decode screenshot.'));
  img.onload = () => {
    // Handle High DPI (Retina) displays for crisp screenshots
    const pixelRatio = window.devicePixelRatio || 1;

    let cropWidth = rect.width * pixelRatio;
    let cropHeight = rect.height * pixelRatio;

    // Calculate final output dimensions (compress if too large)
    let outputWidth = cropWidth;
    let outputHeight = cropHeight;

    if (outputWidth > MAX_IMAGE_DIMENSION || outputHeight > MAX_IMAGE_DIMENSION) {
      const scale = Math.min(MAX_IMAGE_DIMENSION / outputWidth, MAX_IMAGE_DIMENSION / outputHeight);
      outputWidth = Math.round(outputWidth * scale);
      outputHeight = Math.round(outputHeight * scale);
    }

    const canvas = document.createElement("canvas");
    canvas.width = outputWidth;
    canvas.height = outputHeight;

    const ctx = canvas.getContext("2d");
    if (!ctx) {
      fail(new Error('Could not prepare screenshot crop.'));
      return;
    }

    ctx.drawImage(
      img,
      rect.left * pixelRatio, rect.top * pixelRatio, // Source X, Y
      cropWidth, cropHeight, // Source W, H
      0, 0, // Destination X, Y
      outputWidth, outputHeight // Destination W, H (scaled)
    );

    canvas.toBlob((blob) => {
      if (!blob) {
        fail(new Error('Could not encode screenshot crop.'));
        return;
      }

      const reader = new FileReader();
      reader.onerror = () => fail(new Error('Could not read screenshot crop.'));
      reader.onload = () => {
        const dataUrl = typeof reader.result === 'string' ? reader.result : '';
        callback(dataUrl.replace(/^data:image\/(png|jpeg);base64,/, ""));
      };
      reader.readAsDataURL(blob);
    }, "image/jpeg", 0.85);
  };
  img.src = base64Full;
}

