import { createClientFromRequest } from 'npm:@base44/sdk@0.8.25';
import {
  loadUserProfile,
  normalizePrivacy,
  deriveAuthorName,
  getGroupMemberEmails,
  isGroupMember,
  ensureCreatedBy,
} from '../../shared/communityAccess.ts';

// M5 fix: community post creation mediated server-side so trust fields
// (liked_by / reactions / likes_count / comments_count) can NEVER be forged
// in the create payload — they are always initialized empty.
// SENT-W52-11: authorship is derived server-side from the authenticated user;
// a client-supplied author_name that does not match is rejected.
// SENT-W52-07: group posts are only accepted from current group members and
// carry a server-written snapshot of the group's member emails for the read RLS.
const CATEGORIES = ['journey', 'lifestyle', 'nutrition', 'exercise', 'mental_health', 'medication', 'tips', 'question', 'success_story'];
const CONDITIONS = ['hypertension', 'diabetes', 'hyperlipidaemia'];

Deno.serve(async (req) => {
  try {
    const base44 = createClientFromRequest(req);
    const authUser = await base44.auth.me();
    if (!authUser) return Response.json({ error: 'Unauthorized' }, { status: 401 });

    let body;
    try {
      body = await req.json();
    } catch (_) {
      return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
    }

    const { title, content, category, conditions, privacy, author_name, group_id } = body || {};

    if (!title || typeof title !== 'string' || !title.trim()) {
      return Response.json({ error: 'title is required' }, { status: 400 });
    }
    if (!content || typeof content !== 'string' || !content.trim()) {
      return Response.json({ error: 'content is required' }, { status: 400 });
    }
    if (title.length > 200) return Response.json({ error: 'title too long' }, { status: 400 });
    if (content.length > 20000) return Response.json({ error: 'content too long' }, { status: 400 });
    if (typeof privacy !== 'undefined' && privacy !== null && privacy !== 'public' && privacy !== 'anonymous') {
      return Response.json({ error: 'privacy must be public or anonymous' }, { status: 400 });
    }

    const user = await loadUserProfile(base44, authUser);
    const privacyVal = normalizePrivacy(privacy);
    const derivedAuthorName = deriveAuthorName(user, privacyVal);

    // SENT-W52-11: client-supplied author_name is never trusted.
    if (typeof author_name === 'string' && author_name.trim() && author_name.trim() !== derivedAuthorName) {
      return Response.json({ error: 'author_name is derived server-side' }, { status: 403 });
    }

    const categoryVal = CATEGORIES.includes(category) ? category : 'journey';
    const conditionsVal = Array.isArray(conditions)
      ? conditions.filter((c) => CONDITIONS.includes(c)).slice(0, 3)
      : [];
    const groupIdVal = typeof group_id === 'string' ? group_id.slice(0, 100) : '';

    // SENT-W52-07: membership is checked server-side before accepting a group post,
    // and the member-email snapshot is written server-side for the read RLS.
    let groupMemberEmails = [];
    if (groupIdVal) {
      const group = await base44.asServiceRole.entities.SupportGroup.get(groupIdVal);
      if (!group) return Response.json({ error: 'Group not found' }, { status: 404 });
      groupMemberEmails = await getGroupMemberEmails(base44, group);
      if (!isGroupMember(groupMemberEmails, group, user)) {
        return Response.json({ error: 'You must join this group before posting' }, { status: 403 });
      }
    }

    // SENT-W52-11: the entity create RLS denies all client creates; this
    // service-role write is the only creation path and sets every trust field.
    // SENT-W52 F3/M3: created_by uses the auth identity verbatim (never
    // lowercased) so the author RLS comparisons match {{user.email}}.
    const authorEmail = typeof authUser.email === 'string' ? authUser.email.trim() : '';
    if (!authorEmail) return Response.json({ error: 'Unauthorized' }, { status: 401 });

    const created = await base44.asServiceRole.entities.CommunityPost.create({
      title: title.trim(),
      content,
      category: categoryVal,
      conditions: conditionsVal,
      privacy: privacyVal,
      author_name: derivedAuthorName,
      group_id: groupIdVal,
      group_member_emails: groupMemberEmails,
      liked_by: '',
      likes_count: 0,
      reactions: '{}',
      comments_count: 0,
      created_by: authorEmail,
      created_by_id: authUser.id,
    });

    // SENT-W52 M6: if the service-role create dropped created_by(_id), stamp it
    // immediately so the author update/delete RLS and author UI keep working.
    const stamp = await ensureCreatedBy(base44, 'CommunityPost', created, authUser);

    return Response.json({
      post: stamp.row,
      ...(stamp.error ? { warning: 'Post ownership could not be recorded' } : {}),
    });
  } catch (error) {
    console.error('Error:', error.message, error.stack);
    return Response.json({ error: 'Internal error' }, { status: 500 });
  }
});
