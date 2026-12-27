import { createClientFromRequest } from 'npm:@base44/sdk@0.8.25';
import {
  loadUserProfile,
  normalizePrivacy,
  deriveAuthorName,
  getGroupMemberEmails,
  isGroupMember,
  ensureCreatedBy,
} from '../../shared/communityAccess.ts';

// SENT-W52-11: comments are created only through this server function.
// The author_name / privacy are derived from the authenticated user and any
// mismatching client-supplied author_name is rejected. The entity create RLS
// denies all client creates, so the direct PostComment.create path cannot forge
// an identity or bypass the group membership check.
const MAX_COMMENT_LENGTH = 10000;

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

    const { post_id, content, privacy, author_name } = body || {};
    if (!post_id || typeof post_id !== 'string') {
      return Response.json({ error: 'post_id is required' }, { status: 400 });
    }
    if (!content || typeof content !== 'string' || !content.trim()) {
      return Response.json({ error: 'content is required' }, { status: 400 });
    }
    if (content.length > MAX_COMMENT_LENGTH) {
      return Response.json({ error: 'content too long' }, { status: 400 });
    }
    if (typeof privacy !== 'undefined' && privacy !== null && privacy !== 'public' && privacy !== 'anonymous') {
      return Response.json({ error: 'privacy must be public or anonymous' }, { status: 400 });
    }

    const post = await base44.asServiceRole.entities.CommunityPost.get(post_id);
    if (!post) return Response.json({ error: 'Post not found' }, { status: 404 });

    const user = await loadUserProfile(base44, authUser);
    const privacyVal = normalizePrivacy(privacy);
    const derivedAuthorName = deriveAuthorName(user, privacyVal);

    // SENT-W52-11: client-supplied author_name is never trusted.
    if (typeof author_name === 'string' && author_name.trim() && author_name.trim() !== derivedAuthorName) {
      return Response.json({ error: 'author_name is derived server-side' }, { status: 403 });
    }

    // SENT-W52-07: comments inherit the parent post's group scope, and only
    // current group members may comment on a group post.
    const groupIdVal = typeof post.group_id === 'string' ? post.group_id : '';
    let groupMemberEmails = [];
    if (groupIdVal) {
      const group = await base44.asServiceRole.entities.SupportGroup.get(groupIdVal);
      if (!group) return Response.json({ error: 'Group not found' }, { status: 404 });
      groupMemberEmails = await getGroupMemberEmails(base44, group);
      if (!isGroupMember(groupMemberEmails, group, user)) {
        return Response.json({ error: 'You must join this group before commenting' }, { status: 403 });
      }
    }

    // SENT-W52 F3/M3: created_by uses the auth identity verbatim (never
    // lowercased) so the author RLS comparisons match {{user.email}}.
    const authorEmail = typeof authUser.email === 'string' ? authUser.email.trim() : '';
    if (!authorEmail) return Response.json({ error: 'Unauthorized' }, { status: 401 });

    const created = await base44.asServiceRole.entities.PostComment.create({
      post_id: post.id,
      content: content.trim(),
      privacy: privacyVal,
      author_name: derivedAuthorName,
      group_id: groupIdVal,
      group_member_emails: groupMemberEmails,
      created_by: authorEmail,
      created_by_id: authUser.id,
    });

    // SENT-W52 M6: if the service-role create dropped created_by(_id), stamp it
    // immediately so the author update/delete RLS and author UI keep working.
    const stamp = await ensureCreatedBy(base44, 'PostComment', created, authUser);

    // Keep the post's comments_count server-maintained.
    try {
      const fresh = await base44.asServiceRole.entities.CommunityPost.get(post.id);
      await base44.asServiceRole.entities.CommunityPost.update(post.id, {
        comments_count: ((fresh && fresh.comments_count) || 0) + 1,
      });
    } catch (e) {
      console.error('comments_count update failed:', e.message);
    }

    return Response.json({
      comment: stamp.row,
      ...(stamp.error ? { warning: 'Comment ownership could not be recorded' } : {}),
    });
  } catch (error) {
    console.error('Error:', error.message, error.stack);
    return Response.json({ error: 'Internal error' }, { status: 500 });
  }
});
