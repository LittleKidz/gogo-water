import "server-only";
import type { CheckInput, Status } from "./checkValidate";
import { STATUSES, TDS_LIMIT_PPM } from "./checkValidate";

// AI chain (askAI): models are tried in order until one gives a valid answer, all inside TOTAL_TIMEOUT_MS.
//   1. OPENROUTER_MODEL (default below)
//   2. Gemini direct (GEMINI_API_KEY, GEMINI_MODEL) — its own Google quota, so it still answers when
//      OpenRouter's free quota is used up. Skipped when GEMINI_API_KEY is not set.
//   3. OPENROUTER_FALLBACKS, in order
// All ":free" OpenRouter models share ONE daily quota per account (50/day; 1000/day once ≥ 10 credits were
// bought). When a 429 says it is used up, the other ":free" models are skipped: they would fail the same way.
// Docs: https://openrouter.ai/docs/api-reference/chat-completion · https://aistudio.google.com/api-reference/generate-content
// Checked 2026-12-08: every model below listed with status ok + 100% uptime (GET /api/v1/models/:id/endpoints).
// Live: nemotron-3.5-super-vl 0.7–1.5 s · Gemini flash-lite 1.1–5.5 s (once > 8 s) · the other ":free" models
// could not be called live that day (free quota used up by testing) — run the chain check before relying on them.
const DEFAULT_MODEL = "nvidia/nemotron-3.5-super-vl:free";
const OPENROUTER_FALLBACKS = [
  "google/gemma-4-31b-it:free", // provider Google AI Studio (was rate-limited upstream once)
  "nvidia/nemotron-3.5-lightning:free", // provider Nvidia · no JSON mode: relies on the prompt + extractJson
  "google/gemma-4-26b-a4b-it:free", // provider Google AI Studio
];
const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite";

// Gateway HTTP timeout is 10 s and the route also reads Supabase (≤ 1.5 s) and inserts: keep the AI ≤ 5 s.
const TOTAL_TIMEOUT_MS = 5000;
const ATTEMPT_TIMEOUT_MS = 3000; // one slow model can't eat the whole budget (unless it is the last one left)
const MIN_ATTEMPT_MS = 1000; // less time left than this → don't start another model
const MAX_TOKENS = 300; // answer is a tiny JSON — cap it so a rambling model can't blow the timeout
export const MAX_REASON = 120;

// Lid still open longer than this (s) on trigger "lid_open" → warning. Env LID_OPEN_WARN_S, default 60.
const LID_OPEN_WARN_DEFAULT_S = 60;
function lidOpenWarnS(): number {
  const n = Number(process.env.LID_OPEN_WARN_S);
  return Number.isInteger(n) && n >= 1 && n <= 86400 ? n : LID_OPEN_WARN_DEFAULT_S;
}

// Trend rule (prompt only): jump vs baseline, or a steady rise → warning, never unsafe.
// Both are computed here and given to the model as yes/no facts (models misread the numbers).
// Placeholders — tune with Node1's real noise level.
const JUMP_PCT = 50;
const JUMP_PPM = 100;
const RISE_STEPS = 3;

const systemPrompt = (lidWarnS: number) => `คุณคือระบบคัดกรองคุณภาพน้ำดื่มเบื้องต้นของตู้กดน้ำ GoGo Water
- เป็นการคัดกรองจากเซนเซอร์เท่านั้น ไม่ได้ตรวจเชื้อโรคหรือโลหะหนัก อย่าอ้างว่าน้ำปลอดเชื้อ
- tds_ppm: ปริมาณสารละลาย (ppm), เกิน ${TDS_LIMIT_PPM} ถือว่าไม่ควรดื่ม (ประกาศ สธ. ฉบับที่ 61 + มอก.257-2549: ไม่เกิน 500 มก./ล.)
- turbidity: แรงดัน (mV) ดิบจากเซนเซอร์ความขุ่นที่ยังไม่สอบเทียบ ไม่รู้ว่าค่ามากแปลว่าใสหรือขุ่น
  ห้ามตัดสินจากค่า turbidity ตัวเดียว และห้ามใช้ค่านี้เป็นเหตุผลว่าน้ำขุ่นหรือไม่ปลอดภัย
- temp_c: อุณหภูมิน้ำ (°C)
- d_tds: การเปลี่ยนแปลงของ TDS จากการตรวจครั้งก่อน ถ้าพุ่งขึ้นผิดปกติให้ระวัง
- d_turb: การเปลี่ยนแปลงของ turbidity (mV) จากการตรวจครั้งก่อน ถ้าเปลี่ยนเกิน ±300 mV ไม่ว่าทิศไหน ให้ตอบ warning
  (น้ำอาจเปลี่ยนสภาพ) · d_turb เป็น null หรือเปลี่ยนน้อย = ไม่เอาความขุ่นมาประกอบการตัดสินเลย
- water_age_h: ชั่วโมงตั้งแต่เติมน้ำ, light_lux_h: แสงสะสม (lux·ชั่วโมง) — น้ำเก่าหรือโดนแสงมาก เสี่ยงตะไคร่/ปนเปื้อน
- light_lux: ความสว่างที่ถังตอนนี้ (lux) จาก BH1750 · ถ้าเกิน 1000 ให้ตอบ warning (ถังโดนแดด/แสงแรง เสี่ยงตะไคร่และน้ำอุ่น)
  และ reason ต้องบอกว่าเป็นเพราะแสง · แสงทำให้เป็นได้แค่ warning ห้ามตอบ unsafe เพราะแสง
- trigger: เหตุที่ตรวจ · boot / periodic / lid_closed = เพิ่งเก็บน้ำตัวอย่างใหม่มาวัด
- lid_open_s กับ trigger "lid_open": ฝาถังยังเปิดค้างอยู่ตอนนี้ มานาน lid_open_s วินาที (ไม่ได้เก็บตัวอย่างใหม่)
  ถ้า lid_open_s เกิน ${lidWarnS} ให้ตอบ warning และ reason ต้องบอกว่าฝาเปิดค้างนาน (เสี่ยงสิ่งปนเปื้อน)
  · ฝาทำให้เป็นได้แค่ warning ห้ามตอบ unsafe เพราะฝา
- lid_open_s กับ trigger "lid_closed": ฝาเพิ่งปิด หลังเปิดไป lid_open_s วินาที และค่าที่ส่งมาคือน้ำตัวอย่างหลังปิดฝา
  → ตัดสินจากค่าตัวอย่าง ไม่ต้องเตือนเพราะฝาอย่างเดียว
- ค่า null แปลว่าไม่มีข้อมูล (เซนเซอร์ยังไม่ต่อ) ห้ามเดาค่า
- baseline_tds: ระดับ TDS ปกติของน้ำ = median ของ tds_ppm จากผลตรวจที่ได้ safe ล่าสุด (คำนวณให้แล้ว · ไม่รวมน้ำที่เคยได้ warning/unsafe)
  และบรรทัด "เทียบ baseline" = ผลต่างของ tds_ppm ปัจจุบันกับ baseline_tds และผลว่ากระโดดผิดปกติไหม (คำนวณให้แล้ว ห้ามคำนวณเอง)
  · "กระโดดผิดปกติ: ใช่" (สูงกว่า baseline เกิน ${JUMP_PCT}% และเกิน ${JUMP_PPM} ppm) → warning
  · "กระโดดผิดปกติ: ไม่ใช่" → ห้ามเตือนเพราะเทียบกับ baseline (ขยับเล็กน้อย หรือต่ำกว่า baseline เช่น เพิ่งเปลี่ยนน้ำ ถือว่าปกติ)
  · baseline_tds เป็น null = ยังไม่มีระดับปกติ ข้ามข้อนี้
- ประวัติ: ค่าจากการตรวจตัวอย่างล่าสุดของ node เดียวกัน (เก่า→ใหม่)
  และบรรทัด "ขึ้นติดกัน" = จำนวนครั้งที่ TDS สูงขึ้นติดกันจนถึงค่าปัจจุบัน (คำนวณให้แล้ว ห้ามนับเอง)
  · "ขึ้นต่อเนื่อง: ใช่" (ขึ้นติดกันอย่างน้อย ${RISE_STEPS} ครั้ง) → warning
  · "ขึ้นต่อเนื่อง: ไม่ใช่" → ห้ามเตือนเพราะประวัติ · tds_ppm ต่ำกว่าค่าในประวัติไม่ใช่เหตุให้เตือน (เช่น เพิ่งเปลี่ยนน้ำใหม่)
  · ประวัติว่าง = ประเมินจากค่าปัจจุบันตามปกติ
- แนวโน้ม (กระโดดหรือขึ้นต่อเนื่อง) ทำให้เป็นได้แค่ warning · ถ้าเตือนเพราะแนวโน้ม reason ต้องอ้างตัวเลข
  เช่น "TDS 450 ppm สูงกว่าค่าปกติ (median 125 ppm)" หรือ "TDS ขึ้นติดกัน 4 ครั้ง (+60 ppm)"
- unsafe ได้เฉพาะเมื่อ tds_ppm เกิน ${TDS_LIMIT_PPM} เท่านั้น เหตุอื่นทุกข้อ (แนวโน้ม แสง ฝา ความขุ่น ประวัติ) เป็นได้แค่ warning
ตอบ status เป็น safe, warning หรือ unsafe และ reason เป็นภาษาไทยสั้น ๆ ไม่เกิน ${MAX_REASON} ตัวอักษร
ตอบเป็น JSON object เดียวเท่านั้น ห้ามมีข้อความอื่นหรือ markdown รูปแบบ: {"status":"safe|warning|unsafe","reason":"..."}`;

// Gemini supports a real schema; OpenRouter models get json_object + the shape described in the prompt.
const RESPONSE_SCHEMA = {
  type: "object",
  properties: {
    status: { type: "string", enum: STATUSES },
    reason: { type: "string", description: `ภาษาไทย ไม่เกิน ${MAX_REASON} ตัวอักษร` },
  },
  required: ["status", "reason"],
};

/** CheckInput + Node2 light the server looked up (not sent by the Gateway). */
export type AiInput = CheckInput & { light_lux: number | null };

/** One earlier sample check of the same node (route.ts reads it from `checks`). */
export type HistoryRow = {
  created_at: string;
  tds_ppm: number | null;
  turbidity: number | null;
  temp_c: number | null;
};

function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

const isNum = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
const cell = (v: number | null) => (v === null ? "-" : String(v));
const round1 = (x: number) => Math.round(x * 10) / 10;
const signed = (x: number) => `${x > 0 ? "+" : ""}${round1(x)}`;

/** Consecutive TDS rises ending at the current sample (history oldest → newest, then current). */
function riseRun(history: HistoryRow[], current: number): { steps: number; total: number } {
  const xs = [...history.map((h) => h.tds_ppm).filter(isNum), current];
  let i = xs.length - 1;
  while (i > 0 && xs[i] > xs[i - 1]) i--;
  return { steps: xs.length - 1 - i, total: current - xs[i] };
}

/**
 * User message: current values + baseline (median TDS of recent SAFE checks) + short history table of
 * recent checks of any status (oldest → newest). Jump and rise are pre-computed as yes/no facts —
 * models misread such comparisons when left to do the maths.
 */
function userMessage(input: AiInput, history: HistoryRow[], safeTds: number[]): string {
  const now = Date.now();
  const safe = safeTds.filter(isNum);
  const base = median(safe);
  const lines = [`ค่าปัจจุบัน: ${JSON.stringify(input)}`];
  if (base === null) {
    lines.push("baseline_tds: null (ยังไม่มีผลตรวจที่ safe)");
  } else {
    lines.push(`baseline_tds (median ของ ${safe.length} ครั้งล่าสุดที่ safe): ${round1(base)}`);
    if (input.tds_ppm !== null) {
      const d = input.tds_ppm - base;
      const pct = base > 0 ? `${signed((d / base) * 100)}%` : "-";
      const dir = d > 0 ? "สูงกว่า" : d < 0 ? "ต่ำกว่า" : "เท่ากับ";
      const jump = d > (base * JUMP_PCT) / 100 && d > JUMP_PPM; // upward only
      lines.push(`เทียบ baseline: ${signed(d)} ppm (${pct}) → ${dir} baseline · กระโดดผิดปกติ: ${jump ? "ใช่" : "ไม่ใช่"}`);
    }
  }
  if (history.length === 0) {
    lines.push("ประวัติ: ไม่มี");
  } else {
    // no status column: earlier verdicts made the model judge the current sample by them (e.g. warn after a refill)
    lines.push("ประวัติ (เก่า→ใหม่): นาทีก่อน | tds_ppm | turbidity | temp_c");
    for (const h of history) {
      const ago = Math.max(0, Math.round((now - Date.parse(h.created_at)) / 60000));
      lines.push(`${Number.isFinite(ago) ? ago : "-"} | ${cell(h.tds_ppm)} | ${cell(h.turbidity)} | ${cell(h.temp_c)}`);
    }
    if (input.tds_ppm !== null) {
      const r = riseRun(history, input.tds_ppm);
      const rise = r.steps >= RISE_STEPS;
      lines.push(`ขึ้นติดกัน: ${r.steps} ครั้ง${r.steps > 0 ? ` (${signed(r.total)} ppm)` : ""} · ขึ้นต่อเนื่อง: ${rise ? "ใช่" : "ไม่ใช่"}`);
    }
  }
  return lines.join("\n");
}

/** json_object mode should return bare JSON, but tolerate a ```json fence or stray text around it. */
function extractJson(text: string): unknown {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) throw new SyntaxError("no json object");
  return JSON.parse(text.slice(start, end + 1));
}

/** One model's answer, or a short failure category safe to log (no key, no response body). */
type Answer = { ok: true; status: Status; reason: string } | { ok: false; why: string };

function parseAnswer(text: unknown): Answer {
  if (typeof text !== "string") return { ok: false, why: "no text" };
  let out: { status?: unknown; reason?: unknown } | null;
  try {
    out = extractJson(text) as typeof out;
  } catch {
    return { ok: false, why: "bad json" };
  }
  if (!STATUSES.includes(out?.status as Status)) return { ok: false, why: "bad status" };
  if (typeof out?.reason !== "string" || out.reason.trim() === "") return { ok: false, why: "bad reason" };
  return { ok: true, status: out.status as Status, reason: [...out.reason.trim()].slice(0, MAX_REASON).join("") };
}

/** POST JSON with a timeout. Never throws. */
async function postJson(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  timeoutMs: number,
): Promise<{ ok: true; data: unknown } | { ok: false; why: string }> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
      cache: "no-store",
    });
  } catch (e) {
    return { ok: false, why: e instanceof Error && e.name === "TimeoutError" ? "timeout" : "network" };
  }
  if (!res.ok) {
    // read only to spot OpenRouter's shared free quota ("free-models-per-day") — never logged
    const text = await res.text().catch(() => "");
    return { ok: false, why: res.status === 429 && text.includes("free-models-per-day") ? "quota" : `http ${res.status}` };
  }
  try {
    return { ok: true, data: await res.json() };
  } catch (e) {
    return { ok: false, why: e instanceof Error && e.name === "TimeoutError" ? "timeout" : "bad json" };
  }
}

async function askOpenRouter(key: string, model: string, sys: string, user: string, timeoutMs: number): Promise<Answer> {
  if (!/^~?[a-z0-9._\-/:]+$/i.test(model)) return { ok: false, why: "bad model name" };
  const r = await postJson(
    "https://openrouter.ai/api/v1/chat/completions",
    { Authorization: `Bearer ${key}` },
    {
      model,
      messages: [
        { role: "system", content: sys },
        { role: "user", content: user },
      ],
      response_format: { type: "json_object" }, // models without JSON mode ignore it; the prompt asks for JSON too
      reasoning: { enabled: false }, // thinking would blow the time budget
      temperature: 0,
      max_tokens: MAX_TOKENS,
    },
    timeoutMs,
  );
  if (!r.ok) return r;
  const data = r.data as { choices?: { message?: { content?: unknown } }[] } | null;
  return parseAnswer(data?.choices?.[0]?.message?.content);
}

async function askGemini(key: string, model: string, sys: string, user: string, timeoutMs: number): Promise<Answer> {
  if (!/^[a-z0-9.\-]+$/i.test(model)) return { ok: false, why: "bad model name" };
  const r = await postJson(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
    { "x-goog-api-key": key }, // key in header, never in URL
    {
      systemInstruction: { parts: [{ text: sys }] },
      contents: [{ role: "user", parts: [{ text: user }] }],
      generationConfig: { responseMimeType: "application/json", responseJsonSchema: RESPONSE_SCHEMA, temperature: 0 },
    },
    timeoutMs,
  );
  if (!r.ok) return r;
  const data = r.data as { candidates?: { content?: { parts?: { text?: unknown }[] } }[] } | null;
  return parseAnswer(data?.candidates?.[0]?.content?.parts?.[0]?.text);
}

type Attempt = { name: string; free: boolean; run: (timeoutMs: number) => Promise<Answer> };

/** The chain from env: primary OpenRouter model → Gemini direct → OpenRouter fallbacks (see top of file). */
function buildChain(sys: string, user: string): Attempt[] {
  const chain: Attempt[] = [];
  const orKey = process.env.OPENROUTER_API_KEY;
  const gKey = process.env.GEMINI_API_KEY;
  const primary = process.env.OPENROUTER_MODEL || DEFAULT_MODEL;
  const viaOpenRouter = (key: string, model: string): Attempt => ({
    name: model,
    free: model.endsWith(":free"),
    run: (t) => askOpenRouter(key, model, sys, user, t),
  });
  if (orKey) chain.push(viaOpenRouter(orKey, primary));
  if (gKey) {
    const model = process.env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL;
    chain.push({ name: `gemini/${model}`, free: false, run: (t) => askGemini(gKey, model, sys, user, t) });
  }
  if (orKey) {
    for (const m of OPENROUTER_FALLBACKS) if (m !== primary) chain.push(viaOpenRouter(orKey, m));
  }
  return chain;
}

export type AiResult =
  | { ok: true; status: Status; reason: string; model: string; failed: string[] }
  | { ok: false; why: string };

/**
 * Ask the AI chain. Never throws. Success says which model answered and which failed before it;
 * failure returns `why` = the failures joined (short categories, safe to log: no key, no response body).
 */
export async function askAI(input: AiInput, history: HistoryRow[] = [], safeTds: number[] = []): Promise<AiResult> {
  const chain = buildChain(systemPrompt(lidOpenWarnS()), userMessage(input, history, safeTds));
  if (chain.length === 0) return { ok: false, why: "no key" };

  const deadline = Date.now() + TOTAL_TIMEOUT_MS;
  const failed: string[] = [];
  let freeQuotaGone = false;
  const usable = (a: Attempt) => !(freeQuotaGone && a.free);

  for (let i = 0; i < chain.length; i++) {
    const a = chain[i];
    if (!usable(a)) continue;
    const left = deadline - Date.now();
    if (left < MIN_ATTEMPT_MS) {
      failed.push("out of time");
      break;
    }
    const more = chain.slice(i + 1).some(usable);
    const r = await a.run(more ? Math.min(left, ATTEMPT_TIMEOUT_MS) : left);
    if (r.ok) return { ...r, model: a.name, failed };
    failed.push(`${a.name}: ${r.why}`);
    if (r.why === "quota") freeQuotaGone = true;
  }
  return { ok: false, why: failed.join(" · ") };
}
