// Shared access-control helpers for the patient-platform community/social surface.
// Sentinel W52 fixes:
//   SENT-W52-07  group-scoped posts/comments are readable only by group members
//   SENT-W52-11  author identity is derived server-side from the authenticated user
//   SENT-W52-19  per-user rate limiting for sensitive discovery calls
//   SENT-W52-23  membership lives in SupportGroupMember, not on the public SupportGroup row
//   SENT-W52 F3/M3  identity emails are stored verbatim (as returned by auth.me());
//                     app-code comparisons normalise both sides; RLS snapshots carry
//                     both the verbatim and lowercased forms
//   SENT-W52 F4/F6  every collection read is paged to exhaustion (bounded)
//   SENT-W52 M5  rate limiting fails closed on ledger errors
//   SENT-W52 M6  service-role creates are verified/stamped for created_by(_id)
//
// Imported by backend functions through a relative path (e.g. ../../shared/communityAccess.ts).

const MEMBER_PAGE = 500;
const RATE_LIMIT_PAGE = 100;
// Safety cap for paged reads: 40 pages * 500 rows = 20,000 rows per query.
const MAX_PAGES = 40;

export function normalizePrivacy(privacy) {
  return privacy === "anonymous" ? "anonymous" : "public";
}

// Identity emails used in RLS equality (`{{user.email}}`) or `$in` containment
// must be stored EXACTLY as the platform returns them from auth.me(): the RLS
// rules compare verbatim, so a lowercased value would never match a mixed-case
// auth email. App-code comparisons normalise both sides instead.
export function emailForms(value) {
  if (typeof value !== "string") return [];
  const raw = value.trim();
  if (!raw) return [];
  const lower = raw.toLowerCase();
  return raw === lower ? [raw] : [raw, lower];
}

// Read every row matching a query using the SDK's skip-based paging, bounded by
// maxPages so a function call stays inside its time budget. Returns the rows plus
// a `truncated` flag when the safety cap was hit.
export async function listAll(entityApi, query, sort = "-created_date", pageSize = MEMBER_PAGE, maxPages = MAX_PAGES) {
  const rows = [];
  for (let page = 0; page < maxPages; page += 1) {
    const chunk = (await entityApi.filter(query, sort, pageSize, page * pageSize)) || [];
    rows.push(...chunk);
    if (chunk.length < pageSize) return { rows, truncated: false };
  }
  return { rows, truncated: true };
}

// Derive the public author label from the authenticated user's own profile
// preferences. Client-supplied author_name is never trusted.
export function deriveAuthorName(user, privacy) {
  if (!user) return "Anonymous";
  if (normalizePrivacy(privacy) === "anonymous") return "Anonymous";
  const named = user.privacy_posts === "named" && !user.is_anonymous;
  const candidate = named
    ? String(user.full_name || "").trim()
    : String(user.display_name || "").trim();
  return (candidate || "Anonymous").slice(0, 100);
}

// auth.me() may return only { email, id, role }; resolve the profile fields we
// need (privacy_posts / is_anonymous / full_name / display_name) server-side.
// The auth identity (email / id / role) always wins over the User row so that
// values written for RLS equality stay exactly what auth.me() returned.
export async function loadUserProfile(base44, authUser) {
  if (!authUser) return null;
  const hasProfile =
    typeof authUser.privacy_posts !== "undefined" ||
    typeof authUser.is_anonymous !== "undefined" ||
    typeof authUser.full_name !== "undefined" ||
    typeof authUser.display_name !== "undefined";
  if (hasProfile) return authUser;
  const variants = emailForms(authUser.email);
  if (variants.length === 0) return authUser;
  try {
    const rows =
      (await base44.asServiceRole.entities.User.filter(
        { email: { $in: variants } },
        "-created_date",
        1
      )) || [];
    if (rows.length) return { ...rows[0], ...authUser };
  } catch (_) {
    // fall back to the auth payload
  }
  return authUser;
}

export function generateOpaqueId(byteLength = 16) {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function listGroupMemberRows(base44, groupId, stats = null) {
  if (!groupId) return [];
  try {
    const { rows, truncated } = await listAll(
      base44.asServiceRole.entities.SupportGroupMember,
      { group_id: groupId },
      "-created_date",
      MEMBER_PAGE,
      MAX_PAGES
    );
    if (truncated && stats) stats.truncatedReads += 1;
    return rows;
  } catch (e) {
    console.error("listGroupMemberRows failed for group", groupId, e && e.message);
    if (stats) stats.memberReadFailed += 1;
    return [];
  }
}

// Legacy SupportGroup.member_emails was a comma separated email string. The
// property is retired from the schema, but before the migration runs it may still
// be readable (or absent once the platform drops it) — both cases are handled.
export function legacyMemberEmails(group) {
  if (!group || typeof group.member_emails !== "string") return [];
  const seen = new Set();
  for (const part of group.member_emails.split(",")) {
    const email = part.trim();
    if (email) seen.add(email);
  }
  return Array.from(seen);
}

// Copy the legacy CSV members into SupportGroupMember rows. Idempotent: an
// existing row (any email casing) is left alone. Never swallows failures —
// counts and logs each one for the caller's summary.
export async function migrateLegacyMembers(base44, group, stats = null) {
  const legacy = legacyMemberEmails(group);
  const result = { legacyCount: legacy.length, created: 0, failed: 0 };
  if (!group || !group.id) return result;
  for (const legacyEmail of legacy) {
    try {
      const existing =
        (await base44.asServiceRole.entities.SupportGroupMember.filter(
          { group_id: group.id, user_email: { $in: emailForms(legacyEmail) } },
          "-created_date",
          1
        )) || [];
      if (existing.length) continue;
      await base44.asServiceRole.entities.SupportGroupMember.create({
        group_id: group.id,
        user_email: legacyEmail,
        created_by: legacyEmail,
      });
      result.created += 1;
    } catch (e) {
      result.failed += 1;
      console.error("Legacy member migration failed for group", group.id, e && e.message);
    }
  }
  if (stats) {
    stats.legacyMembersCreated += result.created;
    stats.legacyMembersFailed += result.failed;
  }
  return result;
}

// Returns the list of emails allowed to read a group's discussion. Each email
// appears verbatim (as stored / returned by auth.me()) and lowercased, so the
// `group_member_emails` snapshot matches `{{user.email}}` via `$in` regardless
// of platform casing. On a group that still carries the legacy
// SupportGroup.member_emails CSV the values are migrated into SupportGroupMember
// rows once (idempotent).
export async function getGroupMemberEmails(base44, group, options = {}) {
  const { migrateLegacy = true, stats = null } = options;
  const emails = new Set();
  if (!group || !group.id) return [];
  const rows = await listGroupMemberRows(base44, group.id, stats);
  for (const row of rows) {
    if (row && typeof row.user_email === "string") {
      for (const form of emailForms(row.user_email)) emails.add(form);
    }
  }
  const legacy = legacyMemberEmails(group);
  if (migrateLegacy && rows.length === 0 && legacy.length) {
    for (const legacyEmail of legacy) {
      for (const form of emailForms(legacyEmail)) emails.add(form);
    }
    await migrateLegacyMembers(base44, group, stats);
  }
  // The group creator can always read the group's discussion.
  for (const form of emailForms(group.created_by)) emails.add(form);
  return Array.from(emails);
}

export function isGroupMember(memberEmails, group, user) {
  if (!user || typeof user.email !== "string") return false;
  if (user.role === "admin") return true;
  const email = user.email.trim().toLowerCase();
  if (!email) return false;
  if (
    Array.isArray(memberEmails) &&
    memberEmails.some(
      (value) => typeof value === "string" && value.trim().toLowerCase() === email
    )
  ) {
    return true;
  }
  if (
    group &&
    typeof group.created_by === "string" &&
    group.created_by.trim().toLowerCase() === email
  ) {
    return true;
  }
  return false;
}

// Keep the denormalized group_member_emails snapshot used by the CommunityPost
// / PostComment read RLS in step with the current membership. Every group post
// and comment is visited through paged reads (bounded), and each snapshot is
// fully replaced so stale (departed-member) emails are removed. Failures are
// counted and logged, never swallowed.
export async function syncGroupPostAccess(base44, groupId, memberEmails) {
  const snapshot = Array.isArray(memberEmails) ? memberEmails : [];
  const result = {
    postsUpdated: 0,
    commentsUpdated: 0,
    postsFailed: 0,
    commentsFailed: 0,
    postsTruncated: false,
    commentsTruncated: false,
  };
  if (!groupId) return result;

  const sameSnapshot = (row) =>
    Array.isArray(row && row.group_member_emails) &&
    row.group_member_emails.length === snapshot.length &&
    row.group_member_emails.every((value, index) => value === snapshot[index]);

  const syncEntity = async (entityApi, entityLabel) => {
    const updatedKey = entityLabel === "CommunityPost" ? "postsUpdated" : "commentsUpdated";
    const failedKey = entityLabel === "CommunityPost" ? "postsFailed" : "commentsFailed";
    const truncatedKey = entityLabel === "CommunityPost" ? "postsTruncated" : "commentsTruncated";
    let rows = [];
    try {
      const paged = await listAll(
        entityApi,
        { group_id: groupId },
        "-created_date",
        MEMBER_PAGE,
        MAX_PAGES
      );
      rows = paged.rows;
      result[truncatedKey] = paged.truncated;
      if (paged.truncated) {
        console.error("syncGroupPostAccess truncated", entityLabel, groupId);
      }
    } catch (e) {
      console.error("syncGroupPostAccess read failed", entityLabel, groupId, e && e.message);
      result[failedKey] += 1;
      return;
    }
    for (const row of rows) {
      if (!row || !row.id || sameSnapshot(row)) continue;
      try {
        await entityApi.update(row.id, { group_member_emails: snapshot });
        result[updatedKey] += 1;
      } catch (e) {
        result[failedKey] += 1;
        console.error("syncGroupPostAccess update failed", entityLabel, row.id, e && e.message);
      }
    }
  };

  await syncEntity(base44.asServiceRole.entities.CommunityPost, "CommunityPost");
  await syncEntity(base44.asServiceRole.entities.PostComment, "PostComment");
  return result;
}

// Persistent per-user sliding-window rate limit backed by RateLimitEvent.
// Fails CLOSED: when the ledger cannot be read or written the limit cannot be
// enforced, so the request is denied with a distinct reason/message instead of
// allowing unlimited traffic. Known residual: the read-then-write is not atomic,
// so concurrent requests inside the same window can still pass together.
export async function checkRateLimit(base44, userEmail, action, limit, windowMs) {
  const email = (userEmail || "").trim().toLowerCase();
  const now = Date.now();
  const unavailable = {
    allowed: false,
    retryAfterSeconds: 60,
    reason: "rate_limit_unavailable",
    message: "Rate limiting is temporarily unavailable. Please try again shortly.",
  };
  if (!email) return unavailable;

  let events = [];
  try {
    events =
      (await base44.asServiceRole.entities.RateLimitEvent.filter(
        { user_email: email, action },
        "-occurred_at",
        RATE_LIMIT_PAGE
      )) || [];
  } catch (e) {
    console.error("checkRateLimit ledger read failed:", e && e.message);
    return unavailable;
  }

  const cutoff = now - windowMs;
  const inWindow = [];
  for (const e of events) {
    const t = Date.parse(e && e.occurred_at ? e.occurred_at : "");
    if (Number.isFinite(t) && t > cutoff) inWindow.push(t);
  }
  if (inWindow.length >= limit) {
    const oldest = Math.min(...inWindow);
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil((oldest + windowMs - now) / 1000)),
    };
  }

  try {
    await base44.asServiceRole.entities.RateLimitEvent.create({
      user_email: email,
      action,
      occurred_at: new Date(now).toISOString(),
    });
  } catch (e) {
    console.error("checkRateLimit ledger write failed:", e && e.message);
    return unavailable;
  }

  // Best-effort pruning of events older than 24h.
  const staleBefore = now - 24 * 60 * 60 * 1000;
  for (const e of events) {
    const t = Date.parse(e && e.occurred_at ? e.occurred_at : "");
    if (Number.isFinite(t) && t < staleBefore) {
      try {
        await base44.asServiceRole.entities.RateLimitEvent.delete(e.id);
      } catch (e2) {
        console.error("checkRateLimit prune failed:", e2 && e2.message);
      }
    }
  }
  return { allowed: true, retryAfterSeconds: 0 };
}

// Service-role creates may not honour an explicit created_by / created_by_id.
// If the row returned by the create is not attributed to the caller, stamp it
// immediately with a service-role update so the author update/delete RLS and
// the author UI work either way. Best effort: the error is logged and returned
// to the caller's response.
export async function ensureCreatedBy(base44, entityName, row, authUser) {
  if (!row || !row.id || !authUser) return { row, stamped: false, error: null };
  const email = typeof authUser.email === "string" ? authUser.email.trim() : "";
  const id = typeof authUser.id === "string" ? authUser.id : "";
  const patch = {};
  if (id && row.created_by_id !== id) patch.created_by_id = id;
  if (email && row.created_by !== email) patch.created_by = email;
  if (Object.keys(patch).length === 0) return { row, stamped: false, error: null };
  try {
    await base44.asServiceRole.entities[entityName].update(row.id, patch);
    return { row: { ...row, ...patch }, stamped: true, error: null };
  } catch (e) {
    console.error("ensureCreatedBy failed", entityName, row.id, e && e.message);
    return { row, stamped: false, error: (e && e.message) || "stamp failed" };
  }
}

// Legacy (removed) unsalted email hash, kept ONLY for the one-time migration of
// existing liked_by / reactions values.
export async function legacyHashId(email) {
  if (!email || typeof email !== "string") return null;
  try {
    const buf = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(email.trim().toLowerCase())
    );
    return Array.from(new Uint8Array(buf))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("")
      .slice(0, 16);
  } catch (_) {
    return null;
  }
}
