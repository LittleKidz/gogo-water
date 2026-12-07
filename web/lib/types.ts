// Shape of one row in public.readings (see CLAUDE.md → Supabase).
export type Reading = {
  id: number;
  received_at: string; // ISO timestamp (server time)
  node_id: number;
  seq: number;
  node_ts: number | null; // node millis() — NOT wall-clock time
  tds_mv: number | null;
  tds_ppm: number | null;
  rssi: number | null; // null = Node1 over the UART wire (no radio)
  // NodeMsg v2 columns (older rows = null)
  type: "reading" | "lid_event" | null;
  boot_id: number | null;
  turb_mv: number | null;
  lux: number | null;
  lid_open: boolean | null;
  lid_open_s: number | null;
  temp_c: number | null; // Gateway DS18B20
};

// Shape of one row in public.checks (README §9.4) — one water check result.
export type CheckStatus = "safe" | "warning" | "unsafe";
export type Check = {
  id: number;
  created_at: string;
  node_id: number;
  tds_ppm: number | null; // sample values the Gateway sent
  turbidity: number | null; // relative turbidity = turb_mv (raw, uncalibrated)
  temp_c: number | null;
  light_lux: number | null;
  lid_open_now_s: number | null;
  trigger: string;
  status: CheckStatus;
  reason: string;
  source: "ai" | "rule_only";
};

// What the Gateway sends to POST /api/ingest (one item). NodeMsg v2 — see firmware/common/node_msg.h.
// Optional fields: missing or null = no value (sensor absent / not this node).
export type IngestItem = {
  node_id: number;
  seq: number;
  node_ts: number;
  type?: "reading" | "lid_event";
  boot_id?: number;
  tds_mv?: number | null;
  tds_ppm?: number | null;
  turb_mv?: number | null; // relative turbidity: voltage at the ESP32 ADC pin (mV)
  lux?: number | null;
  lid_open?: boolean | null;
  lid_open_s?: number | null;
  temp_c?: number | null; // Gateway DS18B20 when the message was received
  rssi?: number;
};

// One point of the TDS card sparkline: t = index of the check (0 = oldest), ppm = its sample TDS.
// The history chart uses HistoryPoint (lib/dashboard.ts) built from `checks`.
export type ChartPoint = { t: number; ppm: number };
