import { base44 } from "@/api/base44Client";

// Opaque per-user community identity for like/reaction lists (SENT-W52-20).
// The identifier is a random 128-bit value issued and stored server-side by the
// getCommunityIdentity backend function — it is never derived from the user's
// email, so public liked_by / reactions values cannot be brute-forced back to an
// email address.
// Back-compat: existing stored liked_by / reactions entries hold the legacy
// unsalted SHA-256(email) prefix. Those entries do not match this id until the
// admin runs the migrateCommunityData function (which rewrites them); a user
// whose old likes/reactions are not migrated simply needs to like/react again.
const identityCache = new Map();

export async function hashId(email) {
  const key = typeof email === "string" ? email.trim().toLowerCase() : "";
  if (!key) return null;
  if (identityCache.has(key)) return identityCache.get(key);
  try {
    const res = await base44.functions.invoke("getCommunityIdentity", {});
    const id = res?.data?.community_id || null;
    if (id) identityCache.set(key, id);
    return id;
  } catch {
    return null;
  }
}
