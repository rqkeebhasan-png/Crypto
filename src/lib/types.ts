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
  error_message: string | null;
  duration_ms: number | null;
};

export type SignalMetrics = {
  closed_count: number;
  win_count: number;
  loss_count: number;
  timeout_count: number;
  average_pct: number;
  total_pct: number;
};
