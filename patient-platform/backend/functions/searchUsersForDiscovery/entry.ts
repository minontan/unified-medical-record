import { createClientFromRequest } from 'npm:@base44/sdk@0.8.25';
import { checkRateLimit } from '../../shared/communityAccess.ts';

// SENT-W52-19: friend discovery no longer returns emails.
//  - results carry an opaque discovery_id (platform user id), never an email
//  - is_anonymous users expose only their anonymous display_name (full_name is null)
//  - matching is by display_name / full_name, never by email (no email oracle)
//  - per-user sliding-window rate limit backed by RateLimitEvent
const SEARCH_WINDOW_MS = 60 * 1000;
const SEARCH_LIMIT_PER_WINDOW = 20;
const MAX_RESULTS = 20;
const MIN_QUERY_LENGTH = 2;
const DISCOVERY_PAGE = 500;

Deno.serve(async (req) => {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me();
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });

    let body;
    try {
      body = await req.json();
    } catch (_) {
      return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
    }

    const { query, limit = MAX_RESULTS } = body || {};
    if (!query || typeof query !== 'string' || query.trim().length < MIN_QUERY_LENGTH) {
      return Response.json({ results: [] });
    }

    const rate = await checkRateLimit(
      base44,
      user.email,
      'discovery_search',
      SEARCH_LIMIT_PER_WINDOW,
      SEARCH_WINDOW_MS
    );
    if (!rate.allowed) {
      return Response.json(
        {
          error: rate.message || 'Too many searches. Please try again shortly.',
          retry_after_seconds: rate.retryAfterSeconds,
        },
        { status: 429, headers: { 'Retry-After': String(rate.retryAfterSeconds) } }
      );
    }

    const q = query.trim().toLowerCase();
    const parsed = parseInt(limit, 10);
    const safeLimit = Math.min(Math.max(Number.isFinite(parsed) ? parsed : MAX_RESULTS, 1), MAX_RESULTS);
    const callerEmail = (user.email || '').trim().toLowerCase();

    // asServiceRole: bypasses the User entity's self-scoped read RLS (H1 fix) to
    // power friend discovery. Server-side allow_discovery filter + field projection:
    // emails are NEVER returned and the directory is never returned wholesale.
    const discoverable = await base44.asServiceRole.entities.User.filter(
      { allow_discovery: true },
      'display_name',
      DISCOVERY_PAGE
    );

    const results = (discoverable || [])
      .filter((u) => u && u.email && u.email.trim().toLowerCase() !== callerEmail)
      .map((u) => {
        const isAnonymous = !!u.is_anonymous;
        return {
          discovery_id: u.id,
          full_name: isAnonymous ? null : (u.full_name || null),
          display_name: u.display_name || null,
          is_anonymous: isAnonymous,
        };
      })
      .filter((u) => {
        const haystacks = [];
        if (u.display_name) haystacks.push(u.display_name.toLowerCase());
        if (u.full_name) haystacks.push(u.full_name.toLowerCase());
        return haystacks.some((h) => h.includes(q));
      })
      .slice(0, safeLimit);

    return Response.json({ results });
  } catch (error) {
    console.error('Error:', error.message, error.stack);
    return Response.json({ error: 'Internal error' }, { status: 500 });
  }
});
