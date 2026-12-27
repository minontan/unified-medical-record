# Function & Algorithm Manifest

Complete catalog of the two platforms. Paths are repo-relative. Backend functions are TypeScript (`entry.ts`) executing on the managed backend runtime; entity schemas + row-level security live in `backend/entities/*.jsonc`; automations in `backend/workflows/*.jsonc`.

> **GUIDELINE-DEPENDENT** marks surfaces that embed clinical guideline content (classification tables, thresholds, rule parameters, screening protocols). These are **modular by design** — see [`GUIDELINES.md`](GUIDELINES.md) before relying on any guideline-derived behavior.

---

## A) Patient platform

### Entities (33)

| Group | Entities |
|---|---|
| Personal record | `HealthMeasurement`, `LabResult`, `Medication`, `MedicalDocument`, `Appointment`, `WomensHealthLog` (cycle / pregnancy markers & vitals / immunisations), `WearableDataPoint`, `ChildProfile`, `ChildHealthRecord` (incl. email care-transfer flow) |
| Directory & community | `Doctor` (geo-coded), `Pharmacy` (address-based — no coordinate fields), `DiagnosticCentre` (geo-coded), `SupportGroup`, `SupportGroupMember` (membership rows; read = own row or admin), `CommunityPost`, `PostComment`, `CommunityIdentity` (opaque random `community_id` per user), `RateLimitEvent` (service-role-only rate-limit ledger), `Connection` (dual-purpose: friend **and** caregiver link with `relationship` + `caregiver_permissions`; update RLS patient-only, `status`/identity/permission fields field-locked; invitee responds through `respondToConnection`) |
| Clinical intelligence | `ScreeningProtocol` **[GUIDELINE-DEPENDENT]**, `MedicalInsight` (rule-based screening content), `PredictiveModel` (per-user risk scores/trends), `PredictiveInsight` (LLM-generated, dismissible), `MusculoskeletalAssessment` (BMD / sarcopenia / SARC-F inputs) |
| Glossaries | `DrugGlossary` (~18k rows — grounded in `provider-platform/src/data/drug-glossary.json`: 18,272 rows), `ChineseLabGlossary`, `MultilingualLabGlossary` (8 source languages: ms, id, th, vi, km, my, ja, ko — Chinese is the separate `ChineseLabGlossary`; the app itself ships 11 locales), `StandardizedLabTest` |
| Platform | `User` (`is_anonymous`, `allow_discovery`, per-domain privacy flags, `invites_remaining`), `UserHealthProfile` (smoking / APCS / cancer-risk factors), `Notification`, `LlmUsage` (quota ledger — create/update denied even to owner; service-role writes only), `PrivateFile` (upload provenance ledger `file_uri` → `owner_email`, rls all false — written only by `uploadPrivateFile` / `backfillPrivateFiles`) |

### Backend functions (24)

| Function | Trigger | Purpose / notable guards |
|---|---|---|
| `computePredictiveModels` **[GUIDELINE-DEPENDENT]** | workflow on LabResult / HealthMeasurement create | 562 lines; clinical scoring over 12- and 24-month analysis windows, medication-event correlation across a 6-month **pre-event** window, ≥5% relative-change threshold |
| `dailyHealthNotifications` | cron `0 0 * * *` | Full-table scan for critical labs; admin caller required (unauthenticated callers get 401) |
| `extractLabReport` | HTTP | `{file_uri, json_schema, prompt}`; file ownership proven through the `PrivateFile` ledger + per-category caregiver permission (shared `fileOwnership.ts`) BEFORE the signed URL; per-user daily LLM quota; the LLM fetches, the client never sees the URL |
| `getLabFileSignedUrl` | HTTP | `{file_uri}` → 300-s signed URL; `resolveFileAccess` (ledger provenance; own record or accepted, patient-initiated caregiver connection; labs need `lab_results_read`, documents need `medical_documents_read`) |
| `uploadPrivateFile` | HTTP | multipart `file` (≤20 MB) → server-side `UploadPrivateFile` + `PrivateFile` ledger row (`owner_email = caller`); returns `{file_uri}` |
| `backfillPrivateFiles` | HTTP (admin) | idempotent, paged backfill of `PrivateFile` rows from existing `MedicalDocument` / `LabResult` records; `dry_run`; counts only |
| `respondToConnection` | HTTP | invitee accept/decline: caller must be `friend_email`, row must be `pending`; writes only `status` via service role |
| `createConnectionRequest` | HTTP | `{discovery_id, relationship}`: resolves the target server-side, rate-limited (fail-closed ledger), dedupes, creates a `pending` Connection (emails stored verbatim; `ensureCreatedBy` stamping); response omits target email and row id |
| `getCommunityIdentity` | HTTP | issues/returns the caller's random 128-bit `community_id` (opaque like/reaction identity) |
| `createPostComment` | HTTP (auth) | server-derived author + scope snapshot (`group_id`, `group_member_emails`); `ensureCreatedBy` |
| `migrateCommunityData` | HTTP (admin) | idempotent migration: legacy `member_emails` CSV → `SupportGroupMember` rows (CSV cleared only after a clean per-group migration), post/comment scope snapshots, legacy like/reaction hash remap, legacy `group_id` normalisation; paged reads, failure counts surfaced, no record deletion |
| `createCommunityPost` | HTTP | server-derived author/privacy; trust fields server-initialized; scope snapshot from `SupportGroupMember`; `ensureCreatedBy` |
| `updateSupportGroupMembership` | HTTP | `{group_id, action}`; server appends/removes the **caller's** membership row only; resyncs post/comment scope snapshots and reports sync failures |
| `searchUsersForDiscovery` | HTTP | discovery by name; returns opaque `discovery_id` + names only (never emails); `allow_discovery` filter; fail-closed rate limit |
| `getCaregiverPatientData` | HTTP | `{patient_email, data_type}`; patient-initiated provenance check; case-insensitive email comparison; per-type permission |
| `onCaregiverConnectionChange` | workflow on Connection create/update (`relationship=="caregiver"`) | admin caller required; re-reads the DB record; recipients sourced from DB, never the payload |
| `searchDrugGlossary` | HTTP (auth) | `{query, limit=20}`; escaped literal match; per-user rate limit |
| `importDrugGlossary` | HTTP | `{file_url, preview_only}`; fuzzy column matching; SSRF validation (HTTPS only; private/CGNAT ranges blocked) |
| `sendContactMessage` | HTTP | public contact form: 4-layer anti-spam (per-caller 3/15 min + 200/h global backstop, honeypot, <2 s timing check, keyword filter); auto-reply only to the verified signed-in email |
| `generateCardiometabolicInsights` **[GUIDELINE-DEPENDENT]** | HTTP | 441 lines; BP classification (2024 ESC / 2025 AHA tables) + lipid / Lp(a) guidance, CKM framework messaging and KDIGO eGFR (CKD) staging; sentinel-value exclusion |
| `generateMedicalInsights` **[GUIDELINE-DEPENDENT]** | HTTP | Rule engine over profile (age/sex/smoking/APCS/sexual activity) → `MedicalInsight` |
| `generateScreeningRecommendations` **[GUIDELINE-DEPENDENT]** | HTTP | Rule engine over profile against the `ScreeningProtocol` catalogue |
| `generatePredictiveInsights` | HTTP | LLM loop with PII redaction (mirrors `src/lib/piiMasking.js`), daily cap, safe old-insight cleanup |
| `invokeLlm` | HTTP | whitelisted prompt purposes (`translate_lab_terms`, `medication_summary`, `predictive_insights`, ...) built server-side from structured inputs (`shared/llmPrompts.ts`); quota via `LlmUsage` |

### Shared modules (`patient-platform/backend/shared/`)

| Module | Purpose |
|---|---|
| `fileOwnership.ts` | `resolveFileAccess` — `PrivateFile` ledger provenance + own/caregiver per-category permission check (used by `extractLabReport` and `getLabFileSignedUrl`) |
| `communityAccess.ts` | `emailForms` (verbatim+lowercase), `listAll` paged reads, `deriveAuthorName`, `loadUserProfile`, `isGroupMember`, `syncGroupPostAccess` (full-replace snapshot, failures counted), legacy membership migration helpers, `checkRateLimit` (RateLimitEvent ledger, fails closed), `ensureCreatedBy`, `legacyHashId` |
| `llmPrompts.ts` | server-side prompt/schema builders + input limits for `invokeLlm` |

### Workflows (4)

| Workflow | Trigger | Effect |
|---|---|---|
| Caregiver Connection Notifications | entity trigger (Connection, caregiver condition) | invokes `onCaregiverConnectionChange` |
| Daily Health Notifications | cron `0 0 * * *` | invokes `dailyHealthNotifications` |
| Recompute Predictive Models on New Lab Result | entity trigger (LabResult create) | invokes `computePredictiveModels` |
| Recompute Predictive Models on New Measurement | entity trigger (HealthMeasurement create) | invokes `computePredictiveModels` |

### Client lib modules (`patient-platform/src/lib/`, 14)

| Module | Purpose |
|---|---|
| `musculoskeletalEngine.js` **[GUIDELINE-DEPENDENT]** | WHO BMD classification + SARC-F sarcopenia screening |
| `labStatus.js` | One-sided reference-range parser (flags results vs lab-reported reference text; parses whatever ranges the lab prints — no embedded guideline) |
| `piiMasking.js` | PII redaction — applied to insight prompts (`generatePredictiveInsights`) and to extraction outputs in the upload UIs; raw inputs to `extractLabReport`/`invokeLlm` are **not** input-masked |
| `sanitizeHtml.js` | DOM-based allow-list sanitizer for LLM-generated HTML (DOMParser walk; allow-listed tags/attributes; http/https/mailto URLs only; backslash scheme-less href rejected) |
| `multilingualLabTranslation.js` | Script-detection-driven lab translation |
| `chineseLabSeedGlossary.js` | Seed data for the Chinese lab glossary |
| `hashId.js` | Opaque like/reaction identity: asks the server (`getCommunityIdentity`) for a random `community_id` — no SHA-256 of the email client-side |
| `i18n.js` | i18next setup, 11 locales |
| `AuthContext.jsx` | Session/auth context |
| `NavigationTracker.jsx` | Navigation state tracking |
| `app-params.js` | App parameter handling |
| `query-client.js` | TanStack Query client |
| `utils.js` | Shared utilities |
| `PageNotFound.jsx` | 404 route component |

---

## B) Provider platform

### Entities (8)

| Entity | Notes |
|---|---|
| `Resident` | Resident registry with identity fields |
| `IntakeDocument` | Status workflow, `source_hash`, `trace_id`, redacted file URI, `resident_id` link |
| `IntakeFile` | Upload provenance ledger (`file_uri` → `owner_email`), rls all false — written only by `uploadIntakeFile` / `backfillIntakeFiles`; `getIntakeSource` and `extractIntakeScreenshot` require an owned ledger row before minting a signed URL |
| `Prescription` | Eight-state machine: `draft` (default) → `in_review` → `approved` → `printed` → `signed` → `transmitted`, plus `changes_requested` and `void`; version-tracked; `print_count`; attached DOCX fields. Client update/delete denied — every transition goes through server functions (`updatePrescriptionStatus`, `approvePrescription`) that check session role + current state and re-read to verify; create RLS requires `status:"draft"` |
| `PrescriptionItem` | Per-row `approved` / `flags` / `source_raw`; client update/delete denied, `approved` / `approval_date` field-locked; rows written through `updatePrescriptionItems` |
| `AuditLog` | `trace_id`, actor name/role, version — client create denied; written only by server functions (`logAudit`, transitions) with server-derived actor identity |
| `FacilityLocation` | Name/address schema with role-gated access rules; the site list lives as entity **rows** in the deployed app — no site enumeration exists in this repo (the intake UI lists up to 20 live rows) |
| `User` | `role: admin \| user` only |

### Backend functions (9)

| Function | Purpose / notable guards |
|---|---|
| `approvePrescription` | Server-verified `role==='admin'` (= pharmacist) before moving a prescription to `approved`; re-reads to confirm (retry on transient read failure) and writes the audit entry with server-derived identity |
| `updatePrescriptionStatus` | Server-side state machine for `submit_for_review` / `request_changes` / `print` / `void`: role + current-state checks, optimistic re-read → 409 on mismatch, writes the audit entry server-side |
| `updatePrescriptionItems` | Server-side per-item approval/flag updates with role checks (client item writes are denied) |
| `logAudit` | Server-derived actor/role; allow-listed (entity, action) pairs (`Object.hasOwn`); caller must be creator or pharmacist/admin of the referenced record |
| `extractIntakeScreenshot` | OCR via LLM under a strict schema — multi-patient split, verbatim drug-name transcription, no inference; requires an `IntakeFile` ledger row owned by the caller (or admin) for `intake.file_uri`; field-aware national-ID screening (free-text fields only) + structural redaction |
| `getIntakeSource` | ID-validated + `IntakeFile` ledger ownership (creator or admin) → 300-s signed URL |
| `uploadIntakeFile` | multipart `file` (≤20 MB) → server-side `UploadPrivateFile` + `IntakeFile` ledger row (`owner_email = caller`); returns `{file_uri}` |
| `backfillIntakeFiles` | HTTP (admin): idempotent, paged backfill of `IntakeFile` rows from existing `IntakeDocument` records; counts + failures + truncation flag |
| `prescriptionDocument` | Status-gated DOCX generation; first generation restricted to creator-or-pharmacist; 1–200 item bounds; version-keyed reuse of saved file; audit entry; 300-s signed URL |

### Shared modules (`provider-platform/backend/shared/`)

| Module | Purpose |
|---|---|
| `prescriptionDates.ts` | `formatPrescriptionDate` — 3 formats, fixed Asia/Singapore timezone |
| `prescriptionDocx.ts` | `buildPrescriptionDocx` — A4 layout via the Deno `npm:docx@9.5.1` specifier (a runtime import — `docx` is **not** in either platform's `package.json`): logo fetch, blank patient-ID/signature fields, trace-ID footer |
| `nationalId.ts` | field-aware national-ID scan (`assertNoNationalId` skips non-free-text keys: hashes, file URIs, `*_id`, status/role, ISO dates) + structural redaction (`redactNationalIdsInPayload`) |
| `intakeFileAccess.ts` | `isAllowedPrivateFileUri` + `resolveIntakeFileAccess` — `IntakeFile` ledger lookup, owner-or-admin gate (fails closed) |

### Client lib modules (`provider-platform/src/lib/`, 14)

| Module | Purpose |
|---|---|
| `useRole.js` | Acting role derived **server-side** (admin = pharmacist, else nurse) |
| `authReturnTo.js` | Security-centralized redirect validation |
| `glossary.js` | Ranked drug search against `src/data/drug-glossary.json` |
| `intake.js` | Resident-matching rules (never match on empty number/name alone) |
| `audit.js` | Audit-trail helpers |
| `masking.js` | PII masking helpers |
| `medicationText.js` | Medication text normalization |
| `residentIdentity.js` | Resident identity helpers |
| `prescriptionDates.js` | Frontend mirror of the shared date module |
| `app-params.js`, `query-client.js`, `utils.js`, `AuthContext.jsx`, `PageNotFound.jsx` | Platform utilities |

---

## Cross-cutting observations

- **Security posture is the headline theme in both platforms:** server-mediated trust boundaries, service-role-only writes for quota/audit, signed-URL authorization, PII redaction before LLM calls with regex safety nets, SSRF guards, layered anti-spam, server-derived roles.
- **Shared DNA:** 300-second signed URLs; per-user daily LLM quotas; trace/version provenance (explicit in the provider platform, audit-light in the patient platform); dashboard-based git publish flow (never the CLI deploy command).
- **Dependency deltas (see REPO_NOTES):** Vite 6 vs Vite 8 (beta) + nitro beta; `@vitejs/plugin-react` 4.3.4 vs 6.0.5; `react-quill` vs `react-quill-new`; jspdf 4.0 vs 4.2.1; the patient platform adds i18next/react-i18next. The provider DOCX builder imports `docx` via a Deno `npm:` specifier at runtime, not via `package.json`.

*Maintained as the complete catalog of both platforms; every row is traceable to the cited file.*
