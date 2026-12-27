import { createClientFromRequest } from 'npm:@base44/sdk@0.8.44';
import { isAllowedPrivateFileUri } from '../../shared/intakeFileAccess.ts';

// One-off, admin-only, idempotent backfill of the IntakeFile upload ledger for
// intake files uploaded before uploadIntakeFile existed.
//
// Deploy order (card 09 / H1):
//   1. deploy the new entities/functions (IntakeFile, uploadIntakeFile, the
//      updated getIntakeSource and extractIntakeScreenshot)
//   2. run backfillIntakeFiles as an admin account
//   3. users can view their pre-existing intake source files again
//
// Before the backfill runs, a legacy intake file has no IntakeFile row and the
// two functions return 403 for it (fail-closed). This trusts the pre-existing
// IntakeDocument row: file_uri must be a private-storage reference and the
// record creator (created_by) must be a real user email. Returns counts only.
const PAGE = 500;
const MAX_PAGES = 40;
const MAX_LEDGER_ROWS = 20;

export default async function (req) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me();
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });
    if (user.role !== 'admin') return Response.json({ error: 'Admin only' }, { status: 403 });

    // Page through ALL intake documents (not one page): an older intake whose
    // file was never registered would stay 403 forever (SENT-W52 NEW-3/N1).
    let intakes: any[] = [];
    let hitCap = true;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const chunk =
        (await base44.asServiceRole.entities.IntakeDocument.list('-created_date', PAGE, page * PAGE)) || [];
      intakes = intakes.concat(chunk);
      if (chunk.length === 0) {
        hitCap = false;
        break;
      }
    }
    const summary = {
      scanned: 0,
      created: 0,
      alreadyRegistered: 0,
      skipped: 0,
      failed: 0,
      truncated: false,
    };
    const seen = new Set<string>();

    for (const intake of intakes) {
      if (!intake) continue;
      summary.scanned += 1;
      const fileUri = intake.file_uri;
      const ownerEmail = typeof intake.created_by === 'string' ? intake.created_by.trim() : '';
      if (!isAllowedPrivateFileUri(fileUri) || !ownerEmail) {
        summary.skipped += 1;
        continue;
      }
      if (seen.has(fileUri)) {
        summary.alreadyRegistered += 1;
        continue;
      }
      seen.add(fileUri);

      const existing = await base44.asServiceRole.entities.IntakeFile.filter(
        { file_uri: fileUri },
        '-created_date',
        MAX_LEDGER_ROWS
      ).catch(() => []);
      if ((existing || []).length > 0) {
        summary.alreadyRegistered += 1;
        continue;
      }

      try {
        await base44.asServiceRole.entities.IntakeFile.create({
          file_uri: fileUri,
          owner_email: ownerEmail,
          file_type: intake.file_type || '',
          uploaded_at: intake.created_date || new Date().toISOString(),
        });
        summary.created += 1;
      } catch (e) {
        summary.failed += 1;
        console.error('backfillIntakeFiles: create failed for intake', intake.id, e && e.message);
      }
    }

    // Signal truncation when the safety cap stopped the read before an empty page
    // (also true if the platform caps a page below PAGE, so we never hit an empty page).
    summary.truncated = hitCap;
    return Response.json(summary);
  } catch (error) {
    return Response.json({ error: error.message }, { status: 500 });
  }
}
