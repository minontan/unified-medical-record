// National-ID (NRIC/FIN) screening shared by the backend functions.
// Mirrors src/lib/residentIdentity.js so the browser and the server apply the
// same rule: separators are stripped before scanning, and no word boundary is
// required on either side, so an ID embedded in a longer token (e.g.
// "XS1234567D") or written with separators (e.g. "S-1234567-D") is caught.
//
// Payload screening is field-aware. Non-free-text identifier fields (file
// hashes, storage URIs, record ids, roles, statuses, ISO dates, numbers) are
// skipped, because a boundary-less pattern would otherwise match random hex
// digests (for example the SHA-256 source_hash of an uploaded file) and block
// legitimate intakes. Free-text values (names, remarks, notes, medication
// names, OCR text) are still scanned.

const NATIONAL_ID_PATTERN = /[STFGM]\d{7}[A-Z]/i;

export const NATIONAL_ID_PERSIST_MESSAGE =
  "Remove national-ID numbers from the entered text before saving. Use only an internal resident number.";

// Same shape as the scan, but keeps separators inside the match so the matched
// span can be replaced without touching the surrounding text. The separator
// class mirrors the scan's "strip every non-alphanumeric character" rule, so
// anything containsNationalId() flags is also redacted.
const NATIONAL_ID_REDACTION_PATTERN = /[STFGM](?:[^A-Za-z0-9]*\d){7}[^A-Za-z0-9]*[A-Z]/gi;

// Keys that never carry a person-entered national ID and whose values (hashes,
// URIs, ids, roles, statuses) can accidentally match the boundary-less pattern.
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

export function normalizeForNationalIdScan(value: unknown): string {
  return String(value ?? "").replace(/[^A-Za-z0-9]+/g, "");
}

export function containsNationalId(value: unknown): boolean {
  return NATIONAL_ID_PATTERN.test(normalizeForNationalIdScan(value));
}

function isSkippedPayloadKey(key: string): boolean {
  const normalized = key.trim().toLowerCase();
  if (SKIPPED_PAYLOAD_KEYS.has(normalized)) return true;
  return normalized.endsWith("_id");
}

function payloadContainsNationalId(value: unknown, depth: number): boolean {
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
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (isSkippedPayloadKey(key)) continue;
    if (payloadContainsNationalId(item, depth + 1)) return true;
  }
  return false;
}

// Field-aware payload screen: walks the payload and scans only free-text values.
export function containsNationalIdInPayload(value: unknown): boolean {
  return payloadContainsNationalId(value, 0);
}

export function redactNationalIds(value: unknown): string {
  return String(value ?? "").replace(NATIONAL_ID_REDACTION_PATTERN, "[redacted]");
}

// Structural redaction for OCR/LLM output: only string values are rewritten, so
// JSON punctuation between fields can never be consumed by a match.
export function redactNationalIdsInPayload<T>(value: T): T {
  if (typeof value === "string") return redactNationalIds(value) as unknown as T;
  if (Array.isArray(value)) return value.map((item) => redactNationalIdsInPayload(item)) as unknown as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = redactNationalIdsInPayload(item);
    }
    return out as unknown as T;
  }
  return value;
}
