import { createClientFromRequest } from 'npm:@base44/sdk@0.8.25';
import {
  generateOpaqueId,
  getGroupMemberEmails,
  listGroupMemberRows,
  migrateLegacyMembers,
  syncGroupPostAccess,
  legacyHashId,
  listAll,
  emailForms,
} from '../../shared/communityAccess.ts';

// One-off, admin-only migration for the Sentinel W52 community changes.
// 1) Copies legacy SupportGroup.member_emails CSV values into SupportGroupMember
//    rows and refreshes member_count + the group_member_emails snapshot on the
//    group's posts/comments (SENT-W52-07 / SENT-W52-23).
// 2) Issues opaque CommunityIdentity ids and rewrites legacy unsalted email hashes
//    in liked_by / reactions to those random ids (SENT-W52-20).
// 3) Backfills group_id / group_member_emails on comments created before group
//    scoping existed.
// Idempotent: safe to re-run.
//
// SENT-W52 H4/F7: clearing the retired SupportGroup.member_emails column is
// reported (counts + failing group ids) instead of swallowed, and a group with
// no membership rows and no readable legacy CSV is counted explicitly
// (legacySourceMissing) so a platform-dropped column is visible in the summary.
// SENT-W52 M4/F6: every collection read is paged to exhaustion (bounded by
// MAX_PAGES); failures are counted in the summary, never swallowed.
const PAGE = 500;
const MAX_PAGES = 40;
const LEGACY_HASH_RE = /^[0-9a-f]{16}$/;

Deno.serve(async (req) => {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me();
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });
    if (user.role !== 'admin') return Response.json({ error: 'Admin only' }, { status: 403 });

    const summary = {
      groups: 0,
      groupsNeedingMigration: 0,
      legacySourceFound: 0,
      legacySourceMissing: 0,
      memberRows: 0,
      memberReadFailed: 0,
      legacyMembersCreated: 0,
      legacyMembersFailed: 0,
      legacyFieldCleared: 0,
      legacyFieldClearFailed: 0,
      legacyFieldClearFailedGroupIds: [],
      postsUpdated: 0,
      commentsUpdated: 0,
      syncFailed: 0,
      truncatedReads: 0,
      identities: 0,
      identitiesCreated: 0,
      identitiesRecased: 0,
      reactionPostsUpdated: 0,
      unmappedTokens: 0,
      commentsBackfillFailed: 0,
    };
    const stats = {
      truncatedReads: 0,
      memberReadFailed: 0,
      legacyMembersCreated: 0,
      legacyMembersFailed: 0,
    };

    // 1) Group membership migration + access snapshot refresh.
    const groupEmailMap = new Map();
    const groupsPaged = await listAll(
      base44.asServiceRole.entities.SupportGroup,
      {},
      '-created_date',
      PAGE,
      MAX_PAGES
    );
    if (groupsPaged.truncated) summary.truncatedReads += 1;
    for (const group of groupsPaged.rows) {
      summary.groups += 1;
      const hasLegacy = typeof group.member_emails === 'string' && !!group.member_emails.trim();
      const legacyFailedBefore = stats.legacyMembersFailed;
      const readFailedBefore = stats.memberReadFailed;
      const rowsBefore = await listGroupMemberRows(base44, group.id, stats);
      if (rowsBefore.length === 0) {
        summary.groupsNeedingMigration += 1;
        if (hasLegacy) {
          summary.legacySourceFound += 1;
        } else {
          // No membership rows and no legacy CSV: either the group is empty or the
          // platform already dropped the retired member_emails column. Counted
          // explicitly so the owner can compare with a pre-deploy export.
          summary.legacySourceMissing += 1;
        }
      } else if (hasLegacy) {
        summary.legacySourceFound += 1;
      }
      // Creates SupportGroupMember rows from the legacy CSV (any remaining rows,
      // idempotent, failures counted in stats).
      if (hasLegacy) {
        await migrateLegacyMembers(base44, group, stats);
      }
      const rows = await listGroupMemberRows(base44, group.id, stats);
      // SENT-W52 R3-1: a failed member read must not become "empty member list"
      // (that would zero member_count and wipe every member's post access).
      const legacyFailed = stats.legacyMembersFailed - legacyFailedBefore;
      const readFailed = stats.memberReadFailed - readFailedBefore;
      if (readFailed > 0) {
        summary.syncFailed += 1;
        if (hasLegacy) {
          summary.legacyFieldClearFailed += 1;
          if (summary.legacyFieldClearFailedGroupIds.length < 50) {
            summary.legacyFieldClearFailedGroupIds.push(group.id);
          }
        }
        console.error('migrateCommunityData: member read failed for group, skipping sync', group.id);
        continue;
      }
      summary.memberRows += rows.length;
      try {
        await base44.asServiceRole.entities.SupportGroup.update(group.id, {
          member_count: rows.length,
        });
      } catch (e) {
        console.error('member_count', group.id, e && e.message);
      }
      // Clear the legacy CSV ONLY when this group migrated cleanly (no member-row
      // creation failures). Otherwise leave the CSV in place so a re-run can
      // recover from a transient error (SENT-W52 NEW-4).
      if (hasLegacy && legacyFailed === 0) {
        try {
          await base44.asServiceRole.entities.SupportGroup.update(group.id, { member_emails: '' });
          summary.legacyFieldCleared += 1;
        } catch (e) {
          summary.legacyFieldClearFailed += 1;
          if (summary.legacyFieldClearFailedGroupIds.length < 50) {
            summary.legacyFieldClearFailedGroupIds.push(group.id);
          }
          console.error('legacy member_emails clear failed for group', group.id, e && e.message);
        }
      } else if (hasLegacy) {
        summary.legacyFieldClearFailed += 1;
        if (summary.legacyFieldClearFailedGroupIds.length < 50) {
          summary.legacyFieldClearFailedGroupIds.push(group.id);
        }
        console.error(
          'legacy member_emails left in place for group',
          group.id,
          'legacyFailed=' + legacyFailed,
          'readFailed=' + readFailed
        );
      }
      const emails = await getGroupMemberEmails(
        base44,
        { ...group, member_emails: '' },
        { migrateLegacy: false, stats }
      );
      groupEmailMap.set(group.id, emails);
      const synced = await syncGroupPostAccess(base44, group.id, emails);
      summary.postsUpdated += synced.postsUpdated;
      summary.commentsUpdated += synced.commentsUpdated;
      summary.syncFailed += synced.postsFailed + synced.commentsFailed;
      if (synced.postsTruncated || synced.commentsTruncated) summary.truncatedReads += 1;
    }
    summary.memberReadFailed += stats.memberReadFailed;
    summary.legacyMembersCreated += stats.legacyMembersCreated;
    summary.legacyMembersFailed += stats.legacyMembersFailed;
    summary.truncatedReads += stats.truncatedReads;

    // 2) Opaque community identities + legacy hash rewrite.
    const usersPaged = await listAll(
      base44.asServiceRole.entities.User,
      {},
      '-created_date',
      PAGE,
      MAX_PAGES
    );
    if (usersPaged.truncated) summary.truncatedReads += 1;
    const users = usersPaged.rows || [];
    const legacyToNew = new Map();
    for (const u of users) {
      if (!u || typeof u.email !== 'string' || !u.email.trim()) continue;
      // SENT-W52 F3/M3: store the identity email verbatim (as auth.me() returns
      // it); the CommunityIdentity read RLS compares {{user.email}} verbatim.
      const email = u.email.trim();
      const variants = emailForms(email);
      // Legacy hashes were computed from the lowercased email.
      const legacy = await legacyHashId(email);
      let identity =
        (await base44.asServiceRole.entities.CommunityIdentity.filter(
          { user_email: { $in: variants } },
          '-created_date',
          1
        )) || [];
      let communityId = identity.length ? identity[0].community_id : null;
      if (identity.length && identity[0].user_email !== email) {
        try {
          await base44.asServiceRole.entities.CommunityIdentity.update(identity[0].id, {
            user_email: email,
          });
          summary.identitiesRecased += 1;
        } catch (e) {
          console.error('identity recase failed', identity[0].id, e && e.message);
        }
      }
      if (!communityId) {
        communityId = generateOpaqueId(16);
        try {
          await base44.asServiceRole.entities.CommunityIdentity.create({
            user_email: email,
            community_id: communityId,
          });
          summary.identitiesCreated += 1;
        } catch (e) {
          identity =
            (await base44.asServiceRole.entities.CommunityIdentity.filter(
              { user_email: { $in: variants } },
              '-created_date',
              1
            )) || [];
          communityId = identity.length ? identity[0].community_id : null;
        }
      }
      if (communityId) {
        summary.identities += 1;
        if (legacy) legacyToNew.set(legacy, communityId);
      }
    }

    const postsPaged = await listAll(
      base44.asServiceRole.entities.CommunityPost,
      {},
      '-created_date',
      PAGE,
      MAX_PAGES
    );
    if (postsPaged.truncated) summary.truncatedReads += 1;
    const posts = postsPaged.rows || [];
    for (const post of posts) {
      let changed = false;
      // SENT-W52 NEW-9: legacy posts without a string group_id got scope '' from the
      // read rule; normalise the stored field so the rule matches deterministically.
      let scopePatch: Record<string, any> = {};
      if (typeof post.group_id !== 'string') {
        scopePatch = { group_id: '', group_member_emails: [] };
        changed = true;
      }
      let likedBy = post.liked_by;
      if (typeof likedBy === 'string' && likedBy) {
        const tokens = likedBy.split(',').map((t) => t.trim()).filter(Boolean);
        const mapped = [];
        for (const t of tokens) {
          const n = legacyToNew.get(t);
          if (n) {
            mapped.push(n);
          } else {
            mapped.push(t);
            if (LEGACY_HASH_RE.test(t)) summary.unmappedTokens += 1;
          }
        }
        const next = Array.from(new Set(mapped)).join(',');
        if (next !== likedBy) {
          likedBy = next;
          changed = true;
        }
      }
      let reactions = post.reactions;
      if (typeof reactions === 'string' && reactions) {
        try {
          const parsed = JSON.parse(reactions);
          let reactionsChanged = false;
          for (const emoji of Object.keys(parsed || {})) {
            const entry = parsed[emoji];
            if (!entry || !Array.isArray(entry.users)) continue;
            const mapped = [];
            for (const t of entry.users) {
              const n = legacyToNew.get(t);
              if (n) {
                mapped.push(n);
              } else {
                mapped.push(t);
                if (LEGACY_HASH_RE.test(t)) summary.unmappedTokens += 1;
              }
            }
            const deduped = Array.from(new Set(mapped));
            const same =
              deduped.length === entry.users.length &&
              deduped.every((v, i) => v === entry.users[i]);
            if (!same) {
              parsed[emoji] = { ...entry, users: deduped, count: deduped.length };
              reactionsChanged = true;
            }
          }
          if (reactionsChanged) {
            reactions = JSON.stringify(parsed);
            changed = true;
          }
        } catch (_) {
          // Malformed reactions payload: leave untouched.
        }
      }
      if (changed) {
        try {
          await base44.asServiceRole.entities.CommunityPost.update(post.id, {
            liked_by: likedBy,
            reactions,
            ...scopePatch,
          });
          summary.reactionPostsUpdated += 1;
        } catch (e) {
          console.error('post', post.id, e && e.message);
        }
      }
    }

    // 3) Backfill comments created before group_id existed: every comment inherits
    //    its parent post's scope (group_id + member snapshot; empty for community).
    for (const post of posts) {
      const groupId = typeof post.group_id === 'string' ? post.group_id : '';
      const emails = groupId ? (groupEmailMap.get(groupId) || []) : [];
      let comments = [];
      try {
        const paged = await listAll(
          base44.asServiceRole.entities.PostComment,
          { post_id: post.id },
          '-created_date',
          PAGE,
          MAX_PAGES
        );
        comments = paged.rows;
        if (paged.truncated) summary.truncatedReads += 1;
      } catch (e) {
        summary.commentsBackfillFailed += 1;
        console.error('comments read', post.id, e && e.message);
        continue;
      }
      for (const comment of comments) {
        const currentGroupId = typeof comment.group_id === 'string' ? comment.group_id : '';
        const hasSnapshot = Array.isArray(comment.group_member_emails);
        if (currentGroupId !== groupId || !hasSnapshot) {
          try {
            await base44.asServiceRole.entities.PostComment.update(comment.id, {
              group_id: groupId,
              group_member_emails: emails,
            });
            summary.commentsUpdated += 1;
          } catch (e) {
            summary.commentsBackfillFailed += 1;
            console.error('comment', comment.id, e && e.message);
          }
        }
      }
    }

    return Response.json({ summary });
  } catch (error) {
    console.error('Error:', error.message, error.stack);
    return Response.json({ error: 'Internal error' }, { status: 500 });
  }
});
