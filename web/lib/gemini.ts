import "server-only";
import type { CheckInput, Status } from "./checkValidate";
import { STATUSES } from "./checkValidate";

// Gemini via plain REST (no SDK). Docs:
//   https://aistudio.google.com/api-reference/generate-content
//   https://aistudio.google.com/docs/pricing  (gemini-3.5-flash-lite has a free tier)
// Measured 2026-12-06: gemini-3.5-flash-lite ~1.8 s; gemini-3.8-flash did not answer within 30 s.
const DEFAULT_MODEL = "gemini-3.5-flash-lite";
const TIMEOUT_MS = 5000;
export const MAX_REASON = 120;

// Lid still open longer than this (s) on trigger "lid_open" → warning. Env LID_OPEN_WARN_S, default 60.
const LID_OPEN_WARN_DEFAULT_S = 60;
function lidOpenWarnS(): number {
  const n = Number(process.env.LID_OPEN_WARN_S);
  return Number.isInteger(n) && n >= 1 && n <= 86400 ? n : LID_OPEN_WARN_DEFAULT_S;
}

const systemPrompt = (lidWarnS: number) => `คุณคือระบบคัดกรองคุณภาพน้ำดื่มเบื้องต้นของตู้กดน้ำ GoGo Water
- เป็นการคัดกรองจากเซนเซอร์เท่านั้น ไม่ได้ตรวจเชื้อโรคหรือโลหะหนัก อย่าอ้างว่าน้ำปลอดเชื้อ
- tds_ppm: ปริมาณสารละลาย (ppm), เกิน 1000 ถือว่าไม่ควรดื่ม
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
ตอบ status เป็น safe, warning หรือ unsafe และ reason เป็นภาษาไทยสั้น ๆ ไม่เกิน ${MAX_REASON} ตัวอักษร`;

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

export type AiResult = { ok: true; status: Status; reason: string } | { ok: false; why: string };

/**
 * Ask Gemini. Never throws. On any failure returns { ok:false, why } where `why` is a short
 * category safe to log (no key, no response body).
 */
export async function askGemini(input: AiInput): Promise<AiResult> {
  const key = process.env.GEMINI_API_KEY;
  if (!key) return { ok: false, why: "no key" };
  const model = process.env.GEMINI_MODEL || DEFAULT_MODEL;
  if (!/^[a-z0-9.\-]+$/i.test(model)) return { ok: false, why: "bad model name" };

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": key }, // key in header, never in URL
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt(lidOpenWarnS()) }] },
        contents: [{ role: "user", parts: [{ text: JSON.stringify(input) }] }],
        generationConfig: {
          responseMimeType: "application/json",
          responseJsonSchema: RESPONSE_SCHEMA,
          temperature: 0,
        },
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
    const text: unknown = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (typeof text !== "string") return { ok: false, why: "no text" };
    const out = JSON.parse(text);
    if (!STATUSES.includes(out?.status)) return { ok: false, why: "bad status" };
    if (typeof out.reason !== "string" || out.reason.trim() === "") return { ok: false, why: "bad reason" };
    return { ok: true, status: out.status, reason: [...out.reason.trim()].slice(0, MAX_REASON).join("") };
  } catch (e) {
    return { ok: false, why: e instanceof Error && e.name === "TimeoutError" ? "timeout" : "bad json" };
  }
}
