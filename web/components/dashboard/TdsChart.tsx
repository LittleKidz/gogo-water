"use client";

import { useState } from "react";
import {
  fmtDay,
  fmtHM,
  type HistoryPoint,
  RANGES,
  type RangeKey,
  SERIES,
  type SeriesKey,
  seriesPaths,
  STATUS_LABEL,
  TDS_LIMIT_PPM,
  TRIGGER_LABEL,
} from "@/lib/dashboard";
import { Card, CardTitle } from "./ui";

const W = 760;
const H = 240;

// dot colour = status of that check
const DOT: Record<HistoryPoint["status"], string> = { safe: "bg-safe", warning: "bg-warn", unsafe: "bg-danger" };

type Props = {
  range: RangeKey;
  onRange: (r: RangeKey) => void;
  pts: HistoryPoint[] | null; // null = loading
  now: number | null;
};

/** y axis range for one series: TDS 0 → limit (grows in steps of 125) · turbidity / temp fit the data. */
function yRange(key: SeriesKey, vals: number[]): { yMin: number; yMax: number } {
  const hi = vals.length ? Math.max(...vals) : 0;
  if (key === "tds") return { yMin: 0, yMax: Math.max(TDS_LIMIT_PPM, Math.ceil((hi * 1.05) / 125) * 125) };
  if (!vals.length) return key === "temp" ? { yMin: 20, yMax: 35 } : { yMin: 0, yMax: 3300 };
  const lo = Math.min(...vals);
  const pad = Math.max((hi - lo) * 0.15, key === "temp" ? 1 : 50);
  return { yMin: Math.max(0, lo - pad), yMax: hi + pad };
}

const fmtVal = (v: number, key: SeriesKey) => v.toFixed(SERIES[key].digits);

/** History of every water check (sample values) — TDS / turbidity / temperature tabs. */
export default function TdsChart({ range, onRange, pts, now }: Props) {
  const [series, setSeries] = useState<SeriesKey>("tds");
  const [hover, setHover] = useState<{ cx: number; p: HistoryPoint } | null>(null);
  const cfg = RANGES[range];
  const meta = SERIES[series];
  const t1 = now ?? 0;
  const t0 = t1 - cfg.ms;

  const vals = (pts ?? []).map((p) => p[series]).filter((v): v is number => v != null && Number.isFinite(v));
  const { yMin, yMax } = yRange(series, vals);
  const yTicks = [0, 1, 2, 3, 4].map((i) => yMax - ((yMax - yMin) / 4) * i);
  const limitY = H - ((TDS_LIMIT_PPM - yMin) / (yMax - yMin)) * H;

  const paths = pts && now != null ? seriesPaths(pts, series, { w: W, h: H, t0, t1, yMin, yMax }) : null;

  const xLabels = [0, 1, 2, 3, 4].map((i) => {
    if (now == null) return "";
    if (i === 4) return "ตอนนี้";
    const t = t0 + (cfg.ms / 4) * i;
    return range === "7d" ? fmtDay(t) : fmtHM(t);
  });

  function onMove(e: React.MouseEvent<HTMLDivElement>) {
    if (!paths?.dots.length) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const mx = ((e.clientX - rect.left) / rect.width) * W;
    let best = paths.dots[0];
    for (const d of paths.dots) if (Math.abs(d.cx - mx) < Math.abs(best.cx - mx)) best = d;
    setHover({ cx: best.cx, p: best.p });
  }

  const empty = pts != null && vals.length === 0;
  const hv = hover?.p[series];

  return (
    <Card id="history" className="flex-[999_1_560px] gap-3.5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <CardTitle>ผลตรวจย้อนหลัง</CardTitle>
        <div className="flex flex-wrap gap-2">
          <div role="group" aria-label="ค่าที่แสดง" className="flex gap-1.5 rounded-[10px] border border-line bg-inner p-1">
            {(Object.keys(SERIES) as SeriesKey[]).map((k) => (
              <button
                key={k}
                type="button"
                aria-pressed={k === series}
                onClick={() => {
                  setSeries(k);
                  setHover(null);
                }}
                className={`min-h-9 cursor-pointer rounded-lg px-3.5 text-sm transition-colors ${
                  k === series ? "bg-pill text-pill-ink" : "text-muted hover:text-ink"
                }`}
              >
                {SERIES[k].tab}
              </button>
            ))}
          </div>
          <div role="group" aria-label="ช่วงเวลา" className="flex gap-1.5 rounded-[10px] border border-line bg-inner p-1">
            {(Object.keys(RANGES) as RangeKey[]).map((k) => (
              <button
                key={k}
                type="button"
                aria-pressed={k === range}
                onClick={() => {
                  onRange(k);
                  setHover(null);
                }}
                className={`min-h-9 cursor-pointer rounded-lg px-3.5 text-sm transition-colors ${
                  k === range ? "bg-pill text-pill-ink" : "text-muted hover:text-ink"
                }`}
              >
                {RANGES[k].label}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="text-sm text-soft">{meta.title}</div>

      <div className="flex gap-2.5">
        <div className="flex min-w-[44px] flex-col justify-between pb-[22px] text-right text-xs text-muted">
          {yTicks.map((v, i) => (
            <span key={i}>{fmtVal(v, series)}</span>
          ))}
        </div>
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <div className="relative" onMouseMove={onMove} onMouseLeave={() => setHover(null)}>
            <svg
              role="img"
              aria-label={`กราฟ${meta.title} ย้อนหลัง ${cfg.label}${series === "tds" ? ` พร้อมเส้นเกณฑ์ ${TDS_LIMIT_PPM} ppm` : ""}`}
              width="100%"
              height={H}
              viewBox={`0 0 ${W} ${H}`}
              preserveAspectRatio="none"
              className="block"
            >
              {[1, 2, 3].map((i) => (
                <line key={i} x1="0" y1={(H / 4) * i} x2={W} y2={(H / 4) * i} stroke="#1C2944" strokeWidth="1" vectorEffect="non-scaling-stroke" />
              ))}
              {series === "tds" && (
                <line x1="0" y1={Math.max(1, limitY)} x2={W} y2={Math.max(1, limitY)} stroke="#F87171" strokeWidth="1.5" strokeDasharray="6 6" vectorEffect="non-scaling-stroke" />
              )}
              {paths && (
                <path d={paths.line} fill="none" stroke="#38BDF8" strokeWidth="2" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
              )}
              {hover && (
                <line x1={hover.cx} x2={hover.cx} y1="0" y2={H} stroke="#8FA3BF" strokeWidth="1" vectorEffect="non-scaling-stroke" />
              )}
            </svg>
            {/* one dot per check, coloured by its status — HTML so it stays round with preserveAspectRatio="none" */}
            {paths?.dots.map((d, i) => (
              <span
                key={i}
                aria-hidden
                className={`absolute size-2 -translate-x-1/2 -translate-y-1/2 rounded-full ring-2 ring-card ${DOT[d.p.status]}`}
                style={{ left: `${(d.cx / W) * 100}%`, top: `${(d.cy / H) * 100}%` }}
              />
            ))}
            {hover && hv != null && (
              <div
                className="pointer-events-none absolute top-2 rounded-lg border border-line bg-inner px-2.5 py-1.5 text-xs whitespace-nowrap shadow-lg"
                style={{
                  left: `${(hover.cx / W) * 100}%`,
                  transform: hover.cx / W > 0.7 ? "translateX(calc(-100% - 8px))" : "translateX(8px)",
                }}
              >
                <div className="text-muted">{range === "7d" ? `${fmtDay(hover.p.t)} ${fmtHM(hover.p.t)}` : fmtHM(hover.p.t)}</div>
                <div className="font-display text-sm font-semibold">
                  {fmtVal(hv, series)} {meta.unit}
                </div>
                <div className="text-muted">
                  {STATUS_LABEL[hover.p.status]} · {TRIGGER_LABEL[hover.p.trigger] ?? hover.p.trigger}
                </div>
              </div>
            )}
            {(pts == null || empty) && (
              <div className="absolute inset-0 flex items-center justify-center text-sm text-muted">
                {pts == null ? "กำลังโหลด…" : "ยังไม่มีผลตรวจ"}
              </div>
            )}
          </div>
          <div className="flex justify-between text-xs text-muted">
            {xLabels.map((l, i) => (
              <span key={i}>{l}</span>
            ))}
          </div>
        </div>
      </div>

      <div className="flex flex-wrap gap-[18px] text-[13px] text-muted">
        {(["safe", "warning", "unsafe"] as const).map((s) => (
          <span key={s} className="inline-flex items-center gap-2">
            <span aria-hidden className={`size-2 rounded-full ${DOT[s]}`} />
            {STATUS_LABEL[s]}
          </span>
        ))}
        {series === "tds" && (
          <span className="inline-flex items-center gap-2">
            <span aria-hidden className="w-[18px] border-t-2 border-dashed border-danger" />
            เกณฑ์ {TDS_LIMIT_PPM} ppm
          </span>
        )}
      </div>
      <p className="m-0 text-xs text-muted">ค่าจากน้ำตัวอย่างทุกครั้งที่ตรวจ</p>
    </Card>
  );
}
