import { createClientFromRequest } from 'npm:@base44/sdk@0.8.25';

const rateLimitStore = (globalThis.__umrGlossaryRateLimit ??= new Map());
const RATE_LIMIT = 40;
const RATE_WINDOW_MS = 60 * 1000;
const MAX_QUERY_LEN = 100;
const MAX_LIMIT = 50;

// Escape every regex metacharacter so the caller's text is matched as a
// literal substring — no caller-controlled regex reaches the datastore.
function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

Deno.serve(async (req) => {
  try {
    const base44 = createClientFromRequest(req);

    // Callers are signed-in users (DrugAutocomplete inside medications,
    // DrugGlossaryAdmin on the admin page). Anonymous requests are rejected.
    let user = null;
    try {
      user = await base44.auth.me();
    } catch {
      user = null; // signed-out / no app access
    }
    if (!user) {
      return Response.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // Rate limit keyed on the platform-verified account (never client headers).
    const rateLimitKey = `user:${user.id || user.email}`;
    const now = Date.now();
    const hits = (rateLimitStore.get(rateLimitKey) || []).filter((t) => now - t < RATE_WINDOW_MS);
    if (hits.length >= RATE_LIMIT) {
      return Response.json({ error: 'Too many requests. Please slow down.' }, { status: 429 });
    }
    hits.push(now);
    rateLimitStore.set(rateLimitKey, hits);

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return Response.json({ error: 'Invalid request body.' }, { status: 400 });
    }
    const { query, limit = 20 } = body;

    if (typeof query !== 'string' || query.trim().length < 3) {
      return Response.json({ results: [] });
    }

    const q = query.trim();
    if (q.length > MAX_QUERY_LEN) {
      return Response.json({ error: 'Query too long' }, { status: 400 });
    }

    const parsedLimit = Number.isInteger(limit) ? limit : parseInt(limit, 10);
    const safeLimit = Math.min(Math.max(Number.isFinite(parsedLimit) ? parsedLimit : 20, 1), MAX_LIMIT);

    // Run three targeted DB filters in parallel — one per searchable field.
    // Each returns at most `safeLimit` records, so we fetch a small set fast
    // instead of scanning all 18k rows in memory. The pattern is the escaped
    // literal query (substring match, case-insensitive).
    const pattern = escapeRegex(q);
    const [byName, byGeneric, byBrand] = await Promise.all([
      base44.asServiceRole.entities.DrugGlossary.filter(
        { drug_name: { $regex: pattern, $options: 'i' } }, 'drug_name', safeLimit
      ),
      base44.asServiceRole.entities.DrugGlossary.filter(
        { generic_name: { $regex: pattern, $options: 'i' } }, 'drug_name', safeLimit
      ),
      base44.asServiceRole.entities.DrugGlossary.filter(
        { brand_name: { $regex: pattern, $options: 'i' } }, 'drug_name', safeLimit
      ),
    ]);

    // Merge, deduplicate by id, cap at the requested limit
    const seen = new Set();
    const merged = [];
    for (const r of [...byName, ...byGeneric, ...byBrand]) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      merged.push({
        id: r.id,
        drug_name: r.drug_name,
        generic_name: r.generic_name || null,
        brand_name: r.brand_name || null,
        strength: r.strength || null,
        route: r.route || null,
        drug_form: r.drug_form || null,
      });
      if (merged.length >= safeLimit) break;
    }

    return Response.json({ results: merged });
  } catch (error) {
    return Response.json({ error: 'Internal error' }, { status: 500 });
  }
});
