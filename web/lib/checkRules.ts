// Code rules for POST /api/check: the verdict that holds even when every AI model is down.
// Every check with a fixed threshold lives here. The AI prompt (ai.ts) states the same thresholds and gets
// the same trend facts; final status = the worse of AI and rule, so the AI can add a warning but never
// talk one of these away.
import type { CheckInput, Status } from "./checkValidate";
import { TDS_LIMIT_PPM } from "./checkValidate";

export const MAX_REASON = 120; // reason stored in `checks` and sent to the Gateway (code points)
const RULE_REASON_MAX = 100; // rule reasons leave room for the route's "AI offline: " prefix

export const LIGHT_WARN_LUX = 1000; // light at the tank now above this → warning (the LINE light alert too)
export const D_TURB_WARN_MV = 300; // turbidity changed more than ±this since the previous check → warning
// Trend → warning. Placeholders — tune with Node1's real noise level.
export const JUMP_PCT = 50; // TDS above the baseline by more than JUMP_PCT % …
export const JUMP_PPM = 100; // … and by more than JUMP_PPM
export const RISE_STEPS = 3; // TDS rose at least this many checks in a row

// Lid still open at least this long (s) on trigger "lid_open" → warning. Env LID_OPEN_WARN_S, default 60
// = the Gateway's LID_LONG_OPEN_S, so by default every "lid_open" check warns.
const LID_OPEN_WARN_DEFAULT_S = 60;
export function lidOpenWarnS(): number {
  const n = Number(process.env.LID_OPEN_WARN_S);
  return Number.isInteger(n) && n >= 1 && n <= 86400 ? n : LID_OPEN_WARN_DEFAULT_S;
}

/** CheckInput + Node2 light the server looked up (not sent by the Gateway). */
export type CheckContext = CheckInput & { light_lux: number | null };

/** One earlier sample check of the same node (route.ts reads it from `checks`). */
export type HistoryRow = {
  created_at: string;
  tds_ppm: number | null;
  turbidity: number | null;
  temp_c: number | null;
};

/** Trend facts: the rule uses them, and the AI gets them as yes/no facts (models misread such numbers). */
export type Trend = {
  baseline: number | null; // median TDS of recent safe checks (null = none yet)
  baseN: number; // how many checks the baseline comes from
  diff: number | null; // current TDS − baseline (null = no baseline or no current TDS)
  jump: boolean; // diff above JUMP_PCT % of the baseline AND above JUMP_PPM (upward only)
  rise: { steps: number; total: number } | null; // TDS rises in a row ending now (null = no history or no TDS)
  rising: boolean; // rise.steps ≥ RISE_STEPS
};

const isNum = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
export const round1 = (x: number) => Math.round(x * 10) / 10;
export const signed = (x: number) => `${x > 0 ? "+" : ""}${round1(x)}`;

function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** history = recent sample checks, oldest → newest · safeTds = TDS of recent safe checks (any order). */
export function trendFacts(tds: number | null, history: HistoryRow[], safeTds: number[]): Trend {
  const safe = safeTds.filter(isNum);
  const baseline = median(safe);
  const diff = baseline !== null && tds !== null ? tds - baseline : null;
  const jump = baseline !== null && diff !== null && diff > (baseline * JUMP_PCT) / 100 && diff > JUMP_PPM;
  let rise: Trend["rise"] = null;
  if (tds !== null && history.length > 0) {
    const xs = [...history.map((h) => h.tds_ppm).filter(isNum), tds];
    let i = xs.length - 1;
    while (i > 0 && xs[i] > xs[i - 1]) i--;
    rise = { steps: xs.length - 1 - i, total: tds - xs[i] };
  }
  return { baseline, baseN: safe.length, diff, jump, rise, rising: rise !== null && rise.steps >= RISE_STEPS };
}

/** Reasons joined with " · " in order; trailing ones that don't fit are left out. */
function joinReasons(parts: string[]): string {
  let out = parts[0];
  for (const p of parts.slice(1)) {
    const next = `${out} · ${p}`;
    if ([...next].length > RULE_REASON_MAX) break;
    out = next;
  }
  return out;
}

/**
 * The code rule. Always runs; the final answer is never better than it.
 *   unsafe  — TDS above TDS_LIMIT_PPM (the only way to unsafe)
 *   warning — lid open too long · strong light · no TDS · TDS jump vs baseline · steady TDS rise · turbidity jump
 *   safe    — none of the above
 */
export function ruleCheck(input: CheckContext, trend: Trend, lidWarnS = lidOpenWarnS()): { status: Status; reason: string } {
  const tds = input.tds_ppm;
  const over = tds !== null && tds > TDS_LIMIT_PPM; // unsafe: a TDS trend warning would only repeat it
  const warn: string[] = [];
  if (input.trigger === "lid_open" && (input.lid_open_s === null || input.lid_open_s >= lidWarnS)) {
    const s = input.lid_open_s === null ? "" : ` ${Math.round(input.lid_open_s)} วินาที`;
    warn.push(`ฝาเปิดค้าง${s} เสี่ยงสิ่งปนเปื้อน`);
  }
  if (input.light_lux !== null && input.light_lux > LIGHT_WARN_LUX) {
    warn.push(`แสงที่ถัง ${Math.round(input.light_lux)} lux เกิน ${LIGHT_WARN_LUX} lux เสี่ยงตะไคร่และน้ำอุ่น`);
  }
  if (tds === null) warn.push("ไม่มีค่า TDS จากเซนเซอร์");
  if (!over && trend.jump && tds !== null && trend.baseline !== null) {
    warn.push(`TDS ${Math.round(tds)} ppm สูงกว่าค่าปกติ (median ${Math.round(trend.baseline)} ppm)`);
  }
  if (!over && trend.rising && trend.rise) {
    warn.push(`TDS ขึ้นติดกัน ${trend.rise.steps} ครั้ง (${signed(trend.rise.total)} ppm)`);
  }
  if (input.d_turb !== null && Math.abs(input.d_turb) > D_TURB_WARN_MV) {
    warn.push(`ความขุ่นเปลี่ยน ${signed(input.d_turb)} mV (เกิน ±${D_TURB_WARN_MV}) น้ำอาจเปลี่ยนสภาพ`);
  }

  if (tds !== null && tds > TDS_LIMIT_PPM) {
    return { status: "unsafe", reason: joinReasons([`TDS ${Math.round(tds)} ppm เกินเกณฑ์ ${TDS_LIMIT_PPM} ppm`, ...warn]) };
  }
  if (warn.length > 0 || tds === null) return { status: "warning", reason: joinReasons(warn) };
  return { status: "safe", reason: `TDS ${Math.round(tds)} ppm อยู่ในเกณฑ์` };
}
