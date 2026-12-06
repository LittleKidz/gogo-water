-- NodeMsg v2 (firmware/common/node_msg.h): new optional columns on readings.
-- All nullable: a node fills only the fields it has (Node1 water, Node2 lid/light).
alter table public.readings
  add column type       text     check (type in ('reading', 'lid_event')),
  add column boot_id    bigint   check (boot_id between 0 and 4294967295),   -- uint32 per node boot
  add column turb_mv    integer  check (turb_mv between 0 and 5000),         -- relative turbidity: mV at the ADC pin
  add column lux        real     check (lux between 0 and 200000),           -- BH1750 (Node2)
  add column lid_open   boolean,                                             -- Node2
  add column lid_open_s bigint   check (lid_open_s >= 0),                    -- Node2 lid_event: seconds open
  add column temp_c     real     check (temp_c between -10 and 100);         -- Gateway DS18B20 at receive time

-- /api/check: new triggers "cup" (cup placed) and "delta" (TDS jumped > TDS_DELTA).
alter table public.checks drop constraint checks_trigger_check;
alter table public.checks add constraint checks_trigger_check
  check (trigger in ('lid_closed', 'periodic', 'dashboard', 'boot', 'cup', 'delta'));
