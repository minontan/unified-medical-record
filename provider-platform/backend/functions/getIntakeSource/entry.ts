import { createClientFromRequest } from 'npm:@base44/sdk@0.8.44';
import { resolveIntakeFileAccess } from '../../shared/intakeFileAccess.ts';

export default async function(req) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me();
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });
    const { intake_id } = await req.json();
    if (typeof intake_id !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(intake_id)) return Response.json({ error: 'A valid intake is required' }, { status: 400 });
    const intake = await base44.entities.IntakeDocument.get(intake_id);
    if (!intake) return Response.json({ error: 'Source not found' }, { status: 404 });
    if (!intake.file_uri) return Response.json({ url: intake.file_url || '', file_type: intake.file_type || '' });
    // Upload provenance (card 09 / H1): the file_uri stored on the IntakeDocument
    // row must have an IntakeFile upload-ledger row owned by the caller (or the
    // caller is a pharmacist/admin). A client-created IntakeDocument pointing at
    // an arbitrary private storage URI must never be signed.
    const fileAccess = await resolveIntakeFileAccess(base44, intake.file_uri, user);
    if (!fileAccess.authorized) {
      return Response.json(
        {
          error:
            fileAccess.reason === 'invalid_file'
              ? 'The saved source is not a private intake file.'
              : fileAccess.reason === 'missing_ledger'
                ? 'This saved source is not registered to an intake upload.'
                : 'You do not have access to this source file.',
        },
        { status: 403 }
      );
    }
    const { signed_url } = await base44.asServiceRole.integrations.Core.CreateFileSignedUrl({ file_uri: intake.file_uri, expires_in: 300 });
    return Response.json({ url: signed_url, file_type: intake.file_type || '' });
  } catch (error) {
    return Response.json({ error: error.message }, { status: 500 });
  }
}
