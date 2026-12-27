// National-ID (NRIC/FIN) screening. Separators are stripped before scanning and
// no word boundary is required on either side, so an ID embedded in a longer
// token (e.g. "XS1234567D") or written with separators (e.g. "S-1234567-D")
// is caught. Ordinary internal resident numbers that do not look like
// [STFGM] + 7 digits + a letter are not matched.
//
// Mirrors backend/shared/nationalId.ts. Payload screening is field-aware: it
// skips non-free-text identifier fields (hashes, URIs, ids, roles, statuses,
// ISO dates, numbers) so a SHA-256 source_hash or UUID cannot trigger a false
// positive, while free-text values are still scanned.
const NATIONAL_ID_PATTERN = /[STFGM]\d{7}[A-Z]/i;

export const NATIONAL_ID_MESSAGE =
  "Do not enter national ID numbers in this app. Use the nursing home's internal resident number; fill the patient ID in Word locally.";

export const NATIONAL_ID_PERSIST_MESSAGE =
  "Remove national-ID numbers from the entered text before saving. Use only an internal resident number.";

// Keys that never carry a person-entered national ID.
const SKIPPED_PAYLOAD_KEYS = new Set([
  "id",
  "role",
  "status",
  "source_hash",
  "file_hash",
  "file_uri",
  "file_url",
  "source_file_url",
  "source_file_urls",
]);
const ISO_DATE_PATTERN =
  /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
const MAX_PAYLOAD_DEPTH = 12;

export function normalizeForNationalIdScan(value) {
  return String(value ?? "").replace(/[^A-Za-z0-9]+/g, "");
}

export function containsNationalId(value) {
  return NATIONAL_ID_PATTERN.test(normalizeForNationalIdScan(value));
}

function isSkippedPayloadKey(key) {
  const normalized = key.trim().toLowerCase();
  if (SKIPPED_PAYLOAD_KEYS.has(normalized)) return true;
  return normalized.endsWith("_id");
}

function payloadContainsNationalId(value, depth) {
  if (value === null || value === undefined) return false;
  if (typeof value === "string") {
    if (ISO_DATE_PATTERN.test(value.trim())) return false;
    return containsNationalId(value);
  }
  // Numbers, booleans, bigints and symbols are never free text.
  if (typeof value !== "object") return false;
  if (depth >= MAX_PAYLOAD_DEPTH) return false;
  if (Array.isArray(value)) {
    return value.some((item) => payloadContainsNationalId(item, depth + 1));
  }
  for (const [key, item] of Object.entries(value)) {
    if (isSkippedPayloadKey(key)) continue;
    if (payloadContainsNationalId(item, depth + 1)) return true;
  }
  return false;
}

// Field-aware payload screen: walks the payload and scans only free-text values.
export function containsNationalIdInPayload(value) {
  return payloadContainsNationalId(value, 0);
}

export function validateInternalIdentity(header) {
  if (!String(header.resident_name || "").trim()) {
    throw new Error("Resident name is required.");
  }
  if (containsNationalIdInPayload(header)) {
    throw new Error(NATIONAL_ID_MESSAGE);
  }
}
