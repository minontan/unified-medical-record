import { base44 } from "@/api/base44Client";
import { makeTraceId, logAudit, computeItemFlags } from "@/lib/audit";
import { containsNationalId, containsNationalIdInPayload, validateInternalIdentity, NATIONAL_ID_PERSIST_MESSAGE } from "@/lib/residentIdentity";
import { singaporeToday } from "@/lib/prescriptionDates";

async function sha256(buffer) {
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function hashFile(file) {
  return sha256(await file.arrayBuffer());
}

export async function hashString(text) {
  return sha256(new TextEncoder().encode(text));
}

export function medicationFromExtract(m = {}) {
  return {
    drug_code: m.drug_code || "",
    drug_name: m.drug_name || "",
    route: m.route || "",
    dose: m.dosage || "",
    dosage_form: m.dosage_form || "",
    frequency: m.frequency || "",
    duration: m.duration || "",
    quantity: m.quantity || "",
    uom: m.uom || "",
    source_raw: m,
    flags: [],
  };
}

function normalizeName(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

// Facility names come from OCR / free-text entry, so compare them trimmed,
// whitespace-collapsed and case-insensitively; otherwise "HOME A" and "Home A"
// create two resident records for the same person.
function normalizeFacility(value) {
  return String(value || "")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

// Match an existing resident only on (facility + internal resident number) AND a
// matching stored name. A number that exists in the facility under a different
// name is treated as a collision and blocks the save instead of attaching the
// prescription to the wrong resident.
async function upsertResident(header) {
  const identifier = String(header.identifier || "").trim();
  const facility = String(header.facility || "").trim();
  const facilityKey = normalizeFacility(facility);
  const residentName = normalizeName(header.resident_name);
  // Never match different residents by an empty number or by name alone.
  if (identifier) {
    const allCandidates = await base44.entities.Resident.filter({ identifier });
    const candidates = (allCandidates || []).filter((r) => normalizeFacility(r.facility) === facilityKey);
    const sameName = candidates.filter((r) => normalizeName(r.name) === residentName);
    if (sameName.length === 1) return sameName[0];
    if (sameName.length > 1) {
      throw new Error(
        `More than one resident record in ${facility} matches internal resident number ${identifier} and name ${header.resident_name}. Ask an administrator to merge the duplicate records before saving.`
      );
    }
    if (candidates.length > 0) {
      throw new Error(
        `Internal resident number ${identifier} is already used in ${facility} by a resident with a different name (${candidates[0].name}). Check the internal resident number, the resident name and the facility before saving.`
      );
    }
  }
  return base44.entities.Resident.create({
    name: header.resident_name,
    identifier,
    facility,
    ward: header.ward || "",
    bed: header.bed || "",
  });
}

// Field-aware screen: skips non-free-text identifier fields (source_hash,
// file_uri, ids, roles, statuses, ISO dates, numbers) so a SHA-256 hash or
// UUID cannot false-positive, while free-text values are still scanned.
function assertNoNationalId(payload) {
  if (containsNationalIdInPayload(payload ?? null)) {
    throw new Error(NATIONAL_ID_PERSIST_MESSAGE);
  }
}

export async function createPrescriptionFromVerifiedIntake(intake, { traceId, header, medications }) {
  validateInternalIdentity(header);
  // Screen the WHOLE payload (header + medication rows), not just the header,
  // so the quarantine-resolve path applies the same rule as the intake path.
  assertNoNationalId({ header, medications: medications || [] });
  const locations = await base44.entities.FacilityLocation.filter({ name: header.facility }, "name", 1);
  if (!locations.length) throw new Error("Choose a location for the prescription address.");
  const resident = await upsertResident(header);
  await base44.entities.IntakeDocument.update(intake.id, { resident_id: resident.id, status: "verified" });

  const prescription = await base44.entities.Prescription.create({
    resident_id: resident.id,
    trace_id: traceId,
    pso_number: header.pso_number || "",
    status: "draft",
    version: 1,
    prescription_date: header.prescription_date || singaporeToday(),
    facility: locations[0].name,
    facility_address: locations[0].address,
    ward: header.ward || resident.ward || "",
    bed: header.bed || resident.bed || "",
    date_of_birth: header.date_of_birth || "",
    gender: header.gender || "",
    drug_allergy: header.drug_allergy || "",
    intake_id: intake.id,
    print_count: 0,
  });
  await logAudit({
    traceId,
    entityType: "Prescription",
    entityId: prescription.id,
    action: "draft_created",
    details: `${medications.length} medication row(s) from ${intake.source_type}`,
  });

  if (medications.length > 0) {
    await base44.entities.PrescriptionItem.bulkCreate(
      medications.map((m) => ({
        prescription_id: prescription.id,
        drug_code: m.drug_code || "",
        drug_name: m.drug_name || "",
        route: m.route || "",
        dose: m.dose || "",
        dosage_form: m.dosage_form || "",
        frequency: m.frequency || "",
        duration: m.duration || "",
        quantity: m.quantity || "",
        uom: m.uom || "",
        source_raw: m.source_raw || {},
        flags: computeItemFlags(m),
      }))
    );
    await logAudit({
      traceId,
      entityType: "PrescriptionItem",
      entityId: prescription.id,
      action: "medication_rows_imported",
      details: `${medications.length} row(s) imported`,
    });
  }
  return prescription;
}

// The pending IntakeDocument is created by the upload screen right after the
// private upload so OCR can resolve the file by record id instead of trusting a
// caller-supplied file_uri.
async function loadPendingIntake(intakeId) {
  if (typeof intakeId !== "string" || !/^[a-zA-Z0-9_-]{1,100}$/.test(intakeId)) {
    throw new Error("This upload is out of date. Reload the app, select the file again and retry.");
  }
  const me = await base44.auth.me().catch(() => null);
  const intake = await base44.entities.IntakeDocument.get(intakeId).catch(() => null);
  if (!intake) throw new Error("The uploaded document could not be found. Select the file again and retry.");
  if (!me || (intake.created_by_id !== me.id && me.role !== "admin")) {
    throw new Error("You do not have access to this uploaded document.");
  }
  if (intake.status !== "pending") throw new Error("This uploaded document has already been processed.");
  return intake;
}

export async function createPrescriptionFromIntake({ data, quarantine = false, quarantineReason = "", intakeId = null }) {
  if (!quarantine) validateInternalIdentity(data.header);
  assertNoNationalId(data);
  if (containsNationalId(quarantineReason)) throw new Error(NATIONAL_ID_PERSIST_MESSAGE);
  if (!quarantine && !data.header.facility) throw new Error("Choose a location for the prescription address.");

  const pendingIntake = intakeId ? await loadPendingIntake(intakeId) : null;
  const traceId = pendingIntake?.trace_id || makeTraceId();
  const intakeFields = {
    source_type: data.source_type,
    file_url: data.file_url || "",
    file_uri: data.file_uri || "",
    file_type: data.file_type || "",
    source_hash: data.source_hash || "",
    status: quarantine ? "quarantined" : "verified",
    pso_number: data.header.pso_number || "",
    resident_name_detected: data.header.resident_name || "",
    resident_id_detected: data.header.identifier || "",
    created_on: data.header.created_on || "",
    remarks: quarantine ? quarantineReason : data.header.remarks || "",
    extracted_data: data.extracted_data || {},
    trace_id: traceId,
  };
  let intake;
  if (pendingIntake) {
    const updated = await base44.entities.IntakeDocument.update(pendingIntake.id, intakeFields);
    intake = updated && updated.id ? updated : { ...pendingIntake, ...intakeFields };
  } else {
    intake = await base44.entities.IntakeDocument.create(intakeFields);
  }
  await logAudit({
    traceId,
    entityType: "IntakeDocument",
    entityId: intake.id,
    action: quarantine ? "intake_quarantined" : "intake_uploaded",
    details: quarantine ? `Quarantined: ${quarantineReason}` : `Source: ${data.source_type}`,
  });
  if (quarantine) return { traceId, intake };

  const prescription = await createPrescriptionFromVerifiedIntake(intake, {
    traceId,
    header: data.header,
    medications: data.medications,
  });
  return { traceId, intake, prescription };
}
