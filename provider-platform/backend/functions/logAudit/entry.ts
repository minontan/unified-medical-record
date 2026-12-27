import { createClientFromRequest } from 'npm:@base44/sdk@0.8.44';

// Server-side audit trail writer. The browser calls this function instead of
// creating AuditLog rows directly; AuditLog create is service-role only. The
// actor name, actor role, trace id and version are derived from the stored
// records and the authenticated session, never from the request payload.

const ALLOWED_ACTIONS: Record<string, string[]> = {
  Prescription: ['draft_created', 'medication_rows_imported'],
  PrescriptionItem: ['draft_edited', 'review_invalidated', 'review_edits_applied', 'medication_rows_imported'],
  IntakeDocument: ['intake_uploaded', 'intake_quarantined', 'quarantine_resolved'],
  UserProfile: ['profile_updated'],
};
const MAX_DETAILS_LENGTH = 4000;
const MAX_ID_LENGTH = 128;

const asString = (value: unknown, maxLength: number): string =>
  typeof value === 'string' ? value.trim().slice(0, maxLength) : '';

export default async function (req) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me();
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });

    const body = (await req.json()) || {};
    const entityType = asString(body.entity_type, 64);
    const entityId = asString(body.entity_id, MAX_ID_LENGTH);
    const action = asString(body.action, 64);
    const details = typeof body.details === 'string' ? body.details.slice(0, MAX_DETAILS_LENGTH) : '';

    if (!Object.hasOwn(ALLOWED_ACTIONS, entityType)) {
      return Response.json({ error: 'Unsupported audit entity type' }, { status: 400 });
    }
    if (!ALLOWED_ACTIONS[entityType].includes(action)) {
      return Response.json({ error: 'Unsupported audit action' }, { status: 400 });
    }

    const actorName = user.full_name || user.email || 'User';
    const actorRole = user.role === 'admin' ? 'pharmacist' : 'nurse';
    let traceId = 'PROFILE';
    let version = 1;

    if (entityType === 'UserProfile') {
      if (action !== 'profile_updated') {
        return Response.json({ error: 'Unsupported audit action' }, { status: 400 });
      }
    } else {
      if (!/^[a-zA-Z0-9_-]{1,100}$/.test(entityId)) {
        return Response.json({ error: 'A valid record id is required' }, { status: 400 });
      }
      if (entityType === 'IntakeDocument') {
        const intake = await base44.entities.IntakeDocument.get(entityId).catch(() => null);
        if (!intake) return Response.json({ error: 'Intake document not found' }, { status: 404 });
        // The caller must relate to the record: its creator, or a pharmacist/admin.
        if (intake.created_by_id !== user.id && user.role !== 'admin') {
          return Response.json({ error: 'You do not have access to this intake document.' }, { status: 403 });
        }
        traceId = intake.trace_id || '';
      } else {
        // Both Prescription and PrescriptionItem entries are keyed by the
        // prescription id.
        const prescription = await base44.entities.Prescription.get(entityId).catch(() => null);
        if (!prescription) return Response.json({ error: 'Prescription not found' }, { status: 404 });
        // The caller must relate to the record: its creator, or a pharmacist/admin.
        if (prescription.created_by_id !== user.id && user.role !== 'admin') {
          return Response.json({ error: 'You do not have access to this prescription.' }, { status: 403 });
        }
        traceId = prescription.trace_id || '';
        version = Number.isInteger(prescription.version) ? prescription.version : 1;
      }
      if (!traceId) return Response.json({ error: 'The record has no trace id' }, { status: 409 });
    }

    const entry = await base44.asServiceRole.entities.AuditLog.create({
      trace_id: traceId,
      entity_type: entityType,
      entity_id: entityId,
      action,
      actor_name: actorName,
      actor_role: actorRole,
      details,
      version,
    });
    return Response.json({ ok: true, id: entry && entry.id ? entry.id : null });
  } catch (error) {
    return Response.json({ error: error.message }, { status: 500 });
  }
}
