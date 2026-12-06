// Shape of one row in public.readings (see CLAUDE.md → Supabase).
export type Reading = {
  id: number;
  received_at: string; // ISO timestamp (server time)
  node_id: number;
  seq: number;
  node_ts: number | null; // node millis() — NOT wall-clock time
  tds_mv: number | null;
  tds_ppm: number | null;
  rssi: number | null;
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

// One point of the history chart (from readings_bucketed RPC).
export type ChartPoint = { t: number; ppm: number };
