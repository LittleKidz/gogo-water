// Pure helpers for the dashboard (no React, easy to explain/test).
import type { ChartPoint, Check, Reading } from "./types";

export const TDS_LIMIT = 1000; // ppm — กรมอนามัย
export const ONLINE_MS = 30_000; // node is "online" if last reading is newer than this
export const NODE1 = 1;
export const NODE2 = 2;

export type RangeKey = "1h" | "24h" | "7d";
export const RANGES: Record<RangeKey, { label: string; ms: number; bucketS: number }> = {
  "1h": { label: "1 ชม.", ms: 3_600_000, bucketS: 30 },
  "24h": { label: "24 ชม.", ms: 86_400_000, bucketS: 600 },
  "7d": { label: "7 วัน", ms: 7 * 86_400_000, bucketS: 3600 },
};

// ---------- water status = latest row of `checks` (rule + AI, see README §9.3) ----------
export type WaterLevel = "safe" | "warning" | "unsafe" | "unknown";
export const NO_DATA = "ไม่มีข้อมูล";

export const SOURCE_LABEL: Record<Check["source"], string> = { ai: "AI", rule_only: "ตามเกณฑ์" };
export const TRIGGER_LABEL: Record<string, string> = {
  boot: "เปิดเครื่อง",
  periodic: "ตรวจตามรอบ",
  lid_closed: "หลังปิดฝา",
  lid_open: "ฝาเปิดค้าง",
  dashboard: "สั่งจากหน้าเว็บ",
  cup: "วางแก้ว",
  delta: "ค่าเปลี่ยน",
};
export const STATUS_LABEL: Record<WaterLevel, string> = {
  safe: "ปลอดภัย",
  warning: "เฝ้าระวัง",
  unsafe: "ไม่ปลอดภัย",
  unknown: "ไม่ทราบสถานะ",
};

export function checkStatus(check: Check | undefined): { level: WaterLevel; reason: string } {
  if (!check) return { level: "unknown", reason: "ยังไม่มีผลตรวจ" };
  return { level: check.status, reason: check.reason || NO_DATA };
}

// ---------- packet delivery rate from seq gaps, per (node_id, boot_id) ----------
/**
 * seq restarts at 0 on every boot, so each (node_id, boot_id) is its own sequence.
 * Rows without boot_id (before NodeMsg v2) fall back to "seq went down = new boot".
 * readings: newest first (any order works for boot_id rows).
 */
export function packetDelivery(readings: Reading[]): number | null {
  if (readings.length < 2) return null;
  const segs = new Map<string, Set<number>>();
  let legacy = 0; // segment counter for rows without boot_id
  let prevLegacySeq: number | null = null;
  for (const r of [...readings].reverse()) {
    let key: string;
    if (r.boot_id != null) {
      key = `${r.node_id}:${r.boot_id}`;
    } else {
      if (prevLegacySeq != null && r.seq < prevLegacySeq) legacy++;
      prevLegacySeq = r.seq;
      key = `${r.node_id}:legacy${legacy}`;
    }
    let set = segs.get(key);
    if (!set) segs.set(key, (set = new Set()));
    set.add(r.seq);
  }
  let expected = 0;
  let received = 0;
  for (const set of segs.values()) {
    let lo = Infinity;
    let hi = -Infinity;
    for (const s of set) {
      if (s < lo) lo = s;
      if (s > hi) hi = s;
    }
    expected += hi - lo + 1;
    received += set.size;
  }
  return expected > 0 ? Math.min(1, received / expected) : null;
}

// ---------- formatting ----------
const TZ = "Asia/Bangkok";
export const fmtPpm = (v: number) => (v >= 100 ? Math.round(v).toString() : v.toFixed(1));
export const fmtClock = (iso: string | number) =>
  new Date(iso).toLocaleTimeString("th-TH", { timeZone: TZ, hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
export const fmtHM = (t: number) =>
  new Date(t).toLocaleTimeString("th-TH", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hour12: false });
export const fmtDay = (t: number) => new Date(t).toLocaleDateString("th-TH", { timeZone: TZ, day: "numeric", month: "short" });

/** Node1 talks over the UART wire → rssi is null (no radio). */
export const fmtRssi = (r: Reading | undefined) =>
  !r ? NO_DATA : r.rssi == null ? (r.node_id === NODE1 ? "UART (สาย)" : NO_DATA) : `${r.rssi} dBm`;

export function fmtAgo(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} วิ`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} นาที`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} ชม.`;
  return `${Math.round(h / 24)} วัน`;
}

// ---------- SVG path builders ----------
/**
 * Line + area paths for a time series. Breaks the line where there is a gap
 * bigger than `maxGapMs` so offline periods are not drawn as a straight line.
 */
export function buildPaths(
  pts: ChartPoint[],
  opts: { w: number; h: number; t0: number; t1: number; yMin: number; yMax: number; maxGapMs: number },
) {
  const { w, h, t0, t1, yMin, yMax, maxGapMs } = opts;
  const x = (t: number) => ((t - t0) / Math.max(1, t1 - t0)) * w;
  const y = (v: number) => h - ((Math.min(Math.max(v, yMin), yMax) - yMin) / Math.max(1e-9, yMax - yMin)) * h;

  const segments: ChartPoint[][] = [];
  for (const p of pts) {
    const seg = segments[segments.length - 1];
    if (!seg || p.t - seg[seg.length - 1].t > maxGapMs) segments.push([p]);
    else seg.push(p);
  }

  let line = "";
  let area = "";
  for (const seg of segments) {
    const d = seg.map((p, i) => `${i ? "L" : "M"}${x(p.t).toFixed(1)} ${y(p.ppm).toFixed(1)}`).join(" ");
    line += d + " ";
    if (seg.length > 1) {
      area += `${d} L${x(seg[seg.length - 1].t).toFixed(1)} ${h} L${x(seg[0].t).toFixed(1)} ${h} Z `;
    }
  }
  // a single isolated point → tiny dot so it is still visible
  const dots = segments.filter((s) => s.length === 1).map((s) => ({ cx: x(s[0].t), cy: y(s[0].ppm) }));
  return { line: line.trim(), area: area.trim(), dots };
}

/** Merge one new reading into bucketed chart points (keeps a running average per bucket). */
export function mergeIntoBuckets(
  pts: (ChartPoint & { n: number })[],
  r: Reading,
  bucketS: number,
  fromMs: number,
): (ChartPoint & { n: number })[] {
  if (r.tds_ppm == null) return pts;
  const t = Date.parse(r.received_at);
  const size = bucketS * 1000;
  const b = Math.floor(t / size) * size; // same origin as date_bin(…, '2000-01-01') for these sizes
  const out = pts.filter((p) => p.t >= fromMs - size);
  const last = out[out.length - 1];
  if (last && last.t === b) {
    const n = last.n + 1;
    out[out.length - 1] = { t: b, ppm: (last.ppm * last.n + r.tds_ppm) / n, n };
  } else if (!last || b > last.t) {
    out.push({ t: b, ppm: r.tds_ppm, n: 1 });
  }
  return out;
}

// ---------- event log (derived from real rows) ----------
export type EventItem = { t: number; text: string; tone: "info" | "ok" | "warn" | "bad" | "muted" };

const CHECK_TONE: Record<Check["status"], EventItem["tone"]> = { safe: "ok", warning: "warn", unsafe: "bad" };

/** All inputs newest first. Check results, lid open/close, Node1 reconnects/reboots. */
export function deriveEvents(node1: Reading[], node2: Reading[], checks: Check[], limit = 6): EventItem[] {
  const ev: EventItem[] = [];

  for (const c of checks) {
    const trig = TRIGGER_LABEL[c.trigger] ?? c.trigger;
    ev.push({ t: Date.parse(c.created_at), text: `ผลตรวจ: ${STATUS_LABEL[c.status]} (${trig} · ${SOURCE_LABEL[c.source]})`, tone: CHECK_TONE[c.status] });
  }

  for (const r of node2) {
    if (r.type !== "lid_event" || r.lid_open == null) continue;
    const t = Date.parse(r.received_at);
    if (r.lid_open) ev.push({ t, text: "ฝาถังถูกเปิด", tone: "warn" });
    else ev.push({ t, text: r.lid_open_s != null ? `ปิดฝาถัง (เปิดไป ${fmtAgo(r.lid_open_s * 1000)})` : "ปิดฝาถัง", tone: "info" });
  }

  const asc = [...node1].reverse();
  for (let i = 1; i < asc.length; i++) {
    const r = asc[i];
    const prev = asc[i - 1];
    const t = Date.parse(r.received_at);
    const gap = t - Date.parse(prev.received_at);
    if (gap > ONLINE_MS) ev.push({ t, text: `Node1 กลับมาออนไลน์ (ขาดไป ${fmtAgo(gap)})`, tone: "ok" });
    const rebooted = r.boot_id != null && prev.boot_id != null ? r.boot_id !== prev.boot_id : r.seq < prev.seq;
    if (rebooted) ev.push({ t, text: "Node1 รีบูต (boot ใหม่)", tone: "muted" });
  }

  return ev.sort((a, b) => b.t - a.t).slice(0, limit);
}
