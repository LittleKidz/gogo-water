-- /api/check: Node2 context looked up server-side at check time (null = no data / stale / lookup failed).
-- light_lux: latest BH1750 lux ≤ 60 s old · lid_open_now_s: seconds the lid has been open right now.
-- Kept per row for later LINE alerts (bright light / once per lid opening).
alter table public.checks
  add column light_lux      real    check (light_lux between 0 and 200000),
  add column lid_open_now_s integer check (lid_open_now_s >= 0);
