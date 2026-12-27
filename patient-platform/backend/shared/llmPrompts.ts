// Server-side prompt templates for invokeLlm (SENT-W52-25).
//
// The client never supplies raw prompt text or a response schema. It supplies
// a whitelisted `purpose` plus structured `input`, which is validated against
// a strict per-purpose schema and rendered into a fixed prompt template here.
// Anything outside the whitelist is rejected.

export const MAX_TERMS = 50;
export const MAX_TERM_CHARS = 80;
export const MAX_TERMS_TOTAL_CHARS = 4000;
export const MAX_MEDICATIONS = 100;
export const MAX_MED_CHARS = 160;
export const MAX_DATE_CHARS = 40;

// Language code -> human-readable label for lab-term translation.
// 'zh' is the Chinese glossary path; the rest mirror the multilingual glossary.
export const TRANSLATION_LANGUAGES: Record<string, string> = {
  zh: 'Chinese',
  ms: 'Malay',
  id: 'Indonesian',
  th: 'Thai',
  vi: 'Vietnamese',
  km: 'Khmer',
  my: 'Myanmar',
  ja: 'Japanese',
  ko: 'Korean',
};

export type LlmTemplate = {
  prompt: string;
  response_json_schema?: Record<string, unknown>;
};

export class TemplateInputError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = 'TemplateInputError';
    this.status = status;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function optionalText(value: unknown, field: string, maxChars: number): string {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string') throw new TemplateInputError(`${field} must be a string`);
  const trimmed = value.trim();
  if (trimmed.length > maxChars) throw new TemplateInputError(`${field} exceeds ${maxChars} characters`);
  return trimmed;
}

function requiredText(value: unknown, field: string, maxChars: number): string {
  const text = optionalText(value, field, maxChars);
  if (!text) throw new TemplateInputError(`${field} is required`);
  return text;
}

// Structured dates only (ISO-ish date / datetime strings). Free text is not
// accepted so nothing besides a date can reach the prompt body.
function optionalDate(value: unknown, field: string): string {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string') throw new TemplateInputError(`${field} must be a string`);
  const trimmed = value.trim();
  if (trimmed.length > MAX_DATE_CHARS) throw new TemplateInputError(`${field} is too long`);
  if (!/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.test(trimmed)) {
    throw new TemplateInputError(`${field} must be an ISO date`);
  }
  return trimmed;
}

function formatMonthYear(isoDate: string): string {
  if (!isoDate) return '';
  const date = new Date(isoDate);
  if (Number.isNaN(date.getTime())) return isoDate.slice(0, 10);
  return new Intl.DateTimeFormat('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' }).format(date);
}

function buildTranslateLabTerms(input: Record<string, unknown>): LlmTemplate {
  const termsRaw = input.terms;
  if (!Array.isArray(termsRaw) || termsRaw.length === 0) {
    throw new TemplateInputError('terms must be a non-empty array');
  }
  if (termsRaw.length > MAX_TERMS) {
    throw new TemplateInputError(`terms exceeds ${MAX_TERMS} entries`);
  }
  const terms: string[] = [];
  let totalChars = 0;
  for (const termRaw of termsRaw) {
    if (typeof termRaw !== 'string') throw new TemplateInputError('terms must contain strings');
    const term = termRaw.trim();
    if (!term) continue;
    if (term.length > MAX_TERM_CHARS) throw new TemplateInputError(`each term must be at most ${MAX_TERM_CHARS} characters`);
    totalChars += term.length;
    if (totalChars > MAX_TERMS_TOTAL_CHARS) throw new TemplateInputError(`terms exceed ${MAX_TERMS_TOTAL_CHARS} characters`);
    terms.push(term);
  }
  if (terms.length === 0) throw new TemplateInputError('terms must be a non-empty array');

  const languageCode = typeof input.language === 'string' ? input.language.trim().toLowerCase() : 'zh';
  const languageLabel = TRANSLATION_LANGUAGES[languageCode];
  if (!languageLabel) throw new TemplateInputError('language is not supported');

  const prompt = `You are a medical terminology translator. Translate these ${languageLabel} lab test terms into their standard English clinical equivalents.
Return a JSON object where each key is the original term and the value is an object with "english" (English name) and "category" (lab panel category such as Haematology, Liver Function, Renal Function, Lipid Profile, Biochemistry, Thyroid, Immunology, Urinalysis, etc).
Terms to translate: ${JSON.stringify(terms)}
Return ONLY the JSON object, no explanation.`;

  return {
    prompt,
    response_json_schema: {
      type: 'object',
      additionalProperties: {
        type: 'object',
        properties: { english: { type: 'string' }, category: { type: 'string' } },
      },
    },
  };
}

function buildMedicationSummary(input: Record<string, unknown>): LlmTemplate {
  const activeRaw = input.active === undefined ? [] : input.active;
  const ceasedRaw = input.ceased === undefined ? [] : input.ceased;
  if (!Array.isArray(activeRaw)) throw new TemplateInputError('active must be an array');
  if (!Array.isArray(ceasedRaw)) throw new TemplateInputError('ceased must be an array');
  if (activeRaw.length > MAX_MEDICATIONS) throw new TemplateInputError(`active exceeds ${MAX_MEDICATIONS} entries`);
  if (ceasedRaw.length > MAX_MEDICATIONS) throw new TemplateInputError(`ceased exceeds ${MAX_MEDICATIONS} entries`);
  if (activeRaw.length + ceasedRaw.length === 0) throw new TemplateInputError('at least one medication is required');

  const activeLines: string[] = [];
  for (const item of activeRaw) {
    if (!isPlainObject(item)) throw new TemplateInputError('active entries must be objects');
    const name = requiredText(item.name, 'active[].name', MAX_MED_CHARS);
    const brand = optionalText(item.brand, 'active[].brand', MAX_MED_CHARS);
    const generic = optionalText(item.generic, 'active[].generic', MAX_MED_CHARS);
    const dosage = optionalText(item.dosage, 'active[].dosage', MAX_MED_CHARS);
    const frequency = optionalText(item.frequency, 'active[].frequency', MAX_MED_CHARS);
    const startDate = optionalDate(item.start_date, 'active[].start_date');
    const doctor = optionalText(item.prescribing_doctor, 'active[].prescribing_doctor', MAX_MED_CHARS);
    activeLines.push(
      `- ${name}${brand ? ` (${brand})` : ''}${generic ? ` [Generic: ${generic}]` : ''}: ${dosage}` +
      `${frequency ? `, ${frequency}` : ''}` +
      `${startDate ? `, Started: ${formatMonthYear(startDate)}` : ''}` +
      `${doctor ? `, Prescribed by: ${doctor}` : ''}`
    );
  }

  const ceasedLines: string[] = [];
  for (const item of ceasedRaw) {
    if (!isPlainObject(item)) throw new TemplateInputError('ceased entries must be objects');
    const name = requiredText(item.name, 'ceased[].name', MAX_MED_CHARS);
    const brand = optionalText(item.brand, 'ceased[].brand', MAX_MED_CHARS);
    const dosage = optionalText(item.dosage, 'ceased[].dosage', MAX_MED_CHARS);
    const startDate = optionalDate(item.start_date, 'ceased[].start_date');
    const endDate = optionalDate(item.end_date, 'ceased[].end_date');
    ceasedLines.push(
      `- ${name}${brand ? ` (${brand})` : ''}: ${dosage}` +
      `${startDate ? `, Started: ${formatMonthYear(startDate)}` : ''}` +
      `${endDate ? `, Stopped: ${formatMonthYear(endDate)}` : ''}`
    );
  }

  const prompt = `Generate a clean, professional medication summary report for a patient.

CURRENT MEDICATIONS (${activeLines.length}):
${activeLines.length ? activeLines.join('\n') : 'None'}

CEASED MEDICATIONS (${ceasedLines.length}):
${ceasedLines.length ? ceasedLines.join('\n') : 'None'}

Generate a structured HTML report (no <html>, <head>, <body> tags) with:
1. A header "Medication Summary Report" with current date
2. A clear section for Current Medications with a table
3. A clear section for Ceased Medications
4. Professional formatting suitable for sharing with doctors
5. Use inline CSS for clean tables and spacing`;

  return { prompt };
}

const TEMPLATES: Record<string, (input: Record<string, unknown>) => LlmTemplate> = {
  translate_lab_terms: buildTranslateLabTerms,
  medication_summary: buildMedicationSummary,
};

export const SUPPORTED_PURPOSES = Object.keys(TEMPLATES);

export function buildLlmRequest(purpose: unknown, input: unknown): LlmTemplate {
  if (typeof purpose !== 'string' || !Object.prototype.hasOwnProperty.call(TEMPLATES, purpose)) {
    throw new TemplateInputError('Unsupported purpose');
  }
  if (!isPlainObject(input)) {
    throw new TemplateInputError('input must be an object');
  }
  return TEMPLATES[purpose](input);
}
