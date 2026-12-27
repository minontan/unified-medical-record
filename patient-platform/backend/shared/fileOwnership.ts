// Shared ownership resolution for privately stored files.
//
// Used by both getLabFileSignedUrl and extractLabReport so the two functions can
// never drift apart on who may read a private file.
//
// A private file is accessible only when BOTH conditions hold:
//
//   1. Upload provenance: the file_uri has a row in the PrivateFile upload ledger.
//      PrivateFile is a service-role-only entity written only by the server-side
//      uploadPrivateFile function, which performs the storage upload itself and
//      records the authenticated caller as the owner. A file_uri stored on an
//      entity record (MedicalDocument.file_uri, LabResult.source_file_url(s)) is
//      NOT proof of ownership, because a user can create their own records pointing
//      at any storage URI.
//
//   2. Access: either the ledger owner is the caller, or the ledger owner is a
//      patient who invited the caller (patient-initiated: Connection.user_email is
//      the patient) and the connection is accepted with the read permission for the
//      category the patient's records assign to the file:
//        - LabResult.source_file_url / source_file_urls -> 'lab_results_read'
//        - MedicalDocument.file_uri                      -> 'medical_documents_read'
//      Each category is gated by its own permission; a documents-only caregiver
//      cannot reach lab files and vice versa.
//
// SENT-W52 F4: the caregiver Connection scan is pinned to the caller and the
// patient's record scans are paged to exhaustion (bounded) instead of reading an
// app-wide first page capped at 500 rows.

import { emailForms, listAll } from './communityAccess.ts';

export type FileCategory = 'lab_result' | 'medical_document';

export interface FileAccessResult {
  authorized: boolean;
  /** True when the caller is the recorded uploader of the file. */
  owner: boolean;
  /** Categories the caller may read (empty when owner matches). */
  categories: FileCategory[];
}

const PERMISSION_BY_CATEGORY: Record<FileCategory, string> = {
  lab_result: 'lab_results_read',
  medical_document: 'medical_documents_read',
};

const PAGE_SIZE = 500;
// Safety cap: 40 pages * 500 rows = 20,000 rows per collection.
const MAX_PAGES = 40;
const MAX_LEDGER_ROWS = 20;

function normEmail(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function labMatches(labs: any[], fileUri: string): boolean {
  return (labs || []).some((r) =>
    r && (r.source_file_url === fileUri ||
      (Array.isArray(r.source_file_urls) && r.source_file_urls.includes(fileUri)))
  );
}

function docMatches(docs: any[], fileUri: string): boolean {
  return (docs || []).some((d) => d && d.file_uri === fileUri);
}

export async function resolveFileAccess(
  base44: any,
  fileUri: string,
  callerEmail: string
): Promise<FileAccessResult> {
  const deny: FileAccessResult = { authorized: false, owner: false, categories: [] };
  const caller = normEmail(callerEmail);
  if (typeof fileUri !== 'string' || !fileUri || !caller) return deny;
  const callerForms = emailForms(callerEmail);

  // 1. Upload provenance: the file must exist in the server-written upload ledger.
  const ledgerRows = await base44.asServiceRole.entities.PrivateFile.filter(
    { file_uri: fileUri },
    '-created_date',
    MAX_LEDGER_ROWS
  );
  const provenRows = (ledgerRows || []).filter(
    (r) => r && r.file_uri === fileUri && normEmail(r.owner_email)
  );
  if (provenRows.length === 0) return deny;

  // 2. Owner: the caller uploaded this file.
  if (provenRows.some((r) => normEmail(r.owner_email) === caller)) {
    return { authorized: true, owner: true, categories: [] };
  }

  // 3. Caregiver: the patient who uploaded the file invited the caller.
  // The scan is pinned to the caller (both email casings) and uses the
  // user-scoped client so Connection read RLS applies, then pages to exhaustion.
  const ownerRawEmails: string[] = [];
  for (const row of provenRows) {
    const raw = typeof row.owner_email === 'string' ? row.owner_email.trim() : '';
    if (raw && !ownerRawEmails.includes(raw)) ownerRawEmails.push(raw);
  }
  if (ownerRawEmails.length === 0) return deny;

  const callerConns = await listAll(
    base44.entities.Connection,
    {
      relationship: 'caregiver',
      status: 'accepted',
      $or: [
        { friend_email: { $in: callerForms } },
        { caregiver_email: { $in: callerForms } },
      ],
    },
    '-created_date',
    PAGE_SIZE,
    MAX_PAGES
  );
  if (callerConns.truncated) {
    console.error('resolveFileAccess: caregiver connection scan truncated at the page cap');
  }
  const caregiverConns = (callerConns.rows || []).filter(
    (c) => c && (normEmail(c.friend_email) === caller || normEmail(c.caregiver_email) === caller)
  );

  for (const patientRawEmail of ownerRawEmails) {
    const patientEmail = normEmail(patientRawEmail);
    const patientForms = emailForms(patientRawEmail);
    const conn = caregiverConns.find(
      (c) =>
        // Provenance check: the patient must have initiated the connection
        // (user_email === patient). A caregiver cannot self-declare access to a
        // patient's private files by creating a Connection row.
        normEmail(c.user_email) === patientEmail &&
        (!c.patient_email || normEmail(c.patient_email) === patientEmail)
    );
    if (!conn) continue;

    const permissions = Array.isArray(conn.caregiver_permissions) ? conn.caregiver_permissions : [];
    if (permissions.length === 0) continue;

    const [patientLabs, patientDocs] = await Promise.all([
      listAll(
        base44.asServiceRole.entities.LabResult,
        { created_by: { $in: patientForms } },
        '-created_date',
        PAGE_SIZE,
        MAX_PAGES
      ),
      listAll(
        base44.asServiceRole.entities.MedicalDocument,
        { created_by: { $in: patientForms } },
        '-created_date',
        PAGE_SIZE,
        MAX_PAGES
      ),
    ]);
    if (patientLabs.truncated || patientDocs.truncated) {
      console.error('resolveFileAccess: patient record scan truncated at the page cap');
    }

    const matched: FileCategory[] = [];
    if (labMatches(patientLabs.rows, fileUri)) matched.push('lab_result');
    if (docMatches(patientDocs.rows, fileUri)) matched.push('medical_document');

    // Gate each matched category by its own permission.
    const permitted = matched.filter((category) =>
      permissions.includes(PERMISSION_BY_CATEGORY[category])
    );
    if (permitted.length > 0) {
      return { authorized: true, owner: false, categories: permitted };
    }
  }

  return deny;
}
