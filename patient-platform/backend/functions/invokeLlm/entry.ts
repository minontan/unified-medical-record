import { createClientFromRequest } from 'npm:@base44/sdk@0.8.25';
import { buildLlmRequest, TemplateInputError } from '../../shared/llmPrompts.ts';

// Per-user daily LLM quota, enforced server-side via the LlmUsage entity.
const DAILY_CAP = 30;
// Only whitelisted purposes are accepted (see shared/llmPrompts.ts); this map
// caps the per-purpose daily share of the quota.
const PURPOSE_CAPS: Record<string, number> = { translate_lab_terms: 10 };

function sgtDate() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Singapore', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

Deno.serve(async (req) => {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me();
    if (!user) return Response.json({ error: 'Unauthorized' }, { status: 401 });

    let body;
    try {
      body = await req.json();
    } catch (_) {
      return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
    }

    // Neither the prompt nor the response schema is caller-supplied: the caller
    // picks a whitelisted purpose and passes structured input, and the prompt
    // is rendered server-side from the fixed template (SENT-W52-25).
    const { purpose, input } = body || {};
    let llmRequest;
    try {
      llmRequest = buildLlmRequest(purpose, input);
    } catch (error) {
      if (error instanceof TemplateInputError) {
        return Response.json({ error: error.message }, { status: error.status });
      }
      throw error;
    }

    const usageDate = sgtDate();
    const usageRows = await base44.asServiceRole.entities.LlmUsage.filter({ user_email: user.email, usage_date: usageDate }, '-created_date', 1);
    const usage = usageRows[0] || null;
    const purposeCounts = (() => { try { return JSON.parse(usage?.purpose_counts || '{}'); } catch { return {}; } })();
    const purposeCap = PURPOSE_CAPS[purpose];
    if (purposeCap != null && (purposeCounts[purpose] || 0) >= purposeCap) {
      return Response.json({ error: `Daily limit reached for ${purpose}. Please try again tomorrow.` }, { status: 429 });
    }
    if ((usage?.call_count || 0) >= DAILY_CAP) {
      return Response.json({ error: 'Daily LLM limit reached. Please try again tomorrow.' }, { status: 429 });
    }

    const result = await base44.integrations.Core.InvokeLLM(llmRequest);

    // Increment usage (client cannot write this entity; only service-role functions can).
    purposeCounts[purpose] = (purposeCounts[purpose] || 0) + 1;
    const newCount = (usage?.call_count || 0) + 1;
    if (usage?.id) {
      await base44.asServiceRole.entities.LlmUsage.update(usage.id, { call_count: newCount, purpose_counts: JSON.stringify(purposeCounts) });
    } else {
      await base44.asServiceRole.entities.LlmUsage.create({ user_email: user.email, usage_date: usageDate, call_count: newCount, purpose_counts: JSON.stringify(purposeCounts) });
    }

    return Response.json({ result });
  } catch (error) {
    console.error('Error:', error.message, error.stack);
    return Response.json({ error: 'Internal error' }, { status: 500 });
  }
});
