drop policy if exists "Authenticated users can read settings" on public.settings;
drop policy if exists "Authenticated users can update settings" on public.settings;
drop policy if exists "Authenticated users can read signals" on public.signals;
drop policy if exists "Authenticated users can read scan logs" on public.scan_logs;
drop policy if exists "Public can read settings" on public.settings;
drop policy if exists "Public can read signals" on public.signals;
drop policy if exists "Public can read scan logs" on public.scan_logs;

create policy "Public can read settings"
  on public.settings for select to anon, authenticated using (true);
create policy "Public can read signals"
  on public.signals for select to anon, authenticated using (true);
create policy "Public can read scan logs"
  on public.scan_logs for select to anon, authenticated using (true);

revoke all on public.settings, public.signals, public.scan_logs from anon, authenticated;
grant select on public.settings, public.signals, public.scan_logs to anon, authenticated;
revoke all on public.signal_metrics from anon, authenticated;
grant select on public.signal_metrics to anon, authenticated;

revoke execute on function public.touch_settings_updated_at()
  from anon, authenticated, PUBLIC;
revoke execute on function public.create_signal_if_capacity(text, numeric, numeric, numeric, integer)
  from anon, authenticated, PUBLIC;
revoke execute on function public.finalize_open_signals(jsonb)
  from anon, authenticated, PUBLIC;
