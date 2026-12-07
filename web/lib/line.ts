// LINE Messaging API push helpers (server only).
// Env: LINE_CHANNEL_ACCESS_TOKEN, LINE_TO (Vercel only, never commit values).
// Never throws: missing env / HTTP error / timeout → console.warn + false.

const PUSH_URL = "https://api.line.me/v2/bot/message/push";
const TIMEOUT_MS = 3000;
const SITE_URL = "https://gogo-water.vercel.app";

export async function pushLine(text: string): Promise<boolean> {
  const token = process.env.LINE_CHANNEL_ACCESS_TOKEN;
  const to = process.env.LINE_TO;
  if (!token || !to) {
    console.warn("[line] LINE_CHANNEL_ACCESS_TOKEN or LINE_TO not set, skip push");
    return false;
  }
  try {
    const res = await fetch(PUSH_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ to, messages: [{ type: "text", text }] }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) {
      const body = (await res.text().catch(() => "")).slice(0, 200);
      console.warn(`[line] push failed: HTTP ${res.status} ${body}`);
      return false;
    }
    return true;
  } catch (err) {
    console.warn(`[line] push error: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

function footer(checkId: number | string | null | undefined): string {
  const time = new Date().toLocaleString("th-TH", { timeZone: "Asia/Bangkok" });
  const lines = [`เวลา: ${time}`];
  if (checkId !== null && checkId !== undefined) lines.push(`check: ${checkId}`);
  lines.push(SITE_URL);
  return lines.join("\n");
}

export function notifyUnsafe(p: {
  tds_ppm: number | null;
  reason: string;
  source: string;
  check_id?: number | string | null;
}): Promise<boolean> {
  const tds = p.tds_ppm === null || !Number.isFinite(p.tds_ppm) ? "ไม่มีค่า" : `${Math.round(p.tds_ppm)} ppm`;
  const text = [
    "⚠️ GoGo Water: น้ำไม่ปลอดภัย",
    `TDS: ${tds}`,
    `เหตุผล: ${p.reason}`,
    `ที่มา: ${p.source}`,
    footer(p.check_id),
  ].join("\n");
  return pushLine(text);
}

export function notifyLight(p: { lux: number; check_id?: number | string | null }): Promise<boolean> {
  const text = [
    `☀️ GoGo Water: ถังน้ำโดนแสงแรง (${Math.round(p.lux)} lux) กรุณาย้ายถังออกจากแดด`,
    footer(p.check_id),
  ].join("\n");
  return pushLine(text);
}

export function notifyLidOpen(p: { seconds: number; check_id?: number | string | null }): Promise<boolean> {
  const text = [
    `🔓 GoGo Water: ฝาถังเปิดค้างไว้ ${Math.round(p.seconds)} วินาที กรุณาปิดฝา`,
    footer(p.check_id),
  ].join("\n");
  return pushLine(text);
}
