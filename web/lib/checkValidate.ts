// Validation for POST /api/check (Gateway asks "is the water safe?").

// boot / periodic / lid_closed = Gateway took a fresh water sample first
// lid_open = lid still open ≥ 60 s (no new sample; lid_open_s = seconds open so far)
// cup / delta = no longer sent by the Gateway (kept so older firmware is still accepted)
export const TRIGGERS = ["lid_closed", "lid_open", "periodic", "dashboard", "boot", "cup", "delta"] as const;
export type Trigger = (typeof TRIGGERS)[number];

// Numeric inputs: every one may be null (sensor not connected / no value yet).
// Ranges are sanity limits, not quality thresholds.
const NUM_FIELDS = {
  tds_ppm: [0, 5000],
  turbidity: [0, 5000], // relative value (uncalibrated sensor)
  temp_c: [-10, 100],
  d_tds: [-5000, 5000], // change in TDS since previous check
  d_turb: [-5000, 5000],
  water_age_h: [0, 8760], // hours since tank refill (≤ 1 year)
  lid_open_s: [0, 604800], // seconds lid was open (≤ 1 week)
  light_lux_h: [0, 1e7], // light exposure, lux·hours
} as const;

export type NumField = keyof typeof NUM_FIELDS;

export type CheckInput = { node_id: number; trigger: Trigger } & Record<NumField, number | null>;

const ALLOWED = new Set<string>(["node_id", "trigger", ...Object.keys(NUM_FIELDS)]);

export function validateCheck(x: unknown): { ok: true; input: CheckInput } | { ok: false; error: string } {
  if (typeof x !== "object" || x === null || Array.isArray(x)) return { ok: false, error: "body must be an object" };
  const o = x as Record<string, unknown>;

  for (const k of Object.keys(o)) {
    if (!ALLOWED.has(k)) return { ok: false, error: `unknown field "${k}"` };
  }

  const id = o.node_id;
  if (typeof id !== "number" || !Number.isInteger(id) || id < 1 || id > 32) {
    return { ok: false, error: "node_id must be int 1–32" };
  }
  if (typeof o.trigger !== "string" || !(TRIGGERS as readonly string[]).includes(o.trigger)) {
    return { ok: false, error: `trigger must be one of ${TRIGGERS.join("|")}` };
  }

  const input = { node_id: id, trigger: o.trigger as Trigger } as CheckInput;
  for (const [k, [min, max]] of Object.entries(NUM_FIELDS) as [NumField, readonly [number, number]][]) {
    const v = o[k];
    if (v === undefined || v === null) {
      input[k] = null; // missing = unknown
    } else if (typeof v === "number" && Number.isFinite(v) && v >= min && v <= max) {
      input[k] = v;
    } else {
      return { ok: false, error: `${k} must be a number ${min}–${max} or null` };
    }
  }
  return { ok: true, input };
}

// ---------- decision ----------

export type Status = "safe" | "warning" | "unsafe";
export const STATUSES: readonly Status[] = ["safe", "warning", "unsafe"];
const RANK: Record<Status, number> = { safe: 0, warning: 1, unsafe: 2 };

// ประกาศ สธ. ฉบับที่ 61 (น้ำบริโภคในภาชนะบรรจุที่ปิดสนิท) + มอก.257-2549: ≤ 500 มก./ล. (Total Solids)
export const TDS_LIMIT_PPM = 500;

/** Fixed rule (always runs; final answer can never be better than this). */
export function ruleCheck(input: CheckInput): { status: Status; reason: string } {
  if (input.tds_ppm === null) return { status: "warning", reason: "ไม่มีค่า TDS จากเซนเซอร์" };
  if (input.tds_ppm > TDS_LIMIT_PPM) {
    return { status: "unsafe", reason: `TDS ${Math.round(input.tds_ppm)} ppm เกินเกณฑ์ ${TDS_LIMIT_PPM} ppm` };
  }
  return { status: "safe", reason: `TDS ${Math.round(input.tds_ppm)} ppm อยู่ในเกณฑ์` };
}

/** The worse of two statuses (safe < warning < unsafe). */
export const worse = (a: Status, b: Status): Status => (RANK[a] >= RANK[b] ? a : b);
export const rank = (s: Status) => RANK[s];
