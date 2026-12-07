import { fmtAgo, fmtHM, NO_DATA, type EventItem } from "@/lib/dashboard";
import type { Reading } from "@/lib/types";
import { Card, CardTitle, Chip, InnerTile } from "./ui";

const TONE: Record<EventItem["tone"], string> = {
  info: "bg-accent",
  ok: "bg-safe",
  warn: "bg-warn",
  bad: "bg-danger",
  muted: "bg-muted",
};

export function EventLog({ events }: { events: EventItem[] }) {
  return (
    <Card id="events" className="flex-[2_1_420px] gap-3">
      <CardTitle>เหตุการณ์ล่าสุด</CardTitle>
      {events.length === 0 ? (
        <p className="m-0 py-2.5 text-sm text-muted">{NO_DATA}</p>
      ) : (
        <ol className="m-0 flex list-none flex-col gap-1 p-0">
          {events.map((e, i) => (
            <li key={`${e.t}-${i}`} className="flex items-start gap-3 border-b border-line py-2.5 last:border-b-0">
              <span className="min-w-11 pt-px font-display text-[13px] text-muted">{fmtHM(e.t)}</span>
              <span aria-hidden className={`mt-1.5 size-[9px] flex-none rounded-full ${TONE[e.tone]}`} />
              <span className="text-sm">{e.text}</span>
            </li>
          ))}
        </ol>
      )}
    </Card>
  );
}

/**
 * Node2: lid + light. latest = newest Node2 row (lid state is in every row's flags),
 * lastClosed = newest lid_event with lid_open_s (how long the lid was open last time).
 */
export function LidLightCard({ latest, lastClosed, online, now }: { latest?: Reading; lastClosed?: Reading; online: boolean; now: number | null }) {
  const lid = latest?.lid_open == null ? null : latest.lid_open ? "เปิด" : "ปิด";
  const lux = latest?.lux == null ? null : `${Math.round(latest.lux).toLocaleString("th-TH")} lux`;
  const openS = lastClosed?.lid_open_s == null ? null : fmtAgo(lastClosed.lid_open_s * 1000);
  const age = latest && now != null ? `${fmtAgo(now - Date.parse(latest.received_at))}ที่แล้ว` : null;
  return (
    <Card className="flex-[1_1_280px] gap-3.5">
      <div className="flex items-center justify-between">
        <CardTitle>ฝาถัง · แสง</CardTitle>
        <Chip tone={online ? "live" : "pending"}>Node2 · {online ? "สด" : "ออฟไลน์"}</Chip>
      </div>
      <div className="grid grid-cols-2 gap-2.5">
        <InnerTile label="ฝาถัง" value={lid} />
        <InnerTile label="แสงล่าสุด" value={lux} />
        <InnerTile label="ฝาเปิดครั้งล่าสุดนาน" value={openS} />
        <InnerTile label="อัปเดตเมื่อ" value={age} />
      </div>
    </Card>
  );
}

const C = 2 * Math.PI * 26;

function Ring({ label, pct, value }: { label: string; pct: number | null; value: string }) {
  return (
    <div className="flex flex-col items-center gap-1.5">
      <svg role="img" aria-label={`${label} ${pct == null ? "ยังไม่มีข้อมูล" : value}`} width="76" height="76" viewBox="0 0 64 64">
        <circle cx="32" cy="32" r="26" fill="none" stroke="#1C2944" strokeWidth="6" />
        {pct != null && pct > 0 && (
          <circle
            cx="32" cy="32" r="26" fill="none" stroke="#38BDF8" strokeWidth="6" strokeLinecap="round"
            strokeDasharray={`${(pct * C).toFixed(1)} ${C.toFixed(1)}`}
            transform="rotate(-90 32 32)"
          />
        )}
        <text x="32" y="36" textAnchor="middle" fontSize="12" fontWeight="600" fill="#E6EDF7">
          {value}
        </text>
      </svg>
      <span className="text-center text-[13px] text-soft">{label}</span>
    </div>
  );
}

export function MetricsCard({ pdr }: { pdr: number | null }) {
  return (
    <Card id="metrics" className="flex-[1_1_280px] gap-3.5">
      <CardTitle>ประสิทธิภาพระบบ</CardTitle>
      <div className="grid grid-cols-3 gap-2">
        <Ring label="Packet delivery" pct={pdr} value={pdr == null ? "—" : `${(pdr * 100).toFixed(1)}%`} />
        <Ring label="Uptime 24 ชม." pct={null} value="—" />
        <Ring label="AI accuracy" pct={null} value="—" />
      </div>
      <span className="text-xs text-muted">
        Packet delivery คำนวณจาก seq แยกตาม (node_id, boot_id) ของ Node1 + Node2 · Uptime, AI accuracy: ยังไม่มีข้อมูล
      </span>
    </Card>
  );
}
