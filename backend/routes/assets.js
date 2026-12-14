const router      = require('express').Router();
const requireAuth = require('../middleware/auth');
const { bc, isBcConfigured } = require('../services/bc-client');

// Asset & Inventory (store) dashboard — reads the five StoreDash* OData pages Business
// Central publishes for the Asset Management System. BC works these out fresh from GRNs,
// POs, employee custody and the FA/item registers on every call (a few seconds each), so
// results are cached here per period instead of hitting BC on every page view.
//
// GET /api/assets                     → default period (BC's own: the last 12 months)
// GET /api/assets?from=YYYY-MM-DD&to=YYYY-MM-DD
// GET /api/assets?...&refresh=1       → bypass the cache
//
// The period only applies to StoreDashActivity and StoreDashMovements; top assets,
// custody and balances are always "as of now".

const TTL_MS = 20 * 60 * 1000;
const cache = new Map();     // key → { at, payload }
const inflight = new Map();  // key → Promise, so concurrent page loads share one BC round trip

const SERVICES = {
  activity:  'StoreDashActivity',
  topAssets: 'StoreDashTopAssets',
  custody:   'StoreDashCustody',
  balances:  'StoreDashBalances',
  movements: 'StoreDashMovements',
};
const PERIOD_SERVICES = new Set(['activity', 'movements']);

// BC returns display captions ("Purchase Order", "In Store") while its filter docs use the
// option names ("PurchaseOrder", "InStore"); normalise to the option names so the frontend
// has one spelling to match on whichever BC sends.
const squash = s => String(s || '').replace(/\s+/g, '');
const stripEtag = ({ ['@odata.etag']: _etag, id: _id, ...rest }) => rest;

function normalise(key, rows) {
  return rows.map(r => {
    const o = stripEtag(r);
    if (o.activity != null) o.activity = squash(o.activity);
    if (o.custodyStatus != null) o.custodyStatus = squash(o.custodyStatus);
    return o;
  });
}

const isIsoDate = s => /^\d{4}-\d{2}-\d{2}$/.test(s || '');

async function load(from, to) {
  // dateFilter is an Edm.String on these pages, so the dates must be quoted.
  const periodQuery = from && to
    ? '?$filter=' + encodeURIComponent(`dateFilter ge '${from}' and dateFilter le '${to}'`)
    : '';
  const keys = Object.keys(SERVICES);
  const results = await Promise.allSettled(
    keys.map(k => bc(SERVICES[k], PERIOD_SERVICES.has(k) ? periodQuery : ''))
  );

  const payload = { fetchedAt: new Date().toISOString(), errors: {} };
  results.forEach((r, i) => {
    const k = keys[i];
    if (r.status === 'fulfilled') payload[k] = normalise(k, Array.isArray(r.value) ? r.value : []);
    else { payload[k] = []; payload.errors[k] = r.reason?.message || String(r.reason); }
  });
  // Top assets come back ranked already; keep that order explicit.
  payload.topAssets.sort((a, b) => (a.rank || 0) - (b.rank || 0));

  // The period BC actually applied (echoed on every activity/movement row).
  const sample = payload.activity[0] || payload.movements[0];
  payload.periodFrom = sample?.periodFrom || from || null;
  payload.periodTo   = sample?.periodTo   || to   || null;
  return payload;
}

router.get('/', requireAuth, async (req, res) => {
  try {
    if (!isBcConfigured()) return res.status(503).json({ error: 'Business Central is not configured.' });

    const { from, to } = req.query;
    if ((from || to) && (!isIsoDate(from) || !isIsoDate(to)))
      return res.status(400).json({ error: 'from/to must both be YYYY-MM-DD.' });
    if (from && from > to) return res.status(400).json({ error: 'from must not be after to.' });

    const key = from ? `${from}|${to}` : 'default';
    const hit = cache.get(key);
    if (hit && !req.query.refresh && Date.now() - hit.at < TTL_MS) return res.json({ ...hit.payload, cached: true });

    if (!inflight.has(key)) {
      inflight.set(key, load(from, to).finally(() => inflight.delete(key)));
    }
    const payload = await inflight.get(key);

    // Don't cache a response where every endpoint failed (e.g. VPN down) — retry next time.
    const failed = Object.keys(payload.errors).length;
    if (failed < Object.keys(SERVICES).length) cache.set(key, { at: Date.now(), payload });
    if (cache.size > 30) cache.delete(cache.keys().next().value);

    res.json({ ...payload, cached: false });
  } catch (e) {
    console.error('[assets]', e.message);
    res.status(502).json({ error: e.message });
  }
});

module.exports = router;
