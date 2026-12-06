import { json, readDeviceJson } from "@/lib/auth";
import { rank, ruleCheck, validateCheck, worse } from "@/lib/checkValidate";
import { askGemini, MAX_REASON } from "@/lib/gemini";
import { getAdminClient } from "@/lib/supabase/server";

/**
 * POST /api/check — Gateway asks whether the water is safe to dispense.
 * Rule always runs; Gemini adds context. Final = the worse of the two (AI can only be stricter).
 * Response: { status, reason, source: "ai" | "rule_only", check_id }
 */
export async function POST(request: Request) {
  const r = await readDeviceJson(request, "check");
  if (!r.ok) return r.res;

  const v = validateCheck(r.body);
  if (!v.ok) return json(400, { ok: false, error: v.error });
  const input = v.input;

  const rule = ruleCheck(input);

  const t0 = Date.now();
  const ai = await askGemini(input);
  const aiLatency = Date.now() - t0;

  let status = rule.status;
  let reason: string;
  let source: "ai" | "rule_only";
  if (ai.ok) {
    source = "ai";
    status = worse(ai.status, rule.status);
    reason = rank(rule.status) > rank(ai.status) ? rule.reason : ai.reason;
  } else {
    console.warn("[check] AI unavailable:", ai.why); // category only — no key, no upstream body
    source = "rule_only";
    reason = [...`AI offline: ${rule.reason}`].slice(0, MAX_REASON).join("");
  }

  try {
    const { data, error } = await getAdminClient()
      .from("checks")
      .insert({
        ...input,
        status,
        reason,
        source,
        rule_status: rule.status,
        ai_status: ai.ok ? ai.status : null,
        ai_latency_ms: ai.ok ? aiLatency : null,
      })
      .select("id")
      .single();
    if (error || !data) {
      console.error("[check] insert failed:", error?.message);
      return json(500, { ok: false, error: "insert failed" }); // fail closed: gateway uses its local rule
    }
    return json(200, { status, reason, source, check_id: data.id });
  } catch (e) {
    console.error("[check] server misconfigured:", e instanceof Error ? e.message : e);
    return json(500, { ok: false, error: "server misconfigured" });
  }
}
