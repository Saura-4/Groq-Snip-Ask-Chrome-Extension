import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  SPONSOR_CACHE_KEY,
  SPONSOR_CACHE_TTL_MS,
  SPONSOR_PITCH_URL,
  validateSponsorPayload,
  extractSingleSponsor,
  renderSponsorCard,
  loadSponsorSlot
} from '../src/popup/modules/popup-sponsor.js';
import worker from '../cloudflare-worker/worker.js';

function createMockElement() {
  const classes = new Set(['hidden']);
  const attrs = new Map();
  let _textContent = '';

  return {
    classList: {
      add(name) { classes.add(name); },
      remove(name) { classes.delete(name); },
      toggle(name, force) {
        if (force === undefined) {
          if (classes.has(name)) classes.delete(name);
          else classes.add(name);
          return;
        }
        if (force) classes.add(name);
        else classes.delete(name);
      },
      contains(name) { return classes.has(name); }
    },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.get(k) ?? null; },
    removeAttribute(k) { attrs.delete(k); },
    get textContent() { return _textContent; },
    set textContent(v) { _textContent = String(v); },
    get innerHTML() { return ''; },
    set innerHTML(v) {
      throw new Error(`innerHTML must not be used for sponsor slot (attempted: ${v})`);
    }
  };
}

function createMockDocument() {
  const nodes = {
    sponsorCard: createMockElement(),
    sponsorLabel: createMockElement(),
    sponsorTitle: createMockElement(),
    sponsorTagline: createMockElement(),
    sponsorIcon: createMockElement(),
    sponsorCta: createMockElement(),
    sponsorRight: createMockElement(),
    sponsorPitchStrip: createMockElement()
  };
  return {
    nodes,
    getElementById(id) {
      return nodes[id] || null;
    }
  };
}

test('validateSponsorPayload rejects unsafe protocols, inquire placeholders, and missing titles', () => {
  const invalidPayloads = [
    null,
    undefined,
    [],
    { active: false, title: 'Acme', url: 'https://example.com' },
    { active: 'true', title: 'Acme', url: 'https://example.com' },
    { active: true, title: '   ', url: 'https://example.com' },
    { active: true, title: 'Sponsor Snip & Ask', url: 'mailto:ads@example.com' },
    { active: true, title: 'Acme', url: 'https://...' },
    { active: true, title: 'Acme', url: 'javascript:alert(1)' },
    { active: true, title: 'Acme', url: 'JAVASCRIPT:alert(1)' },
    { active: true, title: 'Acme', url: 'http://example.com' },
    { active: true, title: 'Acme', url: 'data:text/html,<script>alert(1)</script>' },
    { active: true, title: 'Acme', url: 'https://' },
    { active: true, title: 'Acme', url: 'mailto:not-an-email' },
    { active: true, title: 'Acme', url: '/relative/path' }
  ];

  for (const payload of invalidPayloads) {
    const result = validateSponsorPayload(payload);
    assert.equal(result.valid, false, `Expected payload to be rejected: ${JSON.stringify(payload)}`);
  }
});

test('validateSponsorPayload accepts both { title, iconUrl } and { name, icon } config objects', () => {
  const localConfig = validateSponsorPayload({
    name: '  Raycast  ',
    tagline: 'Fast, extensible launcher for developers and teams',
    icon: 'https://www.raycast.com/favicon-production.png',
    cta: '  Try free  ',
    url: 'https://www.raycast.com/?ref=snipask'
  });
  assert.equal(localConfig.valid, true);
  assert.deepEqual(localConfig.sponsor, {
    active: true,
    label: 'Sponsored',
    title: 'Raycast',
    tagline: 'Fast, extensible launcher for developers and teams',
    iconUrl: 'https://www.raycast.com/favicon-production.png',
    cta: 'Try free',
    url: 'https://www.raycast.com/?ref=snipask'
  });

  for (const unsafeIcon of ['http://example.com/logo.png', 'javascript:alert(1)', 'data:image/png;base64,AAA']) {
    const res = validateSponsorPayload({
      active: true,
      title: 'Safe Sponsor',
      iconUrl: unsafeIcon,
      url: 'https://example.com'
    });
    assert.equal(res.valid, true);
    assert.equal(res.sponsor.iconUrl, '', `Expected unsafe iconUrl to be stripped: ${unsafeIcon}`);
  }
});

test('extractSingleSponsor returns at most ONE valid sponsor and strips multi-card extras', () => {
  assert.equal(extractSingleSponsor(null), null);
  assert.equal(extractSingleSponsor({ active: false, name: 'Raycast', url: 'https://raycast.com' }), null);
  assert.equal(extractSingleSponsor({ active: true, sponsors: [] }), null);

  const fromMulti = extractSingleSponsor({
    active: true,
    sponsors: [
      { active: false, title: 'Disabled', url: 'https://disabled.example.com' },
      { title: 'First Sponsor', tagline: 'Line 1 and Line 2 wrap test', url: 'https://first.example.com' },
      { title: 'Second Sponsor', url: 'https://second.example.com' }
    ]
  });
  assert.equal(fromMulti.title, 'First Sponsor');
});

test('renderSponsorCard shows single card when active and shows #sponsorPitchStrip when empty/null', () => {
  const doc = createMockDocument();
  const elements = {
    cardEl: doc.nodes.sponsorCard,
    labelEl: doc.nodes.sponsorLabel,
    titleEl: doc.nodes.sponsorTitle,
    taglineEl: doc.nodes.sponsorTagline,
    iconEl: doc.nodes.sponsorIcon,
    ctaEl: doc.nodes.sponsorCta,
    rightEl: doc.nodes.sponsorRight,
    pitchStripEl: doc.nodes.sponsorPitchStrip
  };

  // Null/empty config -> hides #sponsorCard, reveals #sponsorPitchStrip
  assert.equal(renderSponsorCard(elements, null, null), false);
  assert.equal(doc.nodes.sponsorCard.classList.contains('hidden'), true);
  assert.equal(doc.nodes.sponsorPitchStrip.classList.contains('hidden'), false);
  assert.equal(doc.nodes.sponsorPitchStrip.getAttribute('href'), SPONSOR_PITCH_URL);

  // Valid sponsor -> shows #sponsorCard, hides #sponsorPitchStrip
  const rendered = renderSponsorCard(elements, {
    active: true,
    title: '<img src=x onerror=alert(1)>',
    tagline: 'Wrap cleanly over two lines instead of truncating on one line',
    iconUrl: 'https://cdn.example.com/icon.png',
    cta: 'Open',
    url: 'https://example.com'
  });

  assert.equal(rendered, true);
  assert.equal(doc.nodes.sponsorCard.classList.contains('hidden'), false);
  assert.equal(doc.nodes.sponsorPitchStrip.classList.contains('hidden'), true);
  assert.equal(doc.nodes.sponsorCard.getAttribute('href'), 'https://example.com');
  assert.equal(doc.nodes.sponsorTitle.textContent, '<img src=x onerror=alert(1)>');
  assert.equal(doc.nodes.sponsorIcon.getAttribute('src'), 'https://cdn.example.com/icon.png');
  assert.equal(doc.nodes.sponsorIcon.referrerPolicy, 'no-referrer');
  assert.equal(doc.nodes.sponsorIcon.loading, 'lazy');
  doc.nodes.sponsorIcon.onerror();
  assert.equal(doc.nodes.sponsorIcon.classList.contains('hidden'), true);
  assert.equal(doc.nodes.sponsorCta.textContent, 'Open');
  assert.equal(doc.nodes.sponsorRight.classList.contains('has-cta'), true);
});

test('loadSponsorSlot serves fresh 12h cache without network and fetches with cache: no-store when expired', async () => {
  const nowMs = 1_700_000_000_000;
  const freshDoc = createMockDocument();
  let fetchCalled = false;

  const freshStorage = {
    async get() {
      return {
        [SPONSOR_CACHE_KEY]: {
          fetchedAt: nowMs - (SPONSOR_CACHE_TTL_MS - 1000),
          data: { active: true, title: 'Cached Sponsor', tagline: 'From cache', url: 'https://cached.example.com' }
        }
      };
    }
  };

  const shownFromCache = await loadSponsorSlot({
    documentRef: freshDoc,
    storage: freshStorage,
    fetchFn: async () => {
      fetchCalled = true;
      throw new Error('should not fetch');
    },
    now: () => nowMs
  });

  assert.equal(shownFromCache, true);
  assert.equal(fetchCalled, false);
  assert.equal(freshDoc.nodes.sponsorTitle.textContent, 'Cached Sponsor');

  const expiredDoc = createMockDocument();
  let capturedRequest = null;
  let storedCache = null;

  const expiredStorage = {
    async get() {
      return {
        [SPONSOR_CACHE_KEY]: {
          fetchedAt: nowMs - (SPONSOR_CACHE_TTL_MS + 1000),
          data: { active: false }
        }
      };
    },
    async set(obj) {
      storedCache = obj;
    }
  };

  const shownFromNetwork = await loadSponsorSlot({
    documentRef: expiredDoc,
    storage: expiredStorage,
    endpoint: 'https://worker.example.com/sponsor',
    fetchFn: async (url, init) => {
      capturedRequest = { url, init };
      return {
        ok: true,
        async json() {
          return {
            active: true,
            label: 'FEATURED',
            title: 'Fresh Sponsor',
            url: 'https://fresh.example.com'
          };
        }
      };
    },
    now: () => nowMs
  });

  assert.equal(shownFromNetwork, true);
  assert.equal(capturedRequest.url, 'https://worker.example.com/sponsor');
  assert.equal(capturedRequest.init.method, 'GET');
  assert.equal(capturedRequest.init.credentials, 'omit');
  assert.equal(capturedRequest.init.headers, undefined);
  assert.equal(capturedRequest.init.cache, 'no-store');
  assert.equal(storedCache[SPONSOR_CACHE_KEY].fetchedAt, nowMs);
  assert.equal(expiredDoc.nodes.sponsorTitle.textContent, 'Fresh Sponsor');
  assert.equal(expiredDoc.nodes.sponsorLabel.textContent, 'FEATURED');
});

test('worker GET /sponsor handles unset, malformed, single, multi-slot, and 405 elsewhere', async () => {
  const makeSponsorReq = (origin = null) => new Request('https://worker.example.dev/sponsor', {
    method: 'GET',
    headers: origin ? { Origin: origin } : {}
  });

  const unsetRes = await worker.fetch(makeSponsorReq('chrome-extension://ext-123'), {
    ALLOWED_EXTENSION_IDS: 'ext-123'
  });
  assert.equal(unsetRes.status, 200);
  assert.equal(unsetRes.headers.get('Content-Type'), 'application/json');
  assert.equal(unsetRes.headers.get('Cache-Control'), 'public, max-age=3600');
  assert.equal(unsetRes.headers.get('Access-Control-Allow-Methods'), 'GET, POST, OPTIONS');
  assert.equal(unsetRes.headers.get('Access-Control-Allow-Origin'), 'chrome-extension://ext-123');
  assert.deepEqual(await unsetRes.json(), { active: false });

  const malformedRes = await worker.fetch(makeSponsorReq(), {
    ALLOWED_EXTENSION_IDS: 'ext-123',
    SPONSOR_JSON: '{not-valid-json'
  });
  assert.equal(malformedRes.status, 200);
  assert.deepEqual(await malformedRes.json(), { active: false });

  for (const unsafeUrl of ['javascript:alert(1)', 'http://insecure.example.com']) {
    const unsafeRes = await worker.fetch(makeSponsorReq(), {
      ALLOWED_EXTENSION_IDS: 'ext-123',
      SPONSOR_JSON: JSON.stringify({ active: true, title: 'Sponsor', url: unsafeUrl })
    });
    assert.equal(unsafeRes.status, 200);
    assert.deepEqual(await unsafeRes.json(), { active: false });
  }

  const adIconRes = await worker.fetch(new Request('https://worker.example.dev/ad-icon.svg', { method: 'GET' }), {
    ALLOWED_EXTENSION_IDS: 'ext-123'
  });
  assert.equal(adIconRes.status, 200);
  assert.equal(adIconRes.headers.get('Content-Type'), 'image/svg+xml; charset=utf-8');
  assert.equal(adIconRes.headers.get('Access-Control-Allow-Origin'), '*');
  assert.ok((await adIconRes.text()).includes('<svg '));

  const getRootRes = await worker.fetch(new Request('https://worker.example.dev/', { method: 'GET' }), {
    ALLOWED_EXTENSION_IDS: 'ext-123'
  });
  assert.equal(getRootRes.status, 405);
  assert.deepEqual(await getRootRes.json(), { error: 'Method not allowed' });
});

test('popup markup enforces single sponsor slot, no providerHint bar, 2-line tagline clamp, and all 5 footer icons', () => {
  const html = fs.readFileSync('src/popup/popup.html', 'utf8');
  const css = fs.readFileSync('src/popup/popup.css', 'utf8');
  const js = fs.readFileSync('src/popup/popup.js', 'utf8');

  assert.equal(html.includes('id="providerHint"'), false);
  assert.equal(html.includes('id="sponsorSlotList"'), false);
  assert.ok(html.includes('id="sponsorCard"'));
  assert.ok(html.includes('id="sponsorPitchStrip"'));
  assert.equal(html.includes('id="advertiseHereLink"'), false);
  assert.ok(html.includes('id="websiteLink"'));
  assert.ok(html.includes('id="linkedinLink"'));
  assert.ok(css.includes('-webkit-line-clamp: 2'));
  assert.ok(js.includes('WEBSITE_URL'));
  assert.equal(js.includes('updateProviderHint'), false);
});
