import { GUEST_WORKER_URL } from '../../background/guest-config.js';

export const SPONSOR_CACHE_KEY = 'sponsorCache';
export const SPONSOR_CACHE_TTL_MS = 12 * 60 * 60 * 1000;
export const SPONSOR_INACTIVE_CACHE_TTL_MS = 60 * 1000;
export const SPONSOR_FETCH_TIMEOUT_MS = 5000;
export const SPONSOR_PITCH_URL = 'https://tally.so/r/4a8bOk';

/**
 * Optional local data-driven sponsor config ({ name, tagline, url, icon?, cta?, label? }).
 * Leave null to render the remote /sponsor payload or the "Advertise here" footer fallback.
 */
export const DEFAULT_SPONSOR_CONFIG = null;

function validateHttpsUrl(rawUrl, maxLength = 300) {
  if (typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > maxLength || !trimmed.toLowerCase().startsWith('https://')) {
    return '';
  }
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname;
    if (parsed.protocol !== 'https:' || !host || host === '...' || host.startsWith('.')) {
      return '';
    }
    return trimmed;
  } catch {
    return '';
  }
}

/**
 * Validate a single sponsor config object.
 * Supports `{ name | title, tagline?, url, icon | iconUrl?, cta?, label?, active? }`.
 */
export function validateSponsorPayload(entry, { requireActive = true } = {}) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return { valid: false, reason: 'invalid-payload' };
  }

  if (requireActive ? entry.active === false || (entry.active !== true && typeof entry.name !== 'string') : entry.active === false) {
    return { valid: false, reason: 'inactive' };
  }

  const rawTitle = typeof entry.name === 'string' && entry.name.trim()
    ? entry.name
    : entry.title;
  const title = typeof rawTitle === 'string' ? rawTitle.trim().slice(0, 80) : '';
  if (!title || title.toLowerCase().startsWith('sponsor snip')) {
    return { valid: false, reason: 'missing-or-inquire-title' };
  }

  const rawUrl = typeof entry.url === 'string' ? entry.url.trim() : '';
  const lowerUrl = rawUrl.toLowerCase();
  if (!lowerUrl.startsWith('https://') && !lowerUrl.startsWith('mailto:')) {
    return { valid: false, reason: 'unsafe-url' };
  }

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { valid: false, reason: 'malformed-url' };
  }

  if (parsed.protocol === 'https:') {
    if (!parsed.hostname || parsed.hostname === '...' || parsed.hostname.startsWith('.')) {
      return { valid: false, reason: 'missing-host' };
    }
  } else if (parsed.protocol === 'mailto:') {
    if (!parsed.pathname || !parsed.pathname.includes('@')) {
      return { valid: false, reason: 'invalid-mailto' };
    }
  } else {
    return { valid: false, reason: 'unsafe-protocol' };
  }

  const label = typeof entry.label === 'string' && entry.label.trim()
    ? entry.label.trim().slice(0, 24)
    : 'Sponsored';
  const tagline = typeof entry.tagline === 'string'
    ? entry.tagline.trim().slice(0, 140)
    : '';
  const rawIcon = typeof entry.icon === 'string' && entry.icon.trim()
    ? entry.icon
    : entry.iconUrl;
  const iconUrl = validateHttpsUrl(rawIcon, 300);
  const cta = typeof entry.cta === 'string' ? entry.cta.trim().slice(0, 24) : '';

  return {
    valid: true,
    sponsor: {
      active: true,
      label,
      title,
      tagline,
      iconUrl,
      cta,
      url: rawUrl
    }
  };
}

/**
 * Extract at most ONE valid sponsor from a single object or `{ active: true, sponsors: [...] }`.
 */
export function extractSingleSponsor(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || payload.active === false) {
    return null;
  }

  if (Array.isArray(payload.sponsors)) {
    if (payload.active !== true) return null;
    for (const item of payload.sponsors) {
      const check = validateSponsorPayload(item, { requireActive: false });
      if (check.valid) return check.sponsor;
    }
    return null;
  }

  const single = validateSponsorPayload(payload, { requireActive: true });
  return single.valid ? single.sponsor : null;
}

/**
 * Populate the single #sponsorCard strictly with textContent (never innerHTML),
 * or hide it and reveal #sponsorPitchStrip when no active sponsor is configured.
 */
export function renderSponsorCard(elements, payload, fallbackConfig = DEFAULT_SPONSOR_CONFIG) {
  const { cardEl, labelEl, titleEl, taglineEl, iconEl, ctaEl, rightEl, pitchStripEl } = elements || {};
  if (!cardEl || !labelEl || !titleEl || !taglineEl) {
    return false;
  }

  const sponsor = extractSingleSponsor(payload) || extractSingleSponsor(fallbackConfig);
  if (!sponsor) {
    cardEl.classList.add('hidden');
    cardEl.removeAttribute('href');
    labelEl.textContent = '';
    titleEl.textContent = '';
    taglineEl.textContent = '';
    if (iconEl) {
      iconEl.classList.add('hidden');
      iconEl.removeAttribute('src');
    }
    if (ctaEl) {
      ctaEl.textContent = '';
      ctaEl.classList.add('hidden');
    }
    if (rightEl) {
      rightEl.classList.remove('has-cta');
    }
    if (pitchStripEl) {
      pitchStripEl.setAttribute('href', SPONSOR_PITCH_URL);
      pitchStripEl.classList.remove('hidden');
    }
    return false;
  }

  labelEl.textContent = sponsor.label;
  titleEl.textContent = sponsor.title;
  taglineEl.textContent = sponsor.tagline;
  taglineEl.classList.toggle('hidden', !sponsor.tagline);

  if (iconEl) {
    if (sponsor.iconUrl) {
      iconEl.referrerPolicy = 'no-referrer';
      iconEl.loading = 'lazy';
      iconEl.onerror = () => {
        iconEl.classList.add('hidden');
        iconEl.removeAttribute('src');
      };
      iconEl.setAttribute('src', sponsor.iconUrl);
      iconEl.classList.remove('hidden');
    } else {
      iconEl.classList.add('hidden');
      iconEl.removeAttribute('src');
    }
  }

  if (ctaEl) {
    ctaEl.textContent = sponsor.cta;
    ctaEl.classList.toggle('hidden', !sponsor.cta);
  }
  if (rightEl) {
    rightEl.classList.toggle('has-cta', Boolean(sponsor.cta));
  }
  if (pitchStripEl) {
    pitchStripEl.classList.add('hidden');
  }

  cardEl.setAttribute('href', sponsor.url);
  cardEl.classList.remove('hidden');
  return true;
}

/**
 * Load the single optional Sponsor slot using a 12-hour chrome.storage.local cache.
 * Visible to both Guest Mode and BYOK users; shows "Advertise here" footer link when unset.
 */
export async function loadSponsorSlot({
  documentRef = typeof document !== 'undefined' ? document : null,
  storage = typeof chrome !== 'undefined' ? chrome.storage?.local : null,
  fetchFn = typeof fetch !== 'undefined' ? fetch : null,
  endpoint = `${GUEST_WORKER_URL.replace(/\/$/, '')}/sponsor`,
  fallbackConfig = DEFAULT_SPONSOR_CONFIG,
  now = () => Date.now()
} = {}) {
  if (!documentRef) return false;

  const elements = {
    cardEl: documentRef.getElementById('sponsorCard'),
    labelEl: documentRef.getElementById('sponsorLabel'),
    titleEl: documentRef.getElementById('sponsorTitle'),
    taglineEl: documentRef.getElementById('sponsorTagline'),
    iconEl: documentRef.getElementById('sponsorIcon'),
    ctaEl: documentRef.getElementById('sponsorCta'),
    rightEl: documentRef.getElementById('sponsorRight'),
    pitchStripEl: documentRef.getElementById('sponsorPitchStrip')
  };

  if (!elements.cardEl || !elements.labelEl || !elements.titleEl || !elements.taglineEl) {
    return false;
  }

  try {
    if (storage?.get) {
      const stored = await storage.get([SPONSOR_CACHE_KEY]);
      const cached = stored?.[SPONSOR_CACHE_KEY];
      const hasCachedSponsor = Boolean(extractSingleSponsor(cached?.data));
      const cacheTtlMs = hasCachedSponsor
        ? SPONSOR_CACHE_TTL_MS
        : SPONSOR_INACTIVE_CACHE_TTL_MS;
      if (
        cached &&
        typeof cached.fetchedAt === 'number' &&
        (now() - cached.fetchedAt) < cacheTtlMs
      ) {
        return renderSponsorCard(elements, cached.data, fallbackConfig);
      }
    }

    if (!fetchFn) {
      return renderSponsorCard(elements, null, fallbackConfig);
    }

    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timeoutId = controller
      ? setTimeout(() => controller.abort(), SPONSOR_FETCH_TIMEOUT_MS)
      : null;

    let response;
    try {
      response = await fetchFn(endpoint, {
        method: 'GET',
        credentials: 'omit',
        cache: 'no-store',
        signal: controller?.signal
      });
    } finally {
      if (timeoutId !== null) clearTimeout(timeoutId);
    }

    if (!response || !response.ok) {
      return renderSponsorCard(elements, null, fallbackConfig);
    }

    const data = await response.json();
    if (storage?.set && data && typeof data === 'object' && !Array.isArray(data)) {
      await storage.set({
        [SPONSOR_CACHE_KEY]: {
          data,
          fetchedAt: now()
        }
      });
    }

    return renderSponsorCard(elements, data, fallbackConfig);
  } catch {
    return renderSponsorCard(elements, null, fallbackConfig);
  }
}
