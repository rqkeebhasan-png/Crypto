import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  Activity,
  ArrowDownRight,
  ArrowUpRight,
  Bell,
  Check,
  ChevronRight,
  CircleHelp,
  Clock3,
  Crosshair,
  Eye,
  ExternalLink,
  Gauge,
  LayoutDashboard,
  RefreshCw,
  Settings2,
  SlidersHorizontal,
  TrendingUp,
  Wifi,
  WifiOff,
} from "lucide-react";
import { supabase } from "./lib/supabase";
import type { ScanLog, Settings, Signal, SignalMetrics } from "./lib/types";

type Page = "overview" | "settings";

const emptyMetrics: SignalMetrics = {
  closed_count: 0,
  win_count: 0,
  loss_count: 0,
  timeout_count: 0,
  average_pct: 0,
  total_pct: 0,
};

function formatPrice(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return `$${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 8 })}`;
}

function formatPct(value: number | null | undefined, signed = true): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return `${signed && value > 0 ? "+" : ""}${value.toFixed(2)}%`;
}

function formatDate(value: string | null): string {
  if (!value) return "—";
  return new Date(value).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function remaining(value: string): string {
  const minutes = Math.max(0, Math.ceil((new Date(value).getTime() - Date.now()) / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}

function Brand() {
  return (
    <div className="brand">
      <div className="brand-mark"><Activity size={19} strokeWidth={2.5} /></div>
      <span>signal<span className="brand-light">desk</span></span>
    </div>
  );
}

function App() {
  const [page, setPage] = useState<Page>("overview");
  const [signals, setSignals] = useState<Signal[]>([]);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [latestScan, setLatestScan] = useState<ScanLog | null>(null);
  const [metrics, setMetrics] = useState<SignalMetrics>(emptyMetrics);
  const [loading, setLoading] = useState(true);
  const [refreshError, setRefreshError] = useState("");
  const [prices, setPrices] = useState<Record<string, number>>({});
  const [priceError, setPriceError] = useState("");

  const refreshDashboard = useCallback(async () => {
    if (!supabase) return;
    try {
      const [signalResult, settingsResult, scanResult, metricsResult] = await Promise.all([
        supabase.from("signals").select("*").order("created_at", { ascending: false }).limit(200),
        supabase.from("settings").select("*").eq("id", 1).single(),
        supabase.from("scan_logs").select("*").order("started_at", { ascending: false }).limit(1).maybeSingle(),
        supabase.from("signal_metrics").select("*").single(),
      ]);
      const error = signalResult.error ?? settingsResult.error ?? scanResult.error ?? metricsResult.error;
      if (error) throw error;
      setSignals((signalResult.data ?? []) as Signal[]);
      setSettings(settingsResult.data as Settings);
      setLatestScan(scanResult.data as ScanLog | null);
      setMetrics((metricsResult.data as SignalMetrics | null) ?? emptyMetrics);
      setRefreshError("");
    } catch (error) {
      setRefreshError(error instanceof Error ? error.message : "Unable to refresh dashboard data.");
      setLoading(false);
      return;
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    const client = supabase;
    if (!client) {
      setSignals([]);
      setLoading(false);
      return;
    }
    void refreshDashboard();
    const channel = client
      .channel("signaldesk-dashboard")
      .on("postgres_changes", { event: "*", schema: "public", table: "signals" }, () => { void refreshDashboard(); })
      .on("postgres_changes", { event: "*", schema: "public", table: "scan_logs" }, () => { void refreshDashboard(); })
      .on("postgres_changes", { event: "*", schema: "public", table: "settings" }, () => { void refreshDashboard(); })
      .subscribe((status) => {
        if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") setRefreshError("Realtime connection interrupted. Reconnecting…");
      });
    const interval = window.setInterval(() => { void refreshDashboard(); }, 60_000);
    return () => {
      window.clearInterval(interval);
      void client.removeChannel(channel);
    };
  }, [refreshDashboard]);

  const openSignals = useMemo(() => signals.filter((signal) => signal.status === "OPEN"), [signals]);
  const closedSignals = useMemo(() => signals.filter((signal) => signal.status !== "OPEN"), [signals]);
  const symbolsKey = openSignals.map((signal) => signal.symbol).sort().join(",");

  useEffect(() => {
    if (!symbolsKey) {
      setPrices({});
      setPriceError("");
      return;
    }
    let cancelled = false;
    let timer = 0;
    const activeRequests = new Set<AbortController>();
    const symbols = symbolsKey.split(",");
    const fetchWithTimeout = async (url: string): Promise<Response> => {
      const controller = new AbortController();
      activeRequests.add(controller);
      const timeout = window.setTimeout(() => controller.abort(), 8_000);
      try {
        return await fetch(url, { signal: controller.signal });
      } finally {
        window.clearTimeout(timeout);
        activeRequests.delete(controller);
      }
    };
    const poll = async () => {
      try {
        const query = encodeURIComponent(JSON.stringify(symbols));
        const response = await fetchWithTimeout(`https://data-api.binance.vision/api/v3/ticker/price?symbols=${query}`);
        if (!response.ok) throw new Error(`Binance price feed returned HTTP ${response.status}`);
        const payload: unknown = await response.json();
        const rows = Array.isArray(payload) ? payload : [payload];
        const next: Record<string, number> = {};
        for (const row of rows) {
          if (typeof row === "object" && row !== null && "symbol" in row && "price" in row) {
            const ticker = row as { symbol: string; price: string };
            const price = Number(ticker.price);
            if (Number.isFinite(price) && price > 0) next[ticker.symbol] = price;
          }
        }
        if (Object.keys(next).length !== symbols.length) throw new Error("Binance returned an incomplete price snapshot");
        if (!cancelled) {
          setPrices(next);
          setPriceError("");
        }
      } catch (binanceError) {
        if (cancelled) return;
        try {
          const entries = await Promise.all(symbols.map(async (symbol) => {
            const response = await fetchWithTimeout(`https://api.bybit.com/v5/market/tickers?category=spot&symbol=${symbol}`);
            if (!response.ok) throw new Error(`Bybit price feed returned HTTP ${response.status}`);
            const payload = await response.json() as { retCode?: number; result?: { list?: { symbol: string; lastPrice: string }[] } };
            if (payload.retCode !== 0 || !payload.result?.list?.[0]) throw new Error(`Bybit has no price for ${symbol}`);
            return [symbol, Number(payload.result.list[0].lastPrice)] as const;
          }));
          if (!cancelled) {
            setPrices(Object.fromEntries(entries));
            setPriceError("");
          }
        } catch (fallbackError) {
          if (!cancelled) {
            setPrices({});
            setPriceError(`Live price feed unavailable: ${fallbackError instanceof Error ? fallbackError.message : String(binanceError)}`);
          }
        }
      } finally {
        if (!cancelled) timer = window.setTimeout(() => { void poll(); }, 15_000);
      }
    };
    void poll();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      activeRequests.forEach((controller) => controller.abort());
    };
  }, [symbolsKey]);

  if (!supabase) {
    return (
      <main className="setup-screen">
        <div className="setup-card">
          <Brand />
          <h1>Connect your Supabase project</h1>
          <p>Add <code>VITE_SUPABASE_URL</code> and <code>VITE_SUPABASE_ANON_KEY</code> to your <code>.env</code> file, then restart the dev server.</p>
        </div>
      </main>
    );
  }
  const scanIsHealthy = latestScan?.status === "SUCCESS" || latestScan?.status === "PARTIAL";

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <Brand />
        <span className="nav-label">WORKSPACE</span>
        <nav className="side-nav">
          <button className={`nav-item ${page === "overview" ? "active" : ""}`} onClick={() => setPage("overview")}>
            <LayoutDashboard size={17} /> Overview
          </button>
          <button className={`nav-item ${page === "settings" ? "active" : ""}`} onClick={() => setPage("settings")}>
            <SlidersHorizontal size={17} /> Strategy settings
          </button>
        </nav>
        <div className="sidebar-spacer" />
        <div className="scan-health">
          <div className="health-heading"><span className={`health-dot ${scanIsHealthy ? "online" : "offline"}`} />Scanner status</div>
          <strong>{latestScan?.status === "RUNNING" ? "Scanning markets" : latestScan?.status === "PARTIAL" ? "Running with warnings" : scanIsHealthy ? "Running normally" : latestScan?.status === "FAILED" ? "Scan failed" : "Waiting for first scan"}</strong>
          <span>{latestScan?.completed_at ? `Last run ${formatDate(latestScan.completed_at)}` : "No completed scan yet"}</span>
          {latestScan?.provider && <span className="provider-label">via {latestScan.provider}</span>}
        </div>
        <div className="sidebar-user">
          <div className="avatar"><Eye size={14} /></div>
          <div className="user-copy"><strong>Public dashboard</strong><span>Read-only settings</span></div>
        </div>
      </aside>

      <main className="main-content">
        <header className="topbar">
          <div className="breadcrumbs"><span>Workspace</span><ChevronRight size={14} /><strong>{page === "overview" ? "Overview" : "Strategy settings"}</strong></div>
          <div className="topbar-right">
            <span className={`connection-indicator ${priceError || refreshError ? "warning" : ""}`}>
              {priceError || refreshError ? <WifiOff size={14} /> : <Wifi size={14} />}
              {priceError || refreshError ? "Connection issue" : "Live connection"}
            </span>
            <span className="public-tag"><Eye size={14} /> Public access</span>
          </div>
        </header>

        {(refreshError || priceError) && (
          <div className="notice-banner">
            <CircleHelp size={16} />
            <span>{refreshError || priceError}</span>
            <button className="text-button" onClick={() => { void refreshDashboard(); }}>Retry</button>
          </div>
        )}

        {page === "overview" ? (
          <Dashboard
            closedSignals={closedSignals}
            latestScan={latestScan}
            loading={loading}
            metrics={metrics}
            openSignals={openSignals}
            prices={prices}
            scanIsHealthy={scanIsHealthy}
            onRefresh={() => { void refreshDashboard(); }}
            onOpenSettings={() => setPage("settings")}
          />
        ) : (
          <SettingsPage settings={settings} />
        )}
      </main>
    </div>
  );
}

type DashboardProps = {
  closedSignals: Signal[];
  latestScan: ScanLog | null;
  loading: boolean;
  metrics: SignalMetrics;
  openSignals: Signal[];
  prices: Record<string, number>;
  scanIsHealthy: boolean;
  onRefresh: () => void;
  onOpenSettings: () => void;
};

function Dashboard({ closedSignals, latestScan, loading, metrics, openSignals, prices, scanIsHealthy, onRefresh, onOpenSettings }: DashboardProps) {
  return (
    <div className="page-content">
      <section className="page-heading">
        <div>
          <span className="eyebrow">MARKET OVERVIEW <span className="eyebrow-dot" /></span>
          <h1>Signal overview</h1>
          <p>Follow your signals from entry to exit, measured entirely in percentages.</p>
        </div>
        <button className="button button-secondary" onClick={onRefresh}><RefreshCw size={15} /> Refresh</button>
      </section>

      <section className="metrics-grid">
        <MetricCard label="Open signals" value={String(openSignals.length).padStart(2, "0")} icon={<Crosshair size={17} />} detail="Maximum 5 at a time" accent="violet" />
        <MetricCard label="Win rate" value={`${metrics.closed_count ? ((metrics.win_count / metrics.closed_count) * 100).toFixed(1) : "0.0"}%`} icon={<TargetRing />} detail={`${metrics.win_count} wins · ${metrics.closed_count} closed`} accent="green" />
        <MetricCard label="Avg. per trade" value={formatPct(Number(metrics.average_pct))} icon={<Gauge size={17} />} detail="Across all closed signals" accent={Number(metrics.average_pct) >= 0 ? "green" : "red"} positive={Number(metrics.average_pct) >= 0} />
        <MetricCard label="Total return" value={formatPct(Number(metrics.total_pct))} icon={<TrendingUp size={17} />} detail="Sum of closed signal returns" accent={isFinite(Number(metrics.total_pct)) && Number(metrics.total_pct) >= 0 ? "green" : "red"} positive={Number(metrics.total_pct) >= 0} />
      </section>

      <section className="panel open-panel">
        <div className="panel-heading">
          <div className="panel-title-group">
            <div className="panel-icon violet-icon"><Crosshair size={17} /></div>
            <div><h2>Open signals</h2><p>Live performance · refreshes every 15 seconds</p></div>
          </div>
          <span className="count-pill">{openSignals.length} / 5 active</span>
        </div>
        <div className="table-scroll">
          <table>
            <thead><tr><th>ASSET</th><th>ENTRY PRICE</th><th>LIVE PRICE</th><th>LIVE RETURN</th><th>TAKE PROFIT</th><th>STOP LOSS</th><th>EXPIRES IN</th></tr></thead>
            <tbody>
              {openSignals.map((signal) => {
                const price = prices[signal.symbol];
                const change = price === undefined ? null : ((price - Number(signal.entry_price)) / Number(signal.entry_price)) * 100;
                return (
                  <tr key={signal.id}>
                    <td><div className="asset-cell"><span className="coin-icon">{signal.symbol.replace("USDT", "").slice(0, 1)}</span><strong>{signal.symbol.replace("USDT", "")}</strong><span className="quote-tag">USDT</span></div></td>
                    <td className="number-cell">{formatPrice(Number(signal.entry_price))}</td>
                    <td className="number-cell live-cell">{formatPrice(price)}</td>
                    <td><span className={`return-value ${change === null ? "" : change >= 0 ? "positive" : "negative"}`}>{change === null ? "—" : formatPct(change)}</span></td>
                    <td><span className="target-value positive">{formatPrice(Number(signal.tp_price))}</span></td>
                    <td><span className="target-value negative">{formatPrice(Number(signal.sl_price))}</span></td>
                    <td><span className="expiry-value"><Clock3 size={13} />{remaining(signal.expires_at)}</span></td>
                  </tr>
                );
              })}
              {!openSignals.length && <tr><td className="empty-table" colSpan={7}>{loading ? <><span className="spinner tiny-spinner" /> Loading signals…</> : <EmptyState icon={<Crosshair size={19} />} title="No open signals yet" description="New signals appear here when the scanner finds a setup." />}</td></tr>}
            </tbody>
          </table>
        </div>
        {(latestScan?.status === "FAILED" || latestScan?.status === "PARTIAL") && (
          <div className="panel-footnote"><CircleHelp size={14} /> {latestScan.status === "FAILED" ? "Last scan failed" : "Last scan warning"}{latestScan.error_message ? `: ${latestScan.error_message}` : ""}</div>
        )}
      </section>

      <section className="lower-grid">
        <div className="panel recent-panel">
          <div className="panel-heading">
            <div className="panel-title-group"><div className="panel-icon green-icon"><TrendingUp size={17} /></div><div><h2>Recent results</h2><p>Closed signal performance</p></div></div>
            <button className="subtle-link" onClick={onRefresh}>See latest <ChevronRight size={14} /></button>
          </div>
          <div className="table-scroll">
            <table className="results-table">
              <thead><tr><th>ASSET</th><th>RESULT</th><th>RETURN</th><th>CLOSED</th></tr></thead>
              <tbody>
                {closedSignals.slice(0, 6).map((signal) => (
                  <tr key={signal.id}>
                    <td><div className="asset-cell compact-asset"><span className="coin-icon">{signal.symbol.replace("USDT", "").slice(0, 1)}</span><strong>{signal.symbol.replace("USDT", "")}</strong></div></td>
                    <td><StatusBadge status={signal.status} /></td>
                    <td><span className={`return-value ${Number(signal.result_pct) >= 0 ? "positive" : "negative"}`}>{formatPct(Number(signal.result_pct))}</span></td>
                    <td className="muted-cell">{formatDate(signal.closed_at)}</td>
                  </tr>
                ))}
                {!closedSignals.length && <tr><td className="empty-table" colSpan={4}><EmptyState icon={<TrendingUp size={19} />} title="No closed trades" description="Completed results will be listed here." /></td></tr>}
              </tbody>
            </table>
          </div>
        </div>
        <div className="panel status-panel">
          <div className="panel-heading">
            <div className="panel-title-group"><div className="panel-icon blue-icon"><Activity size={17} /></div><div><h2>Scanner activity</h2><p>Automated market monitoring</p></div></div>
            <span className={`status-pulse ${scanIsHealthy ? "healthy" : "idle"}`}><span />{latestScan?.status === "FAILED" ? "Attention" : latestScan?.status === "PARTIAL" ? "Warnings" : scanIsHealthy ? "Active" : "Standby"}</span>
          </div>
          <div className="scanner-stats">
            <div><span>Last completed scan</span><strong>{formatDate(latestScan?.completed_at ?? null)}</strong></div>
            <div><span>Market data source</span><strong>{latestScan?.provider ?? "Not connected"}{latestScan?.provider === "BYBIT" ? " · fallback" : ""}</strong></div>
            <div><span>Pairs checked</span><strong>{latestScan?.symbols_scanned ?? 0} USDT pairs</strong></div>
            <div><span>Signals found</span><strong>{latestScan?.signals_created ?? 0} this scan</strong></div>
          </div>
          <button className="strategy-link" onClick={onOpenSettings}><span><Settings2 size={15} /> Review strategy parameters</span><ChevronRight size={15} /></button>
        </div>
      </section>
      <footer className="page-footer"><span>Signaldesk · Percentage-based tracking only</span><span><Bell size={13} /> 15-minute candle strategy</span></footer>
    </div>
  );
}

function TargetRing() {
  return <div className="target-ring"><Check size={11} /></div>;
}

function MetricCard({ label, value, icon, detail, accent, positive }: { label: string; value: string; icon: ReactNode; detail: string; accent: string; positive?: boolean }) {
  const direction = accent === "red" || positive === false ? "negative" : accent === "green" && positive !== undefined ? "positive" : "";
  return (
    <article className={`metric-card ${accent}`}>
      <div className="metric-top"><span>{label}</span><div className={`metric-icon ${accent}`}>{icon}</div></div>
      <strong className={`metric-value ${direction}`}>{value}</strong>
      <span className="metric-detail">{detail}</span>
    </article>
  );
}

function StatusBadge({ status }: { status: Signal["status"] }) {
  const icon = status === "WIN" ? <ArrowUpRight size={12} /> : status === "LOSS" ? <ArrowDownRight size={12} /> : <Clock3 size={12} />;
  return <span className={`status-badge ${status.toLowerCase()}`}>{icon}{status}</span>;
}

function EmptyState({ icon, title, description }: { icon: ReactNode; title: string; description: string }) {
  return <div className="empty-state"><div className="empty-icon">{icon}</div><strong>{title}</strong><span>{description}</span></div>;
}

const settingGroups: { title: string; description: string; icon: ReactNode; fields: { key: keyof Settings; label: string; suffix?: string; min: number; max: number; step: number; hint: string }[] }[] = [
  {
    title: "Trade management",
    description: "Set percentage-based exits and how long a signal can remain open.",
    icon: <Crosshair size={17} />,
    fields: [
      { key: "tp_pct", label: "Take profit", suffix: "%", min: 0.1, max: 100, step: 0.1, hint: "Close a signal when price rises by this percentage." },
      { key: "sl_pct", label: "Stop loss", suffix: "%", min: 0.1, max: 100, step: 0.1, hint: "Close a signal when price falls by this percentage." },
      { key: "max_hold_minutes", label: "Maximum hold", suffix: "minutes", min: 1, max: 43200, step: 1, hint: "Close at the current market price once this time expires." },
    ],
  },
  {
    title: "Trend & momentum",
    description: "Tune the moving-average cross and RSI confirmation.",
    icon: <Activity size={17} />,
    fields: [
      { key: "ema_fast_period", label: "Fast EMA period", min: 2, max: 200, step: 1, hint: "Shorter exponential moving average." },
      { key: "ema_slow_period", label: "Slow EMA period", min: 3, max: 300, step: 1, hint: "Longer exponential moving average; must exceed the fast period." },
      { key: "rsi_period", label: "RSI period", min: 2, max: 100, step: 1, hint: "Lookback period for Wilder's RSI." },
      { key: "rsi_min", label: "RSI lower bound", min: 0, max: 99, step: 0.5, hint: "Minimum RSI value allowed for a BUY signal." },
      { key: "rsi_max", label: "RSI upper bound", min: 1, max: 100, step: 0.5, hint: "Maximum RSI value allowed for a BUY signal." },
    ],
  },
  {
    title: "Volume confirmation",
    description: "Require a stronger-than-usual candle to confirm a setup.",
    icon: <Gauge size={17} />,
    fields: [
      { key: "volume_lookback", label: "Volume average period", suffix: "candles", min: 2, max: 100, step: 1, hint: "Number of previous 15-minute candles used for average volume." },
      { key: "volume_multiplier", label: "Volume multiplier", suffix: "× average", min: 0.1, max: 100, step: 0.1, hint: "Latest closed candle volume must exceed this multiple of the average." },
    ],
  },
];

function SettingsPage({ settings }: { settings: Settings | null }) {
  return (
    <div className="page-content settings-page">
      <section className="page-heading">
        <div>
          <span className="eyebrow">STRATEGY CONFIGURATION</span>
          <h1>Settings</h1>
          <p>Review the signal rules and exits used by the scanner.</p>
        </div>
        <span className="secure-tag"><Eye size={14} /> Public read-only</span>
      </section>
      {settings ? (
        <div>
          <div className="settings-notice"><CircleHelp size={16} /><span>Settings are read-only on this public dashboard. Update them in the Supabase SQL Editor; changes take effect on the next scan.</span></div>
          <div className="settings-layout">
            <div className="settings-groups">
              {settingGroups.map((group) => (
                <section className="panel settings-panel" key={group.title}>
                  <div className="panel-heading settings-heading">
                    <div className="panel-title-group"><div className="panel-icon blue-icon">{group.icon}</div><div><h2>{group.title}</h2><p>{group.description}</p></div></div>
                  </div>
                  <div className="settings-fields">
                    {group.fields.map((field) => (
                      <label className="setting-field" key={field.key}>
                        <span className="setting-label">{field.label}<small>{field.hint}</small></span>
                        <span className="input-wrap"><input type="number" min={field.min} max={field.max} step={field.step} value={settings[field.key]} readOnly aria-readonly="true" /><span>{field.suffix}</span></span>
                      </label>
                    ))}
                  </div>
                </section>
              ))}
            </div>
            <aside className="settings-aside">
              <div className="panel strategy-summary">
                <span className="summary-eyebrow"><Activity size={14} /> CURRENT STRATEGY</span>
                <h3>15m momentum<br />cross + volume</h3>
                <p>A BUY is tracked when the fast EMA crosses above the slow EMA, RSI is inside its allowed range, and closed-candle volume exceeds its moving average.</p>
                <div className="summary-rule"><span>Take profit</span><strong className="positive">+{settings.tp_pct}%</strong></div>
                <div className="summary-rule"><span>Stop loss</span><strong className="negative">−{settings.sl_pct}%</strong></div>
                <div className="summary-rule"><span>Max open signals</span><strong>5</strong></div>
                <div className="summary-rule"><span>Pair universe</span><strong>Top 50 USDT</strong></div>
              </div>
            </aside>
          </div>
          <div className="settings-actions">
            <span>Last updated {formatDate(settings?.updated_at ?? null)}</span>
          </div>
        </div>
      ) : <div className="panel settings-loading"><span className="spinner" /> Loading strategy settings…</div>}
      <footer className="page-footer"><span>Anonymous database access cannot modify signals, scan logs, or settings.</span><span><ExternalLink size={13} /> 15-minute candle strategy</span></footer>
    </div>
  );
}

export default App;
