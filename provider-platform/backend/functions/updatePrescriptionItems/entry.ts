import { createClientFromRequest } from 'npm:@base44/sdk@0.8.44';
import { containsNationalIdInPayload, NATIONAL_ID_PERSIST_MESSAGE } from '../../shared/nationalId.ts';

// Server-side medication-row edits. PrescriptionItem update is service-role
// only, so the browser edits rows through this function. It checks the
// server-derived account role, the stored prescription status and that every
// row belongs to that prescription, then writes only the editable clinical
// fields plus the recomputed validation flags. `approved` / `approval_date`
// are never writable from here.

const EDITABLE_STATUSES = ['draft', 'changes_requested', 'in_review'];
const EDITABLE_FIELDS = [
  'drug_code',
  'drug_name',
  'route',
  'dose',
  'dosage_form',
  'frequency',
  'duration',
  'quantity',
  'uom',
];
const MAX_ITEMS = 200;
const MAX_FIELD_LENGTH = 1000;

const REQUIRED_ITEM_FIELDS: [string, string][] = [
  ['drug_name', 'medicine name'],
  ['route', 'route'],
  ['dose', 'dose'],
  ['frequency', 'frequency'],
];

// Mirrors computeItemFlags in src/lib/audit.js.
function computeItemFlags(item, existingFlags) {
  const flags: string[] = [];
  REQUIRED_ITEM_FIELDS.forEach(([key, label]) => {
    if (!item[key] || String(item[key]).trim() === '') flags.push(`Missing ${label}`);
  });
  if (!String(item.duration || '').trim() && !String(item.quantity || '').trim()) {
    flags.push('Missing duration or quantity');
  }
  const generatedFlags = new Set([
    ...REQUIRED_ITEM_FIELDS.map(([, label]) => `Missing ${label}`),
    'Missing duration',
    'Missing quantity',
    'Missing duration or quantity',
    'Not approved in source system',
    'Missing approval date',
    'No exact drug glossary match — verify name',
  ]);
  (Array.isArray(existingFlags) ? existingFlags : []).forEach((f) => {
    if (f && !generatedFlags.has(f) && !flags.includes(f)) flags.push(f);
  });
  return flags;
}

export default async function (req) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me();
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });

    const body = (await req.json()) || {};
    const prescriptionId = typeof body.prescription_id === 'string' ? body.prescription_id : '';
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(prescriptionId)) {
      return Response.json({ error: 'A valid prescription is required' }, { status: 400 });
    }
    const incoming = Array.isArray(body.items) ? body.items : null;
    if (!incoming) return Response.json({ error: 'A list of medication rows is required' }, { status: 400 });
    if (incoming.length > MAX_ITEMS) {
      return Response.json({ error: `A prescription can hold at most ${MAX_ITEMS} medication rows.` }, { status: 400 });
    }

    const prescription = await base44.entities.Prescription.get(prescriptionId).catch(() => null);
    if (!prescription) return Response.json({ error: 'Prescription not found' }, { status: 404 });
    const isPharmacist = user.role === 'admin';
    const isCreator = !!prescription.created_by_id && prescription.created_by_id === user.id;
    if (!isCreator && !isPharmacist) {
      return Response.json(
        { error: 'Only the intake creator or a pharmacist can edit this prescription.' },
        { status: 403 }
      );
    }
    if (!EDITABLE_STATUSES.includes(prescription.status)) {
      return Response.json(
        { error: 'Medication rows can no longer be edited after pharmacist approval.' },
        { status: 409 }
      );
    }

    const stored = await base44.entities.PrescriptionItem.filter({ prescription_id: prescriptionId }, 'created_date', MAX_ITEMS);
    const storedById = new Map((stored || []).map((row) => [row.id, row]));

    // Screen every incoming field before writing anything, so a rejected row
    // never leaves a partial update behind.
    for (const row of incoming) {
      if (row && typeof row === 'object') {
        const candidate: Record<string, unknown> = {};
        for (const field of EDITABLE_FIELDS) candidate[field] = row[field] ?? '';
        if (containsNationalIdInPayload(candidate)) {
          return Response.json({ error: NATIONAL_ID_PERSIST_MESSAGE }, { status: 400 });
        }
      }
    }

    let updated = 0;
    for (const row of incoming) {
      if (!row || typeof row !== 'object') {
        return Response.json({ error: 'Invalid medication row' }, { status: 400 });
      }
      const rowId = typeof row.id === 'string' ? row.id : '';
      const existing = storedById.get(rowId);
      if (!existing) {
        return Response.json({ error: 'A medication row does not belong to this prescription.' }, { status: 403 });
      }
      const changes: Record<string, string> = {};
      for (const field of EDITABLE_FIELDS) {
        const value = row[field] === undefined || row[field] === null ? '' : String(row[field]);
        if (value.length > MAX_FIELD_LENGTH) {
          return Response.json({ error: 'A medication field is too long.' }, { status: 400 });
        }
        changes[field] = value;
      }
      const flags = computeItemFlags(changes, existing.flags);
      await base44.asServiceRole.entities.PrescriptionItem.update(rowId, { ...changes, flags });
      updated += 1;
    }
    return Response.json({ ok: true, updated });
  } catch (error) {
    return Response.json({ error: error.message }, { status: 500 });
  }
}
