alter table public.checks drop constraint checks_trigger_check;
alter table public.checks add constraint checks_trigger_check
  check (trigger in ('lid_closed','lid_open','periodic','dashboard','boot','cup','delta'));
