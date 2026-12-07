import type { IngestItem } from "./types";

export const MAX_BATCH = 100;

type Result = { ok: true; items: IngestItem[] } | { ok: false; error: string };

function isInt(v: unknown, min: number, max: number): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;
}

function isNum(v: unknown, min: number, max: number): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= min && v <= max;
}

// Optional nullable fields (NodeMsg v2). Missing or null = no value.
// [check, error message]
const OPTIONAL: Record<string, [(v: unknown) => boolean, string]> = {
  tds_mv: [(v) => isInt(v, 0, 3300), "int 0–3300"],
  tds_ppm: [(v) => isNum(v, 0, 5000), "number 0–5000"],
  turb_mv: [(v) => isInt(v, 0, 5000), "int 0–5000"], // voltage at the ADC pin; headroom above 3300
  lux: [(v) => isNum(v, 0, 200000), "number 0–200000"],
  lid_open: [(v) => typeof v === "boolean", "boolean"],
  lid_open_s: [(v) => isInt(v, 0, 4294967295), "int ≥ 0"],
  temp_c: [(v) => isNum(v, -10, 100), "number -10–100"],
};

const ALLOWED_KEYS = new Set(["node_id", "seq", "node_ts", "type", "boot_id", "rssi", ...Object.keys(OPTIONAL)]);
const TYPES = ["reading", "lid_event"];

function validateItem(x: unknown, i: number): IngestItem | string {
  if (typeof x !== "object" || x === null || Array.isArray(x)) return `item ${i}: not an object`;
  const o = x as Record<string, unknown>;

  for (const k of Object.keys(o)) {
    if (!ALLOWED_KEYS.has(k)) return `item ${i}: unknown field "${k}"`;
  }
  if (!isInt(o.node_id, 1, 32)) return `item ${i}: node_id must be int 1–32`;
  if (!isInt(o.seq, 0, Number.MAX_SAFE_INTEGER)) return `item ${i}: seq must be int ≥ 0`;
  if (!isInt(o.node_ts, 0, Number.MAX_SAFE_INTEGER)) return `item ${i}: node_ts must be int ≥ 0`;
  if (o.type !== undefined && !TYPES.includes(o.type as string)) return `item ${i}: type must be reading|lid_event`;
  if (o.boot_id !== undefined && !isInt(o.boot_id, 0, 4294967295)) return `item ${i}: boot_id must be uint32`;
  // rssi null = no radio link (Node1 over UART) -> column stays null
  if (o.rssi !== undefined && o.rssi !== null && !isInt(o.rssi, -127, 0)) return `item ${i}: rssi must be int -127–0 or null`;

  const item: IngestItem = { node_id: o.node_id, seq: o.seq, node_ts: o.node_ts };
  if (o.type !== undefined) item.type = o.type as IngestItem["type"];
  if (o.boot_id !== undefined) item.boot_id = o.boot_id as number;
  if (o.rssi !== undefined && o.rssi !== null) item.rssi = o.rssi as number;

  for (const [k, [ok, msg]] of Object.entries(OPTIONAL)) {
    const v = o[k];
    if (v === undefined || v === null) continue; // column stays null
    if (!ok(v)) return `item ${i}: ${k} must be ${msg} or null`;
    (item as Record<string, unknown>)[k] = v;
  }
  return item;
}

/** Accepts one object or an array of objects (store-and-forward batch). */
export function validatePayload(body: unknown): Result {
  const list = Array.isArray(body) ? body : [body];
  if (list.length === 0) return { ok: false, error: "empty array" };
  if (list.length > MAX_BATCH) return { ok: false, error: `max ${MAX_BATCH} items per request` };

  const items: IngestItem[] = [];
  for (let i = 0; i < list.length; i++) {
    const r = validateItem(list[i], i);
    if (typeof r === "string") return { ok: false, error: r };
    items.push(r);
  }
  return { ok: true, items };
}
