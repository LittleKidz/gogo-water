"use client";

import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { getBrowserClient } from "@/lib/supabase/browser";
import { HISTORY_COLUMNS, type HistoryPoint, isSampleCheck, NODE1, NODE2, RANGES, type RangeKey, toHistoryPoint } from "@/lib/dashboard";
import type { ChartPoint, Check, Reading } from "@/lib/types";

export type LiveState = "connecting" | "live" | "offline";

const NODE1_LIMIT = 300; // Node1 rows kept in memory for status / PDR / events
const NODE2_LIMIT = 100; // Node2 rows (lid + light, every 5 s)
const CHECKS_LIMIT = 20; // latest water checks
const SPARK_N = 12; // TDS card sparkline: TDS of the last 12 sample checks
const HISTORY_LIMIT = 1000; // Supabase returns at most 1000 rows → newest 1000 checks of the range

// ---- 1-second clock as an external store (no setState inside effects) ----
let clockNow: number | null = null;
function subscribeClock(onChange: () => void) {
  clockNow = Date.now();
  onChange();
  const id = setInterval(() => {
    clockNow = Date.now();
    onChange();
  }, 1000);
  return () => clearInterval(id);
}
const getClock = () => clockNow;
const getServerClock = () => null;

/** Log the real error for developers; show only a generic message on the public page. */
function report(what: string, err: unknown): string {
  console.error(`[dashboard] ${what} failed:`, err);
  return "โหลดข้อมูลไม่สำเร็จ กรุณาลองรีเฟรชหน้า";
}

/** Sample checks in the range, oldest → newest (newest HISTORY_LIMIT if there are more). */
async function fetchHistory(fromMs: number): Promise<HistoryPoint[]> {
  const { data, error } = await getBrowserClient()
    .from("checks")
    .select(HISTORY_COLUMNS)
    .gte("created_at", new Date(fromMs).toISOString())
    .neq("trigger", "lid_open")
    .order("created_at", { ascending: false })
    .limit(HISTORY_LIMIT);
  if (error) throw new Error(error.message);
  return (data as Parameters<typeof toHistoryPoint>[0][]).map(toHistoryPoint).reverse();
}

/** Supabase query result → rows, or throw so Promise.allSettled reports it. */
async function rows<T>(q: PromiseLike<{ data: unknown; error: unknown }>): Promise<T[]> {
  const { data, error } = await q;
  if (error) throw error;
  return (data ?? []) as T[];
}

export function useDashboardData(range: RangeKey) {
  // all lists are newest first
  const [node1, setNode1] = useState<Reading[]>([]);
  const [node2, setNode2] = useState<Reading[]>([]);
  const [temp, setTemp] = useState<Reading | null>(null); // newest row that has temp_c (any node)
  const [checks, setChecks] = useState<Check[]>([]);
  const [chartState, setChartState] = useState<{ key: RangeKey; pts: HistoryPoint[] } | null>(null);
  const [live, setLive] = useState<LiveState>("connecting");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // null on the server / first hydration render, then ticks every second
  const now = useSyncExternalStore(subscribeClock, getClock, getServerClock);

  // initial rows (fetched per node so a chatty node cannot push the other out) + realtime (once)
  useEffect(() => {
    const sb = getBrowserClient();
    let cancelled = false;
    const readings = () => sb.from("readings").select("*").order("received_at", { ascending: false });

    (async () => {
      const [n1, n2, t, ch] = await Promise.allSettled([
        rows<Reading>(readings().eq("node_id", NODE1).limit(NODE1_LIMIT)),
        rows<Reading>(readings().eq("node_id", NODE2).limit(NODE2_LIMIT)),
        rows<Reading>(readings().not("temp_c", "is", null).limit(1)),
        rows<Check>(sb.from("checks").select("*").order("created_at", { ascending: false }).limit(CHECKS_LIMIT)),
      ]);
      if (cancelled) return;
      if (n1.status === "fulfilled") setNode1(n1.value);
      else setError(report("node1 readings", n1.reason));
      if (n2.status === "fulfilled") setNode2(n2.value);
      else setError(report("node2 readings", n2.reason));
      if (t.status === "fulfilled") setTemp(t.value[0] ?? null);
      else setError(report("temperature", t.reason));
      if (ch.status === "fulfilled") setChecks(ch.value);
      else setError(report("checks", ch.reason));
      setLoading(false);
    })();

    const channel = sb
      .channel("dashboard-live")
      .on("postgres_changes", { event: "INSERT", schema: "public", table: "readings" }, (payload) => {
        const r = payload.new as Reading;
        if (r.temp_c != null) setTemp(r);
        if (r.node_id === NODE2) {
          setNode2((prev) => [r, ...prev].slice(0, NODE2_LIMIT));
          return;
        }
        if (r.node_id !== NODE1) return;
        setNode1((prev) => [r, ...prev].slice(0, NODE1_LIMIT));
      })
      .on("postgres_changes", { event: "INSERT", schema: "public", table: "checks" }, (payload) => {
        const c = payload.new as Check;
        setChecks((prev) => [c, ...prev].slice(0, CHECKS_LIMIT));
        if (!isSampleCheck(c)) return;
        setChartState((prev) => {
          if (!prev) return prev;
          const from = Date.now() - RANGES[prev.key].ms;
          return { key: prev.key, pts: [...prev.pts.filter((p) => p.t >= from), toHistoryPoint(c)].slice(-HISTORY_LIMIT) };
        });
      })
      .subscribe((status) => {
        if (status === "SUBSCRIBED") setLive("live");
        else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") setLive("offline");
      });

    return () => {
      cancelled = true;
      sb.removeChannel(channel);
    };
  }, []);

  // history chart for the selected range (ignore the answer if the user switched range meanwhile)
  useEffect(() => {
    let stale = false;
    const cfg = RANGES[range];
    fetchHistory(Date.now() - cfg.ms)
      .then((pts) => {
        if (!stale) setChartState({ key: range, pts });
      })
      .catch((e) => {
        if (!stale) setError(report("history chart", e));
      });
    return () => {
      stale = true;
    };
  }, [range]);

  // while a new range is loading, show nothing rather than the previous range's points
  const chart = chartState?.key === range ? chartState.pts : null;

  // sparkline: TDS of the last SPARK_N sample checks, evenly spaced (t = index, oldest → newest)
  const spark = useMemo<ChartPoint[]>(() => {
    const tds = checks.filter((c) => isSampleCheck(c) && c.tds_ppm != null).slice(0, SPARK_N).map((c) => c.tds_ppm as number);
    return tds.reverse().map((ppm, i) => ({ t: i, ppm }));
  }, [checks]);

  return { node1, node2, temp, checks, chart, spark, live, loading, error, now };
}
