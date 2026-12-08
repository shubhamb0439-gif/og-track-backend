// Finds inventory items that are probably the same part, for
// GET /inventory/items/duplicate-suggestions and GET /inventory/items/similar.
// Read-only: it only scores pairs; merging is always a separate, confirmed
// user action.
//
// `normalize` is routes/inventory.js' normalizeForMatch (NFC, accents to
// plain letters, ®/™/© removed, all whitespace removed, lowercase), passed in
// so names compare exactly the way the Excel imports compare them.
//
// Efficiency: every item is normalized once; candidate pairs come only from
// shared "buckets" (same normalized name, same part number, same vendor item
// code, or a shared distinctive word), so items with nothing in common are
// never compared.

const BUCKET_CAP_NAME = 25;   // more items than this with one key = too generic to pair
const BUCKET_CAP_PART = 6;
const BUCKET_CAP_VENDOR_CODE = 6;
const BUCKET_CAP_WORD = 40;
const STOP_WORDS = new Set(['and', 'for', 'the', 'with', 'set', 'pcs', 'nos', 'new', 'type', 'part', 'model', 'size', 'mm', 'pack']);

// Text in (), [] or {} — e.g. "(Part #4510052U100)" — is left out of the
// name comparison (part numbers inside it are still detected separately).
const stripBrackets = (s) => String(s || '').replace(/\([^)]*\)|\[[^\]]*\]|\{[^}]*\}/g, ' ');

// Part/model numbers: tokens containing a digit plus letters, dashes or dots
// (e.g. "280-340", "MDR-20-24", "4510052U100"), at least 6 characters, or
// plain numbers of 6+ digits. Short specs like "1X1.5", "M6X20" or "24V" are
// too generic to count. Returns Map(key -> original text); the key ignores
// case, accents, dashes and dots, so "MDR-20-24" = "mdr2024".
function partNumbers(text, normalize) {
  const out = new Map();
  for (const raw of String(text || '').split(/[\s,;()[\]{}/]+/)) {
    const tok = raw.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
    if (!tok) continue;
    const t = normalize(tok);
    const key = t.replace(/[-._]/g, '');
    if (!/\d/.test(key)) continue;
    const mixed = /[a-z]/.test(key) || /[-.]/.test(t);
    if ((mixed && t.length >= 6) || (/^\d+$/.test(key) && key.length >= 6)) out.set(key, tok);
  }
  return out;
}

function words(text, normalize) {
  const out = new Set();
  for (const w of stripBrackets(text).split(/[^\p{L}\p{N}]+/u)) {
    const n = normalize(w);
    if (n.length >= 3 && !STOP_WORDS.has(n)) out.add(n);
  }
  return out;
}

// Trigram (Dice) similarity of two normalized strings, 0..1.
function trigramSimilarity(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.length < 3 || b.length < 3) return 0;
  const grams = (s) => { const m = new Map(); for (let i = 0; i <= s.length - 3; i++) { const g = s.slice(i, i + 3); m.set(g, (m.get(g) || 0) + 1); } return m; };
  const ga = grams(a); const gb = grams(b);
  let common = 0;
  for (const [g, n] of ga) common += Math.min(n, gb.get(g) || 0);
  return (2 * common) / (a.length - 2 + b.length - 2);
}

function prepareItem(item, normalize) {
  const fullText = [item.name, item.display_name].filter(Boolean).join(' ');
  return {
    item,
    norm: normalize(stripBrackets(item.name)),
    normDisplay: item.display_name ? normalize(stripBrackets(item.display_name)) : null,
    normCode: item.item_code ? normalize(item.item_code) : null,
    parts: partNumbers(fullText, normalize),
    words: words(fullText, normalize),
    vendorCodes: new Map(), // normalized vendor item code -> original
    vendorCosts: new Map(), // vendor_id|currency -> average unit cost
  };
}

const round2 = (n) => Math.round(n * 100) / 100;
const confidenceOf = (score) => (score >= 0.85 ? 'high' : score >= 0.65 ? 'medium' : 'low');

// Scores one pair. Returns null when nothing matched. Each matched signal is
// a reason; the score combines them (1 - product of (1 - weight)), then
// different units / serial tracking lower it and add a warning reason.
function scorePair(a, b, { useCodes = false, skipWarnings = false } = {}) {
  const reasons = [];
  const add = (type, weight, message) => reasons.push({ type, weight, message });
  const nameA = a.item.name; const nameB = b.item.name;

  if (useCodes && a.normCode && b.normCode && a.normCode === b.normCode) {
    add('same_code', 0.95, `Same item code "${b.item.item_code}"`);
  }
  const sameName = a.norm && (a.norm === b.norm || (b.normDisplay && a.norm === b.normDisplay) || (a.normDisplay && a.normDisplay === b.norm));
  if (sameName) add('same_name', 0.95, 'Same name once case, spaces, accents, ®/™ and bracketed text are ignored');

  const sharedParts = [...a.parts.keys()].filter((k) => b.parts.has(k));
  if (sharedParts.length) add('same_part_number', 0.9, `Same part/model number: ${sharedParts.map((k) => a.parts.get(k)).join(', ')}`);

  const sharedCodes = [...a.vendorCodes.keys()].filter((k) => b.vendorCodes.has(k));
  if (sharedCodes.length) add('same_vendor_item_code', 0.9, `Same vendor item code on purchases: ${sharedCodes.map((k) => a.vendorCodes.get(k)).join(', ')}`);

  const sim = trigramSimilarity(a.norm, b.norm);
  if (sim >= 0.5) {
    for (const [vk, costA] of a.vendorCosts) {
      const costB = b.vendorCosts.get(vk);
      if (costB == null || costA <= 0 || costB <= 0) continue;
      if (Math.abs(costA - costB) / Math.max(costA, costB) <= 0.1) {
        add('same_vendor_similar_cost', 0.7, `Bought from the same vendor at a similar unit cost (${round2(costA)} vs ${round2(costB)})`);
        break;
      }
    }
  }

  if (!sameName && a.norm && b.norm) {
    const [short, long, shortName, longName] = a.norm.length <= b.norm.length ? [a.norm, b.norm, nameA, nameB] : [b.norm, a.norm, nameB, nameA];
    if (short.length >= 4 && long.includes(short)) {
      // 0.6: on its own this is a "low" suggestion, still shown at the default minScore.
      add('name_contains', 0.6,`"${shortName}" is contained in "${longName}" — may be a part of the other item`);
    }
  }
  if (!sameName && sim >= 0.5) add('similar_name', round2(sim * 0.75), `Names are ${Math.round(sim * 100)}% similar`);

  if (!reasons.length) return null;
  let score = 1 - reasons.reduce((p, r) => p * (1 - r.weight), 1);
  if (skipWarnings) {
    score = round2(Math.min(1, score));
    return { score, confidence: confidenceOf(score), reasons: reasons.map(({ type, message }) => ({ type, message, warning: false })) };
  }

  const unitA = String(a.item.unit || '').trim().toLowerCase();
  const unitB = String(b.item.unit || '').trim().toLowerCase();
  if (unitA && unitB && unitA !== unitB) {
    score *= 0.6;
    reasons.push({ type: 'different_units', weight: 0, warning: true, message: `Different units (${a.item.unit} vs ${b.item.unit})` });
  }
  if (!!a.item.serial_tracked !== !!b.item.serial_tracked) {
    score *= 0.6;
    reasons.push({ type: 'serial_tracking_differs', weight: 0, warning: true, message: 'One item is serial-tracked and the other is not' });
  }
  score = round2(Math.min(1, score));
  return { score, confidence: confidenceOf(score), reasons: reasons.map(({ type, message, warning }) => ({ type, message, warning: !!warning })) };
}

// All likely duplicate pairs among `items`, best first.
// purchaseLines: [{ item_id, vendor_id, vendor_item_code, unit_cost, currency }]
function findDuplicatePairs(items, purchaseLines, normalize) {
  const prepared = items.map((it) => prepareItem(it, normalize));
  const byId = new Map(prepared.map((p) => [p.item.id, p]));

  const costSums = new Map(); // itemId -> Map(vendorKey -> [sum, n])
  for (const l of purchaseLines) {
    const p = byId.get(l.item_id);
    if (!p) continue;
    const code = String(l.vendor_item_code || '').trim();
    // Like part numbers, ignore dashes/dots/slashes: "SCH-LC1D09" = "sch lc1d09".
    if (code) p.vendorCodes.set(normalize(code).replace(/[-._/]/g, ''), code);
    if (l.vendor_id && Number(l.unit_cost) > 0) {
      if (!costSums.has(p.item.id)) costSums.set(p.item.id, new Map());
      const m = costSums.get(p.item.id);
      const vk = l.vendor_id + '|' + (l.currency || '');
      const cur = m.get(vk) || [0, 0];
      m.set(vk, [cur[0] + Number(l.unit_cost), cur[1] + 1]);
    }
  }
  for (const [itemId, m] of costSums) for (const [vk, [sum, n]] of m) byId.get(itemId).vendorCosts.set(vk, sum / n);

  // Buckets -> candidate pairs.
  const buckets = new Map();
  const put = (key, idx, cap) => { if (!buckets.has(key)) buckets.set(key, { cap, list: [] }); buckets.get(key).list.push(idx); };
  prepared.forEach((p, i) => {
    if (p.norm) put('n:' + p.norm, i, BUCKET_CAP_NAME);
    if (p.normDisplay && p.normDisplay !== p.norm) put('n:' + p.normDisplay, i, BUCKET_CAP_NAME);
    for (const k of p.parts.keys()) put('p:' + k, i, BUCKET_CAP_PART);
    for (const k of p.vendorCodes.keys()) put('v:' + k, i, BUCKET_CAP_VENDOR_CODE);
    for (const w of p.words) put('w:' + w, i, BUCKET_CAP_WORD);
  });
  const seen = new Set();
  const pairs = [];
  for (const { cap, list } of buckets.values()) {
    if (list.length < 2 || list.length > cap) continue;
    for (let x = 0; x < list.length; x++) {
      for (let y = x + 1; y < list.length; y++) {
        const i = Math.min(list[x], list[y]); const j = Math.max(list[x], list[y]);
        if (i === j) continue;
        const key = i + '|' + j;
        if (seen.has(key)) continue;
        seen.add(key);
        const result = scorePair(prepared[i], prepared[j]);
        if (result) pairs.push({ itemAId: prepared[i].item.id, itemBId: prepared[j].item.id, ...result });
      }
    }
  }
  pairs.sort((p, q) => q.score - p.score);
  return pairs;
}

// Up to `limit` existing items that look like the given name/code.
function findSimilarItems({ name, code }, items, normalize, { limit = 5, minScore = 0.5 } = {}) {
  const query = prepareItem({ id: null, name: name || '', item_code: code || null, unit: null, serial_tracked: null }, normalize);
  const out = [];
  for (const it of items) {
    const p = prepareItem(it, normalize);
    // A new item has no unit/serial setting yet, so no warnings here.
    const result = scorePair(query, p, { useCodes: true, skipWarnings: true });
    if (result && result.score >= minScore) out.push({ item: it, ...result });
  }
  out.sort((p, q) => q.score - p.score);
  return out.slice(0, limit);
}

module.exports = { findDuplicatePairs, findSimilarItems, trigramSimilarity, partNumbers };
