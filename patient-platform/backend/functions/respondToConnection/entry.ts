import { createClientFromRequest } from 'npm:@base44/sdk@0.8.25';

// Invitee response to a Connection invite (caregiver or friend/family).
// The Connection update RLS is patient-only, so the invitee transitions status
// through this function. The function verifies the caller is the invitee and the
// connection is still pending, then writes ONLY `status` with the service role.
const NEXT_STATUS = {
  accept: 'accepted',
  decline: 'declined',
};

function normEmail(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

Deno.serve(async (req) => {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me();
    if (!user) {
      return Response.json({ error: 'Unauthorized' }, { status: 401 });
    }

    let body;
    try {
      body = await req.json();
    } catch (_) {
      return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
    }

    const { connection_id, action } = body || {};
    if (typeof connection_id !== 'string' || !connection_id) {
      return Response.json({ error: 'connection_id is required' }, { status: 400 });
    }
    // SENT-W52 L6: Object.hasOwn so prototype keys (e.g. "constructor") cannot
    // resolve as a valid action.
    const nextStatus = typeof action === 'string' && Object.hasOwn(NEXT_STATUS, action) ? NEXT_STATUS[action] : '';
    if (!nextStatus) {
      return Response.json({ error: 'action must be accept or decline' }, { status: 400 });
    }

    let connection = null;
    try {
      connection = await base44.asServiceRole.entities.Connection.get(connection_id);
    } catch (_) {
      connection = null;
    }
    if (!connection) {
      return Response.json({ error: 'Connection not found' }, { status: 404 });
    }

    // Authorization: only the invited party (friend_email) may respond, and only
    // the invitee's own status transition is performed.
    if (normEmail(connection.friend_email) !== normEmail(user.email)) {
      return Response.json({ error: 'Only the invited person can respond to this request' }, { status: 403 });
    }
    if (connection.status !== 'pending') {
      return Response.json({ error: 'This request is no longer pending' }, { status: 409 });
    }

    await base44.asServiceRole.entities.Connection.update(connection_id, { status: nextStatus });

    return Response.json({ ok: true, connection_id, status: nextStatus });
  } catch (error) {
    console.error('Error:', error.message, error.stack);
    return Response.json({ error: 'Internal error' }, { status: 500 });
  }
});
