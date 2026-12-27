import { createClientFromRequest } from 'npm:@base44/sdk@0.8.44';

// Server-side private intake upload with upload-provenance registration.
// The platform generates the file_uri, so the caller cannot choose or reuse
// another user's storage path. The IntakeFile ledger is written with the
// service role and is not client-writable (rls create/read/update/delete are
// all false), which is what getIntakeSource/extractIntakeScreenshot check
// before signing a URL for an IntakeDocument.file_uri.
const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
const MAX_NAME_LEN = 200;
const EXT_BY_TYPE: Record<string, string> = {
  'application/pdf': 'pdf',
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/heic': 'heic',
  'image/heif': 'heif',
};

function safeFileType(rawType: unknown): string {
  return typeof rawType === 'string' && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(rawType) && rawType.length <= 100
    ? rawType
    : 'application/octet-stream';
}

function safeFileName(rawName: unknown, fileType: string): string {
  const base = typeof rawName === 'string' ? rawName.split(/[\\/]/).pop() || '' : '';
  const cleaned = base.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, MAX_NAME_LEN);
  if (cleaned) return cleaned;
  const ext = EXT_BY_TYPE[fileType] || 'bin';
  return `upload-${Date.now()}.${ext}`;
}

export default async function (req) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me();
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });

    let form;
    try {
      form = await req.formData();
    } catch (_) {
      return Response.json({ error: 'Invalid multipart form body' }, { status: 400 });
    }

    const uploaded = form.get('file');
    if (!uploaded || typeof uploaded === 'string') {
      return Response.json({ error: 'file is required' }, { status: 400 });
    }
    if (uploaded.size <= 0) {
      return Response.json({ error: 'file is empty' }, { status: 400 });
    }
    if (uploaded.size > MAX_UPLOAD_BYTES) {
      return Response.json({ error: 'File exceeds the 20 MB upload limit' }, { status: 413 });
    }

    const fileType = safeFileType(uploaded.type);
    const fileName = safeFileName(uploaded.name, fileType);
    const bytes = new Uint8Array(await uploaded.arrayBuffer());

    const stored = await base44.asServiceRole.integrations.Core.UploadPrivateFile({
      file: new File([bytes], fileName, { type: fileType }),
    });
    const file_uri = stored && stored.file_uri;
    if (!file_uri) {
      return Response.json({ error: 'Upload failed' }, { status: 502 });
    }

    // Record upload provenance. If this write fails the file is unusable (both
    // getIntakeSource and extractIntakeScreenshot require a ledger row), so
    // surface an error instead of returning an unregistered file_uri.
    try {
      await base44.asServiceRole.entities.IntakeFile.create({
        file_uri,
        owner_email: user.email,
        file_name: fileName,
        file_type: fileType,
        file_size: bytes.length,
        uploaded_at: new Date().toISOString(),
      });
    } catch (ledgerError) {
      console.error('Intake ledger write failed:', ledgerError.message);
      return Response.json({ error: 'Upload could not be registered' }, { status: 500 });
    }

    return Response.json({ file_uri });
  } catch (error) {
    console.error('Error:', error.message, error.stack);
    return Response.json({ error: 'Internal error' }, { status: 500 });
  }
}
