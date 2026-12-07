import { buildPaths, fmtAgo, fmtPpm, NO_DATA, SOURCE_LABEL, STATUS_LABEL, TDS_LIMIT_PPM, TRIGGER_LABEL, type WaterLevel } from "@/lib/dashboard";
import type { ChartPoint, Check } from "@/lib/types";
import { Chip } from "./ui";

const LEVEL: Record<WaterLevel, { box: string; soft: string; big: string; stroke: string }> = {
  safe: { box: "bg-safe-bg border-safe-line", soft: "text-safe-soft", big: "text-safe-ink", stroke: "#34D399" },
  warning: { box: "bg-warn-bg border-warn-line", soft: "text-warn-ink", big: "text-warn", stroke: "#FBBF24" },
  unsafe: { box: "bg-danger-bg border-danger-line", soft: "text-danger-ink", big: "text-danger", stroke: "#F87171" },
  unknown: { box: "bg-card border-line", soft: "text-muted", big: "text-soft", stroke: "#8FA3BF" },
};

function LevelIcon({ level, color }: { level: WaterLevel; color: string }) {
  return (
    <svg aria-hidden width="30" height="30" viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="12" r="9" />
      {level === "safe" && <path d="M8 12.5l2.5 2.5L16 9.5" />}
      {(level === "warning" || level === "unsafe") && <path d="M12 7.5v5.5M12 16.5h.01" />}
      {level === "unknown" && <path d="M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .8-1 1.5v.2M12 16.5h.01" />}
    </svg>
  );
}

/** Latest row of `checks`: status, reason, source, trigger and how old the result is (ticks every second). */
export function StatusCard({ check, now }: { check: Check | undefined; now: number | null }) {
  const level: WaterLevel = check?.status ?? "unknown";
  const s = LEVEL[level];
  const age = check && now != null ? fmtAgo(now - Date.parse(check.created_at)) : null;
  return (
    <div className={`flex flex-col gap-2.5 rounded-2xl border p-5 ${s.box}`}>
      <div className={`flex items-center justify-between gap-2 ${s.soft}`}>
        <span className="text-sm">สถานะน้ำ (ผลตรวจล่าสุด)</span>
        {check && <Chip tone="outline">{SOURCE_LABEL[check.source]}</Chip>}
      </div>
      <div className="flex items-center gap-2.5">
        <LevelIcon level={level} color={s.stroke} />
        <span className={`text-[30px] font-semibold ${s.big}`}>{STATUS_LABEL[level]}</span>
      </div>
      <p className={`m-0 text-sm ${s.soft}`}>{check ? check.reason || NO_DATA : `ยังไม่มีผลตรวจ · ${NO_DATA}`}</p>
      {check && (
        <span className={`text-xs ${s.soft}`}>
          เหตุที่ตรวจ: {TRIGGER_LABEL[check.trigger] ?? check.trigger} · ตรวจเมื่อ {age == null ? "—" : `${age}ที่แล้ว`}
        </span>
      )}
    </div>
  );
}

/** pts.t = index (0 = oldest of the last checks), not a time. */
function Sparkline({ pts }: { pts: ChartPoint[] }) {
  if (pts.length === 0) return <div className="h-12 rounded-lg bg-inner" aria-hidden />;
  const vals = pts.map((p) => p.ppm);
  let lo = Math.min(...vals);
  let hi = Math.max(...vals);
  const pad = Math.max(10, (hi - lo) * 0.15);
  lo = Math.max(0, lo - pad);
  hi = hi + pad;
  const { line, area, dots } = buildPaths(pts, {
    w: 200, h: 46, t0: 0, t1: Math.max(1, pts.length - 1), yMin: lo, yMax: hi, maxGapMs: Infinity,
  });
  return (
    <svg role="img" aria-label={`TDS ผลตรวจ ${pts.length} ครั้งล่าสุด`} width="100%" height="48" viewBox="0 0 200 48" preserveAspectRatio="none">
      <path d={area} fill="#38BDF8" fillOpacity="0.15" />
      <path d={line} fill="none" stroke="#38BDF8" strokeWidth="2" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
      {dots.map((d, i) => (
        <circle key={i} cx={d.cx} cy={d.cy} r="2" fill="#38BDF8" />
      ))}
    </svg>
  );
}

/** Big number = TDS of the latest sample (checks); sparkline = TDS of the last sample checks. */
export function TdsCard({ ppm, spark, now }: { ppm: number | null; spark: ChartPoint[]; now: number | null }) {
  return (
    <div className="flex flex-col gap-1.5 rounded-2xl border border-line bg-card p-5">
      <div className="flex items-center justify-between">
        <span className="text-sm text-muted">TDS · ตัวอย่างล่าสุด</span>
        <Chip>Node1</Chip>
      </div>
      <div className="flex items-baseline gap-1.5">
        <span className={`font-display font-semibold ${ppm == null ? "text-xl text-muted" : "text-4xl"}`}>
          {ppm == null ? NO_DATA : fmtPpm(ppm)}
        </span>
        {ppm != null && <span className="text-[15px] text-muted">ppm</span>}
      </div>
      {now != null ? <Sparkline pts={spark} /> : <div className="h-12" />}
      <span className="text-[13px] text-muted">เกณฑ์ ≤ {TDS_LIMIT_PPM} ppm (เข้มกว่าประกาศ สธ. ที่ 500)</span>
    </div>
  );
}

/** One value with a unit, or "ไม่มีข้อมูล". */
export function ValueCard({ title, chip, value, unit, note }: { title: string; chip: string; value: string | null; unit: string; note: string }) {
  return (
    <div className="flex flex-col gap-1.5 rounded-2xl border border-line bg-card p-5">
      <div className="flex items-center justify-between">
        <span className="text-sm text-muted">{title}</span>
        <Chip>{chip}</Chip>
      </div>
      <div className="flex items-baseline gap-1.5">
        <span className={`font-display font-semibold ${value == null ? "text-xl text-muted" : "text-4xl"}`}>{value ?? NO_DATA}</span>
        {value != null && <span className="text-[15px] text-muted">{unit}</span>}
      </div>
      <span className="mt-auto pt-2.5 text-[13px] text-muted">{note}</span>
    </div>
  );
}
