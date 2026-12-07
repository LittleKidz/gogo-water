import { json, readDeviceJson } from "@/lib/auth";
import { rank, ruleCheck, validateCheck, worse } from "@/lib/checkValidate";
import { askGemini, MAX_REASON } from "@/lib/gemini";
import { getAdminClient } from "@/lib/supabase/server";

// Node2 (lid + BH1750) context, looked up server-side from `readings` — no firmware change needed.
const NODE2_ID = 2;
const NODE2_MAX_AGE_S = 60; // older Node2 data = stale → null
const NODE2_TIMEOUT_MS = 1500; // the lookup must never make a check slow

type Node2Context = { light_lux: number | null; lid_open_now_s: number | null };
const NO_NODE2: Node2Context = { light_lux: null, lid_open_now_s: null };

/**
 * light_lux = latest Node2 lux ≤ 60 s old.
 * lid_open_now_s = seconds since the lid-open event, only if the lid is open right now.
 * Never throws: any error/timeout → nulls, and the check goes on.
 */
async function node2Context(): Promise<Node2Context> {
  try {
    const db = getAdminClient();
    const signal = AbortSignal.timeout(NODE2_TIMEOUT_MS);
    const since = new Date(Date.now() - NODE2_MAX_AGE_S * 1000).toISOString();
    const [recent, lastEvent] = await Promise.all([
      // A: fresh Node2 rows (readings every 5 s + lid events); lid_event rows may lack lux → pick in code
      db.from("readings")
        .select("lux, lid_open")
        .eq("node_id", NODE2_ID)
        .gte("received_at", since)
        .order("received_at", { ascending: false })
        .limit(20)
        .abortSignal(signal),
      // B: the latest lid event (any age) = when the lid last changed state
      db.from("readings")
        .select("lid_open, received_at")
        .eq("node_id", NODE2_ID)
        .eq("type", "lid_event")
        .order("received_at", { ascending: false })
        .limit(1)
        .abortSignal(signal)
        .maybeSingle(),
    ]);
    if (recent.error || lastEvent.error) {
      console.warn("[check] node2 lookup failed:", recent.error?.message ?? lastEvent.error?.message);
      return NO_NODE2;
    }

    const rows = recent.data ?? [];
    const lux = rows.find((r) => typeof r.lux === "number" && Number.isFinite(r.lux))?.lux ?? null;
    const lidOpen = rows.find((r) => typeof r.lid_open === "boolean")?.lid_open ?? null;

    // Open now AND the latest event is the open event → time since it. If the latest event is a close
    // while readings say open, the open event was lost → null (an older open event would overstate it).
    let lidOpenNowS: number | null = null;
    const ev = lastEvent.data;
    if (lidOpen === true && ev?.lid_open === true) {
      const t = Date.parse(ev.received_at);
      if (Number.isFinite(t)) lidOpenNowS = Math.max(0, Math.floor((Date.now() - t) / 1000));
    }
    return { light_lux: lux, lid_open_now_s: lidOpenNowS };
  } catch (e) {
    console.warn("[check] node2 lookup skipped:", e instanceof Error ? e.name : "error");
    return NO_NODE2;
  }
}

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

  const node2 = await node2Context();

  const t0 = Date.now();
  const ai = await askGemini({ ...input, ...node2 });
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
        ...node2,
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
