import { after } from "next/server";
import { json, readDeviceJson } from "@/lib/auth";
import { type CheckInput, rank, ruleCheck, validateCheck, worse } from "@/lib/checkValidate";
import { askGemini, type HistoryRow, MAX_REASON } from "@/lib/gemini";
import { notifyLidOpen, notifyLight, notifyUnsafe } from "@/lib/line";
import { getAdminClient } from "@/lib/supabase/server";

// Strong light alert threshold — keep equal to the "light_lux > 1000 → warning" rule in the gemini.ts prompt.
const LIGHT_ALERT_LUX = 1000;

// Node2 (BH1750) light, looked up server-side from `readings` — no firmware change needed.
// The lid is NOT looked up here: the Gateway tracks it and sends trigger "lid_open" + lid_open_s.
const NODE2_ID = 2;
const NODE2_MAX_AGE_S = 60; // older Node2 data = stale → null
const NODE2_TIMEOUT_MS = 1500; // the lookup must never make a check slow

type Node2Context = { light_lux: number | null };
const NO_NODE2: Node2Context = { light_lux: null };

/**
 * light_lux = latest Node2 lux ≤ 60 s old.
 * Never throws: any error/timeout → null, and the check goes on.
 */
async function node2Context(): Promise<Node2Context> {
  try {
    const db = getAdminClient();
    const signal = AbortSignal.timeout(NODE2_TIMEOUT_MS);
    const since = new Date(Date.now() - NODE2_MAX_AGE_S * 1000).toISOString();
    // fresh Node2 rows (readings every 5 s + lid events); lid_event rows may lack lux → pick in code
    const recent = await db.from("readings")
      .select("lux")
      .eq("node_id", NODE2_ID)
      .gte("received_at", since)
      .order("received_at", { ascending: false })
      .limit(20)
      .abortSignal(signal);
    if (recent.error) {
      console.warn("[check] node2 lookup failed:", recent.error.message);
      return NO_NODE2;
    }

    const rows = recent.data ?? [];
    const lux = rows.find((r) => typeof r.lux === "number" && Number.isFinite(r.lux))?.lux ?? null;
    return { light_lux: lux };
  } catch (e) {
    console.warn("[check] node2 lookup skipped:", e instanceof Error ? e.name : "error");
    return NO_NODE2;
  }
}

// Recent checks of the same node → Gemini compares the current sample with a baseline / trend.
const HISTORY_LIMIT = 5;
const HISTORY_TIMEOUT_MS = 1500;

/**
 * Last HISTORY_LIMIT checks of this node that measured a sample (tds_ppm not null, trigger ≠ lid_open),
 * oldest → newest. Read before the insert, so the current check is not in it.
 * Never throws: any error/timeout → [] and the check goes on.
 */
async function checkHistory(nodeId: number): Promise<HistoryRow[]> {
  try {
    const r = await getAdminClient()
      .from("checks")
      .select("created_at, tds_ppm, turbidity, temp_c, status")
      .eq("node_id", nodeId)
      .not("tds_ppm", "is", null)
      .neq("trigger", "lid_open")
      .order("created_at", { ascending: false })
      .limit(HISTORY_LIMIT)
      .abortSignal(AbortSignal.timeout(HISTORY_TIMEOUT_MS));
    if (r.error) {
      console.warn("[check] history lookup failed:", r.error.message);
      return [];
    }
    return ((r.data ?? []) as HistoryRow[]).reverse();
  } catch (e) {
    console.warn("[check] history lookup skipped:", e instanceof Error ? e.name : "error");
    return [];
  }
}

/**
 * LINE alerts after a check is stored (runs via after(): never delays or changes the response).
 * Alert on change only, compared with the previous check of the same node:
 *   unsafe  → previous not unsafe (or none)
 *   light   → light_lux crosses LIGHT_ALERT_LUX (previous null or ≤ it)
 *   lid     → trigger "lid_open" (the Gateway sends it once per lid opening)
 * Never throws. If the previous check can't be read → treated as none (a repeat alert beats a missed one).
 */
async function sendLineAlerts(p: {
  checkId: number;
  input: CheckInput;
  status: string;
  reason: string;
  source: string;
  lightLux: number | null;
}): Promise<void> {
  try {
    let prev: { status: string | null; light_lux: number | null } | null = null;
    try {
      const r = await getAdminClient()
        .from("checks")
        .select("status, light_lux")
        .eq("node_id", p.input.node_id)
        .lt("id", p.checkId)
        .order("id", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (r.error) console.warn("[check] LINE: previous check lookup failed:", r.error.message);
      else prev = r.data;
    } catch (e) {
      console.warn("[check] LINE: previous check lookup skipped:", e instanceof Error ? e.name : "error");
    }

    const jobs: Promise<boolean>[] = [];
    if (p.status === "unsafe" && prev?.status !== "unsafe") {
      jobs.push(notifyUnsafe({ tds_ppm: p.input.tds_ppm, reason: p.reason, source: p.source, check_id: p.checkId }));
    }
    const prevLux = prev?.light_lux ?? null;
    if (p.lightLux !== null && p.lightLux > LIGHT_ALERT_LUX && (prevLux === null || prevLux <= LIGHT_ALERT_LUX)) {
      jobs.push(notifyLight({ lux: p.lightLux, check_id: p.checkId }));
    }
    if (p.input.trigger === "lid_open" && p.input.lid_open_s !== null) {
      jobs.push(notifyLidOpen({ seconds: p.input.lid_open_s, check_id: p.checkId }));
    }
    if (jobs.length === 0) return;

    const results = await Promise.allSettled(jobs);
    const sent = results.filter((x) => x.status === "fulfilled" && x.value).length;
    console.log(`[check] LINE: ${sent}/${jobs.length} sent (check ${p.checkId})`);
  } catch (e) {
    console.warn("[check] LINE alerts failed:", e instanceof Error ? e.message : "error");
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

  const [node2, history] = await Promise.all([node2Context(), checkHistory(input.node_id)]);

  const t0 = Date.now();
  const ai = await askGemini({ ...input, ...node2 }, history);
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
        // column kept from the server-side lid lookup; now = how long the lid is still open (trigger lid_open only)
        lid_open_now_s: input.trigger === "lid_open" && input.lid_open_s !== null ? Math.round(input.lid_open_s) : null,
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
    const checkId = data.id;
    // LINE after the response is sent: never slows the Gateway, never turns the 200 into an error
    try {
      after(() => sendLineAlerts({ checkId, input, status, reason, source, lightLux: node2.light_lux }));
    } catch (e) {
      console.warn("[check] LINE not scheduled:", e instanceof Error ? e.message : "error");
    }
    return json(200, { status, reason, source, check_id: checkId });
  } catch (e) {
    console.error("[check] server misconfigured:", e instanceof Error ? e.message : e);
    return json(500, { ok: false, error: "server misconfigured" });
  }
}
