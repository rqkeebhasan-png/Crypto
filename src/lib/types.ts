export type SignalStatus = "OPEN" | "WIN" | "LOSS" | "TIMEOUT";

export type Signal = {
  id: string;
  symbol: string;
  entry_price: number;
  tp_price: number;
  sl_price: number;
  status: SignalStatus;
  expires_at: string;
  exit_price: number | null;
  result_pct: number | null;
  created_at: string;
  closed_at: string | null;
};

export type Settings = {
  id: number;
  tp_pct: number;
  sl_pct: number;
  max_hold_minutes: number;
  ema_fast_period: number;
  ema_slow_period: number;
  rsi_period: number;
  rsi_min: number;
  rsi_max: number;
  volume_lookback: number;
  volume_multiplier: number;
  gainer_min_change_pct: number;
  gainer_min_quote_volume: number;
  gainer_max_watchlist: number;
  gainer_watchlist_days: number;
  gainer_impulse_min_pct: number;
  gainer_body_ratio_min: number;
  gainer_volume_multiplier: number;
  gainer_volume_lookback: number;
  gainer_retrace_valid_min: number;
  gainer_retrace_valid_max: number;
  gainer_retrace_invalid: number;
  gainer_room_multiplier: number;
  gainer_funding_max_pct: number;
  gainer_oi_growth_max_pct: number;
  gainer_confirmation_timeframe: "15m" | "1h";
  gainer_sweep_rule: "wick_reclaim" | "close_reclaim";
  updated_at: string;
};

export type ScanLog = {
  id: string;
  started_at: string;
  completed_at: string | null;
  status: "RUNNING" | "SUCCESS" | "PARTIAL" | "FAILED";
  provider: "BINANCE" | "BYBIT" | null;
  symbols_scanned: number;
  signals_created: number;
  gainer_pairs_scanned: number;
  setups_confirmed: number;
  error_message: string | null;
  duration_ms: number | null;
};

export type GainerSetupStatus =
  | "WAIT_RETRACE"
  | "WEAK_RETRACE"
  | "WAIT_SWEEP"
  | "WAIT_MSS"
  | "CONFIRMED"
  | "INVALIDATED"
  | "EXCLUDED"
  | "EXPIRED";

export type GainerSetup = {
  symbol: string;
  status: GainerSetupStatus;
  status_reason: string | null;
  price_change_24h_pct: number;
  quote_volume_24h: number;
  funding_rate_pct: number | null;
  oi_growth_24h_pct: number | null;
  current_price: number;
  impulse_low: number;
  impulse_high: number;
  impulse_start_at: string;
  impulse_high_at: string;
  impulse_pct: number;
  retrace_pct: number | null;
  retrace_band: "EARLY" | "VALID" | "WEAK" | "INVALID" | null;
  order_block_low: number | null;
  order_block_high: number | null;
  fvg_low: number | null;
  fvg_high: number | null;
  zone_confluence: boolean;
  room_to_run: boolean;
  manual_review_required: boolean;
  sweep_low: number | null;
  swept_at: string | null;
  last_lower_high: number | null;
  confirmed_at: string | null;
  liquidity_target: number | null;
  watchlist_started_at: string;
  expires_at: string;
  last_scanned_at: string;
  updated_at: string;
};

export type SignalMetrics = {
  closed_count: number;
  win_count: number;
  loss_count: number;
  timeout_count: number;
  average_pct: number;
  total_pct: number;
};
