const express = require('express');
const crypto = require('crypto');
const cors = require('cors');
const multer = require('multer');
const config = require('../config');
const { requireAuth } = require('../utils/auth');
const { uploadBuffer } = require('../utils/blobStorage');
const router = express.Router();

// Same memoryStorage + size/type limits as the company-logo upload in
// masteradmin.js — small images only, buffered in RAM then streamed to the
// same public "branding-logos" blob container (no new Azure resource needed).
const campaignImageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter(_req, file, cb) {
    if (!/^image\/(png|jpeg|webp|svg\+xml)$/.test(file.mimetype)) {
      return cb(new Error('Image must be PNG, JPEG, WEBP, or SVG'));
    }
    cb(null, true);
  },
});

// Same slugify superapp-backend uses to build its /medications/:slug and
// /diagnosis/:slug routes (contentController.js, contentPageRouter.js,
// templates/drugPage.js, templates/diagnosisPage.js all define this
// identically) — matched here so a link built from this API lands on a real
// page. superapp-backend slugifies the drug name on the fly rather than
// storing a slug column, so this does the same instead of trusting the
// (always-null, in practice unused) drugs.slug column.
function slugify(text) {
  if (!text) return '';
  return String(text)
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

// ── OG Plus drug-lookup API ──────────────────────────────────────────────────
// Backs a Chrome extension: it scans whatever page the person is viewing for
// a drug name and calls this to ask "does this company have a patient
// assistance plan for this?" so it can pop up a toolbar. Public (no login —
// the caller is an anonymous browser extension), gated by a shared API key,
// and mounted the same generic `/api/:slug/drugs` way as every other tenant
// router — gated behind requireModule('drug_assist') in server.js, same as
// any other module.

// In-memory cache of active drug names, refreshed on a short TTL — the table
// is small (hundreds of rows) and barely changes, so one query every few
// minutes comfortably serves a page-scan workload that can fire many lookups
// in a burst. Keyed per req.db since knex instances are per-tenant-db.
const CACHE_TTL_MS = 5 * 60 * 1000;
const cacheByDb = new WeakMap();

async function getActiveDrugs(db) {
  const cached = cacheByDb.get(db);
  if (cached && cached.expiresAt > Date.now()) return cached.rows;
  const rows = await db('drugs')
    .where({ status: true })
    .select('id', 'drug', 'slug', 'direct_answer', 'discount_percent', 'description');
  const normalized = rows.map((r) => ({ ...r, _norm: normalize(r.drug) }));
  cacheByDb.set(db, { rows: normalized, expiresAt: Date.now() + CACHE_TTL_MS });
  return normalized;
}

function normalize(s) {
  return String(s || '').toLowerCase().trim().replace(/\s+/g, ' ');
}

function mapDrug(r) {
  return {
    id: r.id,
    name: r.drug,
    slug: slugify(r.drug) || null,
    directAnswer: r.direct_answer || null,
    discountPercent: r.discount_percent !== undefined && r.discount_percent !== null ? Number(r.discount_percent) : null,
    description: r.description || null,
  };
}

// Exact match first; falls back to "the queried text contains a known drug
// name as a whole word" (e.g. a page's "Lipitor 20mg Tablet" should still
// match "Lipitor") — picks the longest matching drug name so a more specific
// match always wins over a shorter, coincidentally-contained one.
function findMatch(allDrugs, queryName) {
  const q = normalize(queryName);
  if (!q) return null;
  const exact = allDrugs.find((d) => d._norm === q);
  if (exact) return exact;
  let best = null;
  for (const d of allDrugs) {
    if (!d._norm) continue;
    const re = new RegExp(`(^|[^a-z0-9])${d._norm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9]|$)`, 'i');
    if (re.test(q) && (!best || d._norm.length > best._norm.length)) best = d;
  }
  return best;
}

function timingSafeEqualStrings(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

// Legacy single shared key (env var) — still gates /lookup and /lookup-batch,
// used internally by the extension only, never exposed to a third-party
// website. Kept fail-closed (503 when unset) like before.
function requireDrugsApiKey(req, res, next) {
  if (!config.ogplusDrugsApi.apiKey) {
    return res.status(503).json({ error: 'Drugs lookup API is not configured on this server.' });
  }
  const provided = (req.headers['x-api-key'] || '').toString();
  if (!timingSafeEqualStrings(provided, config.ogplusDrugsApi.apiKey)) {
    return res.status(401).json({ error: 'Invalid or missing API key.' });
  }
  next();
}

// Per-partner read-only keys for GET /list ONLY (src/.../setup_drugs_api_keys.js
// created this table; see also the add-a-partner-key instructions given with
// this change). Stored in the `drugs_api_keys` table so a key can be
// individually switched off (set enabled=0) with no redeploy — a partner's
// key is visible in their page source, so revocation has to be instant.
// Cached briefly to avoid a DB round trip on every page-load across every
// partner site.
const LIST_KEYS_CACHE_TTL_MS = 60 * 1000;
const listKeysCacheByDb = new WeakMap();

async function getActiveListApiKeys(db) {
  const cached = listKeysCacheByDb.get(db);
  if (cached && cached.expiresAt > Date.now()) return cached.keys;
  let keys = [];
  try {
    keys = await db('drugs_api_keys').where({ enabled: true }).select('api_key', 'ref_slug');
  } catch (err) {
    // Table may not exist yet on an older deploy — fall back to just the
    // legacy single key below rather than erroring /list outright.
    keys = [];
  }
  listKeysCacheByDb.set(db, { keys, expiresAt: Date.now() + LIST_KEYS_CACHE_TTL_MS });
  return keys;
}

// Resolves the caller's own ref_slug (for /list to hand back to the widget)
// as a side effect of validating their key — req.drugsRefSlug is null for the
// legacy env key (no ref_slug concept there) or an unmatched/absent key.
async function requireListApiKey(req, res, next) {
  const provided = (req.headers['x-api-key'] || '').toString();
  if (!provided) return res.status(401).json({ error: 'Invalid or missing API key.' });
  req.drugsRefSlug = null;
  // The old single env key still works here too during migration, so nothing
  // using it breaks while partners/extension move onto their own dedicated
  // drugs_api_keys row.
  if (timingSafeEqualStrings(provided, config.ogplusDrugsApi.apiKey)) return next();
  try {
    const activeKeys = await getActiveListApiKeys(req.db);
    const match = activeKeys.find((k) => timingSafeEqualStrings(provided, k.api_key));
    if (match) {
      req.drugsRefSlug = match.ref_slug || null;
      return next();
    }
  } catch (err) {
    // fall through to 401
  }
  return res.status(401).json({ error: 'Invalid or missing API key.' });
}

// GET /api/:slug/drugs/lookup?name=Lipitor
router.get('/lookup', requireDrugsApiKey, async (req, res) => {
  const name = (req.query.name || '').toString();
  if (!name.trim()) return res.status(400).json({ error: 'name is required' });
  try {
    const allDrugs = await getActiveDrugs(req.db);
    const match = findMatch(allDrugs, name);
    res.json(match ? { matched: true, drug: mapDrug(match) } : { matched: false });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/:slug/drugs/list
// Full active-drug list in one response, for the extension AND the
// drugassist-widget.js snippet (embedded on partner websites) to cache
// locally and match page text against client-side — no per-word/per-page-
// visit call to this server, which both keeps it fast and means the content
// of pages someone visits (which could be a medical site) never has to be
// sent here at all. `DRUGASSIST_BASE_URL` builds each drug's public page
// link from its slug; if a row has no slug, `url` comes back null — `slug`
// itself is always included so a caller can build its own link either way.
//
// This is the one endpoint meant to be called from an arbitrary third-party
// website's own page (every partner embedding the widget), so it gets its
// own wide-open CORS policy (Access-Control-Allow-Origin: *) instead of the
// app-wide allowlist in server.js — safe since it's read-only and still
// gated by requireListApiKey below. OPTIONS is handled by drugListCors alone,
// before any API-key check, since browsers never send custom headers (like
// x-api-key) on a preflight request.
const drugListCors = cors({
  origin: '*',
  methods: ['GET', 'OPTIONS'],
  allowedHeaders: ['x-api-key', 'Content-Type'],
  maxAge: 86400,
});
// helmet() in server.js sets Cross-Origin-Resource-Policy: same-origin on
// every response by default — enforced by the BROWSER independently of CORS,
// so even with Access-Control-Allow-Origin: * above, a partner site's fetch()
// of this response would be silently blocked without this override.
function allowCrossOriginRead(_req, res, next) {
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  next();
}
router.options('/list', drugListCors, allowCrossOriginRead);

router.get('/list', drugListCors, allowCrossOriginRead, requireListApiKey, async (req, res) => {
  try {
    const allDrugs = await getActiveDrugs(req.db);
    const baseUrl = config.ogplusDrugsApi.publicSiteBaseUrl;
    const drugs = allDrugs.map((r) => {
      const slug = slugify(r.drug);
      return {
        id: String(r.id),
        name: r.drug,
        slug: slug || null,
        // No alias data exists in the source table today (one name per row) —
        // this is just the canonical name wrapped in an array so the shape
        // matches what the extension expects. Real aliases (brand vs generic,
        // etc.) would need real brand/generic data added to the source table —
        // not fabricated here.
        aliases: [r.drug],
        // superapp-backend serves the real page at /medications/:slug, not
        // at the bare slug — see patch note in the route file history.
        url: slug && baseUrl ? `${baseUrl.replace(/\/$/, '')}/medications/${slug}` : null,
        summary: r.direct_answer || r.description || null,
      };
    });
    // Each visitor's browser fetches this at most once an hour per the
    // widget's own design — tell it so explicitly rather than relying on
    // every visitor's browser default (which would otherwise revalidate far
    // more often than needed).
    res.set('Cache-Control', 'public, max-age=3600');
    res.json({ drugs, refSlug: req.drugsRefSlug || null });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/:slug/drugs/lookup-batch?names=Lipitor,Crestor,Entresto
// Same match as /lookup, for a page scan that found several candidate names
// at once — avoids one round trip per candidate.
router.get('/lookup-batch', requireDrugsApiKey, async (req, res) => {
  const namesParam = (req.query.names || '').toString();
  const names = namesParam.split(',').map((s) => s.trim()).filter(Boolean);
  if (names.length === 0) return res.status(400).json({ error: 'names is required (comma-separated)' });
  try {
    const allDrugs = await getActiveDrugs(req.db);
    const results = names.map((query) => {
      const match = findMatch(allDrugs, query);
      return match ? { query, matched: true, drug: mapDrug(match) } : { query, matched: false };
    });
    res.json({ results });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Admin: partner API keys ──────────────────────────────────────────────────
// Manages dbo.drugs_api_keys (the table requireListApiKey reads above). Behind
// requireAuth, not the public x-api-key scheme — this is for a logged-in
// ogtrack user at OG Plus Services to create/manage partner keys, replacing
// the manual DB inserts this table previously needed.

function mapApiKeyRow(r) {
  return {
    id: r.id,
    label: r.label,
    refSlug: r.ref_slug || null,
    apiKey: r.api_key,
    enabled: !!r.enabled,
    createdAt: dTime(r.created_at),
    // Ready-to-paste embed snippet for this key, so the UI doesn't have to
    // hardcode the widget host/path itself.
    scriptSnippet: `<script src="${config.ogplusDrugsApi.widgetBaseUrl.replace(/\/$/, '')}/widget/drugassist-widget.js" data-key="${r.api_key}" async></script>`,
  };
}

function dTime(v) {
  if (!v) return null;
  return v instanceof Date ? v.toISOString() : new Date(v).toISOString();
}

router.get('/api-keys', requireAuth, async (req, res) => {
  try {
    const rows = await req.db('drugs_api_keys').orderBy('created_at', 'desc');
    res.json(rows.map(mapApiKeyRow));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/api-keys', requireAuth, async (req, res) => {
  try {
    const label = String(req.body?.label || '').trim();
    if (!label) return res.status(400).json({ error: 'label is required' });
    const refSlug = req.body?.refSlug != null ? String(req.body.refSlug).trim() : '';
    if (refSlug && !/^[a-z0-9-]+$/.test(refSlug)) {
      return res.status(400).json({ error: 'refSlug may only contain lowercase letters, numbers and hyphens' });
    }
    const apiKey = 'da_' + crypto.randomBytes(24).toString('hex');
    const [{ id }] = await req.db('drugs_api_keys').insert({
      label,
      ref_slug: refSlug || null,
      api_key: apiKey,
      enabled: true,
      created_at: new Date(),
    }).returning('id');
    const row = await req.db('drugs_api_keys').where({ id }).first();
    res.json(mapApiKeyRow(row));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.patch('/api-keys/:id', requireAuth, async (req, res) => {
  try {
    const upd = {};
    if (req.body?.label !== undefined) {
      const label = String(req.body.label || '').trim();
      if (!label) return res.status(400).json({ error: 'label cannot be empty' });
      upd.label = label;
    }
    if (req.body?.refSlug !== undefined) {
      const refSlug = req.body.refSlug != null ? String(req.body.refSlug).trim() : '';
      if (refSlug && !/^[a-z0-9-]+$/.test(refSlug)) {
        return res.status(400).json({ error: 'refSlug may only contain lowercase letters, numbers and hyphens' });
      }
      upd.ref_slug = refSlug || null;
    }
    if (req.body?.enabled !== undefined) upd.enabled = !!req.body.enabled;
    if (Object.keys(upd).length) await req.db('drugs_api_keys').where({ id: req.params.id }).update(upd);
    const row = await req.db('drugs_api_keys').where({ id: req.params.id }).first();
    if (!row) return res.status(404).json({ error: 'API key not found' });
    res.json(mapApiKeyRow(row));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Admin: ad campaigns ──────────────────────────────────────────────────────
// Manages dbo.drugs_ad_campaigns — independent of drugs_api_keys (per design,
// joined only by matching ref_slug text, no FK) so a campaign can target a
// partner's traffic without that partner needing (or losing) their own
// widget API key, and vice versa.

const adCampaignsCacheByDb = new WeakMap();
const AD_CAMPAIGNS_CACHE_TTL_MS = 60 * 1000;

function invalidateAdCampaignsCache(db) {
  adCampaignsCacheByDb.delete(db);
}

async function getActiveAdCampaigns(db) {
  const cached = adCampaignsCacheByDb.get(db);
  if (cached && cached.expiresAt > Date.now()) return cached.rows;
  const rows = await db('drugs_ad_campaigns').where({ enabled: true });
  adCampaignsCacheByDb.set(db, { rows, expiresAt: Date.now() + AD_CAMPAIGNS_CACHE_TTL_MS });
  return rows;
}

function mapAdCampaignRow(r) {
  return {
    id: r.id,
    refSlug: r.ref_slug || null,
    companyName: r.company_name,
    imageUrl: r.image_url,
    linkUrl: r.link_url,
    kickerText: r.kicker_text || null,
    titleText: r.title_text || null,
    pageScope: r.page_scope,
    weight: r.weight,
    enabled: !!r.enabled,
    createdAt: dTime(r.created_at),
    updatedAt: dTime(r.updated_at),
  };
}

function validateAdCampaignBody(b, { partial } = {}) {
  const upd = {};
  const need = (key) => !partial || b[key] !== undefined;
  if (need('companyName')) {
    const v = String(b.companyName || '').trim();
    if (!v) return { error: 'companyName is required' };
    upd.company_name = v;
  }
  if (need('imageUrl')) {
    const v = String(b.imageUrl || '').trim();
    if (!v) return { error: 'imageUrl is required' };
    upd.image_url = v;
  }
  if (need('linkUrl')) {
    const v = String(b.linkUrl || '').trim();
    if (!v) return { error: 'linkUrl is required' };
    upd.link_url = v;
  }
  if (b.kickerText !== undefined) upd.kicker_text = b.kickerText ? String(b.kickerText).trim() : null;
  if (b.titleText !== undefined) upd.title_text = b.titleText ? String(b.titleText).trim() : null;
  if (b.refSlug !== undefined) {
    const refSlug = b.refSlug != null ? String(b.refSlug).trim() : '';
    if (refSlug && !/^[a-z0-9-]+$/.test(refSlug)) {
      return { error: 'refSlug may only contain lowercase letters, numbers and hyphens' };
    }
    upd.ref_slug = refSlug || null;
  }
  if (need('pageScope')) {
    const v = b.pageScope || 'both';
    if (!['drug', 'diagnosis', 'both'].includes(v)) {
      return { error: "pageScope must be 'drug', 'diagnosis' or 'both'" };
    }
    upd.page_scope = v;
  }
  if (b.weight !== undefined) {
    const w = Number(b.weight);
    if (!Number.isFinite(w) || w <= 0) return { error: 'weight must be a positive number' };
    upd.weight = w;
  }
  if (b.enabled !== undefined) upd.enabled = !!b.enabled;
  return { upd };
}

// POST /api/:slug/drugs/ad-campaigns/upload-image — used by the New/Edit
// Campaign form's upload button. Returns a URL to put straight into the
// imageUrl field; doesn't touch drugs_ad_campaigns itself.
router.post('/ad-campaigns/upload-image', requireAuth, campaignImageUpload.single('image'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'image is required' });
    const ext = (req.file.mimetype.split('/')[1] || 'png').replace('svg+xml', 'svg');
    const blobName = `drug-ad-campaigns/${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${ext}`;
    const url = await uploadBuffer(req.file.buffer, blobName, req.file.mimetype);
    res.json({ url });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/ad-campaigns', requireAuth, async (req, res) => {
  try {
    const rows = await req.db('drugs_ad_campaigns').orderBy('created_at', 'desc');
    res.json(rows.map(mapAdCampaignRow));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/ad-campaigns', requireAuth, async (req, res) => {
  try {
    const { error, upd } = validateAdCampaignBody(req.body || {});
    if (error) return res.status(400).json({ error });
    upd.weight = upd.weight || 1;
    upd.created_at = new Date();
    const [{ id }] = await req.db('drugs_ad_campaigns').insert(upd).returning('id');
    invalidateAdCampaignsCache(req.db);
    const row = await req.db('drugs_ad_campaigns').where({ id }).first();
    res.json(mapAdCampaignRow(row));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.patch('/ad-campaigns/:id', requireAuth, async (req, res) => {
  try {
    const { error, upd } = validateAdCampaignBody(req.body || {}, { partial: true });
    if (error) return res.status(400).json({ error });
    if (Object.keys(upd).length) {
      upd.updated_at = new Date();
      await req.db('drugs_ad_campaigns').where({ id: req.params.id }).update(upd);
    }
    invalidateAdCampaignsCache(req.db);
    const row = await req.db('drugs_ad_campaigns').where({ id: req.params.id }).first();
    if (!row) return res.status(404).json({ error: 'Ad campaign not found' });
    res.json(mapAdCampaignRow(row));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.delete('/ad-campaigns/:id', requireAuth, async (req, res) => {
  try {
    await req.db('drugs_ad_campaigns').where({ id: req.params.id }).delete();
    invalidateAdCampaignsCache(req.db);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Public (server-to-server) ad resolver ───────────────────────────────────
// Called by superapp-backend when rendering a /medications/:slug or
// /diagnosis/:slug page, never from a browser — gated by a shared secret
// instead of the per-partner x-api-key scheme above.
function requireAdsInternalKey(req, res, next) {
  if (!config.ogplusDrugsApi.adsInternalKey) {
    return res.status(503).json({ error: 'Ads resolver is not configured on this server.' });
  }
  const provided = (req.headers['x-internal-key'] || '').toString();
  if (!timingSafeEqualStrings(provided, config.ogplusDrugsApi.adsInternalKey)) {
    return res.status(401).json({ error: 'Invalid or missing internal key.' });
  }
  next();
}

function pickWeighted(rows) {
  if (!rows.length) return null;
  const total = rows.reduce((sum, r) => sum + (Number(r.weight) || 1), 0);
  let n = Math.random() * total;
  for (const r of rows) {
    n -= Number(r.weight) || 1;
    if (n <= 0) return r;
  }
  return rows[rows.length - 1];
}

function mapBanner(r) {
  return {
    companyName: r.company_name,
    imageUrl: r.image_url,
    linkUrl: r.link_url,
    kickerText: r.kicker_text || null,
    titleText: r.title_text || null,
  };
}

router.get('/ads/resolve', requireAdsInternalKey, async (req, res) => {
  try {
    const page = req.query.page === 'diagnosis' ? 'diagnosis' : 'drug';
    const ref = (req.query.ref || '').toString().trim().toLowerCase() || null;
    const scoped = (rows) => rows.filter((r) => r.page_scope === 'both' || r.page_scope === page);
    const campaigns = await getActiveAdCampaigns(req.db);

    if (ref) {
      const matches = scoped(campaigns.filter((r) => (r.ref_slug || '').toLowerCase() === ref));
      if (matches.length) {
        return res.json({ banner: mapBanner(pickWeighted(matches)), hideRail: true });
      }
    }

    const houseAds = scoped(campaigns.filter((r) => !r.ref_slug));
    const picked = pickWeighted(houseAds);
    res.json({ banner: picked ? mapBanner(picked) : null, hideRail: false });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
