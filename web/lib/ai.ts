import "server-only";
import type { CheckInput, Status } from "./checkValidate";
import { STATUSES, TDS_LIMIT_PPM } from "./checkValidate";

// OpenRouter via plain REST (no SDK), OpenAI-compatible Chat Completions. Docs:
//   https://openrouter.ai/docs/api-reference/chat-completion
//   https://openrouter.ai/models  (model ids; ":free" = free tier, rate-limited, shared queue)
// Tested 2026-12-08: nvidia/nemotron-3.5-super-vl:free answered in 0.7–1.1 s, correct + Thai OK;
// google/gemma-4-31b-it:free and gemma-4-26b-a4b-it:free were all HTTP 429 (rate-limited upstream).
// json_object (not json_schema) keeps any model working, even one without structured_outputs,
// so we ask for json_object + describe the shape in the prompt, and validate the answer below.
const DEFAULT_MODEL = "nvidia/nemotron-3.5-super-vl:free";
const TIMEOUT_MS = 5000;
const MAX_TOKENS = 300; // answer is a tiny JSON — cap it so a rambling model can't blow the timeout
export const MAX_REASON = 120;

// Lid still open longer than this (s) on trigger "lid_open" → warning. Env LID_OPEN_WARN_S, default 60.
const LID_OPEN_WARN_DEFAULT_S = 60;
function lidOpenWarnS(): number {
  const n = Number(process.env.LID_OPEN_WARN_S);
  return Number.isInteger(n) && n >= 1 && n <= 86400 ? n : LID_OPEN_WARN_DEFAULT_S;
}

// Trend rule (prompt only): jump vs baseline, or a steady rise → warning, never unsafe.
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
- ประวัติ: ผลตรวจตัวอย่างก่อนหน้าของ node เดียวกัน (เก่า→ใหม่) และ baseline_tds = median ของ tds_ppm ในประวัติ (คำนวณให้แล้ว)
  · tds_ppm ปัจจุบันต่างจาก baseline_tds เกิน ${JUMP_PCT}% และเกิน ${JUMP_PPM} ppm = กระโดดผิดปกติ → warning
  · tds_ppm ขึ้นต่อเนื่อง (ค่าในประวัติล่าสุดรวมค่าปัจจุบัน เพิ่มขึ้นติดกันอย่างน้อย ${RISE_STEPS} ครั้ง) → warning
  · แนวโน้มทำให้เป็นได้แค่ warning ห้ามตอบ unsafe เพราะแนวโน้ม (unsafe มาจาก tds_ppm เกิน ${TDS_LIMIT_PPM} เท่านั้น)
  · ประวัติว่าง = ประเมินจากค่าปัจจุบันตามปกติ
  · ถ้าเตือนเพราะแนวโน้ม reason ต้องอ้างตัวเลข ทั้งค่าปัจจุบันและ baseline เช่น "TDS 450 ppm สูงกว่าค่าปกติ (median 125 ppm)"
ตอบ status เป็น safe, warning หรือ unsafe และ reason เป็นภาษาไทยสั้น ๆ ไม่เกิน ${MAX_REASON} ตัวอักษร
ตอบเป็น JSON object เดียวเท่านั้น ห้ามมีข้อความอื่นหรือ markdown รูปแบบ: {"status":"safe|warning|unsafe","reason":"..."}`;

/** CheckInput + Node2 light the server looked up (not sent by the Gateway). */
export type AiInput = CheckInput & { light_lux: number | null };

/** One earlier sample check of the same node (route.ts reads it from `checks`). */
export type HistoryRow = {
  created_at: string;
  tds_ppm: number | null;
  turbidity: number | null;
  temp_c: number | null;
  status: string | null;
};

function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

const cell = (v: number | string | null) => (v === null ? "-" : String(v));

/** User message: current values + short history table (oldest → newest) + baseline. */
function userMessage(input: AiInput, history: HistoryRow[]): string {
  const now = Date.now();
  const tds = history.map((h) => h.tds_ppm).filter((x): x is number => typeof x === "number" && Number.isFinite(x));
  const base = median(tds);
  const lines = [`ค่าปัจจุบัน: ${JSON.stringify(input)}`];
  if (history.length === 0) {
    lines.push("ประวัติ: ไม่มี");
  } else {
    lines.push("ประวัติ (เก่า→ใหม่): นาทีก่อน | tds_ppm | turbidity | temp_c | status");
    for (const h of history) {
      const ago = Math.max(0, Math.round((now - Date.parse(h.created_at)) / 60000));
      lines.push(`${Number.isFinite(ago) ? ago : "-"} | ${cell(h.tds_ppm)} | ${cell(h.turbidity)} | ${cell(h.temp_c)} | ${cell(h.status)}`);
    }
    lines.push(`baseline_tds (median): ${base === null ? "null" : Math.round(base * 10) / 10}`);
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

export type AiResult = { ok: true; status: Status; reason: string } | { ok: false; why: string };

/**
 * Ask the AI (OpenRouter). Never throws. On any failure returns { ok:false, why } where `why` is a
 * short category safe to log (no key, no response body).
 */
export async function askAI(input: AiInput, history: HistoryRow[] = []): Promise<AiResult> {
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) return { ok: false, why: "no key" };
  const model = process.env.OPENROUTER_MODEL || DEFAULT_MODEL;
  if (!/^[a-z0-9._\-/:]+$/i.test(model)) return { ok: false, why: "bad model name" };

  let res: Response;
  try {
    res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model,
        messages: [
          { role: "system", content: systemPrompt(lidOpenWarnS()) },
          { role: "user", content: userMessage(input, history) },
        ],
        response_format: { type: "json_object" },
        reasoning: { enabled: false }, // thinking would blow the 5 s budget
        temperature: 0,
        max_tokens: MAX_TOKENS,
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
      cache: "no-store",
    });
  } catch (e) {
    return { ok: false, why: e instanceof Error && e.name === "TimeoutError" ? "timeout" : "network" };
  }
  if (!res.ok) return { ok: false, why: `http ${res.status}` };

  try {
    const data = await res.json();
    const text: unknown = data?.choices?.[0]?.message?.content;
    if (typeof text !== "string") return { ok: false, why: "no text" };
    const out = extractJson(text) as { status?: unknown; reason?: unknown };
    if (!STATUSES.includes(out?.status as Status)) return { ok: false, why: "bad status" };
    if (typeof out.reason !== "string" || out.reason.trim() === "") return { ok: false, why: "bad reason" };
    return { ok: true, status: out.status as Status, reason: [...out.reason.trim()].slice(0, MAX_REASON).join("") };
  } catch (e) {
    return { ok: false, why: e instanceof Error && e.name === "TimeoutError" ? "timeout" : "bad json" };
  }
}
