import { createClientFromRequest } from 'npm:@base44/sdk@0.8.25';
import { checkRateLimit, emailForms, ensureCreatedBy } from '../../shared/communityAccess.ts';

// SENT-W52-19: searchUsersForDiscovery no longer returns emails, so connection
// requests are created server-side from the opaque discovery_id. The target must
// still be discovery-enabled; the target's email is resolved server-side and is
// never echoed back to the requester.
const REQUEST_WINDOW_MS = 60 * 1000;
const REQUEST_LIMIT_PER_WINDOW = 10;
const RELATIONSHIPS = ['friend', 'family', 'other'];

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

    const { discovery_id, relationship } = body || {};
    if (!discovery_id || typeof discovery_id !== 'string') {
      return Response.json({ error: 'discovery_id is required' }, { status: 400 });
    }
    const relationshipVal = RELATIONSHIPS.includes(relationship) ? relationship : 'friend';

    const rate = await checkRateLimit(
      base44,
      user.email,
      'connection_request',
      REQUEST_LIMIT_PER_WINDOW,
      REQUEST_WINDOW_MS
    );
    if (!rate.allowed) {
      return Response.json(
        {
          error: rate.message || 'Too many connection requests. Please try again shortly.',
          retry_after_seconds: rate.retryAfterSeconds,
        },
        { status: 429, headers: { 'Retry-After': String(rate.retryAfterSeconds) } }
      );
    }

    const target = await base44.asServiceRole.entities.User.get(discovery_id);
    if (!target || !target.email || target.allow_discovery !== true) {
      return Response.json({ error: 'User not found' }, { status: 404 });
    }

    // SENT-W52 F3/M3: identity emails are stored verbatim (exactly as
    // auth.me() / the User row returns them) because the Connection RLS rules
    // compare {{user.email}} verbatim. Case-insensitive comparisons happen here
    // in app code only.
    const callerEmail = typeof user.email === 'string' ? user.email.trim() : '';
    const targetEmail = typeof target.email === 'string' ? target.email.trim() : '';
    if (!callerEmail || !targetEmail) {
      return Response.json({ error: 'User not found' }, { status: 400 });
    }
    if (targetEmail.toLowerCase() === callerEmail.toLowerCase()) {
      return Response.json({ error: 'Cannot connect to yourself' }, { status: 400 });
    }

    // SENT-W52 F10: the duplicate check uses the same (case-insensitive) value
    // that is stored, so an existing row is found regardless of email casing.
    const callerForms = emailForms(callerEmail);
    const targetForms = emailForms(targetEmail);
    const [outgoing, incoming] = await Promise.all([
      base44.asServiceRole.entities.Connection.filter(
        { user_email: { $in: callerForms }, friend_email: { $in: targetForms } },
        '-created_date',
        5
      ),
      base44.asServiceRole.entities.Connection.filter(
        { user_email: { $in: targetForms }, friend_email: { $in: callerForms } },
        '-created_date',
        5
      ),
    ]);
    if ((outgoing && outgoing.length) || (incoming && incoming.length)) {
      return Response.json({ error: 'Connection already exists' }, { status: 409 });
    }

    const isAnonymous = !!target.is_anonymous;
    const friendName = isAnonymous
      ? (target.display_name || 'Anonymous')
      : (target.full_name || target.display_name || 'User');

    const created = await base44.asServiceRole.entities.Connection.create({
      user_email: callerEmail,
      friend_email: targetEmail,
      friend_name: friendName,
      status: 'pending',
      relationship: relationshipVal,
      created_by: callerEmail,
      created_by_id: user.id,
    });

    // SENT-W52 M6: if the service-role create did not honour created_by(_id),
    // stamp it now so the self-scoped read/update/delete RLS keeps working.
    const stamp = await ensureCreatedBy(base44, 'Connection', created, user);

    // Return only non-identifying fields — never echo the target's email or the
    // row id back (an id would let the initiator target the pending row directly).
    return Response.json({
      connection: {
        friend_name: stamp.row.friend_name,
        status: stamp.row.status,
        relationship: stamp.row.relationship,
      },
      ...(stamp.error ? { warning: 'Connection ownership could not be recorded' } : {}),
    });
  } catch (error) {
    console.error('Error:', error.message, error.stack);
    return Response.json({ error: 'Internal error' }, { status: 500 });
  }
});
