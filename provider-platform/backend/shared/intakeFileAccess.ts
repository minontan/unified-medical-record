// Shared upload provenance and authorization for provider intake files.
//
// The IntakeFile entity is a service-role-only upload ledger binding a private
// storage file_uri to the provider user who uploaded it. It is written only by
// the server-side uploadIntakeFile function (and the admin backfillIntakeFiles
// function). A file_uri stored on an IntakeDocument row is NOT proof of upload
// ownership, because any signed-in user can create an IntakeDocument row
// pointing at an arbitrary storage URI.
//
// Used by getIntakeSource and extractIntakeScreenshot so the two functions can
// never drift apart on who may have an intake file signed.

export const MAX_FILE_URI_LENGTH = 2048;
const PRIVATE_FILE_URI_PREFIX = /^private(?:\/\/|\/)/i;
const MAX_LEDGER_ROWS = 20;

// Only a private-storage reference inside this app may be resolved to a signed
// URL; absolute URLs, path traversal and control characters are rejected.
export function isAllowedPrivateFileUri(value: unknown): value is string {
  if (typeof value !== 'string' || !value || value.length > MAX_FILE_URI_LENGTH) return false;
  if (!PRIVATE_FILE_URI_PREFIX.test(value)) return false;
  if (/[\u0000-\u001f\u007f]/.test(value)) return false;
  if (value.includes('..') || value.includes('\\')) return false;
  if (value.includes('?') || value.includes('#')) return false;
  return true;
}

export function normalizeEmail(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

export type IntakeFileAccessReason = 'ok' | 'invalid_file' | 'missing_ledger' | 'not_owner';

export interface IntakeFileAccessResult {
  authorized: boolean;
  /** True when the caller is the recorded uploader of the file. */
  owner: boolean;
  reason: IntakeFileAccessReason;
}

export async function resolveIntakeFileAccess(
  base44: any,
  fileUri: unknown,
  user: any
): Promise<IntakeFileAccessResult> {
  if (!isAllowedPrivateFileUri(fileUri)) {
    return { authorized: false, owner: false, reason: 'invalid_file' };
  }
  const caller = normalizeEmail(user && user.email);
  const isAdmin = !!user && user.role === 'admin';
  if (!caller && !isAdmin) {
    return { authorized: false, owner: false, reason: 'not_owner' };
  }

  // Upload provenance: the file must exist in the server-written upload ledger.
  const ledgerRows = await base44.asServiceRole.entities.IntakeFile.filter(
    { file_uri: fileUri },
    '-created_date',
    MAX_LEDGER_ROWS
  ).catch(() => []);
  const provenRows = (ledgerRows || []).filter(
    (row: any) => row && row.file_uri === fileUri && normalizeEmail(row.owner_email)
  );
  if (provenRows.length === 0) {
    return { authorized: false, owner: false, reason: 'missing_ledger' };
  }

  // Owner: the caller uploaded this file.
  if (caller && provenRows.some((row: any) => normalizeEmail(row.owner_email) === caller)) {
    return { authorized: true, owner: true, reason: 'ok' };
  }

  // Pharmacist (admin) accounts may view any registered intake file.
  if (isAdmin) {
    return { authorized: true, owner: false, reason: 'ok' };
  }

  return { authorized: false, owner: false, reason: 'not_owner' };
}
