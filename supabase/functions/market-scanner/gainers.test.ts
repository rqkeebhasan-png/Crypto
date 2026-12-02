import assert from "node:assert/strict";
import test from "node:test";
import { analyzeSetup, findImpulse, type Candle, type GainerHistory, type GainerSettings } from "./gainers.ts";

const settings: GainerSettings = {
  gainer_min_change_pct: 20,
  gainer_min_quote_volume: 20_000_000,
  gainer_impulse_min_pct: 20,
  gainer_body_ratio_min: 0.6,
  gainer_volume_multiplier: 3,
  gainer_volume_lookback: 20,
  gainer_retrace_valid_min: 0.5,
  gainer_retrace_valid_max: 0.7,
  gainer_retrace_invalid: 0.786,
  gainer_room_multiplier: 1.5,
  gainer_funding_max_pct: 0.05,
  gainer_oi_growth_max_pct: 20,
  gainer_confirmation_timeframe: "15m",
  gainer_sweep_rule: "wick_reclaim",
};

const hour = 60 * 60 * 1000;
const baseTime = 1_700_000_000_000;

function candle(index: number, open: number, high: number, low: number, close: number, volume = 10): Candle {
  return { openTime: baseTime + index * hour, closeTime: baseTime + (index + 1) * hour - 1, open, high, low, close, volume };
}

function impulseCandles(): Candle[] {
  const candles = Array.from({ length: 50 }, (_, index) => candle(index, 105, 107, 104, 106));
  candles[20] = candle(20, 104, 106, 100, 103);
  candles[21] = candle(21, 102, 109, 101, 108, 40);
  candles[22] = candle(22, 108, 112, 107, 111, 40);
  candles[23] = candle(23, 111, 122, 110, 120, 40);
  candles[24] = candle(24, 114, 124, 113, 123, 40);
  candles[25] = candle(25, 120, 121, 108, 110, 40);
  candles[26] = candle(26, 110, 124, 109, 122, 40);
  candles[27] = candle(27, 122, 130, 120, 129, 40);
  for (let index = 28; index < candles.length; index += 1) {
    candles[index] = candle(index, 113, 116, 112, 115);
  }
  return candles;
}

function history(candles1d: Candle[] = []): GainerHistory {
  return {
    candles15m: [],
    candles1h: impulseCandles(),
    candles4h: [],
    candles1d,
    oiGrowth24hPct: 0,
  };
}

const market = {
  symbol: "TESTUSDT",
  price: 115,
  priceChangePct: 25,
  quoteVolume: 25_000_000,
  fundingRatePct: 0.01,
};

test("finds a qualified impulse with pullback structure and a retracement-zone FVG", () => {
  const impulse = findImpulse(impulseCandles(), [], [], settings, baseTime + 100 * hour);
  assert.ok(impulse);
  assert.equal(impulse.low, 100);
  assert.equal(impulse.high, 130);
  assert.equal(impulse.zoneConfluence, true);
  assert.deepEqual(impulse.orderBlock, { low: 100, high: 104 });
  assert.ok(impulse.fvg);
});

test("invalidates an impulse when nearby daily supply fails the room-to-run threshold", () => {
  const daily = [
    candle(100, 120, 122, 119, 121),
    candle(101, 124, 126, 123, 125),
    candle(102, 128, 140, 127, 139),
    candle(103, 125, 130, 124, 126),
  ];
  const result = analyzeSetup(
    history(daily),
    market,
    { ...settings, gainer_confirmation_timeframe: "1h" },
    baseTime + 200 * hour,
  );
  assert.equal(result?.status, "INVALIDATED");
  assert.match(result?.statusReason ?? "", /room-to-run/);
});

test("uses the configured confirmation timeframe and rejects missing confirmation candles", () => {
  const oneHourSettings = { ...settings, gainer_confirmation_timeframe: "1h" as const };
  assert.ok(analyzeSetup(history(), market, oneHourSettings, baseTime + 200 * hour));
  assert.equal(analyzeSetup(history(), market, settings, baseTime + 200 * hour), null);
});
