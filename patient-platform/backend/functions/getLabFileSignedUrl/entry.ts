import { createClientFromRequest } from 'npm:@base44/sdk@0.8.25';
import { resolveFileAccess } from '../../shared/fileOwnership.ts';

Deno.serve(async (req) => {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me();

    if (!user) {
      return Response.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { file_uri } = await req.json();
    if (!file_uri || typeof file_uri !== 'string') {
      return Response.json({ error: 'file_uri is required' }, { status: 400 });
    }

    // Authorization: the file must have server-side upload provenance and be owned by
    // the caller, or by a patient who granted the caller caregiver read access to the
    // file's category (lab results vs medical documents are gated by their own
    // permission). Shared with extractLabReport via backend/shared/fileOwnership.ts.
    const access = await resolveFileAccess(base44, file_uri, user.email);
    if (!access.authorized) {
      return Response.json({ error: 'Access denied: you do not own this file and no authorized caregiver access was found' }, { status: 403 });
    }

    // Generate a signed URL that expires in 5 minutes (300 seconds)
    const { signed_url } = await base44.asServiceRole.integrations.Core.CreateFileSignedUrl({
      file_uri,
      expires_in: 300,
    });

    return Response.json({ signed_url });
  } catch (error) {
    return Response.json({ error: 'Internal error' }, { status: 500 });
  }
});