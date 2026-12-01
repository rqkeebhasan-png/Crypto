import { createClient } from "npm:@supabase/supabase-js@2";

type Settings = {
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
};

type Candle = { close: number; volume: number };
type Market = { symbol: string; price: number; quoteVolume: number };
type Snapshot = { provider: "BINANCE" | "BYBIT"; markets: Market[]; candles: Map<string, Candle[]> };

const BINANCE = "https://data-api.binance.vision";
const BYBIT = "https://api.bybit.com";
const MAX_SYMBOLS = 50;
const MAX_OPEN_SIGNALS = 5;

function retryDelayMilliseconds(header: string | null): number | null {
  if (!header) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const timestamp = Date.parse(header);
  return Number.isFinite(timestamp) ? Math.max(0, timestamp - Date.now()) : null;
}

async function fetchJson(url: string): Promise<unknown> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(12_000) });
      if (response.ok) return await response.json();

      const retryAfter = retryDelayMilliseconds(response.headers.get("retry-after"));
      if ((response.status === 418 || response.status === 429) && attempt < 2) {
        if (retryAfter !== null && retryAfter > 10_000) {
          throw new Error(`Market API rate limited (${response.status}); retry after ${Math.ceil(retryAfter / 1000)}s`);
        }
        await delay(retryAfter ?? 1000 * (attempt + 1));
        continue;
      }
      if (response.status >= 500 && attempt < 2) {
        await delay(500 * (attempt + 1));
        continue;
      }
      throw new Error(`Market API returned HTTP ${response.status}`);
    } catch (error) {
      if (attempt === 2 || (error instanceof Error && error.message.startsWith("Market API"))) throw error;
      await delay(500 * (attempt + 1));
    }
  }
  throw new Error("Market API request exhausted retries");
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function mapLimit<T, R>(values: T[], concurrency: number, fn: (value: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(values.length);
  const errors: unknown[] = [];
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, values.length) }, async () => {
    while (true) {
      const index = next++;
      if (index >= values.length) return;
      try {
        results[index] = await fn(values[index]);
      } catch (error) {
        errors.push(error);
      }
    }
  });
  await Promise.all(workers);
  if (errors.length) throw errors[0];
  return results;
}

function parseBinanceCandles(payload: unknown): Candle[] {
  if (!Array.isArray(payload)) throw new Error("Unexpected Binance candle response");
  return payload.map((row) => {
    if (!Array.isArray(row)) throw new Error("Invalid Binance candle row");
    return { close: Number(row[4]), volume: Number(row[5]) };
  });
}

async function binanceSnapshot(): Promise<Snapshot> {
  const payload = await fetchJson(`${BINANCE}/api/v3/ticker/24hr`);
  if (!Array.isArray(payload)) throw new Error("Unexpected Binance ticker response");
  const allMarkets = payload
    .filter((row): row is Record<string, unknown> => typeof row === "object" && row !== null)
    .filter((row) => typeof row.symbol === "string" && row.symbol.endsWith("USDT"))
    .map((row) => ({
      symbol: String(row.symbol),
      price: Number(row.lastPrice),
      quoteVolume: Number(row.quoteVolume),
    }))
    .filter((market) => Number.isFinite(market.price) && market.price > 0 && Number.isFinite(market.quoteVolume));
  const markets = allMarkets.sort((a, b) => b.quoteVolume - a.quoteVolume).slice(0, MAX_SYMBOLS);
  const candleSets = await mapLimit(markets, 8, async ({ symbol }) => {
    const data = await fetchJson(`${BINANCE}/api/v3/klines?symbol=${symbol}&interval=15m&limit=100`);
    return [symbol, parseBinanceCandles(data)] as const;
  });
  return {
    provider: "BINANCE",
    markets,
    candles: new Map(candleSets),
  };
}

function bybitRows(payload: unknown, key: string): Record<string, unknown>[] {
  if (typeof payload !== "object" || payload === null) throw new Error("Unexpected Bybit response");
  const result = (payload as Record<string, unknown>).result;
  if (typeof result !== "object" || result === null) throw new Error("Missing Bybit result");
  const rows = (result as Record<string, unknown>)[key];
  if (!Array.isArray(rows)) throw new Error("Missing Bybit market data");
  return rows.filter((row): row is Record<string, unknown> => typeof row === "object" && row !== null);
}

async function bybitSnapshot(): Promise<Snapshot> {
  const payload = await fetchJson(`${BYBIT}/v5/market/tickers?category=spot`);
  const allMarkets = bybitRows(payload, "list")
    .filter((row) => typeof row.symbol === "string" && row.symbol.endsWith("USDT"))
    .map((row) => ({
      symbol: String(row.symbol),
      price: Number(row.lastPrice),
      quoteVolume: Number(row.turnover24h),
    }))
    .filter((market) => Number.isFinite(market.price) && market.price > 0 && Number.isFinite(market.quoteVolume));
  const markets = allMarkets.sort((a, b) => b.quoteVolume - a.quoteVolume).slice(0, MAX_SYMBOLS);
  const candleSets = await mapLimit(markets, 8, async ({ symbol }) => {
    const data = await fetchJson(`${BYBIT}/v5/market/kline?category=spot&symbol=${symbol}&interval=15&limit=100`);
    const rows = bybitRows(data, "list");
    const candles = rows
      .map((row) => ({ close: Number(row[4]), volume: Number(row[5]) }))
      .filter((candle) => Number.isFinite(candle.close) && Number.isFinite(candle.volume))
      .reverse();
    return [symbol, candles] as const;
  });
  return {
    provider: "BYBIT",
    markets,
    candles: new Map(candleSets),
  };
}

function ema(values: number[], period: number): number[] {
  const result = new Array<number>(values.length).fill(Number.NaN);
  if (values.length < period) return result;
  const seedIndex = period - 1;
  result[seedIndex] = values.slice(0, period).reduce((sum, value) => sum + value, 0) / period;
  const multiplier = 2 / (period + 1);
  for (let index = period; index < values.length; index += 1) {
    result[index] = (values[index] - result[index - 1]) * multiplier + result[index - 1];
  }
  return result;
}

function latestRsi(values: number[], period: number): number | null {
  if (values.length <= period) return null;
  let averageGain = 0;
  let averageLoss = 0;
  for (let index = 1; index <= period; index += 1) {
    const change = values[index] - values[index - 1];
    averageGain += Math.max(change, 0);
    averageLoss += Math.max(-change, 0);
  }
  averageGain /= period;
  averageLoss /= period;
  for (let index = period + 1; index < values.length; index += 1) {
    const change = values[index] - values[index - 1];
    averageGain = (averageGain * (period - 1) + Math.max(change, 0)) / period;
    averageLoss = (averageLoss * (period - 1) + Math.max(-change, 0)) / period;
  }
  if (averageGain === 0 && averageLoss === 0) return 50;
  if (averageLoss === 0) return 100;
  return 100 - 100 / (1 + averageGain / averageLoss);
}

function hasBuySignal(candles: Candle[], settings: Settings): boolean {
  const closed = candles.slice(0, -1);
  const minimumCandles = Math.max(settings.ema_slow_period, settings.rsi_period + 1, settings.volume_lookback + 1);
  if (closed.length < minimumCandles) return false;
  const closes = closed.map((candle) => candle.close);
  const fast = ema(closes, settings.ema_fast_period);
  const slow = ema(closes, settings.ema_slow_period);
  const last = closes.length - 1;
  const crossedUp = fast[last - 1] <= slow[last - 1] && fast[last] > slow[last];
  const rsi = latestRsi(closes, settings.rsi_period);
  const previousVolumes = closed.slice(last - settings.volume_lookback, last).map((candle) => candle.volume);
  const averageVolume = previousVolumes.reduce((sum, volume) => sum + volume, 0) / previousVolumes.length;
  const volumeConfirmed = averageVolume > 0 && closed[last].volume > averageVolume * settings.volume_multiplier;
  return crossedUp && rsi !== null && rsi >= settings.rsi_min && rsi <= settings.rsi_max && volumeConfirmed;
}

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") {
    return new Response("ok", { headers: { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "content-type,x-scanner-secret", "Access-Control-Allow-Methods": "POST,OPTIONS" } });
  }
  if (request.method !== "POST") return Response.json({ error: "Method not allowed" }, { status: 405 });

  const expectedSecret = Deno.env.get("SCANNER_SECRET");
  if (!expectedSecret || request.headers.get("x-scanner-secret") !== expectedSecret) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !serviceRoleKey) {
    return Response.json({ error: "Scanner environment is not configured" }, { status: 500 });
  }

  const supabase = createClient(supabaseUrl, serviceRoleKey, { auth: { persistSession: false } });
  const started = Date.now();
  const { data: log, error: createLogError } = await supabase
    .from("scan_logs")
    .insert({ status: "RUNNING" })
    .select("id")
    .single();
  if (createLogError) return Response.json({ error: "Could not create scan log", details: createLogError.message }, { status: 500 });

  try {
    const { data: settings, error: settingsError } = await supabase
      .from("settings")
      .select("tp_pct,sl_pct,max_hold_minutes,ema_fast_period,ema_slow_period,rsi_period,rsi_min,rsi_max,volume_lookback,volume_multiplier")
      .eq("id", 1)
      .single();
    if (settingsError || !settings) throw new Error(`Could not load scanner settings: ${settingsError?.message ?? "No settings row"}`);

    let snapshot: Snapshot;
    try {
      snapshot = await binanceSnapshot();
    } catch (binanceError) {
      console.error("Binance market data unavailable; switching to Bybit.", binanceError);
      snapshot = await bybitSnapshot();
    }

    const { data: openSignals, error: openSignalsError } = await supabase
      .from("signals")
      .select("symbol")
      .eq("status", "OPEN");
    if (openSignalsError) throw new Error(`Could not load open signals: ${openSignalsError.message}`);

    const warnings: string[] = [];
    const allPrices: Record<string, number> = Object.fromEntries(snapshot.markets.map((market) => [market.symbol, market.price]));
    const openSymbols = new Set((openSignals ?? []).map((signal) => signal.symbol as string));
    const marketSymbols = new Set(snapshot.markets.map((market) => market.symbol));
    for (const symbol of openSymbols) {
      if (marketSymbols.has(symbol)) continue;
      try {
        const quote = snapshot.provider === "BINANCE"
          ? await fetchJson(`${BINANCE}/api/v3/ticker/price?symbol=${symbol}`)
          : await fetchJson(`${BYBIT}/v5/market/tickers?category=spot&symbol=${symbol}`);
        const price = snapshot.provider === "BINANCE"
          ? Number((quote as Record<string, unknown>).price)
          : Number(bybitRows(quote, "list")[0]?.lastPrice);
        if (Number.isFinite(price) && price > 0) allPrices[symbol] = price;
      } catch (error) {
        console.error(`Unable to retrieve current price for open signal ${symbol}`, error);
        warnings.push(`No current price for ${symbol}; its exit check was deferred.`);
      }
    }

    const { error: finalizeError } = await supabase.rpc("finalize_open_signals", { p_prices: allPrices });
    if (finalizeError) throw new Error(`Could not update open signals: ${finalizeError.message}`);

    let signalsCreated = 0;
    for (const market of snapshot.markets) {
      const candles = snapshot.candles.get(market.symbol);
      if (!candles || !hasBuySignal(candles, settings as Settings)) continue;
      const { data: created, error: createSignalError } = await supabase.rpc("create_signal_if_capacity", {
        p_symbol: market.symbol,
        p_entry_price: market.price,
        p_tp_pct: settings.tp_pct,
        p_sl_pct: settings.sl_pct,
        p_max_hold_minutes: settings.max_hold_minutes,
      });
      if (createSignalError) throw new Error(`Could not create ${market.symbol} signal: ${createSignalError.message}`);
      if (created === true) signalsCreated += 1;
    }

    const { error: updateLogError } = await supabase
      .from("scan_logs")
      .update({
        status: warnings.length ? "PARTIAL" : "SUCCESS",
        provider: snapshot.provider,
        symbols_scanned: snapshot.markets.length,
        signals_created: signalsCreated,
        error_message: warnings.length ? warnings.join(" ").slice(0, 1000) : null,
        completed_at: new Date().toISOString(),
        duration_ms: Date.now() - started,
      })
      .eq("id", log.id);
    if (updateLogError) console.error("Unable to finalize scan log", updateLogError);
    return Response.json({ status: warnings.length ? "PARTIAL" : "SUCCESS", warnings, provider: snapshot.provider, symbols_scanned: snapshot.markets.length, signals_created: signalsCreated });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unexpected scanner error";
    console.error("Market scan failed", error);
    const { error: updateLogError } = await supabase
      .from("scan_logs")
      .update({
        status: "FAILED",
        error_message: message.slice(0, 1000),
        completed_at: new Date().toISOString(),
        duration_ms: Date.now() - started,
      })
      .eq("id", log.id);
    if (updateLogError) console.error("Unable to record scanner failure", updateLogError);
    return Response.json({ status: "FAILED", error: message }, { status: 500 });
  }
});
