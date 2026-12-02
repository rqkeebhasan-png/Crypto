alter table public.settings
  add column if not exists gainer_min_change_pct numeric(7, 3) not null default 20,
  add column if not exists gainer_min_quote_volume numeric(24, 2) not null default 20000000,
  add column if not exists gainer_max_watchlist integer not null default 25,
  add column if not exists gainer_watchlist_days integer not null default 4,
  add column if not exists gainer_impulse_min_pct numeric(7, 3) not null default 20,
  add column if not exists gainer_body_ratio_min numeric(5, 3) not null default 0.6,
  add column if not exists gainer_volume_multiplier numeric(7, 3) not null default 3,
  add column if not exists gainer_volume_lookback integer not null default 20,
  add column if not exists gainer_retrace_valid_min numeric(5, 3) not null default 0.5,
  add column if not exists gainer_retrace_valid_max numeric(5, 3) not null default 0.7,
  add column if not exists gainer_retrace_invalid numeric(5, 3) not null default 0.786,
  add column if not exists gainer_room_multiplier numeric(7, 3) not null default 1.5,
  add column if not exists gainer_funding_max_pct numeric(7, 4) not null default 0.05,
  add column if not exists gainer_oi_growth_max_pct numeric(7, 3) not null default 20,
  add column if not exists gainer_confirmation_timeframe text not null default '15m',
  add column if not exists gainer_sweep_rule text not null default 'wick_reclaim';

alter table public.settings
  add constraint settings_gainer_ranges check (
    gainer_min_change_pct > 0
    and gainer_min_quote_volume > 0
    and gainer_max_watchlist between 1 and 25
    and gainer_watchlist_days between 1 and 4
    and gainer_impulse_min_pct > 0
    and gainer_body_ratio_min between 0 and 1
    and gainer_volume_multiplier > 0
    and gainer_volume_lookback between 2 and 100
    and gainer_retrace_valid_min > 0
    and gainer_retrace_valid_min < gainer_retrace_valid_max
    and gainer_retrace_valid_max < gainer_retrace_invalid
    and gainer_retrace_invalid < 1
    and gainer_room_multiplier > 0
    and gainer_funding_max_pct >= 0
    and gainer_oi_growth_max_pct >= 0
    and gainer_confirmation_timeframe in ('15m', '1h')
    and gainer_sweep_rule in ('wick_reclaim', 'close_reclaim')
  );

alter table public.scan_logs
  add column if not exists gainer_pairs_scanned integer not null default 0,
  add column if not exists setups_confirmed integer not null default 0;

create table public.gainer_watchlist (
  symbol text primary key,
  status text not null check (status in (
    'WAIT_RETRACE', 'WEAK_RETRACE', 'WAIT_SWEEP', 'WAIT_MSS',
    'CONFIRMED', 'INVALIDATED', 'EXCLUDED', 'EXPIRED'
  )),
  status_reason text,
  price_change_24h_pct numeric(12, 4) not null,
  quote_volume_24h numeric(24, 2) not null,
  funding_rate_pct numeric(10, 5),
  oi_growth_24h_pct numeric(12, 4),
  current_price numeric(30, 12) not null check (current_price > 0),
  impulse_low numeric(30, 12) not null check (impulse_low > 0),
  impulse_high numeric(30, 12) not null check (impulse_high > impulse_low),
  impulse_start_at timestamptz not null,
  impulse_high_at timestamptz not null,
  impulse_pct numeric(12, 4) not null,
  retrace_pct numeric(8, 5),
  retrace_band text check (retrace_band in ('EARLY', 'VALID', 'WEAK', 'INVALID')),
  order_block_low numeric(30, 12),
  order_block_high numeric(30, 12),
  fvg_low numeric(30, 12),
  fvg_high numeric(30, 12),
  zone_confluence boolean not null default false,
  room_to_run boolean not null default false,
  manual_review_required boolean not null default true,
  sweep_low numeric(30, 12),
  swept_at timestamptz,
  last_lower_high numeric(30, 12),
  confirmed_at timestamptz,
  liquidity_target numeric(30, 12),
  watchlist_started_at timestamptz not null default now(),
  expires_at timestamptz not null,
  last_scanned_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index gainer_watchlist_status_expiry_idx
  on public.gainer_watchlist (status, expires_at);
create index gainer_watchlist_updated_at_idx
  on public.gainer_watchlist (updated_at desc);

alter table public.gainer_watchlist enable row level security;

drop policy if exists "Public can read gainer watchlist" on public.gainer_watchlist;
create policy "Public can read gainer watchlist"
  on public.gainer_watchlist for select to anon, authenticated using (true);

revoke all on public.gainer_watchlist from anon, authenticated;
grant select on public.gainer_watchlist to anon, authenticated;
grant all on public.gainer_watchlist to service_role;

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (
       select 1 from pg_publication_tables
       where pubname = 'supabase_realtime'
         and schemaname = 'public'
         and tablename = 'gainer_watchlist'
     ) then
    alter publication supabase_realtime add table public.gainer_watchlist;
  end if;
end;
$$;
