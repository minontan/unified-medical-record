import { createClientFromRequest } from 'npm:@base44/sdk@0.8.25';
import {
  getGroupMemberEmails,
  listGroupMemberRows,
  syncGroupPostAccess,
  emailForms,
} from '../../shared/communityAccess.ts';

// M2 fix: support-group membership mutations mediated server-side.
// SENT-W52-23: membership is stored in SupportGroupMember (server-written, own-rows
// readable) instead of the publicly readable SupportGroup.member_emails string.
// SENT-W52-07: the denormalized group_member_emails snapshot on the group's posts
// and comments is refreshed so the read RLS follows join/leave exactly.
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

    const { group_id, action } = body || {};
    if (!group_id || typeof group_id !== 'string') {
      return Response.json({ error: 'group_id is required' }, { status: 400 });
    }
    if (action !== 'join' && action !== 'leave') {
      return Response.json({ error: 'action must be join or leave' }, { status: 400 });
    }

    const group = await base44.asServiceRole.entities.SupportGroup.get(group_id);
    if (!group) return Response.json({ error: 'Group not found' }, { status: 404 });

    // SENT-W52 F3/M3: the member email is stored verbatim (exactly as
    // auth.me() returns it) because the SupportGroupMember read RLS compares
    // {{user.email}} verbatim; lookups match both casings.
    const userEmail = typeof user.email === 'string' ? user.email.trim() : '';
    if (!userEmail) return Response.json({ error: 'Unauthorized' }, { status: 401 });
    const emailVariants = emailForms(userEmail);

    // One-time migration of the legacy member_emails CSV into SupportGroupMember rows.
    await getGroupMemberEmails(base44, group);

    // SENT-W52 R3-1: a failed member read must never be turned into an empty
    // member list (which would write member_count 0 and wipe every member's
    // read access to the group's posts). Check the read BEFORE mutating.
    const preStats = { memberReadFailed: 0 };
    await listGroupMemberRows(base44, group.id, preStats);
    if (preStats.memberReadFailed > 0) {
      return Response.json({ error: 'Could not read group membership. Please try again.' }, { status: 503 });
    }

    if (action === 'join') {
      const existing = await base44.asServiceRole.entities.SupportGroupMember.filter(
        { group_id: group.id, user_email: { $in: emailVariants } },
        '-created_date',
        1
      );
      if (!existing || existing.length === 0) {
        await base44.asServiceRole.entities.SupportGroupMember.create({
          group_id: group.id,
          user_email: userEmail,
          created_by: userEmail,
        });
      }
    } else {
      const mine = (await base44.asServiceRole.entities.SupportGroupMember.filter(
        { group_id: group.id, user_email: { $in: emailVariants } },
        '-created_date',
        50
      )) || [];
      for (const row of mine) {
        await base44.asServiceRole.entities.SupportGroupMember.delete(row.id);
      }
    }

    const readStats = { memberReadFailed: 0 };
    const memberRows = await listGroupMemberRows(base44, group.id, readStats);
    if (readStats.memberReadFailed > 0) {
      // The change itself is saved; the count/sync will be recomputed on retry.
      return Response.json({ error: 'Could not read group membership. Please try again.' }, { status: 503 });
    }
    await base44.asServiceRole.entities.SupportGroup.update(group.id, {
      member_count: memberRows.length,
    });
    const updated = await base44.asServiceRole.entities.SupportGroup.get(group.id);

    // Current read-access snapshot (rows + group creator, no legacy re-migration).
    const memberEmails = await getGroupMemberEmails(
      base44,
      { ...group, member_emails: '' },
      { migrateLegacy: false, stats: readStats }
    );
    if (readStats.memberReadFailed > 0) {
      return Response.json({ error: 'Could not read group membership. Please try again.' }, { status: 503 });
    }
    const sync = await syncGroupPostAccess(base44, group.id, memberEmails);
    if (sync && (sync.postsFailed || sync.commentsFailed)) {
      console.error(
        'updateSupportGroupMembership: access snapshot sync incomplete',
        group.id,
        'postsFailed=' + sync.postsFailed,
        'commentsFailed=' + sync.commentsFailed
      );
    }

    return Response.json({
      group: updated,
      member_count: memberRows.length,
      sync: {
        postsFailed: (sync && sync.postsFailed) || 0,
        commentsFailed: (sync && sync.commentsFailed) || 0,
      },
    });
  } catch (error) {
    console.error('Error:', error.message, error.stack);
    return Response.json({ error: 'Internal error' }, { status: 500 });
  }
});
