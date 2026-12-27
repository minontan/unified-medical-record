import { createClientFromRequest } from 'npm:@base44/sdk@0.8.44';
import { containsNationalId, NATIONAL_ID_PERSIST_MESSAGE } from '../../shared/nationalId.ts';

// Server-side enforcement of the prescription state machine. Prescription
// update is service-role only, so every status change goes through here (or
// approvePrescription) and is checked against the server-derived account role
// and the stored current status. The audit entry is written with the
// server-verified identity.
//
// Documented states: draft -> in_review -> approved -> printed -> signed ->
// transmitted, plus changes_requested and void. This function owns the
// submit / request-changes / print / void transitions; approvePrescription
// owns in_review -> approved.

const VOIDABLE_STATUSES = ['draft', 'in_review', 'changes_requested', 'approved'];
const MAX_NOTES_LENGTH = 2000;
const MAX_VOID_REASON_LENGTH = 1000;

export default async function (req) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me();
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });

    const body = (await req.json()) || {};
    const prescriptionId = typeof body.prescription_id === 'string' ? body.prescription_id : '';
    const action = typeof body.action === 'string' ? body.action : '';
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(prescriptionId)) {
      return Response.json({ error: 'A valid prescription is required' }, { status: 400 });
    }
    if (!['submit_for_review', 'request_changes', 'print', 'void'].includes(action)) {
      return Response.json({ error: 'Unsupported prescription action' }, { status: 400 });
    }

    const prescription = await base44.entities.Prescription.get(prescriptionId).catch(() => null);
    if (!prescription) return Response.json({ error: 'Prescription not found' }, { status: 404 });
    if (prescription.status === 'void') {
      return Response.json({ error: 'A void prescription cannot be changed.' }, { status: 409 });
    }

    const isPharmacist = user.role === 'admin';
    const isCreator = !!prescription.created_by_id && prescription.created_by_id === user.id;
    const currentVersion = Number.isInteger(prescription.version) ? prescription.version : 1;
    const actorName = user.full_name || user.email || 'User';
    const actorRole = isPharmacist ? 'pharmacist' : 'nurse';
    const writeAudit = (auditAction: string, details: string, version: number) =>
      base44.asServiceRole.entities.AuditLog.create({
        trace_id: prescription.trace_id,
        entity_type: 'Prescription',
        entity_id: prescriptionId,
        action: auditAction,
        actor_name: actorName,
        actor_role: actorRole,
        details,
        version,
      });

    // Optimistic guard (L1): the state machine is read-then-write and the SDK
    // offers no conditional update, so a concurrent transition (approve vs
    // request changes, double print) can win after our write. Re-read the row
    // and verify the resulting status equals the one requested; on mismatch
    // return 409 and write no audit entry.
    const updateStatus = async (patch: Record<string, any>, expectedStatus: string) => {
      await base44.asServiceRole.entities.Prescription.update(prescriptionId, patch);
      // Retry the verification read: a transient read error must not be reported
      // as a conflict for a write that already succeeded (SENT-W52 NEW-6).
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const verified = await base44.asServiceRole.entities.Prescription.get(prescriptionId).catch(() => null);
        if (verified) return verified.status === expectedStatus;
      }
      console.warn('updatePrescriptionStatus: verification read unavailable for', prescriptionId);
      return true;
    };
    const statusConflict = () =>
      Response.json(
        { error: 'This prescription was changed by someone else. Reload it and try again.' },
        { status: 409 }
      );

    if (action === 'submit_for_review') {
      if (!isCreator && !isPharmacist) {
        return Response.json(
          { error: 'Only the intake creator or a pharmacist can submit this prescription for review.' },
          { status: 403 }
        );
      }
      if (!['draft', 'changes_requested'].includes(prescription.status)) {
        return Response.json(
          { error: 'Only a draft or a prescription with requested changes can be submitted for review.' },
          { status: 409 }
        );
      }
      const newVersion = prescription.status === 'changes_requested' ? currentVersion + 1 : currentVersion;
      const submitted = await updateStatus({ status: 'in_review', version: newVersion }, 'in_review');
      if (!submitted) return statusConflict();
      await writeAudit(
        'submitted_for_review',
        newVersion > currentVersion
          ? `Resubmitted as version ${newVersion} after requested changes`
          : 'Submitted for pharmacist review',
        newVersion
      );
      return Response.json({ ok: true, status: 'in_review', version: newVersion });
    }

    if (action === 'request_changes') {
      if (!isPharmacist) {
        return Response.json({ error: 'Only pharmacist accounts can request changes.' }, { status: 403 });
      }
      if (prescription.status !== 'in_review') {
        return Response.json(
          { error: 'Only prescriptions in pharmacist review can have changes requested.' },
          { status: 409 }
        );
      }
      const notes = typeof body.notes === 'string' ? body.notes.trim() : '';
      if (!notes) return Response.json({ error: 'Describe the changes the nurse must make.' }, { status: 400 });
      if (notes.length > MAX_NOTES_LENGTH) {
        return Response.json({ error: `Requested changes must be ${MAX_NOTES_LENGTH} characters or fewer.` }, { status: 400 });
      }
      if (containsNationalId(notes)) {
        return Response.json({ error: NATIONAL_ID_PERSIST_MESSAGE }, { status: 400 });
      }
      const changesRequested = await updateStatus(
        { status: 'changes_requested', review_notes: notes },
        'changes_requested'
      );
      if (!changesRequested) return statusConflict();
      await writeAudit('changes_requested', notes, currentVersion);
      return Response.json({ ok: true, status: 'changes_requested' });
    }

    if (action === 'print') {
      if (!isCreator && !isPharmacist) {
        return Response.json(
          { error: 'Only the intake creator or a pharmacist can print this prescription.' },
          { status: 403 }
        );
      }
      if (!['approved', 'printed'].includes(prescription.status)) {
        return Response.json(
          { error: 'Only a pharmacist-approved prescription can be printed.' },
          { status: 409 }
        );
      }
      const printCount = (Number.isInteger(prescription.print_count) ? prescription.print_count : 0) + 1;
      const printed = await updateStatus({ status: 'printed', print_count: printCount }, 'printed');
      if (!printed) return statusConflict();
      await writeAudit(
        'printed',
        `Controlled print — copy ${printCount} of pharmacist-approved version ${currentVersion}`,
        currentVersion
      );
      return Response.json({ ok: true, status: 'printed', print_count: printCount });
    }

    // action === 'void'
    if (!isCreator && !isPharmacist) {
      return Response.json(
        { error: 'Only the intake creator or a pharmacist can void this prescription.' },
        { status: 403 }
      );
    }
    if (!VOIDABLE_STATUSES.includes(prescription.status)) {
      return Response.json({ error: 'This prescription can no longer be voided.' }, { status: 409 });
    }
    const voidReason = typeof body.void_reason === 'string' ? body.void_reason.trim() : '';
    if (!voidReason) return Response.json({ error: 'A reason is required to void a prescription.' }, { status: 400 });
    if (voidReason.length > MAX_VOID_REASON_LENGTH) {
      return Response.json({ error: `The void reason must be ${MAX_VOID_REASON_LENGTH} characters or fewer.` }, { status: 400 });
    }
    if (containsNationalId(voidReason)) {
      return Response.json({ error: NATIONAL_ID_PERSIST_MESSAGE }, { status: 400 });
    }
    const voided = await updateStatus({ status: 'void', void_reason: voidReason }, 'void');
    if (!voided) return statusConflict();
    await writeAudit('voided', voidReason, currentVersion);
    return Response.json({ ok: true, status: 'void' });
  } catch (error) {
    return Response.json({ error: error.message }, { status: 500 });
  }
}
