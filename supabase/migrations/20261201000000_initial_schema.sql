create extension if not exists pgcrypto;

create table public.settings (
  id integer primary key default 1 check (id = 1),
  tp_pct numeric(7, 3) not null default 3.000 check (tp_pct > 0 and tp_pct <= 100),
  sl_pct numeric(7, 3) not null default 1.500 check (sl_pct > 0 and sl_pct <= 100),
  max_hold_minutes integer not null default 240 check (max_hold_minutes between 1 and 43200),
  ema_fast_period integer not null default 9 check (ema_fast_period between 2 and 200),
  ema_slow_period integer not null default 21 check (ema_slow_period between 3 and 300),
  rsi_period integer not null default 14 check (rsi_period between 2 and 100),
  rsi_min numeric(5, 2) not null default 50 check (rsi_min >= 0 and rsi_min < rsi_max),
  rsi_max numeric(5, 2) not null default 65 check (rsi_max <= 100),
  volume_lookback integer not null default 20 check (volume_lookback between 2 and 100),
  volume_multiplier numeric(6, 2) not null default 1.5 check (volume_multiplier > 0 and volume_multiplier <= 100),
  updated_at timestamptz not null default now(),
  constraint valid_ema_periods check (ema_fast_period < ema_slow_period)
);

insert into public.settings (id) values (1);

create table public.signals (
  id uuid primary key default gen_random_uuid(),
  symbol text not null,
  entry_price numeric(30, 12) not null check (entry_price > 0),
  tp_price numeric(30, 12) not null check (tp_price > entry_price),
  sl_price numeric(30, 12) not null check (sl_price > 0 and sl_price < entry_price),
  status text not null default 'OPEN' check (status in ('OPEN', 'WIN', 'LOSS', 'TIMEOUT')),
  expires_at timestamptz not null,
  exit_price numeric(30, 12),
  result_pct numeric(12, 6),
  created_at timestamptz not null default now(),
  closed_at timestamptz,
  constraint closed_signal_fields check (
    (status = 'OPEN' and exit_price is null and result_pct is null and closed_at is null)
    or (status <> 'OPEN' and exit_price > 0 and result_pct is not null and closed_at is not null)
  )
);

create unique index one_open_signal_per_symbol
  on public.signals (symbol) where status = 'OPEN';
create index signals_status_created_at_idx on public.signals (status, created_at desc);
create index signals_created_at_idx on public.signals (created_at desc);

create table public.scan_logs (
  id uuid primary key default gen_random_uuid(),
  started_at timestamptz not null default now(),
  completed_at timestamptz,
  status text not null check (status in ('RUNNING', 'SUCCESS', 'PARTIAL', 'FAILED')),
  provider text check (provider in ('BINANCE', 'BYBIT')),
  symbols_scanned integer not null default 0,
  signals_created integer not null default 0,
  error_message text,
  duration_ms integer
);
create index scan_logs_started_at_idx on public.scan_logs (started_at desc);

create view public.signal_metrics
with (security_invoker = true)
as
select
  count(*) filter (where status <> 'OPEN')::integer as closed_count,
  count(*) filter (where status = 'WIN')::integer as win_count,
  count(*) filter (where status = 'LOSS')::integer as loss_count,
  count(*) filter (where status = 'TIMEOUT')::integer as timeout_count,
  coalesce(avg(result_pct) filter (where status <> 'OPEN'), 0)::numeric(12, 6) as average_pct,
  coalesce(sum(result_pct) filter (where status <> 'OPEN'), 0)::numeric(14, 6) as total_pct
from public.signals;

create function public.touch_settings_updated_at()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

create trigger settings_updated_at
before update on public.settings
for each row execute function public.touch_settings_updated_at();

create function public.create_signal_if_capacity(
  p_symbol text,
  p_entry_price numeric,
  p_tp_pct numeric,
  p_sl_pct numeric,
  p_max_hold_minutes integer
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  perform 1 from public.settings where id = 1 for update;
  if exists (select 1 from public.signals where symbol = p_symbol and status = 'OPEN') then
    return false;
  end if;
  if (select count(*) from public.signals where status = 'OPEN') >= 5 then
    return false;
  end if;

  insert into public.signals (symbol, entry_price, tp_price, sl_price, expires_at)
  values (
    p_symbol,
    p_entry_price,
    p_entry_price * (1 + p_tp_pct / 100),
    p_entry_price * (1 - p_sl_pct / 100),
    now() + make_interval(mins => p_max_hold_minutes)
  )
  on conflict (symbol) where status = 'OPEN' do nothing;
  return found;
end;
$$;

create function public.finalize_open_signals(p_prices jsonb)
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  signal_row public.signals%rowtype;
  current_price numeric;
  close_status text;
  closed_count integer := 0;
begin
  for signal_row in
    select * from public.signals where status = 'OPEN' for update
  loop
    if p_prices ? signal_row.symbol then
      current_price := (p_prices ->> signal_row.symbol)::numeric;
      close_status := null;

      if current_price >= signal_row.tp_price then
        close_status := 'WIN';
      elsif current_price <= signal_row.sl_price then
        close_status := 'LOSS';
      elsif now() >= signal_row.expires_at then
        close_status := 'TIMEOUT';
      end if;

      if close_status is not null then
        update public.signals
        set status = close_status,
            exit_price = current_price,
            result_pct = ((current_price - signal_row.entry_price) / signal_row.entry_price) * 100,
            closed_at = now()
        where id = signal_row.id;
        closed_count := closed_count + 1;
      end if;
    end if;
  end loop;
  return closed_count;
end;
$$;

alter table public.settings enable row level security;
alter table public.signals enable row level security;
alter table public.scan_logs enable row level security;

create policy "Authenticated users can read settings"
  on public.settings for select to authenticated using (true);
create policy "Authenticated users can update settings"
  on public.settings for update to authenticated using (true) with check (id = 1);
create policy "Authenticated users can read signals"
  on public.signals for select to authenticated using (true);
create policy "Authenticated users can read scan logs"
  on public.scan_logs for select to authenticated using (true);

revoke all on public.settings, public.signals, public.scan_logs from anon;
grant select, update on public.settings to authenticated;
grant select on public.signals, public.scan_logs to authenticated;
grant select on public.signal_metrics to authenticated;
grant all on public.settings, public.signals, public.scan_logs to service_role;
revoke execute on function public.create_signal_if_capacity(text, numeric, numeric, numeric, integer) from public, anon, authenticated;
revoke execute on function public.finalize_open_signals(jsonb) from public, anon, authenticated;
grant execute on function public.create_signal_if_capacity(text, numeric, numeric, numeric, integer) to service_role;
grant execute on function public.finalize_open_signals(jsonb) to service_role;

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (
       select 1 from pg_publication_tables
       where pubname = 'supabase_realtime'
         and schemaname = 'public'
         and tablename = 'signals'
     ) then
    alter publication supabase_realtime add table public.signals;
  end if;
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (
       select 1 from pg_publication_tables
       where pubname = 'supabase_realtime'
         and schemaname = 'public'
         and tablename = 'scan_logs'
     ) then
    alter publication supabase_realtime add table public.scan_logs;
  end if;
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (
       select 1 from pg_publication_tables
       where pubname = 'supabase_realtime'
         and schemaname = 'public'
         and tablename = 'settings'
     ) then
    alter publication supabase_realtime add table public.settings;
  end if;
end;
$$;
