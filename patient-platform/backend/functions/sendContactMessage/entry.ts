import { createClientFromRequest } from 'npm:@base44/sdk@0.8.23';

const ADMIN_EMAIL = "admin@example.org";
const FORWARD_EMAIL = "admin@example.org"; // configure: destination for forwarded contact submissions

// In-memory rate limit store: { key -> [timestamps] } — globalThis-pinned so the
// limit survives sandbox hot-reloads (previously it silently reset).
const rateLimitStore = (globalThis.__umrContactRateLimitStore ??= new Map());
const RATE_LIMIT = 3;           // max submissions per caller key
const RATE_WINDOW_MS = 15 * 60 * 1000; // per 15 minutes

// Server-side global send cap — the authoritative volume bound.
// The public contact form is intentionally open to anonymous visitors, and a
// backend function has no platform-verified client IP, so the per-caller key
// for anonymous visitors is only a soft bucket derived from request headers.
// The total number of emails this function can send per window is capped
// regardless of how many distinct keys a caller invents.
const globalSendLog = (globalThis.__umrContactGlobalSendLog ??= []);
// SENT-W52 F9/L4: raised from 30 to 200/hour so a single caller cannot lock
// the public contact form for everyone for an hour. Kept as a high-volume
// backstop only; the per-caller limit above remains the primary control.
const GLOBAL_RATE_LIMIT = 200;         // max sends per window across all callers
const GLOBAL_RATE_WINDOW_MS = 60 * 60 * 1000; // per hour

// Input bounds
const MAX_NAME_LEN = 200;
const MAX_EMAIL_LEN = 254;
const MAX_SUBJECT_LEN = 200;
const MAX_MESSAGE_LEN = 5000;
// Conservative, newline-free address check (also blocks mail-header injection).
const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[A-Za-z]{2,}$/;

// Spam keywords (case-insensitive)
const SPAM_KEYWORDS = [
  "casino", "viagra", "crypto", "bitcoin", "click here", "free money",
  "make money fast", "loan offer", "investment opportunity", "seo service",
  "buy followers", "cheap meds", "payday loan",
];

function isRateLimited(key) {
  const now = Date.now();

  // Keep the map bounded: drop stale keys when it grows.
  if (rateLimitStore.size > 500) {
    for (const [k, timestamps] of rateLimitStore) {
      const fresh = timestamps.filter(t => now - t < RATE_WINDOW_MS);
      if (fresh.length === 0) rateLimitStore.delete(k);
      else rateLimitStore.set(k, fresh);
    }
  }

  const timestamps = (rateLimitStore.get(key) || []).filter(t => now - t < RATE_WINDOW_MS);
  if (timestamps.length >= RATE_LIMIT) return true;
  timestamps.push(now);
  rateLimitStore.set(key, timestamps);
  return false;
}

// Returns true when the global send budget is exhausted; otherwise records one
// send against the budget.
function isGlobalRateLimited() {
  const now = Date.now();
  while (globalSendLog.length > 0 && now - globalSendLog[0] >= GLOBAL_RATE_WINDOW_MS) {
    globalSendLog.shift();
  }
  if (globalSendLog.length >= GLOBAL_RATE_LIMIT) return true;
  globalSendLog.push(now);
  return false;
}

function containsSpam(text) {
  const lower = text.toLowerCase();
  return SPAM_KEYWORDS.some(kw => lower.includes(kw));
}

function escapeHtml(str) {
  return String(str || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#039;");
}

function oneLine(str) {
  return String(str || "").replace(/[\r\n]+/g, " ").trim();
}

Deno.serve(async (req) => {
  try {
    const base44 = createClientFromRequest(req);

    // Platform-verified identity when the visitor is signed in (SDK-conveyed
    // token, never a client-supplied field). Null for a signed-out request:
    // auth.me() rejects for anonymous callers (e.g. "This app is private"), so
    // every auth failure is treated as signed-out — this endpoint is public.
    let user = null;
    try {
      user = await base44.auth.me();
    } catch {
      user = null;
    }

    // Client IP from headers (informational only — see rate-limit note below)
    const ip =
      req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
      req.headers.get("x-real-ip") ||
      "unknown";

    // Layer 2a: per-caller rate limiting.
    // Signed-in callers are keyed on the platform-verified account id/email.
    // Anonymous visitors (public form) fall back to the header-derived IP as a
    // soft bucket; the global cap below bounds total volume regardless of
    // header spoofing.
    const rateLimitKey = user ? `user:${user.id || user.email}` : `ip:${ip}`;
    if (isRateLimited(rateLimitKey)) {
      return Response.json(
        { error: "Too many messages sent. Please wait 15 minutes before trying again." },
        { status: 429 }
      );
    }

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return Response.json({ error: "Invalid request body." }, { status: 400 });
    }
    const { name, email, subject, message, _hp, _ts } = body;

    // Layer 2b: Honeypot — if filled, silently succeed (don't reveal detection)
    if (_hp && _hp.length > 0) {
      return Response.json({ success: true });
    }

    // Layer 2c: Timing check — reject if client-side timestamp is less than 2s from now
    if (_ts && Date.now() - _ts < 2000) {
      return Response.json({ success: true }); // silent drop
    }

    // Basic validation
    if (
      typeof name !== "string" ||
      typeof email !== "string" ||
      typeof message !== "string" ||
      !name.trim() ||
      !email.trim() ||
      !message.trim()
    ) {
      return Response.json({ error: "Name, email and message are required." }, { status: 400 });
    }

    const nameStr = name.trim();
    const emailStr = email.trim();
    const subjectStr = typeof subject === "string" ? subject.trim() : "";

    if (
      nameStr.length > MAX_NAME_LEN ||
      emailStr.length > MAX_EMAIL_LEN ||
      subjectStr.length > MAX_SUBJECT_LEN ||
      message.length > MAX_MESSAGE_LEN
    ) {
      return Response.json({ error: "One or more fields are too long." }, { status: 400 });
    }

    if (!EMAIL_RE.test(emailStr)) {
      return Response.json({ error: "Please provide a valid email address." }, { status: 400 });
    }

    // Layer 2d: Spam keyword detection
    if (containsSpam(nameStr) || containsSpam(message) || containsSpam(subjectStr)) {
      return Response.json({ error: "Your message was flagged as spam. Please remove any promotional content." }, { status: 400 });
    }

    // Server-side global send cap (checked after validation so malformed /
    // honeypot requests never consume the shared budget).
    if (isGlobalRateLimited()) {
      return Response.json(
        { error: "Too many messages sent. Please wait before trying again." },
        { status: 429 }
      );
    }

    const safeSubject = oneLine(subjectStr) || "General Query";
    const safeName = oneLine(nameStr);

    const adminEmailBody = `
<div style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">
  <h2 style="color: #1d4ed8;">New Contact Enquiry — Unified Medical Record</h2>
  <table style="width:100%; border-collapse: collapse; margin-top: 16px;">
    <tr><td style="padding: 8px; font-weight: bold; color: #475569;">Name</td><td style="padding: 8px; color: #0f172a;">${escapeHtml(nameStr)}</td></tr>
    <tr style="background:#f8fafc"><td style="padding: 8px; font-weight: bold; color: #475569;">Email</td><td style="padding: 8px; color: #0f172a;">${escapeHtml(emailStr)}</td></tr>
    <tr><td style="padding: 8px; font-weight: bold; color: #475569;">Subject</td><td style="padding: 8px; color: #0f172a;">${escapeHtml(subjectStr || "Not specified")}</td></tr>
    <tr style="background:#f8fafc"><td style="padding: 8px; font-weight: bold; color: #475569; vertical-align: top;">Message</td><td style="padding: 8px; color: #0f172a; white-space: pre-wrap;">${escapeHtml(message)}</td></tr>
    <tr><td style="padding: 8px; font-weight: bold; color: #475569;">Client IP</td><td style="padding: 8px; color: #94a3b8; font-size:12px;">${escapeHtml(ip)}</td></tr>
  </table>
  <p style="margin-top: 24px; font-size: 12px; color: #94a3b8;">Sent via Unified Medical Record contact form</p>
</div>
    `.trim();

    // Send to admin + forward in parallel. Both recipients are configured
    // constants, never caller-supplied.
    await Promise.all([
      base44.asServiceRole.integrations.Core.SendEmail({
        to: ADMIN_EMAIL,
        from_name: "Unified Medical Record Contact Form",
        subject: `[Unified Medical Record Enquiry] ${safeSubject} — from ${safeName}`,
        body: adminEmailBody,
      }),
      base44.asServiceRole.integrations.Core.SendEmail({
        to: FORWARD_EMAIL,
        from_name: "Unified Medical Record Contact Form",
        subject: `[Unified Medical Record Enquiry] ${safeSubject} — from ${safeName}`,
        body: adminEmailBody,
      }),
    ]);

    // Auto-reply ONLY to the caller's own platform-verified address.
    // Anonymous submissions are never answered at a caller-supplied address,
    // so this endpoint cannot be used as a relay to attacker-chosen inboxes.
    const verifiedEmail = typeof user?.email === "string" ? user.email.trim().toLowerCase() : "";
    if (verifiedEmail && emailStr.toLowerCase() === verifiedEmail) {
      await base44.asServiceRole.integrations.Core.SendEmail({
        to: user.email,
        from_name: "Unified Medical Record Team",
        subject: "We've received your message — Unified Medical Record",
        body: `
<div style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">
  <h2 style="color: #1d4ed8;">Thanks for reaching out, ${escapeHtml(nameStr)}!</h2>
  <p style="color: #475569; line-height: 1.6;">We've received your message and our team will get back to you within 1–2 business days.</p>
  <div style="background: #f0f9ff; border-left: 4px solid #1d4ed8; padding: 16px; margin: 20px 0; border-radius: 4px;">
    <p style="margin: 0; font-weight: bold; color: #1e3a5f;">Your message:</p>
    <p style="margin: 8px 0 0; color: #475569; white-space: pre-wrap;">${escapeHtml(message)}</p>
  </div>
  <p style="color: #475569; line-height: 1.6;">In the meantime, feel free to explore the Unified Medical Record platform and take control of your health journey.</p>
  <p style="color: #94a3b8; font-size: 12px; margin-top: 24px;">The Unified Medical Record Team · A MedNex Pte Ltd project</p>
</div>
      `.trim(),
      });
    }

    return Response.json({ success: true });
  } catch (error) {
    return Response.json({ error: 'Internal error' }, { status: 500 });
  }
});
