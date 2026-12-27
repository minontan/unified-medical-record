import { createClientFromRequest } from 'npm:@base44/sdk@0.8.25';
import { listAll } from '../../shared/communityAccess.ts';

// SENT-W52 H2/F1: admin-only, idempotent backfill of the PrivateFile upload ledger.
//
// The file ownership check (backend/shared/fileOwnership.ts) requires an upload
// provenance row in PrivateFile. Files uploaded before the ledger existed have no
// such row, so they would be denied (403) after deploy. This function creates
// PrivateFile{file_uri, owner_email, uploaded_at} for every file_uri referenced by
// an existing MedicalDocument (file_uri) or LabResult (source_file_url /
// source_file_urls), using the record's created_by as the owner.
//
// Security notes:
//  - Admin only (auth.me().role === 'admin').
//  - Trusts pre-fix entity records (bounded exposure: only files already
//    referenced by a stored record are registered).
//  - Entries without a file_uri or without a created_by are skipped.
//  - Idempotent: a file_uri that already has a PrivateFile row is left untouched.
//  - Returns counts only (no emails, no storage paths, no rows).
//  - Read rows are paged to exhaustion with a bounded safety cap.
const PAGE_SIZE = 500;
const MAX_PAGES = 100;

function pickFileUris(row) {
  if (!row || typeof row !== 'object') return [];
  const uris = [];
  if (typeof row.file_uri === 'string' && row.file_uri.trim()) {
    uris.push(row.file_uri.trim());
  }
  if (typeof row.source_file_url === 'string' && row.source_file_url.trim()) {
    uris.push(row.source_file_url.trim());
  }
  if (Array.isArray(row.source_file_urls)) {
    for (const value of row.source_file_urls) {
      if (typeof value === 'string' && value.trim()) uris.push(value.trim());
    }
  }
  return uris;
}

Deno.serve(async (req) => {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me();
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });
    if (user.role !== 'admin') return Response.json({ error: 'Admin only' }, { status: 403 });

    let dryRun = false;
    try {
      const body = await req.json();
      dryRun = !!(body && body.dry_run === true);
    } catch (_) {
      dryRun = false;
    }

    const counts = {
      dryRun,
      scannedDocuments: 0,
      scannedLabs: 0,
      candidateFiles: 0,
      created: 0,
      existing: 0,
      skippedMissingOwner: 0,
      failed: 0,
      truncated: false,
    };

    // file_uri -> owner email (first seen wins). Storage paths are kept in memory
    // only and are never returned.
    const candidates = new Map();
    const missingOwnerUris = new Set();

    const collect = (rows, ownerField) => {
      for (const row of rows) {
        const uris = pickFileUris(row);
        if (uris.length === 0) continue;
        const owner = typeof row[ownerField] === 'string' ? row[ownerField].trim() : '';
        for (const uri of uris) {
          if (!owner) {
            missingOwnerUris.add(uri);
            continue;
          }
          if (!candidates.has(uri)) candidates.set(uri, owner);
        }
      }
    };

    const docs = await listAll(
      base44.asServiceRole.entities.MedicalDocument,
      {},
      '-created_date',
      PAGE_SIZE,
      MAX_PAGES
    );
    counts.scannedDocuments = docs.rows.length;
    if (docs.truncated) counts.truncated = true;
    collect(docs.rows, 'created_by');

    const labs = await listAll(
      base44.asServiceRole.entities.LabResult,
      {},
      '-created_date',
      PAGE_SIZE,
      MAX_PAGES
    );
    counts.scannedLabs = labs.rows.length;
    if (labs.truncated) counts.truncated = true;
    collect(labs.rows, 'created_by');

    counts.candidateFiles = candidates.size;
    counts.skippedMissingOwner = Array.from(missingOwnerUris).filter(
      (uri) => !candidates.has(uri)
    ).length;

    for (const [fileUri, ownerEmail] of candidates) {
      try {
        const existing =
          (await base44.asServiceRole.entities.PrivateFile.filter(
            { file_uri: fileUri },
            '-created_date',
            1
          )) || [];
        if (existing.length > 0) {
          counts.existing += 1;
          continue;
        }
        if (dryRun) {
          counts.created += 1;
          continue;
        }
        await base44.asServiceRole.entities.PrivateFile.create({
          file_uri: fileUri,
          owner_email: ownerEmail,
          uploaded_at: new Date().toISOString(),
        });
        counts.created += 1;
      } catch (e) {
        counts.failed += 1;
        console.error('backfillPrivateFiles create failed:', e && e.message);
      }
    }

    return Response.json({ summary: counts });
  } catch (error) {
    console.error('Error:', error.message, error.stack);
    return Response.json({ error: 'Internal error' }, { status: 500 });
  }
});
