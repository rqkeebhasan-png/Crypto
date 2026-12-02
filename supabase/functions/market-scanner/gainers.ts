export type Candle = {
  openTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  closeTime: number;
};

export type GainerSettings = {
  gainer_min_change_pct: number;
  gainer_min_quote_volume: number;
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
};

export type FuturesMarket = {
  symbol: string;
  price: number;
  priceChangePct: number;
  quoteVolume: number;
  fundingRatePct: number | null;
};

export type GainerHistory = {
  candles15m: Candle[];
  candles1h: Candle[];
  candles4h: Candle[];
  candles1d: Candle[];
  oiGrowth24hPct: number | null;
};

export type Impulse = {
  low: number;
  high: number;
  startAt: number;
  highAt: number;
  percent: number;
  orderBlock: { low: number; high: number } | null;
  fvg: { low: number; high: number } | null;
  zoneConfluence: boolean;
  roomToRun: boolean;
};

export type SetupAnalysis = {
  status: "WAIT_RETRACE" | "WEAK_RETRACE" | "WAIT_SWEEP" | "WAIT_MSS" | "CONFIRMED" | "INVALIDATED";
  statusReason: string | null;
  impulse: Impulse;
  retracePct: number;
  retraceBand: "EARLY" | "VALID" | "WEAK" | "INVALID";
  sweepLow: number | null;
  sweptAt: number | null;
  lastLowerHigh: number | null;
  confirmedAt: number | null;
  liquidityTarget: number;
};

type JsonFetch = (url: string) => Promise<unknown>;

const FUTURES_API = "https://fapi.binance.com";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function finite(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseCandleRows(payload: unknown): Candle[] {
  if (!Array.isArray(payload)) throw new Error("Unexpected Binance futures kline response");
  return payload
    .filter(Array.isArray)
    .map((row) => ({
      openTime: Number(row[0]),
      open: Number(row[1]),
      high: Number(row[2]),
      low: Number(row[3]),
      close: Number(row[4]),
      volume: Number(row[5]),
      closeTime: Number(row[6]),
    }))
    .filter((candle) =>
      Number.isFinite(candle.openTime) && Number.isFinite(candle.open) &&
      Number.isFinite(candle.high) && Number.isFinite(candle.low) &&
      Number.isFinite(candle.close) && Number.isFinite(candle.volume) &&
      Number.isFinite(candle.closeTime)
    )
    .sort((a, b) => a.openTime - b.openTime);
}

export function candleBodyRatio(candle: Candle): number {
  const range = candle.high - candle.low;
  return range > 0 ? Math.abs(candle.close - candle.open) / range : 0;
}

function closedCandles(candles: Candle[], now = Date.now()): Candle[] {
  return candles.filter((candle) => candle.closeTime < now);
}

export function findSwings(candles: Candle[], kind: "low" | "high", radius = 2): number[] {
  const indices: number[] = [];
  for (let index = radius; index < candles.length - radius; index += 1) {
    const value = kind === "low" ? candles[index].low : candles[index].high;
    const before = candles.slice(index - radius, index);
    const after = candles.slice(index + 1, index + radius + 1);
    const isPivot = kind === "low"
      ? before.every((candle) => value < candle.low) && after.every((candle) => value <= candle.low)
      : before.every((candle) => value > candle.high) && after.every((candle) => value >= candle.high);
    if (isPivot) indices.push(index);
  }
  return indices;
}

function overlaps(a: { low: number; high: number } | null, b: { low: number; high: number }): boolean {
  return a !== null && a.low <= b.high && a.high >= b.low;
}

function lastOrderBlock(candles: Candle[], lowIndex: number): { low: number; high: number } | null {
  for (let index = lowIndex; index >= Math.max(0, lowIndex - 5); index -= 1) {
    const candle = candles[index];
    if (candle.close < candle.open) return { low: candle.low, high: Math.max(candle.open, candle.close) };
  }
  return null;
}

function findFvg(candles: Candle[], startAt: number, retraceZone: { low: number; high: number }): { low: number; high: number } | null {
  for (let index = candles.length - 3; index >= 0; index -= 1) {
    const first = candles[index];
    const third = candles[index + 2];
    if (first.openTime < startAt || first.high >= third.low) continue;
    const gap = { low: first.high, high: third.low };
    if (overlaps(gap, retraceZone)) return gap;
  }
  return null;
}

function hasRoomToRun(candles1d: Candle[], impulseHigh: number, retraceZone: { low: number; high: number }, multiplier: number): boolean {
  const higherSupply = findSwings(candles1d, "high", 1)
    .map((index) => candles1d[index].high)
    .filter((high) => high > impulseHigh)
    .sort((a, b) => a - b)[0];
  if (higherSupply === undefined) return true;
  const distanceToZone = impulseHigh - retraceZone.high;
  return distanceToZone > 0 && higherSupply - impulseHigh >= distanceToZone * multiplier;
}

export function findImpulse(
  candles1hInput: Candle[],
  candles4h: Candle[],
  candles1d: Candle[],
  settings: GainerSettings,
  now = Date.now(),
): Impulse | null {
  const candles = closedCandles(candles1hInput, now);
  if (candles.length < Math.max(settings.gainer_volume_lookback + 5, 30)) return null;
  const lows = findSwings(candles, "low");
  for (let pivotCursor = lows.length - 1; pivotCursor >= 0; pivotCursor -= 1) {
    const lowIndex = lows[pivotCursor];
    if (lowIndex >= candles.length - 5) continue;
    let highIndex = lowIndex + 1;
    for (let index = lowIndex + 2; index < candles.length; index += 1) {
      if (candles[index].high > candles[highIndex].high) highIndex = index;
    }

    const low = candles[lowIndex].low;
    const high = candles[highIndex].high;
    const impulsePct = ((high - low) / low) * 100;
    if (impulsePct < settings.gainer_impulse_min_pct) continue;

    const impulseCandles = candles.slice(lowIndex + 1, highIndex + 1);
    if (impulseCandles.length < 3) continue;
    if (impulseCandles.some((candle) => candleBodyRatio(candle) < settings.gainer_body_ratio_min)) continue;
    const priorVolumes = candles
      .slice(Math.max(0, lowIndex - settings.gainer_volume_lookback), lowIndex)
      .map((candle) => candle.volume);
    if (priorVolumes.length < settings.gainer_volume_lookback) continue;
    const averagePriorVolume = priorVolumes.reduce((sum, volume) => sum + volume, 0) / priorVolumes.length;
    const averageImpulseVolume = impulseCandles.reduce((sum, candle) => sum + candle.volume, 0) / impulseCandles.length;
    if (averagePriorVolume <= 0 || averageImpulseVolume < averagePriorVolume * settings.gainer_volume_multiplier) continue;

    const hasPullbackSwing = lows.some((index) => index > lowIndex && index < highIndex);
    if (!hasPullbackSwing) continue;

    const retraceZone = {
      low: high - (high - low) * settings.gainer_retrace_valid_max,
      high: high - (high - low) * settings.gainer_retrace_valid_min,
    };
    const orderBlock = lastOrderBlock(candles, lowIndex);
    const fvg1h = findFvg(candles, candles[lowIndex].openTime, retraceZone);
    const fvg4h = findFvg(closedCandles(candles4h, now), candles[lowIndex].openTime, retraceZone);
    const fvg = fvg1h ?? fvg4h;
    const zoneConfluence = overlaps(orderBlock, retraceZone) || overlaps(fvg, retraceZone);
    if (!zoneConfluence) continue;

    return {
      low,
      high,
      startAt: candles[lowIndex].openTime,
      highAt: candles[highIndex].openTime,
      percent: impulsePct,
      orderBlock,
      fvg,
      zoneConfluence,
      roomToRun: hasRoomToRun(closedCandles(candles1d, now), high, retraceZone, settings.gainer_room_multiplier),
    };
  }
  return null;
}

function findInducement(candles15m: Candle[], startAt: number, orderBlock: Impulse["orderBlock"], zone: { low: number; high: number }): number | null {
  const swingLows = findSwings(candles15m, "low");
  const candidates = swingLows.filter((index) => {
    const candle = candles15m[index];
    if (candle.openTime < startAt || candle.low < zone.low || candle.low > zone.high) return false;
    return !orderBlock || (candle.low >= orderBlock.low * 0.98 && candle.low <= orderBlock.high * 1.03);
  });
  const latest = candidates.at(-1);
  return latest === undefined ? null : latest;
}

function findLastLowerHigh(candles15m: Candle[], startIndex: number, sweepIndex: number): number | null {
  const swingHighs = findSwings(candles15m, "high").filter((index) => index >= startIndex && index < sweepIndex);
  for (let cursor = swingHighs.length - 1; cursor > 0; cursor -= 1) {
    const current = candles15m[swingHighs[cursor]].high;
    const previous = candles15m[swingHighs[cursor - 1]].high;
    if (current < previous) return current;
  }
  return null;
}

export function analyzeSetup(
  history: GainerHistory,
  market: FuturesMarket,
  settings: GainerSettings,
  now = Date.now(),
): SetupAnalysis | null {
  const candles15m = closedCandles(history.candles15m, now);
  const candles1h = closedCandles(history.candles1h, now);
  const candles4h = closedCandles(history.candles4h, now);
  const candles1d = closedCandles(history.candles1d, now);
  const impulse = findImpulse(candles1h, candles4h, candles1d, settings, now);
  const confirmationCandles = settings.gainer_confirmation_timeframe === "1h" ? candles1h : candles15m;
  if (!impulse || !confirmationCandles.length) return null;

  if (!impulse.roomToRun) {
    return {
      status: "INVALIDATED",
      statusReason: "Estimated daily supply leaves less than the configured room-to-run distance.",
      impulse,
      retracePct: 0,
      retraceBand: "EARLY",
      sweepLow: null,
      sweptAt: null,
      lastLowerHigh: null,
      confirmedAt: null,
      liquidityTarget: impulse.high,
    };
  }

  const recentLow = confirmationCandles
    .filter((candle) => candle.openTime >= impulse.highAt)
    .reduce((lowest, candle) => Math.min(lowest, candle.low), Number.POSITIVE_INFINITY);
  const retracePct = Number.isFinite(recentLow)
    ? (impulse.high - recentLow) / (impulse.high - impulse.low)
    : 0;

  let retraceBand: SetupAnalysis["retraceBand"] = "EARLY";
  if (retracePct >= settings.gainer_retrace_invalid) retraceBand = "INVALID";
  else if (retracePct >= settings.gainer_retrace_valid_max) retraceBand = "WEAK";
  else if (retracePct >= settings.gainer_retrace_valid_min) retraceBand = "VALID";

  if (recentLow < impulse.low || retraceBand === "INVALID") {
    return {
      status: "INVALIDATED",
      statusReason: recentLow < impulse.low ? "Price broke below the impulse swing low." : "Retracement exceeded 0.786.",
      impulse,
      retracePct,
      retraceBand,
      sweepLow: null,
      sweptAt: null,
      lastLowerHigh: null,
      confirmedAt: null,
      liquidityTarget: impulse.high,
    };
  }

  const retraceZone = {
    low: impulse.high - (impulse.high - impulse.low) * settings.gainer_retrace_invalid,
    high: impulse.high - (impulse.high - impulse.low) * settings.gainer_retrace_valid_min,
  };
  const inducementIndex = findInducement(confirmationCandles, impulse.highAt, impulse.orderBlock, retraceZone);
  if (inducementIndex === null) {
    return {
      status: retraceBand === "WEAK" ? "WEAK_RETRACE" : retraceBand === "EARLY" ? "WAIT_RETRACE" : "WAIT_SWEEP",
      statusReason: null,
      impulse,
      retracePct,
      retraceBand,
      sweepLow: null,
      sweptAt: null,
      lastLowerHigh: null,
      confirmedAt: null,
      liquidityTarget: impulse.high,
    };
  }

  const inducement = confirmationCandles[inducementIndex];
  let sweepIndex = -1;
  for (let index = inducementIndex + 1; index < confirmationCandles.length; index += 1) {
    const candle = confirmationCandles[index];
    if (candle.low < inducement.low && candle.close > inducement.low) {
      sweepIndex = index;
    } else if (settings.gainer_sweep_rule === "close_reclaim" && candle.close < inducement.low) {
      const reclaimIndex = confirmationCandles.slice(index + 1).findIndex((next) => next.close > inducement.low);
      if (reclaimIndex >= 0) sweepIndex = index + 1 + reclaimIndex;
    }
  }

  if (sweepIndex < 0) {
    return {
      status: retraceBand === "WEAK" ? "WEAK_RETRACE" : "WAIT_SWEEP",
      statusReason: null,
      impulse,
      retracePct,
      retraceBand,
      sweepLow: inducement.low,
      sweptAt: null,
      lastLowerHigh: null,
      confirmedAt: null,
      liquidityTarget: impulse.high,
    };
  }

  const lastLowerHigh = findLastLowerHigh(confirmationCandles, inducementIndex, sweepIndex);
  if (lastLowerHigh === null) {
    return {
      status: "WAIT_MSS",
      statusReason: "Liquidity sweep detected; no confirmed lower-high pivot is available yet.",
      impulse,
      retracePct,
      retraceBand,
      sweepLow: inducement.low,
      sweptAt: confirmationCandles[sweepIndex].closeTime,
      lastLowerHigh: null,
      confirmedAt: null,
      liquidityTarget: impulse.high,
    };
  }

  const confirmationIndex = confirmationCandles.findIndex((candle, index) =>
    index > sweepIndex && candle.close > lastLowerHigh && candleBodyRatio(candle) >= settings.gainer_body_ratio_min
  );
  return {
    status: confirmationIndex >= 0 ? "CONFIRMED" : "WAIT_MSS",
    statusReason: confirmationIndex >= 0 ? null : "Liquidity sweep detected; waiting for an impulsive close above the last lower high.",
    impulse,
    retracePct,
    retraceBand,
    sweepLow: inducement.low,
    sweptAt: confirmationCandles[sweepIndex].closeTime,
    lastLowerHigh,
    confirmedAt: confirmationIndex >= 0 ? confirmationCandles[confirmationIndex].closeTime : null,
    liquidityTarget: impulse.high,
  };
}

export async function fetchFuturesUniverse(fetchJson: JsonFetch): Promise<{ markets: FuturesMarket[] }> {
  const [tickerPayload, exchangeInfo, fundingPayload] = await Promise.all([
    fetchJson(`${FUTURES_API}/fapi/v1/ticker/24hr`),
    fetchJson(`${FUTURES_API}/fapi/v1/exchangeInfo`),
    fetchJson(`${FUTURES_API}/fapi/v1/premiumIndex`),
  ]);
  if (!Array.isArray(tickerPayload) || !isRecord(exchangeInfo) || !Array.isArray(exchangeInfo.symbols)) {
    throw new Error("Unexpected Binance futures universe response");
  }

  const tradable = new Set(
    exchangeInfo.symbols
      .filter(isRecord)
      .filter((symbol) =>
        symbol.status === "TRADING" &&
        symbol.contractType === "PERPETUAL" &&
        symbol.quoteAsset === "USDT" &&
        !JSON.stringify(symbol.underlyingSubType ?? []).toLowerCase().includes("monitor")
      )
      .map((symbol) => String(symbol.symbol)),
  );
  const funding = new Map<string, number>();
  if (Array.isArray(fundingPayload)) {
    for (const row of fundingPayload.filter(isRecord)) {
      const rate = finite(row.lastFundingRate);
      if (typeof row.symbol === "string" && rate !== null) funding.set(row.symbol, rate * 100);
    }
  }
  const markets = tickerPayload
    .filter(isRecord)
    .map((row) => ({
      symbol: String(row.symbol ?? ""),
      price: finite(row.lastPrice) ?? 0,
      priceChangePct: finite(row.priceChangePercent) ?? Number.NEGATIVE_INFINITY,
      quoteVolume: finite(row.quoteVolume) ?? 0,
      fundingRatePct: funding.get(String(row.symbol ?? "")) ?? null,
    }))
    .filter((market) => tradable.has(market.symbol) && market.price > 0)
    .sort((a, b) => b.priceChangePct - a.priceChangePct);

  return { markets };
}

export async function fetchGainerHistory(symbol: string, fetchJson: JsonFetch): Promise<GainerHistory> {
  const encoded = encodeURIComponent(symbol);
  const [m15Payload, h1Payload, h4Payload, d1Payload, oiPayload] = await Promise.all([
    fetchJson(`${FUTURES_API}/fapi/v1/klines?symbol=${encoded}&interval=15m&limit=500`),
    fetchJson(`${FUTURES_API}/fapi/v1/klines?symbol=${encoded}&interval=1h&limit=200`),
    fetchJson(`${FUTURES_API}/fapi/v1/klines?symbol=${encoded}&interval=4h&limit=100`),
    fetchJson(`${FUTURES_API}/fapi/v1/klines?symbol=${encoded}&interval=1d&limit=90`),
    fetchJson(`${FUTURES_API}/futures/data/openInterestHist?symbol=${encoded}&period=1h&limit=25`),
  ]);

  let oiGrowth24hPct: number | null = null;
  if (Array.isArray(oiPayload) && oiPayload.length >= 2) {
    const points = oiPayload
      .filter(isRecord)
      .map((row) => ({
        time: finite(row.timestamp),
        value: finite(row.sumOpenInterestValue) ?? finite(row.sumOpenInterest),
      }))
      .filter((point): point is { time: number; value: number } => point.time !== null && point.value !== null && point.value > 0)
      .sort((a, b) => a.time - b.time);
    if (points.length >= 2 && points[0].time <= Date.now() - 23 * 60 * 60 * 1000) {
      oiGrowth24hPct = ((points[points.length - 1].value - points[0].value) / points[0].value) * 100;
    }
  }

  return {
    candles15m: parseCandleRows(m15Payload),
    candles1h: parseCandleRows(h1Payload),
    candles4h: parseCandleRows(h4Payload),
    candles1d: parseCandleRows(d1Payload),
    oiGrowth24hPct,
  };
}
