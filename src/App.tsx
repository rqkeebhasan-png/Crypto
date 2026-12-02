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
  Layers3,
  RefreshCw,
  Settings2,
  SlidersHorizontal,
  TrendingUp,
  Wifi,
  WifiOff,
} from "lucide-react";
import { supabase } from "./lib/supabase";
import type { GainerSetup, ScanLog, Settings, Signal, SignalMetrics } from "./lib/types";

type Page = "overview" | "setups" | "settings";
const activeGainerStatuses = ["WAIT_RETRACE", "WEAK_RETRACE", "WAIT_SWEEP", "WAIT_MSS", "CONFIRMED"] as const;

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

function formatCompact(value: number): string {
  return new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(value);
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
  const [gainerSetups, setGainerSetups] = useState<GainerSetup[]>([]);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [latestScan, setLatestScan] = useState<ScanLog | null>(null);
  const [metrics, setMetrics] = useState<SignalMetrics>(emptyMetrics);
  const [loading, setLoading] = useState(true);
  const [refreshError, setRefreshError] = useState("");
  const [realtimeStatus, setRealtimeStatus] = useState<"CONNECTING" | "SUBSCRIBED" | "ERROR">("CONNECTING");
  const [realtimeError, setRealtimeError] = useState("");
  const [realtimeRetry, setRealtimeRetry] = useState(0);
  const [prices, setPrices] = useState<Record<string, number>>({});
  const [priceError, setPriceError] = useState("");

  const refreshDashboard = useCallback(async () => {
    if (!supabase) return;
    try {
      const [signalResult, gainerResult, settingsResult, scanResult, metricsResult] = await Promise.all([
        supabase.from("signals").select("*").order("created_at", { ascending: false }).limit(200),
        supabase.from("gainer_watchlist").select("*").in("status", [...activeGainerStatuses]).order("last_scanned_at", { ascending: false }).limit(25),
        supabase.from("settings").select("*").eq("id", 1).single(),
        supabase.from("scan_logs").select("*").order("started_at", { ascending: false }).limit(1).maybeSingle(),
        supabase.from("signal_metrics").select("*").single(),
      ]);
      const error = signalResult.error ?? gainerResult.error ?? settingsResult.error ?? scanResult.error ?? metricsResult.error;
      if (error) throw error;
      setSignals((signalResult.data ?? []) as Signal[]);
      setGainerSetups((gainerResult.data ?? []) as GainerSetup[]);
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
      setGainerSetups([]);
      setLoading(false);
      return;
    }
    setRealtimeStatus("CONNECTING");
    setRealtimeError("");
    void refreshDashboard();
    const channel = client
      .channel("signaldesk-dashboard")
      .on("postgres_changes", { event: "*", schema: "public", table: "signals" }, () => { void refreshDashboard(); })
      .on("postgres_changes", { event: "*", schema: "public", table: "gainer_watchlist" }, () => { void refreshDashboard(); })
      .on("postgres_changes", { event: "*", schema: "public", table: "scan_logs" }, () => { void refreshDashboard(); })
      .on("postgres_changes", { event: "*", schema: "public", table: "settings" }, () => { void refreshDashboard(); })
      .subscribe((status) => {
        if (status === "SUBSCRIBED") {
          setRealtimeStatus("SUBSCRIBED");
          setRealtimeError("");
        } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
          setRealtimeStatus("ERROR");
          setRealtimeError("Realtime updates are unavailable. Dashboard data will refresh periodically.");
        }
      });
    const interval = window.setInterval(() => { void refreshDashboard(); }, 60_000);
    return () => {
      window.clearInterval(interval);
      void client.removeChannel(channel);
    };
  }, [refreshDashboard, realtimeRetry]);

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
  const connectionError = refreshError || priceError || realtimeError;

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <Brand />
        <span className="nav-label">WORKSPACE</span>
        <nav className="side-nav">
          <button className={`nav-item ${page === "overview" ? "active" : ""}`} onClick={() => setPage("overview")}>
            <LayoutDashboard size={17} /> Overview
          </button>
          <button className={`nav-item ${page === "setups" ? "active" : ""}`} onClick={() => setPage("setups")}>
            <Layers3 size={17} /> Second-leg setups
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
          <div className="breadcrumbs"><span>Workspace</span><ChevronRight size={14} /><strong>{page === "overview" ? "Overview" : page === "setups" ? "Second-leg setups" : "Strategy settings"}</strong></div>
          <div className="topbar-right">
            <span className={`connection-indicator ${connectionError ? "warning" : ""}`}>
              {realtimeStatus === "SUBSCRIBED" && !connectionError ? <Wifi size={14} /> : <WifiOff size={14} />}
              {refreshError || priceError ? "Connection issue" : realtimeStatus === "SUBSCRIBED" ? "Live updates" : realtimeStatus === "CONNECTING" ? "Connecting…" : "Polling fallback"}
            </span>
            <span className="public-tag"><Eye size={14} /> Public access</span>
          </div>
        </header>

        {connectionError && (
          <div className="notice-banner">
            <CircleHelp size={16} />
            <span>{connectionError}</span>
            <button className="text-button" onClick={() => { void refreshDashboard(); setRealtimeRetry((retry) => retry + 1); }}>Retry</button>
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
        ) : page === "setups" ? (
          <SecondLegPage setups={gainerSetups} loading={loading} onRefresh={() => { void refreshDashboard(); }} />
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
            <div><span>Futures pairs checked</span><strong>{latestScan?.gainer_pairs_scanned ?? 0} this scan</strong></div>
            <div><span>Second-leg confirmations</span><strong>{latestScan?.setups_confirmed ?? 0} this scan</strong></div>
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

function SecondLegPage({ setups, loading, onRefresh }: { setups: GainerSetup[]; loading: boolean; onRefresh: () => void }) {
  return (
    <div className="page-content">
      <section className="page-heading">
        <div>
          <span className="eyebrow">BINANCE USDT PERPETUALS</span>
          <h1>Top gainer second-leg setups</h1>
          <p>Separate futures watchlist · no entries, position sizing, stops, or targets are generated.</p>
        </div>
        <button className="button button-secondary" onClick={onRefresh}><RefreshCw size={15} /> Refresh</button>
      </section>

      <div className="setup-disclaimer">
        <CircleHelp size={16} />
        <span>Automated swing, order-block, FVG, and supply checks are approximations. Review chart structure and every setup manually; a confirmation is not a trade signal.</span>
      </div>

      <section className="panel setups-panel">
        <div className="panel-heading">
          <div className="panel-title-group">
            <div className="panel-icon green-icon"><Layers3 size={17} /></div>
            <div><h2>Active watchlist</h2><p>Impulse, retracement, sweep, and MSS lifecycle</p></div>
          </div>
          <span className="count-pill">{setups.length} / 25 tracked</span>
        </div>
        <div className="table-scroll">
          <table className="setups-table">
            <thead>
              <tr><th>PAIR</th><th>STAGE</th><th>24H GAIN</th><th>IMPULSE</th><th>RETRACE</th><th>FUNDING</th><th>O.I. GROWTH</th><th>LIQUIDITY TARGET</th><th>REVIEW</th><th>EXPIRES</th></tr>
            </thead>
            <tbody>
              {setups.map((setup) => (
                <tr key={setup.symbol}>
                  <td><div className="asset-cell"><span className="coin-icon">{setup.symbol.slice(0, 1)}</span><strong>{setup.symbol}</strong></div></td>
                  <td><span className={`setup-status ${setup.status.toLowerCase().replaceAll("_", "-")}`}>{setup.status.replaceAll("_", " ")}</span></td>
                  <td className="number-cell">{formatPct(Number(setup.price_change_24h_pct))}</td>
                  <td className="number-cell">{formatPct(Number(setup.impulse_pct), false)}</td>
                  <td className="number-cell">{setup.retrace_pct === null ? "—" : formatPct(Number(setup.retrace_pct), false)}</td>
                  <td className="number-cell">{setup.funding_rate_pct === null ? "—" : formatPct(Number(setup.funding_rate_pct))}</td>
                  <td className="number-cell">{setup.oi_growth_24h_pct === null ? "—" : formatPct(Number(setup.oi_growth_24h_pct))}</td>
                  <td className="number-cell">{formatPrice(setup.liquidity_target)}</td>
                  <td><span className={setup.room_to_run && setup.zone_confluence ? "review-pass" : "review-check"}>{setup.room_to_run && setup.zone_confluence ? "Zone / room pass" : "Review zones"}</span></td>
                  <td className="muted-cell">{formatDate(setup.expires_at)}</td>
                </tr>
              ))}
              {!setups.length && <tr><td className="empty-table" colSpan={10}>{loading ? <><span className="spinner tiny-spinner" /> Loading setups…</> : <EmptyState icon={<Layers3 size={19} />} title="No active setups" description="Qualified Binance perpetuals appear here when the scanner finds a structured impulse." />}</td></tr>}
            </tbody>
          </table>
        </div>
        {setups.length > 0 && <div className="setup-row-notes">
          {setups.map((setup) => (
            <p key={`${setup.symbol}-reason`}><strong>{setup.symbol}:</strong> Impulse {formatPrice(Number(setup.impulse_low))}–{formatPrice(Number(setup.impulse_high))}. {setup.status_reason ?? "Review OB/FVG confluence and higher-timeframe context manually."}</p>
          ))}
        </div>}
      </section>
      <footer className="page-footer"><span>Watchlist retention: up to 4 days · max 25 active contracts</span><span><Eye size={13} /> Public read-only data</span></footer>
    </div>
  );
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
  {
    title: "Top gainer second-leg filters",
    description: "USDT perpetual watchlist thresholds; settings are read-only here.",
    icon: <TrendingUp size={17} />,
    fields: [
      { key: "gainer_min_change_pct", label: "Minimum 24-hour gain", suffix: "%", min: 1, max: 500, step: 1, hint: "Minimum percentage gain to enter the gainer universe." },
      { key: "gainer_min_quote_volume", label: "Minimum quote volume", suffix: "USDT", min: 1, max: 1000000000, step: 1000000, hint: "Minimum 24-hour contract quote volume." },
      { key: "gainer_max_watchlist", label: "Maximum active contracts", min: 1, max: 25, step: 1, hint: "Upper bound for active watchlist contracts." },
      { key: "gainer_watchlist_days", label: "Watchlist retention", suffix: "days", min: 1, max: 4, step: 1, hint: "Setups expire after this many days." },
      { key: "gainer_impulse_min_pct", label: "Minimum impulse", suffix: "%", min: 1, max: 500, step: 1, hint: "Minimum 1-hour swing-low to swing-high move." },
      { key: "gainer_body_ratio_min", label: "Minimum candle body / range", min: 0, max: 1, step: 0.05, hint: "Each 1-hour impulse candle's body-to-range ratio must meet this value." },
      { key: "gainer_volume_multiplier", label: "Impulse volume multiplier", suffix: "× average", min: 0.1, max: 100, step: 0.1, hint: "Impulse average volume compared with prior 20 candles." },
      { key: "gainer_volume_lookback", label: "Impulse volume average period", suffix: "candles", min: 2, max: 100, step: 1, hint: "Number of pre-impulse 1-hour candles used for average volume." },
      { key: "gainer_retrace_valid_min", label: "Valid retracement starts", suffix: "fraction", min: 0.1, max: 0.9, step: 0.01, hint: "Lower bound of the preferred Fibonacci retracement band." },
      { key: "gainer_retrace_valid_max", label: "Valid retracement ends", suffix: "fraction", min: 0.1, max: 0.95, step: 0.01, hint: "Upper bound of the preferred Fibonacci retracement band." },
      { key: "gainer_retrace_invalid", label: "Invalidation retracement", suffix: "fraction", min: 0.1, max: 0.99, step: 0.001, hint: "Retracement beyond this level invalidates the impulse." },
      { key: "gainer_room_multiplier", label: "Room-to-run multiplier", suffix: "× zone", min: 0.1, max: 10, step: 0.1, hint: "Minimum distance to estimated daily supply, in retracement-zone heights." },
      { key: "gainer_funding_max_pct", label: "Crowded funding threshold", suffix: "% / 8h", min: 0, max: 5, step: 0.001, hint: "Exclude contracts at or above this positive funding rate." },
      { key: "gainer_oi_growth_max_pct", label: "Crowded OI growth threshold", suffix: "% / 24h", min: 0, max: 500, step: 1, hint: "Exclude contracts at or above this open-interest growth." },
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
              <div className="panel strategy-summary second-leg-summary">
                <span className="summary-eyebrow"><Layers3 size={14} /> SECOND-LEG WATCHLIST</span>
                <h3>Futures setup<br />confirmation</h3>
                <p>A separate read-only lifecycle tracker. Confirmed states are chart-review alerts, not entries or generated trade parameters.</p>
                <div className="summary-rule"><span>Minimum gain</span><strong>{settings.gainer_min_change_pct}%</strong></div>
                <div className="summary-rule"><span>Minimum quote volume</span><strong>{formatCompact(settings.gainer_min_quote_volume)} USDT</strong></div>
                <div className="summary-rule"><span>Active watchlist</span><strong>{settings.gainer_max_watchlist} max · {settings.gainer_watchlist_days} days</strong></div>
                <div className="summary-rule"><span>Confirmation</span><strong>{settings.gainer_confirmation_timeframe} · {settings.gainer_sweep_rule.replaceAll("_", " ")}</strong></div>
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
