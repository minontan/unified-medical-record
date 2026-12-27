import { createClientFromRequest } from 'npm:@base44/sdk@0.8.25';
import { emailForms, generateOpaqueId } from '../../shared/communityAccess.ts';

// SENT-W52-20: issues a random opaque per-user community id (128 bits) stored
// server-side. Public like/reaction lists carry this id while it is still used,
// replacing the former unsalted truncated SHA-256 of the user's email.
// SENT-W52 F3/M3: user_email is stored verbatim (as auth.me() returns it) because
// the CommunityIdentity read RLS compares {{user.email}} verbatim; lookups match
// both casings so a legacy lowercased row is still found.
Deno.serve(async (req) => {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me();
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });

    const email = typeof user.email === 'string' ? user.email.trim() : '';
    if (!email) return Response.json({ error: 'Unauthorized' }, { status: 401 });
    const variants = emailForms(email);

    const existing = (await base44.asServiceRole.entities.CommunityIdentity.filter(
      { user_email: { $in: variants } },
      '-created_date',
      1
    )) || [];
    if (existing.length && existing[0].community_id) {
      return Response.json({ community_id: existing[0].community_id });
    }

    const communityId = generateOpaqueId(16);
    try {
      await base44.asServiceRole.entities.CommunityIdentity.create({
        user_email: email,
        community_id: communityId,
      });
    } catch (error) {
      // Concurrent first call: re-read the winner's id.
      const again = (await base44.asServiceRole.entities.CommunityIdentity.filter(
        { user_email: { $in: variants } },
        '-created_date',
        1
      )) || [];
      if (again.length && again[0].community_id) {
        return Response.json({ community_id: again[0].community_id });
      }
      throw error;
    }

    return Response.json({ community_id: communityId });
  } catch (error) {
    console.error('Error:', error.message, error.stack);
    return Response.json({ error: 'Internal error' }, { status: 500 });
  }
});
