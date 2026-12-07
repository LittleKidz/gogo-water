"use client";

import { useMemo, useState } from "react";
import { useDashboardData } from "@/hooks/useDashboardData";
import { deriveEvents, fmtAgo, fmtRssi, NO_DATA, ONLINE_MS, packetDelivery, type RangeKey } from "@/lib/dashboard";
import Sidebar from "./Sidebar";
import Header from "./Header";
import { StatusCard, TdsCard, ValueCard } from "./KpiCards";
import TdsChart from "./TdsChart";
import DevicePanel, { type DeviceRow } from "./DevicePanel";
import { EventLog, LidLightCard, MetricsCard } from "./BottomCards";

const pct = (p: number | null) => (p == null ? NO_DATA : `${(p * 100).toFixed(1)}%`);

export default function Dashboard() {
  const [range, setRange] = useState<RangeKey>("1h");
  const { node1, node2, temp, checks, chart, spark, live, error, now } = useDashboardData(range);

  const n1 = node1[0];
  const n2 = node2[0];
  const check = checks[0]; // latest water check = the sample values shown on the cards
  const lastClosed = useMemo(() => node2.find((r) => r.type === "lid_event" && r.lid_open === false && r.lid_open_s != null), [node2]);
  const newest = [n1, n2].filter(Boolean).sort((a, b) => Date.parse(b!.received_at) - Date.parse(a!.received_at))[0]; // any node → Gateway is posting

  const pdr1 = useMemo(() => packetDelivery(node1), [node1]);
  const pdr2 = useMemo(() => packetDelivery(node2), [node2]);
  const pdrAll = useMemo(() => packetDelivery([...node1, ...node2]), [node1, node2]);
  const events = useMemo(() => deriveEvents(node1, node2, checks), [node1, node2, checks]);

  const age = (iso?: string) => (iso && now != null ? now - Date.parse(iso) : null);
  const n1Age = age(n1?.received_at);
  const n2Age = age(n2?.received_at);
  const gwAge = age(newest?.received_at);
  const online = (a: number | null) => a != null && a < ONLINE_MS;
  const seen = (a: number | null) => (a == null ? NO_DATA : `${fmtAgo(a)}ที่แล้ว`);

  const devices: DeviceRow[] = [
    {
      name: "Node1",
      board: "ESP32-S3 N16R8",
      sensors: "TDS · ความขุ่น (ส่งผ่านสาย UART)",
      connected: true,
      online: online(n1Age),
      lastSeen: seen(n1Age),
      rssi: fmtRssi(n1),
      pdr: pct(pdr1),
    },
    {
      name: "Gateway",
      board: "ESP32 DevKit V1",
      sensors: "อุณหภูมิน้ำ · Ultrasonic · Servo",
      connected: true,
      online: online(gwAge),
      lastSeen: seen(gwAge),
      rssi: "—",
      pdr: "—",
    },
    {
      name: "Node2",
      board: "ESP32-S3",
      sensors: "แสง (BH1750) · ฝาถัง (Hall)",
      connected: true,
      online: online(n2Age),
      lastSeen: seen(n2Age),
      rssi: fmtRssi(n2),
      pdr: pct(pdr2),
    },
  ];

  return (
    <div className="flex min-h-screen flex-col md:flex-row">
      <Sidebar />
      <main id="overview" className="min-w-0 flex-1 px-4 pt-6 pb-10 md:px-7">
        <div className="mx-auto flex max-w-[1360px] flex-col gap-5">
          <Header live={live} lastAt={newest?.received_at} />

          {error && (
            <div role="alert" className="rounded-xl border border-danger-line bg-danger-bg px-4 py-3 text-sm text-danger-ink">
              {error}
            </div>
          )}

          <section aria-label="สถานะล่าสุด" className="grid grid-cols-[repeat(auto-fit,minmax(240px,1fr))] gap-4">
            <StatusCard check={check} now={now} />
            <TdsCard ppm={check?.tds_ppm ?? null} spark={spark} now={now} />
            <ValueCard
              title="ความขุ่น · ตัวอย่างล่าสุด"
              chip="Node1"
              value={check?.turbidity == null ? null : Math.round(check.turbidity).toString()}
              unit="mV"
              note="ค่าสัมพัทธ์ (แรงดันที่ขา ADC) ยังไม่ได้ปรับเทียบเป็น NTU"
            />
            <ValueCard
              title="อุณหภูมิน้ำ"
              chip="Gateway"
              value={temp?.temp_c == null ? null : temp.temp_c.toFixed(1)}
              unit="°C"
              note={temp ? `DS18B20 · วัดเมื่อ ${seen(age(temp.received_at))}` : "DS18B20"}
            />
          </section>

          <section className="flex flex-wrap gap-4">
            <TdsChart range={range} onRange={setRange} pts={chart} now={now} />
            <DevicePanel rows={devices} />
          </section>

          <section className="flex flex-wrap gap-4">
            <EventLog events={events} />
            <LidLightCard latest={n2} lastClosed={lastClosed} online={online(n2Age)} now={now} />
            <MetricsCard pdr={pdrAll} />
          </section>

          <footer className="flex flex-wrap justify-between gap-2 pt-1 text-xs text-muted">
            <span>GoGo Water · Embedded System (CEDT) Final Project 2026</span>
            <span>ระบบคัดกรองเบื้องต้น ไม่ใช่การตรวจทางห้องแล็บ</span>
          </footer>
        </div>
      </main>
    </div>
  );
}
