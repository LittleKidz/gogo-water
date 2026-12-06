-- M4: one row per water-safety decision made by POST /api/check (rule + Gemini).
create table public.checks (
  id            bigint generated always as identity primary key,
  created_at    timestamptz not null default now(),
  node_id       smallint    not null check (node_id between 1 and 32),
  -- inputs (null = sensor not connected / no value)
  tds_ppm       real,
  turbidity     real,          -- relative, uncalibrated
  temp_c        real,
  d_tds         real,
  d_turb        real,
  water_age_h   real,
  lid_open_s    real,
  light_lux_h   real,
  trigger       text        not null check (trigger in ('lid_closed', 'periodic', 'dashboard', 'boot')),
  -- decision
  status        text        not null check (status in ('safe', 'warning', 'unsafe')),
  reason        text        not null check (char_length(reason) <= 200),
  source        text        not null check (source in ('ai', 'rule_only')),
  ai_status     text                 check (ai_status in ('safe', 'warning', 'unsafe')),
  rule_status   text        not null check (rule_status in ('safe', 'warning', 'unsafe')),
  ai_latency_ms integer              check (ai_latency_ms >= 0)
);

create index checks_created_at_idx on public.checks (created_at desc);
create index checks_node_idx on public.checks (node_id, created_at desc);

comment on table public.checks is 'GoGo Water safety checks (M4). Inserted only by the Vercel API with the secret key.';

-- RLS: browser roles may only READ; writes only with the server-side secret key.
alter table public.checks enable row level security;

create policy "dashboard can read checks"
  on public.checks for select
  to anon, authenticated
  using (true);

-- Defense in depth (same as readings): table privileges = SELECT only for browser roles.
revoke all on table public.checks from anon, authenticated;
grant select on table public.checks to anon, authenticated;

-- live dashboard
alter publication supabase_realtime add table public.checks;
